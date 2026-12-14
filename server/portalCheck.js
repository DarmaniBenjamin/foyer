// What guests actually get when they join a site's Wi-Fi: Foyer's
// sign-in page, the controller's own page, another portal (Spotipo), or
// nothing at all. Foyer asks the controller how that Wi-Fi is set up now
// and follows the way a guest's phone is sent, so a change made in UniFi
// or Omada (or by another portal, like Spotipo putting things back when
// it's stopped) is seen.
//
// UniFi:  the Wi-Fi is on, with the guest portal on → the guest portal
//         is "External portal server" = the controller server's IP, with
//         Secure Portal and HTTPS Redirection off → the controller
//         server (Apache) passes guests on to Foyer, to this site's page
//         (asked for real: http://<IP>/guest/s/<site>/?foyer-check=1)
// Omada:  the Wi-Fi is only in Foyer's portal, which is on and sends
//         guests to this site's Foyer address → Pre-Authentication Access
//         lets them reach Foyer → Foyer answers there for this site
//
// Anything wrong that Foyer set up in the first place (another portal
// took the Wi-Fi, the portal was put back to the controller's own page,
// the guest portal was turned off…) is put right by setting the site up
// again, the same way as before: Undo still puts back what was there
// before Foyer's first setup.
//
// Foyer checks every site that's set up and turned on every 15 minutes
// (with the controller checks, controllers/watch.js), puts right what it
// can by itself, and emails ALERT_EMAIL (alerts.js) when it did, or when
// guests don't get the sign-in page and it can't. The site's page
// (Controller) shows the last check, with Check now and Fix it.
// PORTAL_CHECKS=off turns the checks every 15 minutes off (Check now
// still works); PORTAL_CHECK_MS sets how often.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { eq, sql } from "drizzle-orm";
import { db } from "./db/index.js";
import { controllers, sites } from "./db/schema.js";
import {
  ControllerError,
  omadaPortalFacts,
  setUpOmada,
  setUpUnifi,
  unifiPortalFacts,
} from "./controllers/index.js";
import { seal } from "./secrets.js";
import { setOrigin } from "./publicUrl.js";
import { announceChange } from "./live.js";
import { portalAlert } from "./alerts.js";

const PROBE_MS = 8000;

// Asks an address the way a guest's phone would, following where it's
// sent on (up to 5 times), except Foyer's own answer to a check, which
// is the end: { status, site, down, hops: [addresses sent on to], url }
// or { error, hops, url }
async function probe(start) {
  const hops = [];
  let url = start;
  for (let i = 0; i < 6; i++) {
    let res;
    try {
      res = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(PROBE_MS),
        headers: { "User-Agent": "Foyer portal check" },
      });
    } catch (err) {
      const why =
        err.name === "TimeoutError" ? "it didn't answer within 8 seconds" : (err.cause?.code ?? err.message);
      return { error: why, hops, url };
    }
    const site = res.headers.get("x-foyer-site");
    const next = res.headers.get("location");
    if (!site && res.status >= 300 && res.status < 400 && next && i < 5) {
      url = new URL(next, url).toString();
      hops.push(url);
      continue;
    }
    const body = res.status === 200 ? (await res.text()).slice(0, 5000) : "";
    return {
      status: res.status,
      site,
      // Where Foyer puts guests' sign-in pages (publicUrl.js)
      page: res.headers.get("x-foyer-page"),
      // The controller server's own "sign-in is temporarily unavailable"
      down: /sign-in is temporarily unavailable/i.test(body),
      hops,
      url,
    };
  }
  return { error: "it kept sending on to other addresses", hops, url };
}

// An address without Foyer's check on the end, for showing
const shown = (url) => url.replace(/[?&]foyer-check=1(&ssid=[^&]*)?/, "").replace(/\?$/, "");

// Where the phone was sent on to, in words (or "")
function via(hops) {
  return hops.length ? ` (it sends phones on to ${hops.map(shown).join(", then ")})` : "";
}

// The controller's own guest portal: UniFi's ports 8880/8843
const unifiOwn = (url) => /:(8880|8843)\//.test(url);

const quote = (name) => (name ? `"${name}"` : "the Wi-Fi network");

// A step of the check: ok true / false, or null (not checked, or just
// for your information). fix: setting the site up again puts it right.
const step = (ok, text, fix = false) => ({ ok, text, ...(fix ? { fix: true } : {}) });

async function siteName(id) {
  const [row] = await db.select({ name: sites.name }).from(sites).where(eq(sites.id, Number(id)));
  return row?.name ?? null;
}

// The answer from the portal address: is it Foyer, for this site?
async function probeStep(site, url, where) {
  const got = await probe(url);
  const how = via(got.hops);
  if (got.site === String(site.id))
    return {
      reached: true,
      page: got.page,
      at: new URL(got.url).host,
      step: step(true, `${where} passes guests on to Foyer, to this site's sign-in page${how}`),
    };
  if (got.site && got.site !== "none") {
    const other = await siteName(got.site);
    return {
      reached: false,
      step: step(false, `${where} passes guests on to Foyer, but to another site's page${other ? ` (${other})` : ""}`, true),
    };
  }
  if (got.site === "none")
    return { reached: false, step: step(false, `${where} passes guests on to Foyer, but Foyer has no site for it`, true) };
  if (got.down)
    return {
      reached: false,
      step: step(false, `${where} shows its "sign-in is temporarily unavailable" page: it can't reach Foyer`),
    };
  if (unifiOwn(got.url))
    return {
      reached: false,
      controller: true,
      step: step(
        false,
        `${where} sends phones to UniFi's own guest page (${shown(got.url)}), not to Foyer. Check the Apache setup on the controller server: /guest/s/ on port 80 must go to Foyer (foyer-proxy.conf), not be redirected.`,
      ),
    };
  if (got.error)
    return {
      reached: false,
      step: step(
        false,
        got.hops.length
          ? `${where} sends phones on to ${got.hops.map(shown).join(", then ")}, which couldn't be reached: ${got.error}`
          : `Couldn't reach ${where}: ${got.error}`,
      ),
    };
  return {
    reached: false,
    step: step(
      false,
      `${where} answered (HTTP ${got.status}${got.hops.length ? ` at ${shown(got.url)}` : ""}) but didn't pass guests on to Foyer${how}. Check the Apache setup on the controller server: /guest/s/ on port 80 must go to Foyer (foyer-proxy.conf).`,
    ),
  };
}

// Foyer's public address (PUBLIC_URL) and its IPv4 address: { host, ip },
// or null when PUBLIC_URL isn't set or can't be looked up
async function publicIp() {
  const origin = setOrigin();
  if (!origin) return null;
  const host = new URL(origin).hostname;
  try {
    const ip = isIP(host) === 4 ? host : (await lookup(host, { family: 4 })).address;
    return { host, ip };
  } catch {
    return null;
  }
}

// ---------- UniFi ----------

async function checkUnifi(site) {
  const s = site.settings;
  const u = s.unifi;
  const facts = await unifiPortalFacts(site.controllerId, s.siteKey, u.wlanId);
  const steps = [];
  const { portal, wlan } = facts;

  if (!wlan.found)
    steps.push(step(false, `The Wi-Fi network ${quote(u.wlanName)} isn't on the UniFi site any more. Choose the Wi-Fi again (Change site or Wi-Fi).`));
  else if (!wlan.enabled) steps.push(step(false, `The Wi-Fi network ${quote(wlan.name)} is turned off in UniFi`));
  else if (!wlan.isGuest)
    steps.push(step(false, `The guest portal is off for ${quote(wlan.name)}: guests go straight online, without a sign-in page`, true));
  else steps.push(step(true, `Wi-Fi ${quote(wlan.name)} is on, with the guest portal on`));

  let reached;
  let usesAddress = null;
  if (!portal.enabled) {
    reached = "none";
    steps.push(step(false, "UniFi's guest portal is off for this site: guests go straight online, without a sign-in page", true));
  } else if (portal.auth !== "custom") {
    reached = "controller";
    steps.push(step(false, "Guests get UniFi's own sign-in page, not Foyer's (the guest portal isn't on External portal server)", true));
  } else if (portal.address !== u.portalIp) {
    reached = "other";
    steps.push(step(false, `Guests are sent to another portal (${portal.address || "no address"}), not Foyer`, true));
  } else steps.push(step(true, `The guest portal sends guests to ${u.portalIp} (External portal server)`));
  if (wlan.found && !wlan.isGuest) reached = "none";

  if (portal.https)
    steps.push(step(false, 'Secure Portal or HTTPS Redirection is on: phones show the IP as "not secure"', true));

  // Foyer's public address (PUBLIC_URL, your own domain): guests are sent
  // on there, so the Wi-Fi must let phones reach it before they sign in
  const extra = await publicIp();
  if (extra && !facts.allowed.some((a) => a.split("/")[0] === extra.ip))
    steps.push(
      step(false, `Pre-authorization access doesn't let guests reach Foyer's address (${extra.host}, ${extra.ip}) before they sign in`, true),
    );

  if (!reached) {
    const ssid = wlan.found ? wlan.name : (u.wlanName ?? "");
    const url = `http://${u.portalIp}/guest/s/${encodeURIComponent(s.siteKey)}/?foyer-check=1&ssid=${encodeURIComponent(ssid)}`;
    const answer = await probeStep(site, url, `The controller server (${u.portalIp})`);
    steps.push(answer.step);
    reached = answer.reached ? "foyer" : answer.controller ? "controller" : "unknown";
    // On the guest address? The sign-in page is; and is Foyer reached on
    // it, or on another of its addresses (the controller server's Apache
    // sends guests to a fixed address)?
    const set = setOrigin();
    if (set && answer.reached) {
      const setHost = new URL(set).host;
      usesAddress = answer.page === set && !(extra && !facts.allowed.some((a) => a.split("/")[0] === extra.ip));
      if (answer.at !== setHost)
        steps.push(
          step(
            null,
            `The controller server sends guests to Foyer at ${answer.at}, which sends them on to ${setHost}. To send them straight to ${setHost}, change it in the controller server's Apache settings (Controllers → Guest address).`,
          ),
        );
    }
  }
  if (facts.otherGuestWlans.length)
    steps.push(step(null, `Also using this UniFi site's guest portal: ${facts.otherGuestWlans.map(quote).join(", ")}`));
  return { reached, steps, facts, usesAddress };
}

async function fixUnifi(site, facts) {
  const s = site.settings;
  const u = s.unifi;
  const extra = await publicIp();
  const allowHosts = [...new Set([...(u.allowHosts ?? [u.portalIp]), ...(extra ? [extra.ip] : [])])];
  await setUpUnifi(site.controllerId, s.siteKey, { wlanId: u.wlanId, portalIp: u.portalIp, allowHosts });
  // The Wi-Fi's name now (renamed in UniFi: guests are matched by it)
  const unifi = { ...u, allowHosts, wlanName: facts.wlan.name ?? u.wlanName };
  await db
    .update(sites)
    .set({ settings: sql`${sites.settings} || ${JSON.stringify({ unifi })}::jsonb` })
    .where(eq(sites.id, site.id));
}

// ---------- Omada ----------

// Where Omada should send guests for this site (its address name now)
// (on Foyer's public address, PUBLIC_URL, when it's set: your own domain)
const omadaUrlFor = (site) => `${setOrigin() ?? new URL(site.settings.omada.portalUrl).origin}/omada/${site.slug}`;

async function checkOmada(site) {
  const s = site.settings;
  const o = s.omada;
  const wanted = omadaUrlFor(site);
  const host = new URL(wanted).hostname;
  const facts = await omadaPortalFacts(site.controllerId, s.omadaSite, { ssidId: o.wlanId, host });
  const steps = [];
  const ours = facts.portals.filter((p) => p.ours);
  const others = facts.portals.filter((p) => !p.ours);

  if (!facts.ssid.found)
    steps.push(step(false, `The Wi-Fi network ${quote(o.wlanName)} isn't on the Omada site any more. Choose the Wi-Fi again (Change site or Wi-Fi).`));
  else steps.push(step(true, `Wi-Fi ${quote(facts.ssid.name)} is there`));

  let reached;
  for (const p of others)
    steps.push(step(false, `The Wi-Fi is also in the portal "${p.name}"${p.url ? ` (${p.url})` : ""}: guests can get it instead of Foyer`, true));
  const mine = ours.find((p) => p.enabled && p.url === wanted);
  // Sending guests to this site's page on another of Foyer's addresses
  // (the one used before the guest address was set)
  const elsewhere = !mine && ours.find((p) => p.enabled && p.url?.endsWith(`/omada/${site.slug}`));
  let probeUrl = wanted;
  if (elsewhere) {
    probeUrl = elsewhere.url;
    if (others.length) reached = "other";
    steps.push(step(false, `Foyer's portal "${elsewhere.name}" sends guests to ${elsewhere.url}, not the guest address ${wanted}`, true));
  } else if (!ours.length) {
    reached = others.length ? "other" : "none";
    steps.push(step(false, others.length ? "The Wi-Fi isn't in Foyer's portal" : "The Wi-Fi isn't in any portal: guests go straight online, without a sign-in page", true));
  } else if (!mine) {
    const p = ours[0];
    reached = others.length ? "other" : "none";
    steps.push(
      step(
        false,
        p.enabled ? `Foyer's portal sends guests to ${p.url ?? "nowhere"}, not ${wanted}` : `Foyer's portal "${p.name}" is turned off`,
        true,
      ),
    );
  } else {
    if (others.length) reached = "other";
    steps.push(step(true, `Foyer's portal "${mine.name}" is on and sends guests to ${wanted}`));
  }
  if (!facts.preAuth)
    steps.push(step(false, `Pre-Authentication Access doesn't let guests reach Foyer (${host}) before they sign in`, true));

  if (!reached) {
    const answer = await probeStep(site, `${probeUrl}?foyer-check=1`, `Foyer (${new URL(probeUrl).host})`);
    steps.push(answer.step);
    reached = answer.reached && facts.preAuth ? "foyer" : "unknown";
  }
  const usesAddress = setOrigin() ? Boolean(mine) && facts.preAuth : null;
  return { reached, steps, facts, usesAddress };
}

async function fixOmada(site) {
  const s = site.settings;
  const o = s.omada;
  const portalUrl = omadaUrlFor(site);
  const { operatorPassword } = await setUpOmada(site.controllerId, s.omadaSite, {
    ssidId: o.wlanId,
    portalName: `Foyer ${site.name}`.slice(0, 120),
    portalUrl,
    host: new URL(portalUrl).hostname,
    minutes: s.minutes,
    operatorName: o.operator,
  });
  const omada = { ...o, portalUrl, host: new URL(portalUrl).hostname };
  const omadaOperator = { name: o.operator, passwordSealed: seal(operatorPassword) };
  await db
    .update(sites)
    .set({ settings: sql`${sites.settings} || ${JSON.stringify({ omada, omadaOperator })}::jsonb` })
    .where(eq(sites.id, site.id));
}

// ---------- The check ----------

const SUMMARY = {
  foyer: "Guests get this site's Foyer sign-in page",
  controller: "Guests get the controller's own sign-in page, not Foyer's",
  other: "Guests get another portal, not Foyer",
  none: "Guests go straight online, without a sign-in page",
  unknown: "Guests may not get the sign-in page",
};

// The site's controller kind when it's set up from Foyer: "unifi",
// "omada" or null
async function setUpKind(site) {
  if (!site?.controllerId) return null;
  const [c] = await db.select({ kind: controllers.kind }).from(controllers).where(eq(controllers.id, site.controllerId));
  if (c?.kind === "unifi" && site.settings?.unifi?.wlanId && site.settings?.siteKey) return "unifi";
  if (c?.kind === "omada" && site.settings?.omada?.wlanId && site.settings?.omadaSite) return "omada";
  return null;
}

async function siteRow(id) {
  const [row] = await db.select().from(sites).where(eq(sites.id, Number(id)));
  return row ?? null;
}

async function runOnce(site, kind) {
  try {
    return kind === "unifi" ? await checkUnifi(site) : await checkOmada(site);
  } catch (err) {
    if (!(err instanceof ControllerError)) throw err;
    return {
      reached: "unknown",
      controllerDown: true,
      steps: [step(false, `Couldn't ask the controller: ${err.message}`)],
    };
  }
}

// Checks one site. fix: put right what setting it up again can.
// Returns the check (also saved on the site, as portalCheck), or null
// when the site isn't set up from Foyer.
//   { at, ok, reached, summary, steps: [{ ok, text, fix }], canFix,
//     fixed: what was put right, fixError, auto }
export async function checkSite(id, { fix = false, auto = false } = {}) {
  let site = await siteRow(id);
  const kind = await setUpKind(site);
  if (!kind) return null;
  const before = site.settings?.portalCheck ?? null;

  let result = await runOnce(site, kind);
  let fixed = null;
  let fixError = null;
  const fixable = result.steps.filter((st) => st.ok === false && st.fix);
  if (fix && fixable.length && !result.controllerDown) {
    try {
      if (kind === "unifi") await fixUnifi(site, result.facts);
      else await fixOmada(site);
      fixed = fixable.map((st) => st.text);
      site = await siteRow(id);
      result = await runOnce(site, kind);
    } catch (err) {
      if (!(err instanceof ControllerError)) throw err;
      fixError = err.message;
    }
  }

  const check = {
    at: Date.now(),
    ok: result.reached === "foyer" && !result.steps.some((st) => st.ok === false),
    // Guests use Foyer's guest address (Controllers → Guest address):
    // true / false, or null when none is set (or it couldn't be told)
    usesAddress: result.usesAddress ?? null,
    address: setOrigin(),
    reached: result.reached,
    summary: SUMMARY[result.reached],
    steps: result.steps,
    canFix: result.steps.some((st) => st.ok === false && st.fix),
    ...(result.controllerDown ? { controllerDown: true } : {}),
    ...(fixed ? { fixed, fixedAt: Date.now() } : {}),
    ...(fixError ? { fixError } : {}),
    ...(auto ? { auto: true } : {}),
  };
  await db
    .update(sites)
    .set({ settings: sql`${sites.settings} || ${JSON.stringify({ portalCheck: check })}::jsonb` })
    .where(eq(sites.id, site.id));

  // Open tabs show it when it changed
  if (!before || before.ok !== check.ok || before.reached !== check.reached || fixed) await announceChange();
  // An email when Foyer put things right by itself, or when guests
  // stopped getting the sign-in page (not again every 15 minutes, and not
  // when the controller is offline: that has its own email)
  if (auto && !check.controllerDown && (fixed || (before?.ok !== false && !check.ok)))
    portalAlert(site, check).catch(() => {});
  return check;
}

// ---------- Every 15 minutes ----------

const EVERY = Number(process.env.PORTAL_CHECK_MS) || 15 * 60 * 1000;

async function checkAll() {
  const rows = await db
    .select({ id: sites.id, active: sites.active, settings: sites.settings, controllerId: sites.controllerId })
    .from(sites);
  const online = new Map(
    (await db.select({ id: controllers.id, lastTest: controllers.lastTest }).from(controllers)).map((c) => [c.id, c.lastTest?.ok !== false]),
  );
  for (const row of rows) {
    if (!row.active || !online.get(row.controllerId)) continue;
    if (!row.settings?.unifi?.setupAt && !row.settings?.omada?.setupAt) continue;
    // Checked lately (Check now, or another copy of Foyer)
    const last = row.settings?.portalCheck?.at;
    if (last && Date.now() - last < EVERY * 0.9) continue;
    try {
      await checkSite(row.id, { fix: true, auto: true });
    } catch (err) {
      console.error(`Portal check for site ${row.id}: ${err.message}`);
    }
  }
}

let started = false;
export function startPortalChecks() {
  if (started || /^(off|no|false|0)$/i.test(process.env.PORTAL_CHECKS ?? "")) return;
  started = true;
  const loop = async () => {
    await checkAll().catch(() => {});
    setTimeout(loop, EVERY).unref();
  };
  // A minute after starting: the controllers are checked first
  setTimeout(loop, Math.min(60 * 1000, EVERY)).unref();
}
