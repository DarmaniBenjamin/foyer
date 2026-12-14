// /api/settings: settings for Foyer as a whole (admins with access to
// Controllers). Now: Foyer's address for guests (publicUrl.js).
//   GET  /guest-address          { url, where, current, foyer }
//   PUT  /guest-address { url }  check the address reaches this Foyer, then
//                                use it (url null: stop using one)
//   POST /guest-address/apply    set every site up again so it uses the
//                                address, and check each: { sites: [...] }
import { Router } from "express";
import { asc } from "drizzle-orm";
import { db } from "../db/index.js";
import { controllers, sites } from "../db/schema.js";
import { requireAccess } from "../auth.js";
import { Problem } from "../shapes.js";
import { checkSite } from "../portalCheck.js";
import { announceChange } from "../live.js";
import { cleanOrigin, foyerId, publicOrigin, savePublicUrl, setOrigin, setWhere } from "../publicUrl.js";

export const settingsRouter = Router();
settingsRouter.use(requireAccess("controllers"));

function state(req) {
  return {
    // The address set for guests (null: none)
    url: setOrigin(),
    // "foyer" (set here), "env" (PUBLIC_URL on the host) or null
    where: setWhere(),
    // The address the admin is using now
    current: `${req.protocol}://${req.get("host")}`,
    // What guests are sent to now
    guests: publicOrigin(req),
  };
}

settingsRouter.get("/guest-address", (req, res) => res.json(state(req)));

// Does this address reach this Foyer? Asks it the way a phone would.
// Returns nothing when it does; otherwise throws a Problem saying why.
async function reachesThisFoyer(origin) {
  const host = new URL(origin).hostname;
  let res;
  try {
    res = await fetch(`${origin}/guest/s/foyer-address-check/?foyer-check=1`, {
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
      headers: { "User-Agent": "Foyer address check" },
    });
  } catch (err) {
    const code = err.cause?.code ?? "";
    if (/ENOTFOUND|EAI_AGAIN/.test(code))
      throw new Problem(`${host} doesn't exist yet (no DNS record). Check the domain or subdomain on SiteGround, and give it a few minutes if you just added it.`);
    if (/CERT|SSL|TLS|ERR_TLS/i.test(code + err.cause?.message))
      throw new Problem(`${host} has no working https certificate yet. Turn on SSL for it on SiteGround (Security → SSL Manager → Let's Encrypt).`);
    if (err.name === "TimeoutError") throw new Problem(`${host} didn't answer within 10 seconds.`);
    throw new Problem(`Couldn't reach ${host}: ${code || err.message}`);
  }
  if (res.headers.get("x-foyer-id") === foyerId()) return;
  if (res.headers.get("x-foyer-id"))
    throw new Problem(`${host} answers, but it's another copy of Foyer, not this one.`);
  const to = res.headers.get("location");
  throw new Problem(
    `${host} answers (HTTP ${res.status}${to ? `, sending on to ${to}` : ""}), but not as Foyer. On SiteGround, point it at this Foyer: add it to this site (Domain → Parked Domains or Subdomains) so it runs the same Node.js app.`,
  );
}

settingsRouter.put("/guest-address", async (req, res) => {
  const raw = req.body?.url;
  if (raw === null || raw === "") {
    await savePublicUrl(null);
    await announceChange();
    return res.json(state(req));
  }
  const origin = cleanOrigin(raw);
  if (!origin) throw new Problem("That doesn't look like an address. Type it like wifi.yourdomain.com.");
  if (!origin.startsWith("https://")) throw new Problem("Use an https:// address: phones warn about the others.");
  await reachesThisFoyer(origin);
  await savePublicUrl(origin);
  await announceChange();
  res.json(state(req));
});

// Every site that's set up on its controller from Foyer is set up again
// (the same way) where it doesn't use the address yet, then checked.
// One at a time, so a controller isn't asked about many sites at once.
settingsRouter.post("/guest-address/apply", async (req, res) => {
  const rows = await db
    .select({ id: sites.id, name: sites.name, settings: sites.settings, controllerId: sites.controllerId })
    .from(sites)
    .orderBy(asc(sites.name));
  const kinds = new Map((await db.select({ id: controllers.id, kind: controllers.kind }).from(controllers)).map((c) => [c.id, c.kind]));
  const out = [];
  for (const row of rows) {
    const kind = kinds.get(row.controllerId);
    const setUp = (kind === "unifi" && row.settings?.unifi?.setupAt) || (kind === "omada" && row.settings?.omada?.setupAt);
    if (!setUp) {
      out.push({ id: row.id, name: row.name, kind: kind ?? null, setUp: false });
      continue;
    }
    try {
      const check = await checkSite(row.id, { fix: true });
      out.push({ id: row.id, name: row.name, kind, setUp: true, check });
    } catch (err) {
      out.push({ id: row.id, name: row.name, kind, setUp: true, error: err.message });
    }
  }
  res.json({ ...state(req), sites: out });
});
