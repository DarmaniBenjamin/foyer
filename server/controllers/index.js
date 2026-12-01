// The one place the rest of the server talks to controllers through:
// it reads the controller from the database (unlocking its password)
// and hands over to unifi.js or omada.js.
import { share } from "../config.js";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { controllers } from "../db/schema.js";
import { unseal } from "../secrets.js";
import { ControllerError } from "./http.js";
import * as unifi from "./unifi.js";
import * as omada from "./omada.js";

export { ControllerError };

// The controller with its password (and Open API secret) unlocked
const withPassword = (row) => ({
  ...row,
  password: unseal(row.passwordSealed),
  openApi: row.openApi?.clientId
    ? { clientId: row.openApi.clientId, secret: unseal(row.openApi.secretSealed) }
    : null,
});

// Test connection. The result is saved on the controller (lastTest), so
// the Controllers page shows whether each one works. For Omada it also
// keeps the version and controller ID, needed to let guests on.
// lastTest = { ok, message, warning, version, omadaId, sites,
//   at: when it was checked, since: since when it's been online (or
//   offline), auto: checked by Foyer itself (watch.js) }
export async function testController(row, { auto = false } = {}) {
  return saveTest(row, await runTest(row), { auto });
}

// The check itself, not saved
export async function runTest(row) {
  let result;
  try {
    const controller = withPassword(row);
    const found =
      row.kind === "omada" ? await omada.test(controller) : await unifi.test(controller);
    result = {
      ok: true,
      message: found.message,
      warning: found.warning ?? null,
      version: found.version ?? null,
      omadaId: found.omadaId ?? null,
      sites: found.sites ?? null,
    };
  } catch (err) {
    result = { ok: false, message: err.message };
    // Keep what an earlier test found (the Omada ID still works)
    if (row.lastTest?.omadaId) {
      result.omadaId = row.lastTest.omadaId;
      result.version = row.lastTest.version;
    }
  }
  return result;
}

// Saves a check's result on the controller
export async function saveTest(row, result, { auto = false } = {}) {
  const before = row.lastTest;
  const now = Date.now();
  result.at = now;
  result.auto = auto;
  // Still the same (online, or offline): since when it's been that way
  result.since = before && before.ok === result.ok ? (before.since ?? before.at ?? now) : now;
  const [saved] = await db
    .update(controllers)
    .set({ lastTest: result })
    .where(eq(controllers.id, row.id))
    .returning();
  return saved;
}

// Lets one guest's device on, through the site's controller.
// siteRow: the sites row. ctx: what the controller put in the guest's
// address (see context.js). access: { minutes, downKbps, upKbps, dataMb }
// A crowd signing in: each controller is asked to let at most 16 phones
// on at the same moment; the rest wait their turn (a few seconds at
// most), so the controller isn't flooded and nobody is turned away.
// (shared out between the copies of Foyer: config.js)
const atOnce = () => share(16, 4);
const WAIT_MAX = 25 * 1000;
const lines = new Map(); // controller id → { busy, waiting: [] }
async function inTurn(id, work) {
  const line = lines.get(id) ?? { busy: 0, waiting: [] };
  lines.set(id, line);
  if (line.busy >= atOnce())
    await new Promise((resolve, reject) => {
      const entry = { resolve };
      entry.timer = setTimeout(() => {
        line.waiting.splice(line.waiting.indexOf(entry), 1);
        reject(new ControllerError("The controller is very busy right now. Try again in a moment."));
      }, WAIT_MAX);
      line.waiting.push(entry);
    });
  line.busy += 1;
  try {
    return await work();
  } finally {
    line.busy -= 1;
    const next = line.waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
    }
  }
}

// The controller with its password, kept for 10 seconds (every guest
// signing in needs it)
const kept = new Map(); // controller id → { at, controller }
async function controllerFor(id) {
  const hit = kept.get(id);
  if (hit && Date.now() - hit.at < 10 * 1000) return hit.controller;
  const [row] = await db.select().from(controllers).where(eq(controllers.id, id));
  if (!row) throw new ControllerError("This site's controller was removed.");
  const controller = withPassword(row);
  kept.set(id, { at: Date.now(), controller });
  return controller;
}

export async function authorizeGuest(siteRow, ctx, access) {
  if (!siteRow.controllerId)
    throw new ControllerError("This site isn't linked to a controller.");
  const controller = await controllerFor(siteRow.controllerId);
  return inTurn(controller.id, () => letOn(controller, siteRow, ctx, access));
}

async function letOn(controller, siteRow, ctx, access) {
  if (controller.kind !== ctx.kind)
    throw new ControllerError(
      `This site uses a ${controller.kind === "omada" ? "Omada" : "UniFi"} controller, but the guest came from ${ctx.kind === "omada" ? "Omada" : "UniFi"}.`,
    );
  if (controller.kind === "omada") {
    // A site set up from Foyer has its own Hotspot Operator
    const op = siteRow.settings?.omadaOperator;
    const as = op
      ? { ...controller, id: `${controller.id}:${op.name}`, username: op.name, password: unseal(op.passwordSealed) }
      : controller;
    return omada.authorize(as, ctx.raw, access);
  }
  return unifi.authorize(
    controller,
    siteRow.settings?.siteKey || ctx.siteKey || "default",
    { mac: ctx.mac, apMac: ctx.apMac },
    access,
  );
}

// ---------- Site settings → Controller ----------

async function controllerRow(id) {
  const [row] = await db.select().from(controllers).where(eq(controllers.id, Number(id)));
  if (!row) throw new ControllerError("That controller was removed.");
  return withPassword(row);
}

// The sites on a controller: [{ key, name }] (Omada: with the Open API)
export async function controllerSites(id) {
  const controller = await controllerRow(id);
  if (controller.kind === "omada") return omada.listSitesApi(controller);
  return unifi.listSites(controller);
}

export async function controllerWlans(id, siteKey) {
  const controller = await controllerRow(id);
  if (controller.kind === "omada") return omada.listWlansApi(controller, siteKey);
  return unifi.listWlans(controller, siteKey);
}

// What a site's guest portal does now (unifi.js portalState, omada.js
// portalStateApi)
export async function controllerPortal(id, siteKey) {
  const controller = await controllerRow(id);
  if (controller.kind === "omada") return omada.portalStateApi(controller, siteKey);
  return unifi.portalState(controller, siteKey);
}

// Sets an Omada site up for Foyer (see omada.js setUpPortalApi)
export async function setUpOmada(id, siteId, options) {
  const controller = await controllerRow(id);
  if (controller.kind !== "omada") throw new ControllerError("Only for Omada.");
  return omada.setUpPortalApi(controller, siteId, options);
}

export async function undoOmada(id, before, operatorName) {
  const controller = await controllerRow(id);
  if (controller.kind !== "omada") throw new ControllerError("Only for Omada.");
  return omada.restorePortalApi(controller, before, operatorName);
}

// Points a UniFi site's guest portal at Foyer (see unifi.js setUpPortal).
// Returns { done, before }.
export async function setUpUnifi(id, siteKey, options) {
  const controller = await controllerRow(id);
  if (controller.kind !== "unifi") throw new ControllerError("Only for UniFi.");
  return unifi.setUpPortal(controller, siteKey, options);
}

// Undo: puts back what was there before (see unifi.js restorePortal)
export async function undoUnifi(id, siteKey, before) {
  const controller = await controllerRow(id);
  if (controller.kind !== "unifi") throw new ControllerError("Only for UniFi.");
  return unifi.restorePortal(controller, siteKey, before);
}

// Where guests on a site's Wi-Fi are sent now (unifi.js portalFacts,
// omada.js portalFactsApi), for the check of what guests get
export async function unifiPortalFacts(id, siteKey, wlanId) {
  const controller = await controllerRow(id);
  if (controller.kind !== "unifi") throw new ControllerError("Only for UniFi.");
  return unifi.portalFacts(controller, siteKey, wlanId);
}

export async function omadaPortalFacts(id, siteId, options) {
  const controller = await controllerRow(id);
  if (controller.kind !== "omada") throw new ControllerError("Only for Omada.");
  return omada.portalFactsApi(controller, siteId, options);
}
