const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const len = a => Math.hypot(a[0], a[1], a[2]);
const norm = a => { const l = len(a); return l > 1e-12 ? scale(a, 1 / l) : [0, 0, 0]; };
const dist2 = (a, b) => { const x = a[0] - b[0], y = a[1] - b[1], z = a[2] - b[2]; return x * x + y * y + z * z; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const rad = d => d * Math.PI / 180;
const deg = r => r * 180 / Math.PI;
const mul = (A, B) => A.map((r, i) => B[0].map((_, j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const apply = (A, v) => [dot(A[0], v), dot(A[1], v), dot(A[2], v)];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function jacobi(A) {
  const N = A.length, M = A.map(r => r.slice()), v = A.map((_, i) => A.map((_, j) => +(i === j)));
  for (let s = 0; s < 40; s++) for (let p = 0; p < N - 1; p++) for (let q = p + 1; q < N; q++) {
    if (Math.abs(M[p][q]) < 1e-15) continue;
    const t = 0.5 * Math.atan2(2 * M[p][q], M[q][q] - M[p][p]), c = Math.cos(t), n = Math.sin(t);
    for (let k = 0; k < N; k++) { const a = M[k][p], b = M[k][q]; M[k][p] = c * a - n * b; M[k][q] = n * a + c * b; }
    for (let k = 0; k < N; k++) { const a = M[p][k], b = M[q][k]; M[p][k] = c * a - n * b; M[q][k] = n * a + c * b; const e = v[k][p], f = v[k][q]; v[k][p] = c * e - n * f; v[k][q] = n * e + c * f; }
  }
  let b = 0;
  for (let k = 1; k < N; k++) if (M[k][k] > M[b][b]) b = k;
  return { vec: v.map(r => r[b]), value: M[b][b] };
}

function leastSquaresPlane(points) {
  const c = [0, 0, 0];
  for (const p of points) { c[0] += p[0]; c[1] += p[1]; c[2] += p[2]; }
  c[0] /= points.length; c[1] /= points.length; c[2] /= points.length;
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (const p of points) {
    const x = p[0] - c[0], y = p[1] - c[1], z = p[2] - c[2];
    xx += x * x; xy += x * y; xz += x * z; yy += y * y; yz += y * z; zz += z * z;
  }
  const { vec } = jacobi([[-xx, -xy, -xz], [-xy, -yy, -yz], [-xz, -yz, -zz]]);
  return { c, n: norm(vec) };
}

function planeStats(points, plane, click) {
  const d = dot(plane.n, plane.c);
  let ss = 0;
  for (const p of points) ss += (dot(plane.n, p) - d) ** 2;
  const rms = Math.sqrt(ss / points.length);
  const u0 = norm(cross(plane.n, Math.abs(plane.n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
  const v0 = norm(cross(plane.n, u0));
  let cuu = 0, cuv = 0, cvv = 0;
  for (const p of points) { const r = sub(p, plane.c), u = dot(r, u0), v = dot(r, v0); cuu += u * u; cuv += u * v; cvv += v * v; }
  const theta = 0.5 * Math.atan2(2 * cuv, cuu - cvv), ct = Math.cos(theta), st = Math.sin(theta);
  const u = add(scale(u0, ct), scale(v0, st)), v = add(scale(v0, ct), scale(u0, -st));
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity, maxR = 0;
  for (const p of points) {
    const r = sub(p, plane.c), pu = dot(r, u), pv = dot(r, v);
    if (pu < minU) minU = pu; if (pu > maxU) maxU = pu; if (pv < minV) minV = pv; if (pv > maxV) maxV = pv;
    const d2 = dist2(p, plane.c); if (d2 > maxR) maxR = d2;
  }
  const width = maxU - minU, height = maxV - minV;
  return {
    rms, count: points.length,
    extent: { u, v, width, height, minor: Math.min(width, height), major: Math.max(width, height), radius: Math.sqrt(maxR) },
    clickOffset: Math.abs(dot(plane.n, sub(click, plane.c)))
  };
}

export function fitPlane(points, opts = {}) {
  const click = opts.click ?? points?.[0];
  const minSeed = opts.minSeed ?? 15;
  const minInliers = opts.minInliers ?? 25;
  const radius = opts.radius ?? 0.4572;
  const seedStart = opts.seedRadius ?? 0.0635;
  const seedMax = opts.maxSeedRadius ?? 0.1778;
  const band = opts.band ?? 0.003175;
  const voteBand = opts.voteBand ?? 0.002286;
  const maxRms = opts.maxRms ?? 0.00508;
  const minRatio = opts.minRatio ?? 0.2;
  const minMinorSpan = opts.minMinorSpan ?? 0.0127;
  const maxClickOffset = opts.maxClickOffset ?? 0.00635;
  const iterations = opts.iterations ?? 600;
  const seed = opts.seed ?? 0x9e3779b9;
  const fail = (reason, extra = {}) => ({ ok: false, reason, warnings: [], ...extra });
  if (!Array.isArray(points) || points.length < minInliers) return fail(`Only ${points?.length ?? 0} points are near the click; at least ${minInliers} are needed.`);
  if (!click) return fail('No click point was given.');

  let seedPts = [], seedR = seedStart;
  for (; seedR <= seedMax + 1e-12; seedR *= 1.35) {
    seedPts = points.filter(p => dist2(p, click) <= seedR * seedR);
    if (seedPts.length >= 80) break;
  }
  if (seedPts.length < minSeed) return fail(`Only ${seedPts.length} points are within ${(seedR / 0.0254).toFixed(0)}" of the click; pick a denser part of the face.`);
  if (seedPts.length > 2500) {
    const st = seedPts.length / 2500;
    seedPts = Array.from({ length: 2500 }, (_, i) => seedPts[Math.floor(i * st)]);
  }

  const rng = mulberry32(seed), secondCos = Math.cos(rad(25));
  let best = null, second = null;
  for (let it = 0; it < iterations; it++) {
    const a = seedPts[Math.floor(rng() * seedPts.length)], b = seedPts[Math.floor(rng() * seedPts.length)];
    if (a === b) continue;
    const n0 = cross(sub(a, click), sub(b, click)), l = len(n0);
    if (l < 1e-8) continue;
    const n = scale(n0, 1 / l), d = dot(n, click);
    let count = 0;
    for (const p of seedPts) if (Math.abs(dot(n, p) - d) <= voteBand) count++;
    const cand = { n, count };
    if (!best || count > best.count) {
      if (best && Math.abs(dot(n, best.n)) < secondCos && (!second || best.count > second.count)) second = best;
      best = cand;
    } else if ((!second || count > second.count) && Math.abs(dot(n, best.n)) < secondCos) second = cand;
  }
  if (!best || best.count < minInliers) return fail('No clear flat surface was found around the click.', { count: best?.count ?? 0 });
  const ratio = best.count / seedPts.length;
  if (ratio < minRatio) return fail(`Only ${Math.round(ratio * 100)}% of nearby points share one plane; the pick is too close to an edge or a cluttered surface.`, { count: best.count, ratio });
  if (second && second.count >= best.count * 0.8) return fail('Two surfaces meet near the click; pick farther from the corner or edge.', { count: best.count, second: second.count });

  let plane = { c: click.slice(), n: best.n.slice() }, inliers = [], stats = null, reach = seedR;
  for (let pass = 0; pass < 7; pass++) {
    const d = dot(plane.n, plane.c);
    inliers = points.filter(p => dist2(p, click) <= reach * reach && Math.abs(dot(plane.n, p) - d) <= band);
    if (inliers.length < minInliers) return fail(`The fitted plane has only ${inliers.length} points; pick a flatter or denser wall face.`, { count: inliers.length });
    plane = leastSquaresPlane(inliers);
    stats = planeStats(inliers, plane, click);
    if (stats.clickOffset > maxClickOffset) return fail('The fitted plane does not pass near the click; pick the middle of a flat face.', { count: inliers.length, clickOffset: stats.clickOffset });
    reach = Math.min(radius, reach * 1.6);
  }
  const finalD = dot(plane.n, plane.c);
  inliers = points.filter(p => dist2(p, click) <= radius * radius && Math.abs(dot(plane.n, p) - finalD) <= band);
  if (inliers.length < minInliers) return fail(`The fitted plane has only ${inliers.length} points; pick a flatter or denser wall face.`, { count: inliers.length });
  plane = leastSquaresPlane(inliers);
  stats = planeStats(inliers, plane, click);
  if (stats.rms > maxRms) return fail(`The surface is noisy or curved (flat to only ${(stats.rms / 0.0254).toFixed(2)}"); pick a flatter wall face.`, { count: inliers.length, rms: stats.rms });
  if (stats.extent.minor < minMinorSpan) return fail('The points form a line rather than a face; pick a wider part of the wall.', { count: inliers.length, extent: stats.extent });
  if (stats.clickOffset > maxClickOffset) return fail('The fitted plane does not pass near the click; pick the middle of a flat face.', { count: inliers.length });
  const warnings = [];
  if (ratio < 0.35) warnings.push(`Only ${Math.round(ratio * 100)}% of nearby points lie on this plane; the pick may be near an edge.`);
  if (stats.rms > maxRms * 0.6) warnings.push(`The face is rough (flat to ${(stats.rms / 0.0254).toFixed(2)}").`);
  return { ok: true, p: plane.c, n: plane.n, count: inliers.length, rms: stats.rms, ratio, extent: stats.extent, clickOffset: stats.clickOffset, warnings };
}

function planeLineAngle(a, b) {
  return deg(Math.acos(clamp(Math.abs(dot(a, b)), 0, 1)));
}

function rotationBetweenPairs(pairs) {
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const [s, m, w = 1] of pairs) for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) S[i][j] += w * s[i] * m[j];
  const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = S;
  const e = jacobi([
    [xx + yy + zz, yz - zy, zx - xz, xy - yx],
    [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, -xx + yy - zz, yz + zy],
    [xy - yx, zx + xz, yz + zy, -xx - yy + zz]
  ]).vec;
  const l = Math.hypot(...e) || 1, [w, x, y, z] = e.map(v => v / l);
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)]
  ];
}

function rotationZ(a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [[c, -s, 0], [s, c, 0], [0, 0, 1]];
}

function planeUncertaintyDeg(q) {
  if (!q) return 0;
  const rms = q.rms ?? 0, minor = q.extent?.minor ?? q.minorSpan ?? 0;
  if (!(minor > 0)) return 90;
  return deg(Math.atan2(3 * rms, Math.max(minor, 2 * rms)));
}

export function solveFoundation(refs, opts = {}) {
  const fail = error => ({ ok: false, error, warnings: [] });
  const check = (plane, label) => {
    if (!plane || !Array.isArray(plane.p) || !Array.isArray(plane.n) || !plane.p.every(Number.isFinite) || !plane.n.every(Number.isFinite)) return `${label} reference is missing or invalid.`;
    if (len(plane.n) < 1e-9) return `${label} reference has no usable face normal.`;
    return null;
  };
  for (const [k, v] of [['X scan', refs?.x?.scan], ['X model', refs?.x?.model], ['Y scan', refs?.y?.scan], ['Y model', refs?.y?.model]]) {
    const bad = check(v, k); if (bad) return fail(bad);
  }
  if (!refs?.z?.scan || !refs?.z?.model || !Array.isArray(refs.z.scan) || !Array.isArray(refs.z.model) || !refs.z.scan.every(Number.isFinite) || !refs.z.model.every(Number.isFinite)) return fail('Z elevation references are missing or invalid.');
  const sx = { p: refs.x.scan.p, n: norm(refs.x.scan.n), q: refs.x.scan.quality }, sy = { p: refs.y.scan.p, n: norm(refs.y.scan.n), q: refs.y.scan.quality };
  const mx = { p: refs.x.model.p, n: norm(refs.x.model.n) }, my = { p: refs.y.model.p, n: norm(refs.y.model.n) };
  const minWallAngle = opts.minWallAngleDeg ?? 15;
  const modelAngle = planeLineAngle(mx.n, my.n), scanAngle = planeLineAngle(sx.n, sy.n);
  const measuredAngle = Math.min(modelAngle, scanAngle);
  if (measuredAngle < minWallAngle) return fail(`The X and Y wall faces are too close to parallel (${measuredAngle.toFixed(1)}°); pick two different wall faces.`);
  if (Math.hypot(mx.n[0], mx.n[1]) < 0.5 || Math.hypot(my.n[0], my.n[1]) < 0.5) return fail('The model wall face points up or down; pick a vertical concrete wall face.');

  const candidates = [];
  for (const [a, b] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    const ns1 = scale(sx.n, a), ns2 = scale(sy.n, b);
    const R = rotationBetweenPairs([[ns1, mx.n], [ns2, my.n]]);
    const e1 = deg(Math.acos(clamp(dot(apply(R, ns1), mx.n), -1, 1)));
    const e2 = deg(Math.acos(clamp(dot(apply(R, ns2), my.n), -1, 1)));
    const flips = (a < 0 ? 1 : 0) + (b < 0 ? 1 : 0);
    const upright = dot(apply(R, [0, 0, 1]), [0, 0, 1]);
    candidates.push({ a, b, R, maxErr: Math.max(e1, e2), e1, e2, score: Math.max(e1, e2) + flips * 0.05 + (1 - upright) * 0.1 });
  }
  candidates.sort((p, q) => p.score - q.score);
  const chosen = candidates[0];
  const maxResidualDeg = opts.maxResidualDeg ?? 20;
  if (chosen.maxErr > maxResidualDeg) return fail(`The X and Y wall faces conflict (worst normal is ${chosen.maxErr.toFixed(1)}° off); check that each pair is the same wall face.`);
  const warnings = [];
  if (chosen.a < 0 || chosen.b < 0) warnings.push('Reversed one or both scan face normals to pair the picked faces.');
  const mismatch = Math.abs(scanAngle - modelAngle);
  if (mismatch > (opts.warnWallAngleDeg ?? 1)) warnings.push(`The measured wall angle differs from the model by ${mismatch.toFixed(2)}°; the scan is not stretched, so the out-of-square wall will stay visibly off.`);

  const nsx = scale(sx.n, chosen.a), nsy = scale(sy.n, chosen.b);
  let cy = 0, syaw = 0, yawOk = true;
  for (const [s, m] of [[nsx, mx.n], [nsy, my.n]]) {
    const sh = Math.hypot(s[0], s[1]), mh = Math.hypot(m[0], m[1]);
    if (sh < 1e-4 || mh < 1e-4) { yawOk = false; break; }
    const delta = Math.atan2(m[1], m[0]) - Math.atan2(s[1], s[0]);
    cy += Math.cos(delta); syaw += Math.sin(delta);
  }
  if (!yawOk || Math.hypot(cy, syaw) < 1e-4) return fail('The X and Y wall normals are too vertical or too close together to solve the turn; pick two clear wall faces.');
  const yaw = Math.atan2(syaw, cy), yawR = rotationZ(yaw);
  const residualTilt = mul(rotationZ(-yaw), chosen.R);
  const detectedTiltDeg = deg(Math.acos(clamp((residualTilt[0][0] + residualTilt[1][1] + residualTilt[2][2] - 1) / 2, -1, 1)));
  const uncertaintyDeg = Math.max(planeUncertaintyDeg(sx.q), planeUncertaintyDeg(sy.q));
  const minTiltDeg = opts.minTiltDeg ?? 0.25;
  const allowTilt = opts.allowTilt !== false;
  const trustTilt = detectedTiltDeg > Math.max(minTiltDeg, 2 * uncertaintyDeg) && uncertaintyDeg <= (opts.maxTiltUncertaintyDeg ?? 2);
  let R = yawR;
  if (allowTilt && trustTilt) {
    R = chosen.R;
    warnings.push(`Solved pitch and roll from the wall faces (${detectedTiltDeg.toFixed(2)}° off level).`);
  } else if (allowTilt && detectedTiltDeg > minTiltDeg) {
    warnings.push(uncertaintyDeg > 2
      ? `The wall faces are too noisy or small to solve pitch and roll reliably (${detectedTiltDeg.toFixed(2)}° suggested); the scan was kept level.`
      : `The pitch/roll correction (${detectedTiltDeg.toFixed(2)}°) is within wall-face noise; the scan was kept level.`);
  }

  const Rspx = apply(R, sx.p), Rspy = apply(R, sy.p), Rsz = apply(R, refs.z.scan);
  const rhsX = dot(sub(mx.p, Rspx), mx.n), rhsY = dot(sub(my.p, Rspy), my.n);
  const tz = refs.z.model[2] - Rsz[2];
  const a1 = mx.n[0], b1 = mx.n[1], c1 = rhsX - mx.n[2] * tz;
  const a2 = my.n[0], b2 = my.n[1], c2 = rhsY - my.n[2] * tz;
  const det = a1 * b2 - a2 * b1;
  if (!(Math.abs(det) > 1e-4)) return fail('The two model wall faces do not give two different horizontal directions; pick two perpendicular wall faces.');
  const tx = (c1 * b2 - c2 * b1) / det, ty = (a1 * c2 - a2 * c1) / det, t = [tx, ty, tz];
  if (!t.every(Number.isFinite)) return fail('The wall and elevation references do not produce a valid rigid transform.');

  const xNormalDeg = deg(Math.acos(clamp(Math.abs(dot(apply(R, sx.n), mx.n)), 0, 1)));
  const yNormalDeg = deg(Math.acos(clamp(Math.abs(dot(apply(R, sy.n), my.n)), 0, 1)));
  const xOffsetM = dot(sub(add(Rspx, t), mx.p), mx.n);
  const yOffsetM = dot(sub(add(Rspy, t), my.p), my.n);
  const zM = add(Rsz, t)[2] - refs.z.model[2];
  const yawDeg = deg(Math.atan2(R[1][0], R[0][0]));
  const pitchDeg = deg(Math.asin(clamp(-R[2][0], -1, 1)));
  const rollDeg = deg(Math.atan2(R[2][1], R[2][2]));
  const T = [
    R[0][0], R[1][0], R[2][0], 0,
    R[0][1], R[1][1], R[2][1], 0,
    R[0][2], R[1][2], R[2][2], 0,
    tx, ty, tz, 1
  ];
  return {
    ok: true, R, t, T, warnings,
    signs: [chosen.a, chosen.b], usedTilt: R === chosen.R,
    detectedTiltDeg, tiltDeg: R === chosen.R ? detectedTiltDeg : 0,
    rotationDeg: { yaw: yawDeg, pitch: pitchDeg, roll: rollDeg },
    residuals: { xNormalDeg, yNormalDeg, xOffsetM, yOffsetM, zM, wallAngleDiffDeg: mismatch, maxNormalDeg: Math.max(xNormalDeg, yNormalDeg) },
    quality: { scanX: sx.q ?? null, scanY: sy.q ?? null, uncertaintyDeg }
  };
}

export function addPick(picks, pick) { return [...picks, pick]; }
export function dropPick(picks) { return picks.slice(0, -1); }
export function truncatePicks(picks, index) { return picks.slice(0, Math.max(0, Math.min(index, picks.length))); }
export function clearPicks() { return []; }
