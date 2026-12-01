// GET /api/data: everything the admin pages show, loaded once after
// signing in. A client login only gets their own sites and what their
// access allows (see src/admins.js); the server decides, not the page.
//
// Sign-ins (connections) older than 13 months aren't sent, so the page
// stays quick as the years go by. They stay in the database.
//
// A busy year is hundreds of thousands of sign-ins, so guests and
// sign-ins are sent packed: one list per column ({ id: [...], at: [...] })
// instead of one { id, at, ... } per sign-in, read straight from the
// database without making an object for each. That's a third of the size
// and much quicker to make and to read (the page unpacks them: src/packed.js).
//
// Sign-ins are sent from ?from=<ms> on (the page asks from the start of
// last month, or earlier if the date range picked needs it), not the
// whole 13 months: older ones come when a date range needs them, from
// GET /api/data/history?from=&to=.
//
// GET /api/data/new: only what guests changed since the last load (new
// sign-ins, guests seen again, vouchers used, ads seen). Open tabs load
// that when guests sign in, instead of everything again.
import { Router } from "express";
import { asc, desc, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import { ads, controllers, sites, users, vouchers, whitelist } from "../db/schema.js";
import { ownSiteIds, publicUser, requireUser } from "../auth.js";
import { canAccess } from "../../src/admins.js";
import { adOut, controllerOut, siteOut, voucherOut, whitelistOut } from "../shapes.js";

export const dataRouter = Router();

const MONTHS_KEPT = 13;

// Rows from the database as lists, one per column: { name: [...] }.
// Times come as seconds. The columns in steps (ids and times, which
// mostly go up) are sent as the change from the one before (1795179753,
// +4, +12, ...), which is far shorter; the page adds them back up
// (src/packed.js), and makes the times milliseconds again.
async function packed(text, values, names, steps = []) {
  const result = await db.$client.query({ text, values, rowMode: "array" });
  const out = Object.fromEntries(names.map((n) => [n, new Array(result.rows.length)]));
  const cols = names.map((n) => out[n]);
  result.rows.forEach((row, i) => {
    for (let c = 0; c < cols.length; c++) cols[c][i] = row[c];
  });
  for (const name of steps) {
    const col = out[name];
    for (let i = col.length - 1; i > 0; i--) col[i] -= col[i - 1];
  }
  out._steps = steps;
  return out;
}

// What a person may see: siteIds null = every site; [] = none
function scope(user) {
  const own = ownSiteIds(user);
  return { siteIds: own ? [...own] : null, details: canAccess(user, "guests", "read") };
}

// Sign-ins: id, siteId, guestId, mac, method, minutes, ok, at.
// MACs only for those who may see guest data, and only for sign-ins
// without a guest (the guest has it).
const CONNECTION_COLS = ["id", "siteId", "guestId", "mac", "method", "minutes", "ok", "at"];
function connectionsSince({ siteIds, details }, { since, before = null, afterId = 0 }) {
  if (siteIds && !siteIds.length) return null;
  const values = [since, afterId, before ?? new Date(8640000000000000)];
  if (siteIds) values.push(siteIds);
  return packed(
    `select id, site_id, guest_id, ${details ? "case when guest_id is null then mac else '' end" : "''"}, method, minutes, ok,
            floor(extract(epoch from at))::float8
       from connections
      where at >= $1 and id > $2 and at < $3 ${siteIds ? "and site_id = any($4)" : ""}
      order by at, id`,
    values,
    CONNECTION_COLS,
    ["id", "at"],
  );
}

// Guests: id, siteId, mac, answers, visits, firstSeenAt, lastSeenAt.
// Names, answers and MACs only for those who may see guest data (the
// reports still count new and returning guests).
const GUEST_COLS = ["id", "siteId", "mac", "answers", "visits", "firstSeenAt", "lastSeenAt"];
function guestsSeen({ siteIds, details }, { seenSince = null } = {}) {
  if (siteIds && !siteIds.length) return null;
  const where = [];
  const values = [];
  if (seenSince) {
    values.push(seenSince);
    where.push(`(last_seen_at >= $${values.length} or first_seen_at >= $${values.length})`);
  }
  if (siteIds) {
    values.push(siteIds);
    where.push(`site_id = any($${values.length})`);
  }
  return packed(
    `select id, site_id, ${details ? "mac, answers" : "'', '{}'::jsonb"}, visits,
            floor(extract(epoch from first_seen_at))::float8,
            floor(extract(epoch from last_seen_at))::float8
       from guests ${where.length ? `where ${where.join(" and ")}` : ""}
      order by id`,
    values,
    GUEST_COLS,
    ["id", "firstSeenAt", "lastSeenAt"],
  );
}

const forSites = (siteIds, table, query) =>
  siteIds ? (siteIds.length ? query.where(inArray(table.siteId, siteIds)) : null) : query;
const rows = async (q) => (q ? await q : []);

// Vouchers and ads: guests change them too (used, seen)
async function guestTouched(user, siteIds) {
  const can = (area) => canAccess(user, area, "read");
  return {
    vouchers: can("vouchers")
      ? (await rows(forSites(siteIds, vouchers, db.select().from(vouchers).orderBy(desc(vouchers.createdAt), asc(vouchers.id))))).map(voucherOut)
      : [],
    ads: can("ads")
      ? (await rows(forSites(siteIds, ads, db.select().from(ads).orderBy(desc(ads.createdAt))))).map(adOut)
      : [],
  };
}

// The oldest sign-ins sent: 13 months ago
function oldest() {
  const d = new Date();
  d.setMonth(d.getMonth() - MONTHS_KEPT);
  return d;
}
// ?from= (ms) as a date, never before the oldest
function fromQuery(value, fallback) {
  const ms = Number(value);
  const d = Number.isFinite(ms) && ms > 0 ? new Date(ms) : fallback;
  return d < oldest() ? oldest() : d;
}

const empty = (cols) => ({ ...Object.fromEntries(cols.map((c) => [c, []])), _steps: [] });

dataRouter.get("/", requireUser, async (req, res) => {
  const user = req.user;
  const can = (area) => canAccess(user, area, "read");
  const who = scope(user);
  const { siteIds } = who;
  // When this was read: the next GET /new asks for what changed after it
  const stamp = Date.now();

  // Sign-ins from ?from= on (or the start of last month)
  const lastMonth = new Date();
  lastMonth.setDate(1);
  lastMonth.setMonth(lastMonth.getMonth() - 1);
  lastMonth.setHours(0, 0, 0, 0);
  const since = fromQuery(req.query.from, lastMonth);

  const [siteRows, connectionCols, guestCols, touched] = await Promise.all([
    siteIds
      ? siteIds.length
        ? db.select().from(sites).where(inArray(sites.id, siteIds)).orderBy(asc(sites.name))
        : []
      : db.select().from(sites).orderBy(asc(sites.name)),
    connectionsSince(who, { since }),
    guestsSeen(who),
    guestTouched(user, siteIds),
  ]);

  res.json({
    stamp,
    // Sign-ins from this time on are in it: older ones from /history
    connectionsFrom: since.getTime(),
    user: publicUser(user),
    users: user.role === "client" ? [] : (await db.select().from(users).orderBy(asc(users.name))).map(publicUser),
    controllers:
      user.role === "client"
        ? []
        : (await db.select().from(controllers).orderBy(asc(controllers.name))).map(controllerOut),
    sites: siteRows.map(siteOut),
    ...touched,
    whitelist: can("whitelist")
      ? (await rows(forSites(siteIds, whitelist, db.select().from(whitelist).orderBy(desc(whitelist.createdAt))))).map(whitelistOut)
      : [],
    guestsPacked: guestCols ?? empty(GUEST_COLS),
    connectionsPacked: connectionCols ?? empty(CONNECTION_COLS),
  });
});

// What guests changed since the last load:
//   ?after=<the last sign-in's id the page has>&since=<stamp of that load>
dataRouter.get("/new", requireUser, async (req, res) => {
  const user = req.user;
  const who = scope(user);
  const stamp = Date.now();
  const afterId = Math.max(0, Number.parseInt(req.query.after, 10) || 0);
  const sinceMs = Number(req.query.since);
  // A minute of slack: a guest saved just as the last load was read
  const seenSince = new Date((Number.isFinite(sinceMs) && sinceMs > 0 ? sinceMs : stamp) - 60 * 1000);
  const longAgo = new Date(0);
  const [connectionCols, guestCols, touched] = await Promise.all([
    connectionsSince(who, { since: longAgo, afterId }),
    guestsSeen(who, { seenSince }),
    guestTouched(user, who.siteIds),
  ]);
  res.json({
    stamp,
    ...touched,
    guestsPacked: guestCols ?? empty(GUEST_COLS),
    connectionsPacked: connectionCols ?? empty(CONNECTION_COLS),
  });
});

// Older sign-ins, for a date range further back than what the page has:
//   ?from=<ms>&to=<ms> (to: the oldest the page has)
dataRouter.get("/history", requireUser, async (req, res) => {
  const who = scope(req.user);
  const to = new Date(Number(req.query.to) || Date.now());
  const from = fromQuery(req.query.from, to);
  const cols = from < to ? await connectionsSince(who, { since: from, before: to }) : null;
  res.json({ from: from.getTime(), connectionsPacked: cols ?? empty(CONNECTION_COLS) });
});
