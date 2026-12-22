import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fitPlane, solveFoundation, addPick, dropPick, truncatePicks, clearPicks
} from '../foundation-solver.mjs';

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}
function gauss(r) {
  let u = 0, v = 0;
  while (!u) u = r();
  while (!v) v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
function mul(A, B) {
  return A.map((row, i) => B[0].map((_, j) => row[0] * B[0][j] + row[1] * B[1][j] + row[2] * B[2][j]));
}
function transpose(A) { return A[0].map((_, i) => A.map(r => r[i])); }
function apply(A, v) { return A.map(row => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]); }
function add(a, b) { return a.map((v, i) => v + b[i]); }
function sub(a, b) { return a.map((v, i) => v - b[i]); }
function Rz(a) { const c = Math.cos(a), s = Math.sin(a); return [[c, -s, 0], [s, c, 0], [0, 0, 1]]; }
function Ry(a) { const c = Math.cos(a), s = Math.sin(a); return [[c, 0, s], [0, 1, 0], [-s, 0, c]]; }
function Rx(a) { const c = Math.cos(a), s = Math.sin(a); return [[1, 0, 0], [0, c, -s], [0, s, c]]; }
function det3(R) {
  return R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1])
    - R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0])
    + R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);
}
function maxAbsDiff(a, b) { return Math.max(...a.flatMap((v, i) => Array.isArray(v) ? v.map((x, j) => Math.abs(x - b[i][j])) : [Math.abs(v - b[i])])); }
function planeFixture(Rtrue, t, scale = 1) {
  const inv = transpose(Rtrue);
  const toScan = v => apply(inv, sub(v, t)).map(x => x * scale);
  const nScan = n => apply(inv, n).map(x => x * 1);
  const mxp = [5, 0, 1], mxn = [1, 0, 0], myp = [0, 3, 1], myn = [0, 1, 0], mz = [2, 7, 1.5];
  return [{
    x: { model: { p: mxp, n: mxn }, scan: { p: toScan(mxp), n: nScan(mxn) } },
    y: { model: { p: myp, n: myn }, scan: { p: toScan(myp), n: nScan(myn) } },
    z: { model: mz, scan: toScan(mz) }
  }, inv];
}

test('fitPlane fits a noisy concrete wall and is deterministic', () => {
  const r = rng(42), pts = [];
  for (let i = 0; i < 900; i++) pts.push([(r() - 0.5) * 0.25, (r() - 0.5) * 0.25, 0.5 + gauss(r) * 0.0015]);
  const opts = { click: [0, 0, 0.5], seed: 7 };
  const a = fitPlane(pts, opts), b = fitPlane(pts, opts);
  assert.equal(a.ok, true);
  assert.ok(Math.abs(a.n[2]) > 0.999);
  assert.ok(Math.abs(a.p[2] - 0.5) < 0.002);
  assert.ok(a.rms < 0.005);
  assert.deepEqual(a.n, b.n);
  assert.equal(a.count, b.count);
});

test('fitPlane rejects insufficient, degenerate, ambiguous and very noisy picks', () => {
  const sparse = [[0, 0, 0.5], [0.01, 0, 0.5], [0, 0.01, 0.5], [0.01, 0.01, 0.5]];
  const sp = fitPlane(sparse, { click: [0, 0, 0.5] });
  assert.equal(sp.ok, false);
  assert.match(sp.reason, /points are near the click/i);

  const r = rng(99), line = [];
  for (let i = 0; i < 300; i++) line.push([(r() - 0.5) * 0.3, gauss(r) * 0.00005, 0.5 + gauss(r) * 0.00005]);
  const ln = fitPlane(line, { click: [0, 0, 0.5], seed: 2 });
  assert.equal(ln.ok, false);
  assert.match(ln.reason, /line rather than a face|Two surfaces/i);

  const amb = [];
  for (let i = 0; i < 300; i++) amb.push([Math.abs(gauss(r)) * 0.0002, (r() - 0.5) * 0.3, (r() - 0.5) * 0.3]);
  for (let i = 0; i < 300; i++) amb.push([(r() - 0.5) * 0.3, Math.abs(gauss(r)) * 0.0002, (r() - 0.5) * 0.3]);
  const am = fitPlane(amb, { click: [0, 0, 0], seed: 3 });
  assert.equal(am.ok, false);
  assert.match(am.reason, /Two surfaces meet/i);

  const noisy = [];
  for (let i = 0; i < 1200; i++) noisy.push([(r() - 0.5) * 0.25, (r() - 0.5) * 0.25, 0.5 + gauss(r) * 0.03]);
  const ns = fitPlane(noisy, { click: [0, 0, 0.5], seed: 4 });
  assert.equal(ns.ok, false);
});

test('solveFoundation recovers a known yaw, translation and elevation in meters', () => {
  const Rtrue = Rz(20 * Math.PI / 180), t = [1, -2, 0.5];
  const [refs, inv] = planeFixture(Rtrue, t);
  const res = solveFoundation(refs);
  assert.equal(res.ok, true);
  assert.ok(maxAbsDiff(res.R, Rtrue) < 1e-9);
  assert.ok(maxAbsDiff(res.t, t) < 1e-9);
  assert.ok(Math.abs(det3(res.R) - 1) < 1e-9);
  assert.ok(Math.abs(res.rotationDeg.yaw - 20) < 1e-7);
  assert.ok(Math.abs(res.rotationDeg.pitch) < 1e-7);
  assert.ok(Math.abs(res.rotationDeg.roll) < 1e-7);
  assert.equal(res.usedTilt, false);
});

test('solveFoundation recovers a known tilted rigid transform when wall faces are reliable', () => {
  const Rtrue = mul(mul(Rz(0.5), Ry(0.2)), Rx(-0.15)), t = [2.5, -1.2, 0.7];
  const [refs, inv] = planeFixture(Rtrue, t);
  const res = solveFoundation(refs, { allowTilt: true });
  assert.equal(res.ok, true);
  assert.ok(maxAbsDiff(res.R, Rtrue) < 1e-9);
  assert.ok(maxAbsDiff(res.t, t) < 1e-9);
  assert.equal(res.usedTilt, true);
  assert.ok(res.warnings.some(w => /Solved pitch and roll/i.test(w)));
  assert.ok(Math.abs(det3(res.R) - 1) < 1e-9);
});

test('solveFoundation keeps the scan level and warns when walls are too rough for pitch/roll', () => {
  const Rtrue = mul(Rz(0.5), Ry(0.2)), t = [2.5, -1.2, 0.7];
  const [refs] = planeFixture(Rtrue, t);
  const q = { rms: 0.004, extent: { minor: 0.01 }, count: 100 };
  refs.x.scan.quality = q; refs.y.scan.quality = q;
  const res = solveFoundation(refs, { allowTilt: true });
  assert.equal(res.ok, true);
  assert.equal(res.usedTilt, false);
  assert.ok(Math.abs(res.rotationDeg.pitch) < 1e-12);
  assert.ok(Math.abs(res.rotationDeg.roll) < 1e-12);
  assert.ok(res.warnings.some(w => /too noisy or small/i.test(w)));
  assert.ok(Math.abs(det3(res.R) - 1) < 1e-9);
});

test('solveFoundation resolves reversed face normals with a warning', () => {
  const Rtrue = Rz(0.3), t = [1, 2, 0.5];
  const [refs] = planeFixture(Rtrue, t);
  refs.x.scan.n = refs.x.scan.n.map(v => -v);
  const res = solveFoundation(refs, { allowTilt: false });
  assert.equal(res.ok, true);
  assert.ok(res.warnings.some(w => /Reversed/i.test(w)));
  assert.ok(res.signs.some(v => v < 0));
  assert.ok(Math.abs(det3(res.R) - 1) < 1e-9);
  assert.ok(Math.abs(res.residuals.maxNormalDeg) < 0.01);
  assert.ok(Math.abs(res.residuals.xOffsetM) < 1e-9);
  assert.ok(Math.abs(res.residuals.yOffsetM) < 1e-9);
  assert.ok(Math.abs(res.residuals.zM) < 1e-9);
});

test('solveFoundation handles non-orthogonal walls without stretching and flags the mismatch', () => {
  const a = 80 * Math.PI / 180;
  const refs = {
    x: { model: { p: [5, 0, 1], n: [1, 0, 0] }, scan: { p: [0, 0, 1], n: [1, 0, 0] } },
    y: { model: { p: [0, 3, 1], n: [0, 1, 0] }, scan: { p: [0, 3, 1], n: [Math.cos(a), Math.sin(a), 0] } },
    z: { model: [2, 7, 1.5], scan: [2, 7, 1.5] }
  };
  const res = solveFoundation(refs, { allowTilt: false });
  assert.equal(res.ok, true);
  assert.ok(res.warnings.some(w => /measured wall angle differs/i.test(w)));
  assert.ok(Math.abs(res.residuals.wallAngleDiffDeg - 10) < 1e-6);
  assert.ok(Math.abs(res.residuals.maxNormalDeg - 5) < 0.05);
  assert.ok(Math.abs(det3(res.R) - 1) < 1e-9);
  const gram = mul(transpose(res.R), res.R);
  assert.ok(maxAbsDiff(gram, [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) < 1e-9);
});

test('solveFoundation rejects conflicting and parallel wall references', () => {
  const parallel = {
    x: { model: { p: [5, 0, 1], n: [1, 0, 0] }, scan: { p: [0, 0, 1], n: [1, 0, 0] } },
    y: { model: { p: [0, 3, 1], n: [0, 1, 0] }, scan: { p: [0, 3, 1], n: [1, 0, 0] } },
    z: { model: [2, 7, 1.5], scan: [2, 7, 1.5] }
  };
  const p = solveFoundation(parallel);
  assert.equal(p.ok, false);
  assert.match(p.error, /too close to parallel/i);

  const a = 40 * Math.PI / 180;
  const conflict = {
    x: { model: { p: [5, 0, 1], n: [1, 0, 0] }, scan: { p: [0, 0, 1], n: [1, 0, 0] } },
    y: { model: { p: [0, 3, 1], n: [0, 1, 0] }, scan: { p: [0, 3, 1], n: [Math.cos(a), Math.sin(a), 0] } },
    z: { model: [2, 7, 1.5], scan: [2, 7, 1.5] }
  };
  const c = solveFoundation(conflict);
  assert.equal(c.ok, false);
  assert.match(c.error, /conflict/i);
});

test('solveFoundation respects units by solving in normalized meters', () => {
  const Rtrue = mul(Rz(0.3), Ry(0.1)), t = [-0.75, 1.5, -0.25];
  const [refsBase] = planeFixture(Rtrue, t, 1000);
  const scanToMeters = plane => ({
    p: plane.p.map(v => v / 1000), n: plane.n, quality: plane.quality
  });
  const refs = {
    x: { model: refsBase.x.model, scan: scanToMeters(refsBase.x.scan) },
    y: { model: refsBase.y.model, scan: scanToMeters(refsBase.y.scan) },
    z: { model: refsBase.z.model, scan: refsBase.z.scan.map(v => v / 1000) }
  };
  const res = solveFoundation(refs, { allowTilt: true });
  assert.equal(res.ok, true);
  assert.ok(maxAbsDiff(res.R, Rtrue) < 1e-9);
  assert.ok(maxAbsDiff(res.t, t) < 1e-9);
  assert.ok(maxAbsDiff(res.T.slice(12, 15), t) < 1e-9);
});

test('pick undo, redo, reset and transform undo preserve the raw scan', () => {
  let picks = [];
  for (let i = 0; i < 6; i++) picks = addPick(picks, { i });
  assert.equal(picks.length, 6);
  picks = dropPick(picks);
  assert.deepEqual(picks.map(p => p.i), [0, 1, 2, 3, 4]);
  picks = truncatePicks(picks, 2);
  assert.deepEqual(picks.map(p => p.i), [0, 1]);
  picks = truncatePicks(picks, -5);
  assert.equal(picks.length, 0);
  picks = clearPicks();
  assert.deepEqual(picks, []);

  const Rtrue = Rz(0.4), t = [3, -1, 2];
  const [refs, inv] = planeFixture(Rtrue, t);
  const res = solveFoundation(refs, { allowTilt: false });
  const raw = [[1, 2, 3], [-4, 5, 6], [7, -8, 9]];
  const copy = raw.map(p => p.slice());
  const moved = raw.map(p => add(apply(res.R, p), res.t));
  assert.notDeepEqual(moved, raw);
  assert.deepEqual(raw, copy);
  const undoneT = apply(transpose(res.R), res.t).map(v => -v);
  const undone = moved.map(p => add(apply(transpose(res.R), p), undoneT));
  assert.ok(maxAbsDiff(undone, raw) < 1e-9);
});
