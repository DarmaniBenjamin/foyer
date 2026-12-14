// Foyer's address for guests: your own domain or subdomain added to the
// site on SiteGround (e.g. https://wifi.yourdomain.com), set on the
// Controllers page (Guest address). Guests' sign-in pages are on it, Omada
// is told to send guests to it, and the guest Wi-Fi lets phones reach it
// before they sign in. Not set: PUBLIC_URL if that's set, otherwise the
// address the admin is using.
//
// Foyer also notes every address it's reached on (your domains and
// subdomains pointed at it, and SiteGround's own), so the Controllers page
// can offer them: app_settings "seenHosts".
//
// Kept in the database (app_settings "publicUrl"), and in memory here:
// read when Foyer starts and every 30 seconds (other copies of Foyer
// pick up a change within that), and at once in the copy that saved it.
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "./db/index.js";
import { appSettings } from "./db/schema.js";

const KEY = "publicUrl";
let saved = null; // "https://wifi.yourdomain.com" or null
let only = false; // only that address may be used (onlyGuestAddress)

// "https://wifi.yourdomain.com" from what someone typed ("wifi.yourdomain.com/",
// "https://WiFi.YourDomain.com/p"), or null if it isn't an address
export function cleanOrigin(value) {
  let text = String(value ?? "").trim();
  if (!text) return null;
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
  try {
    const url = new URL(text);
    if (!/^[a-z0-9.-]+$/i.test(url.hostname) || !url.hostname.includes(".")) return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

const fromEnv = () => cleanOrigin(process.env.PUBLIC_URL);

// The address set for guests (the Controllers page, or PUBLIC_URL), or null
export function setOrigin() {
  return saved ?? fromEnv();
}

// Where it was set: "foyer" (the Controllers page), "env" (PUBLIC_URL) or null
export function setWhere() {
  return saved ? "foyer" : fromEnv() ? "env" : null;
}

// Foyer's address for guests, or the address this request was made to
export function publicOrigin(req) {
  const set = setOrigin();
  if (set) return set;
  const host = req?.get?.("host") ?? "";
  return /^[\w.-]+(:\d+)?$/.test(host) ? `${req.protocol}://${host}` : "";
}

// Its name without https:// ("wifi.yourdomain.com"), or null
export function publicHost(req) {
  const origin = publicOrigin(req);
  return origin ? new URL(origin).hostname : null;
}

export async function loadPublicUrl() {
  try {
    const [row] = await db.select().from(appSettings).where(eq(appSettings.key, KEY));
    saved = cleanOrigin(row?.value?.url);
    only = Boolean(saved && row?.value?.only);
  } catch {
    // The table isn't there yet (before the database update): keep it
  }
  return saved;
}

// url null: back to PUBLIC_URL, or the address the admin is using.
// onlyThis: only that address may be used (a new address starts without)
export async function savePublicUrl(url, onlyThis = false) {
  const value = { url: url ?? null, only: Boolean(url && onlyThis), at: Date.now() };
  await db
    .insert(appSettings)
    .values({ key: KEY, value })
    .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
  saved = url ?? null;
  only = value.only;
}

// Only the guest address may be used: true / false
export const onlyAddress = () => only && Boolean(saved);

// ---------- Only the guest address ----------
// Turned on (Controllers → Guest address → Only allow): Foyer opened on
// any of its other names (SiteGround's own, another domain) sends you to
// the same page on the guest address instead. API calls get 421 with
// movedTo, and the page goes there (src/api.js). Left alone: Foyer's own
// checks of an address (?foyer-check=1), the keep-awake check, and
// addresses that aren't names (an IP, localhost: the host's own checks).
// FOYER_ALLOW_ALL_ADDRESSES=1 on the host turns it off, should the guest
// address ever stop working (its domain or SSL lapses).
const escape = () => /^(1|yes|true|on)$/i.test(process.env.FOYER_ALLOW_ALL_ADDRESSES ?? "");

export function onlyGuestAddress(req, res, next) {
  if (!only || !saved || escape()) return next();
  const want = new URL(saved).hostname;
  const host = String(req.hostname ?? "").toLowerCase();
  if (host === want || !offerable(host)) return next();
  if (req.query?.["foyer-check"] || req.path === "/api/awake-check") return next();
  if (req.path.startsWith("/api/"))
    return res.status(421).json({ error: `Foyer is now at ${want}.`, movedTo: saved });
  // 302/307, not "moved for good": browsers would remember it even after
  // this is turned off
  res.redirect(req.method === "GET" || req.method === "HEAD" ? 302 : 307, `${saved}${req.originalUrl}`);
}

// ---------- The addresses Foyer is reached on ----------

const SEEN = "seenHosts";
const seen = new Map(); // host → when last seen (ms)
let seenSaved = 0; // when the list was last written
let seenDirty = false;

// A name worth offering: has a dot, isn't an IP address or local
const offerable = (host) =>
  /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host) && !/^\d+(\.\d+){3}$/.test(host) && !/\.(local|lan|internal)$/i.test(host);

async function loadSeen() {
  try {
    const [row] = await db.select().from(appSettings).where(eq(appSettings.key, SEEN));
    for (const [host, at] of Object.entries(row?.value ?? {})) if (!seen.has(host)) seen.set(host, Number(at) || 0);
  } catch {
    // The table isn't there yet
  }
}

async function saveSeen() {
  if (!seenDirty) return;
  seenDirty = false;
  seenSaved = Date.now();
  // Only the 20 seen most lately
  const value = Object.fromEntries([...seen].sort((a, b) => b[1] - a[1]).slice(0, 20));
  try {
    await db
      .insert(appSettings)
      .values({ key: SEEN, value })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt: new Date() } });
  } catch {
    seenDirty = true;
  }
}

// Express: notes the address each request came to (cheap: in memory,
// written at most every 10 minutes, or at once for a new address)
export function noteHost(req, res, next) {
  const host = String(req.hostname ?? "").toLowerCase();
  if (offerable(host)) {
    const known = seen.has(host);
    const last = seen.get(host) ?? 0;
    if (!known || Date.now() - last > 60 * 60 * 1000) {
      seen.set(host, Date.now());
      seenDirty = true;
      if (!known || Date.now() - seenSaved > 10 * 60 * 1000) saveSeen();
    }
  }
  next();
}

// The addresses Foyer has been reached on, most lately seen first
export async function seenHosts() {
  await loadSeen();
  return [...seen].sort((a, b) => b[1] - a[1]).map(([host]) => host);
}

let started = false;
export function startPublicUrl() {
  if (started) return;
  started = true;
  loadPublicUrl();
  loadSeen();
  setInterval(loadPublicUrl, 30 * 1000).unref();
  setInterval(saveSeen, 10 * 60 * 1000).unref();
}

// Who this Foyer is (from its secret key, not the key itself): sent with
// Foyer's answer to a check, so checking an address can tell this Foyer
// from another one
export function foyerId() {
  const secret = process.env.SECRET_KEY ?? "";
  return crypto.createHash("sha256").update(`foyer-id:${secret}`).digest("hex").slice(0, 16);
}
