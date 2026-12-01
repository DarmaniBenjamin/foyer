// Guests and sign-ins arrive packed from GET /api/data: one list per
// column ({ id: [1, 2], at: [..., ...] }) instead of one object each,
// which is much smaller with hundreds of thousands of sign-ins. This makes
// the usual objects again ([{ id: 1, at: ... }, ...]).
// The columns in cols._steps were sent as the change from the one before
// (server/routes/data.js): added back up here. Times (…At, at) come in
// seconds and are made milliseconds.
const TIME = /(^at|At)$/;
export function unpack(cols) {
  if (!cols) return [];
  const steps = new Set(cols._steps ?? []);
  const names = Object.keys(cols).filter((n) => n !== "_steps");
  for (const name of names) {
    const col = cols[name];
    if (steps.has(name)) for (let i = 1; i < col.length; i++) col[i] += col[i - 1];
    if (TIME.test(name)) for (let i = 0; i < col.length; i++) if (col[i] != null) col[i] *= 1000;
  }
  const n = names.length ? cols[names[0]].length : 0;
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const row = {};
    for (const name of names) row[name] = cols[name][i];
    out[i] = row;
  }
  return out;
}

// Rows (by id) with newer ones put in place of older ones, and new ones
// added, keeping the order of key (at for sign-ins, id for guests)
export function mergeById(old, fresh, key = "id") {
  if (!fresh.length) return old;
  const index = new Map(old.map((r, i) => [r.id, i]));
  const out = old.slice();
  const added = [];
  for (const r of fresh) {
    const at = index.get(r.id);
    if (at === undefined) added.push(r);
    else out[at] = r;
  }
  if (!added.length) return out;
  const order = (a, b) => a[key] - b[key] || a.id - b.id;
  added.sort(order);
  // Usually all newer than the rest: just added at the end
  const last = out[out.length - 1];
  if (!last || order(last, added[0]) <= 0) return out.concat(added);
  return out.concat(added).sort(order);
}
