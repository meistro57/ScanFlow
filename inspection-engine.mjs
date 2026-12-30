// Deterministic, browser-and-Node structural inspection engine for ScanFlow.
//
// Pure ES module (no DOM, no Three.js) so it can run inside a Web Worker and in
// deterministic Node regression tests. The engine NEVER modifies source geometry
// or realigns the scan; it measures the scan against the model using the accepted
// alignment transform supplied by the caller and reports per-member evidence.
//
// Reference frame: steel-local meters (Z-up). All internal math uses double
// precision. Input transformations and origins are preserved explicitly in the
// report so double-precision survey offsets can be audited.

export const INSPECTION_SCHEMA = 'scanflow.inspection.v1';
export const INSPECTION_ALGORITHM_VERSION = '1.1.0';
export const INSPECTION_SAMPLING_ALGORITHM_VERSION = '1.0.0';
export const INSPECTION_IN = 0.0254;
export const INSPECTION_TOLERANCE_KEYS = [
  'toleranceMeters',
  'surfaceToleranceMeters',
  'elevationToleranceMeters',
  'plumbnessToleranceMeters',
  'displacementToleranceMeters'
];

export const CLASSIFICATIONS = [
  'within-tolerance',
  'outside-tolerance',
  'insufficient-coverage',
  'unobserved',
  'potentially-missing',
  'ambiguous-correspondence',
  'not-inspected'
];

export const CLASSIFICATION_LABELS = {
  'within-tolerance': 'Within tolerance',
  'outside-tolerance': 'Outside tolerance',
  'insufficient-coverage': 'Insufficient coverage',
  unobserved: 'Unobserved',
  'potentially-missing': 'Potentially missing',
  'ambiguous-correspondence': 'Ambiguous correspondence',
  'not-inspected': 'Not inspected'
};

// Point-cloud point states (encoded in the viewer's `insp` attribute).
export const POINT_STATES = {
  insufficient: 0,
  acceptable: 1,
  positive: 2,
  negative: 3,
  ambiguous: 4
};

export const INSPECTION_COLORS = {
  positive: '#3b82f6',
  negative: '#f97316',
  acceptable: '#2fb58a',
  insufficient: '#6f787a',
  ambiguous: '#9b6bff',
  missing: '#ef4a35',
  unobserved: '#464f51'
};

export const INSPECTION_COLOR_HEX = {
  positive: 0x3b82f6,
  negative: 0xf97316,
  acceptable: 0x2fb58a,
  insufficient: 0x6f787a,
  ambiguous: 0x9b6bff,
  missing: 0xef4a35,
  unobserved: 0x464f51,
  'not-inspected': 0x8a9496
};

export const INSPECTION_LIMITATIONS = [
  'Results measure scan-to-model surface evidence along model face normals and are not a fabrication or erection certification.',
  'No implicit realignment, scaling, warping or source geometry modification is performed; the accepted alignment transform is used as supplied.',
  'Coverage is estimated from deterministic area-weighted model surface samples checked against analyzed scan points; sparse scans and occlusion can understate coverage.',
  'Potentially missing vs. unobserved is a heuristic based on nearby scan presence and cannot prove physical absence without field verification.',
  'Ambiguous surface matches (nearby parallel members or adjacent faces) are excluded from signed deviation statistics and never given a confident sign.',
  'Per-member statistics are spatially normalized by density cells so dense scan regions do not dominate; totals weight each member equally rather than pooling raw points.',
  'Tolerances are user-configurable and no industry-wide acceptance standard is implied.',
  'Members are matched by IFC GUID, mark or fallback element identity; duplicate or missing metadata is disambiguated deterministically by element order.',
  'Adjacent concrete, slabs, decking or fireproofing within the association radius (6 in by default) can contribute scan points to nearby steel members such as base plates; review those members and adjust the association radius or tolerance where needed.',
  'On thin open sections, large deviations deeper than the wall thickness can associate with the opposite face of a web or flange; per-member surface-normal displacement and plumbness can understate very large leans on such shapes.',
  'Surface deviations are measured only along the model face normal; tangential slip or offset along a face is not observable from planar surfaces and can be understated.',
  'Unavailable axes or measurements (insufficient coverage, partial/one-sided scans or ambiguous faces) remain explicitly unevaluated; compliance is never inferred from missing evidence.',
  'On columns whose cross-section is rotated relative to the world axes, horizontal band translation near face edges can understate lean by a small amount (about 8% on the short rotated regression fixture); review near-tolerance rotated columns and their reported confidence.'
];

const AXES = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

/* ---------- Settings and units ---------- */

export function defaultInspectionSettings(overrides = {}) {
  if (overrides && typeof overrides === 'object') {
    for (const key of INSPECTION_TOLERANCE_KEYS) {
      const v = overrides[key];
      if (v === undefined || v === null) continue;
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
        throw new Error(`Invalid ${key}: tolerance must be a finite number greater than zero.`);
      }
    }
  }
  const base = {
    toleranceMeters: 0.5 * INSPECTION_IN,
    minCoverage: 0.30,
    minSupportPoints: 20,
    minSupportCells: 8,
    associationRadiusMeters: 6 * INSPECTION_IN,
    coverageRadiusMeters: 2 * INSPECTION_IN,
    observationRadiusMeters: 24 * INSPECTION_IN,
    ambiguityMarginMeters: 0.125 * INSPECTION_IN,
    ambiguityRatioThreshold: 0.5,
    normalAlignThreshold: 0.7,
    minAxisEvidence: 8,
    densityCellMeters: 3 * INSPECTION_IN,
    coverageSampleSpacingMeters: 0.15,
    minCoverageSamples: 32,
    maxCoverageSamples: 512,
    maxAnalysisPoints: 1500000,
    sampleSeed: 1337,
    includePointResults: true,
    progressEveryPoints: 4096
  };
  const out = { ...base };
  if (overrides && typeof overrides === 'object') {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined || v === null) continue;
      if (k === 'shouldCancel' || k === 'onProgress') { out[k] = v; continue; }
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
      else if (typeof v === 'boolean') out[k] = v;
    }
  }
  out.toleranceMeters = Math.max(1e-6, out.toleranceMeters);
  for (const key of INSPECTION_TOLERANCE_KEYS) {
    if (key === 'toleranceMeters') continue;
    if (out[key] === undefined || out[key] === null) out[key] = out.toleranceMeters;
    else if (typeof out[key] !== 'number' || !Number.isFinite(out[key]) || out[key] <= 0) {
      throw new Error(`Invalid ${key}: tolerance must be a finite number greater than zero.`);
    }
  }
  out.minCoverage = Math.max(0, Math.min(1, out.minCoverage));
  out.associationRadiusMeters = Math.max(1e-4, out.associationRadiusMeters);
  out.coverageRadiusMeters = Math.max(1e-4, out.coverageRadiusMeters);
  out.observationRadiusMeters = Math.max(out.coverageRadiusMeters, out.observationRadiusMeters);
  out.ambiguityMarginMeters = Math.max(0, out.ambiguityMarginMeters);
  out.densityCellMeters = Math.max(1e-4, out.densityCellMeters);
  out.coverageSampleSpacingMeters = Math.max(1e-3, out.coverageSampleSpacingMeters);
  out.minSupportPoints = Math.max(1, Math.round(out.minSupportPoints));
  out.minSupportCells = Math.max(1, Math.round(out.minSupportCells));
  out.minAxisEvidence = Math.max(1, Math.round(out.minAxisEvidence));
  out.minCoverageSamples = Math.max(1, Math.round(out.minCoverageSamples));
  out.maxCoverageSamples = Math.max(out.minCoverageSamples, Math.round(out.maxCoverageSamples));
  out.maxAnalysisPoints = Math.max(1, Math.round(out.maxAnalysisPoints));
  out.progressEveryPoints = Math.max(64, Math.round(out.progressEveryPoints));
  return out;
}

const UNIT_TO_METERS = { m: 1, ft: 0.3048, usft: 1200 / 3937, in: INSPECTION_IN, mm: 0.001 };

export function parseLengthToMeters(value, unit = 'in') {
  const scale = UNIT_TO_METERS[unit];
  if (!scale) throw new Error(`Unsupported length unit "${unit}".`);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Length must be a finite number.');
    return value * scale;
  }
  let s = String(value ?? '').trim().toLowerCase();
  if (!s) throw new Error('Enter a length value.');
  s = s.replace(/["]/g, '').replace(/\b(inches|inch|in|mm|feet|foot|ft|m)\b/g, '').trim();
  let sign = 1;
  if (s.startsWith('-')) { sign = -1; s = s.slice(1).trim(); }
  else if (s.startsWith('+')) s = s.slice(1).trim();
  let num;
  const mixed = s.match(/^(\d+)[\s-]+(\d+)\s*\/\s*(\d+)$/);
  const frac = s.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (mixed) {
    const den = Number(mixed[3]);
    if (!den) throw new Error('Fraction denominator cannot be zero.');
    num = Number(mixed[1]) + Number(mixed[2]) / den;
  } else if (frac) {
    const den = Number(frac[2]);
    if (!den) throw new Error('Fraction denominator cannot be zero.');
    num = Number(frac[1]) / den;
  } else {
    num = Number(s);
    if (!Number.isFinite(num)) throw new Error(`Could not read length "${value}". Use a decimal or fraction such as 1/2 or 1 1/2.`);
  }
  return sign * num * scale;
}

export function formatInspectionLength(meters, unit = 'in', opts = {}) {
  if (meters == null || !Number.isFinite(meters)) return '—';
  if (unit === 'in') {
    const den = opts.den || 16;
    const neg = meters < 0;
    const n = Math.round((Math.abs(meters) / INSPECTION_IN) * den);
    let whole = Math.floor(n / den), a = n - whole * den, b = den;
    while (a && a % 2 === 0) { a /= 2; b /= 2; }
    if (whole === 0 && a === 0) return '0"';
    const text = (whole ? `${whole}${a ? ' ' : ''}` : '') + (a ? `${a}/${b}` : '') + '"';
    return (neg ? '-' : '') + text;
  }
  if (unit === 'mm') return `${(meters / 0.001).toFixed(opts.precision ?? 1)} mm`;
  if (unit === 'ft') return `${(meters / 0.3048).toFixed(opts.precision ?? 4)} ft`;
  if (unit === 'm') return `${meters.toFixed(opts.precision ?? 4)} m`;
  return Number(meters.toFixed(5)).toString();
}

export function formatLengthForInput(meters, unit = 'in') {
  if (!Number.isFinite(meters)) return '';
  if (unit === 'in') {
    const den = 16, n = Math.round(meters / INSPECTION_IN * den);
    let whole = Math.floor(Math.abs(n) / den), a = Math.abs(n) - whole * den, b = den;
    while (a && a % 2 === 0) { a /= 2; b /= 2; }
    const text = (whole ? `${whole}${a ? ' ' : ''}` : '') + (a ? `${a}/${b}` : (whole ? '' : '0'));
    return (n < 0 ? '-' : '') + text;
  }
  if (unit === 'mm') return String(Number((meters / 0.001).toFixed(3)));
  if (unit === 'ft') return String(Number((meters / 0.3048).toFixed(5)));
  return String(Number(meters.toFixed(5)));
}

export function inspectionMemberColorKey(member) {
  if (!member) return 'insufficient';
  const c = member.classification;
  if (c === 'within-tolerance') return 'acceptable';
  if (c === 'outside-tolerance') {
    const stats = member.stats || {};
    if (stats.direction === 'positive') return 'positive';
    if (stats.direction === 'negative') return 'negative';
    if (stats.direction === 'mixed') {
      const d = member.displacement;
      let best = null;
      if (d) {
        for (const k of ['x', 'y', 'z']) {
          const ax = d[k];
          if (ax?.available && Number.isFinite(ax.meters) && Math.abs(ax.meters) > 1e-12) {
            if (!best || Math.abs(ax.meters) > Math.abs(best.meters)) best = ax;
          }
        }
      }
      if (best) return best.meters >= 0 ? 'positive' : 'negative';
      if (Number.isFinite(stats.mean) && Math.abs(stats.mean) > 1e-12) return stats.mean > 0 ? 'positive' : 'negative';
      return 'ambiguous';
    }
    return (stats.median ?? 0) >= 0 ? 'positive' : 'negative';
  }
  if (c === 'ambiguous-correspondence') return 'ambiguous';
  if (c === 'potentially-missing') return 'missing';
  if (c === 'unobserved') return 'unobserved';
  if (c === 'not-inspected') return 'not-inspected';
  return 'insufficient';
}

/* ---------- Deterministic helpers ---------- */

function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashIndex(i, seed) {
  let h = (Math.imul((i + 1) ^ seed, 0x9E3779B1) ^ (seed >>> 13)) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 0x85EBCA6B) >>> 0;
  h ^= h >>> 13; h = Math.imul(h, 0xC2B2AE35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function percentileSorted(sorted, p) {
  if (!sorted.length) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p, lo = Math.floor(idx), hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/* ---------- Small linear algebra ---------- */

function eigenSym3(m) {
  return eigenSym3Full(m).vectors;
}

function eigenSym3Full(m) {
  // m: row-major symmetric 3x3. Returns { values, vectors } sorted by descending eigenvalue.
  const a = m.slice();
  const v = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let iter = 0; iter < 60; iter++) {
    let p = 0, q = 1, max = Math.abs(a[1]);
    if (Math.abs(a[2]) > max) { p = 0; q = 2; max = Math.abs(a[2]); }
    if (Math.abs(a[5]) > max) { p = 1; q = 2; max = Math.abs(a[5]); }
    if (max < 1e-15) break;
    const app = a[p * 3 + p], aqq = a[q * 3 + q], apq = a[p * 3 + q];
    const theta = (aqq - app) / (2 * apq);
    const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
    const c = 1 / Math.sqrt(t * t + 1), s = t * c;
    for (let k = 0; k < 3; k++) {
      const akp = a[k * 3 + p], akq = a[k * 3 + q];
      a[k * 3 + p] = c * akp - s * akq;
      a[k * 3 + q] = s * akp + c * akq;
    }
    for (let k = 0; k < 3; k++) {
      const apk = a[p * 3 + k], aqk = a[q * 3 + k];
      a[p * 3 + k] = c * apk - s * aqk;
      a[q * 3 + k] = s * apk + c * aqk;
    }
    for (let k = 0; k < 3; k++) {
      const vkp = v[k * 3 + p], vkq = v[k * 3 + q];
      v[k * 3 + p] = c * vkp - s * vkq;
      v[k * 3 + q] = s * vkp + c * vkq;
    }
  }
  const vals = [a[0], a[4], a[8]];
  const idx = [0, 1, 2].sort((i, j) => vals[j] - vals[i]);
  return {
    values: idx.map(i => vals[i]),
    vectors: idx.map(k => [v[k], v[3 + k], v[6 + k]])
  };
}

function dot3(ax, ay, az, bx, by, bz) { return ax * bx + ay * by + az * bz; }

/* ---------- Triangle closest point (Ericson) ---------- */

const triScratch = { x: 0, y: 0, z: 0, u: 1, v: 0, w: 0, sq: 0 };

function closestPointOnTriangle(px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz) {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const acx = cx - ax, acy = cy - ay, acz = cz - az;
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = abx * apx + aby * apy + abz * apz;
  const d2 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0 && d2 <= 0) {
    triScratch.x = ax; triScratch.y = ay; triScratch.z = az; triScratch.u = 1; triScratch.v = 0; triScratch.w = 0;
  } else {
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz;
    const d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) {
      triScratch.x = bx; triScratch.y = by; triScratch.z = bz; triScratch.u = 0; triScratch.v = 1; triScratch.w = 0;
    } else {
      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0 && d1 >= 0 && d3 <= 0) {
        const v = d1 / (d1 - d3);
        triScratch.x = ax + v * abx; triScratch.y = ay + v * aby; triScratch.z = az + v * abz;
        triScratch.u = 1 - v; triScratch.v = v; triScratch.w = 0;
      } else {
        const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
        const d5 = abx * cpx + aby * cpy + abz * cpz;
        const d6 = acx * cpx + acy * cpy + acz * cpz;
        if (d6 >= 0 && d5 <= d6) {
          triScratch.x = cx; triScratch.y = cy; triScratch.z = cz; triScratch.u = 0; triScratch.v = 0; triScratch.w = 1;
        } else {
          const vb = d5 * d2 - d1 * d6;
          if (vb <= 0 && d2 >= 0 && d6 <= 0) {
            const w = d2 / (d2 - d6);
            triScratch.x = ax + w * acx; triScratch.y = ay + w * acy; triScratch.z = az + w * acz;
            triScratch.u = 1 - w; triScratch.v = 0; triScratch.w = w;
          } else {
            const va = d3 * d6 - d5 * d4;
            if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
              const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
              triScratch.x = bx + w * (cx - bx); triScratch.y = by + w * (cy - by); triScratch.z = bz + w * (cz - bz);
              triScratch.u = 0; triScratch.v = 1 - w; triScratch.w = w;
            } else {
              const denom = 1 / (va + vb + vc);
              const v = vb * denom, w = vc * denom;
              triScratch.x = ax + abx * v + acx * w;
              triScratch.y = ay + aby * v + acy * w;
              triScratch.z = az + abz * v + acz * w;
              triScratch.u = 1 - v - w; triScratch.v = v; triScratch.w = w;
            }
          }
        }
      }
    }
  }
  const dx = px - triScratch.x, dy = py - triScratch.y, dz = pz - triScratch.z;
  triScratch.sq = dx * dx + dy * dy + dz * dz;
  return triScratch;
}

/* ---------- BVH over member triangles ---------- */

function buildMemberBVH(verts, tris, normals) {
  const T = tris.length / 3;
  if (!T) return null;
  const tMin = new Float64Array(T * 3), tMax = new Float64Array(T * 3), tCent = new Float64Array(T * 3);
  for (let t = 0; t < T; t++) {
    const ia = tris[t * 3] * 3, ib = tris[t * 3 + 1] * 3, ic = tris[t * 3 + 2] * 3;
    for (let a = 0; a < 3; a++) {
      const va = verts[ia + a], vb = verts[ib + a], vc = verts[ic + a];
      const lo = Math.min(va, vb, vc), hi = Math.max(va, vb, vc);
      tMin[t * 3 + a] = lo; tMax[t * 3 + a] = hi; tCent[t * 3 + a] = (va + vb + vc) / 3;
    }
  }
  const order = new Uint32Array(T);
  for (let t = 0; t < T; t++) order[t] = t;
  const maxNodes = Math.max(1, 2 * T);
  const nMinX = new Float64Array(maxNodes), nMinY = new Float64Array(maxNodes), nMinZ = new Float64Array(maxNodes);
  const nMaxX = new Float64Array(maxNodes), nMaxY = new Float64Array(maxNodes), nMaxZ = new Float64Array(maxNodes);
  const nLeft = new Int32Array(maxNodes), nRight = new Int32Array(maxNodes), nStart = new Int32Array(maxNodes), nCount = new Int32Array(maxNodes);
  let nodeCount = 0;

  function build(start, end) {
    const idx = nodeCount++;
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    let cMinX = Infinity, cMinY = Infinity, cMinZ = Infinity, cMaxX = -Infinity, cMaxY = -Infinity, cMaxZ = -Infinity;
    for (let k = start; k < end; k++) {
      const t = order[k], o = t * 3;
      if (tMin[o] < minX) minX = tMin[o]; if (tMax[o] > maxX) maxX = tMax[o];
      if (tMin[o + 1] < minY) minY = tMin[o + 1]; if (tMax[o + 1] > maxY) maxY = tMax[o + 1];
      if (tMin[o + 2] < minZ) minZ = tMin[o + 2]; if (tMax[o + 2] > maxZ) maxZ = tMax[o + 2];
      if (tCent[o] < cMinX) cMinX = tCent[o]; if (tCent[o] > cMaxX) cMaxX = tCent[o];
      if (tCent[o + 1] < cMinY) cMinY = tCent[o + 1]; if (tCent[o + 1] > cMaxY) cMaxY = tCent[o + 1];
      if (tCent[o + 2] < cMinZ) cMinZ = tCent[o + 2]; if (tCent[o + 2] > cMaxZ) cMaxZ = tCent[o + 2];
    }
    nMinX[idx] = minX; nMinY[idx] = minY; nMinZ[idx] = minZ;
    nMaxX[idx] = maxX; nMaxY[idx] = maxY; nMaxZ[idx] = maxZ;
    nLeft[idx] = -1; nRight[idx] = -1; nStart[idx] = start; nCount[idx] = end - start;
    if (end - start <= 8) return idx;
    const ex = cMaxX - cMinX, ey = cMaxY - cMinY, ez = cMaxZ - cMinZ;
    const axis = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    const arr = Array.from(order.subarray(start, end));
    arr.sort((a, b) => tCent[a * 3 + axis] - tCent[b * 3 + axis]);
    order.set(arr, start);
    const mid = (start + end) >> 1;
    nLeft[idx] = build(start, mid);
    nRight[idx] = build(mid, end);
    nCount[idx] = 0;
    return idx;
  }
  build(0, T);
  return { T, tMin, tMax, order, nMinX, nMinY, nMinZ, nMaxX, nMaxY, nMaxZ, nLeft, nRight, nStart, nCount, normals };
}

const queryStack = new Int32Array(512);

function normalAt(member, triIndex, out) {
  const n = member.normals, o = triIndex * 3;
  out[0] = n[o]; out[1] = n[o + 1]; out[2] = n[o + 2];
}

function closestOnMember(member, px, py, pz, maxDistSq, result) {
  const bvh = member.bvh;
  if (!bvh) return false;
  const { tMin, tMax, order, nMinX, nMinY, nMinZ, nMaxX, nMaxY, nMaxZ, nLeft, nRight, nStart, nCount } = bvh;
  const verts = member.verts, tris = member.tris;
  let bestSq = maxDistSq, bestTri = -1, sp = 0;
  queryStack[sp++] = 0;
  while (sp > 0) {
    const ni = queryStack[--sp];
    const dx = px < nMinX[ni] ? nMinX[ni] - px : px > nMaxX[ni] ? px - nMaxX[ni] : 0;
    const dy = py < nMinY[ni] ? nMinY[ni] - py : py > nMaxY[ni] ? py - nMaxY[ni] : 0;
    const dz = pz < nMinZ[ni] ? nMinZ[ni] - pz : pz > nMaxZ[ni] ? pz - nMaxZ[ni] : 0;
    if (dx * dx + dy * dy + dz * dz >= bestSq) continue;
    const cnt = nCount[ni];
    if (cnt > 0) {
      const start = nStart[ni];
      for (let k = 0; k < cnt; k++) {
        const t = order[start + k];
        const ia = tris[t * 3] * 3, ib = tris[t * 3 + 1] * 3, ic = tris[t * 3 + 2] * 3;
        const hit = closestPointOnTriangle(px, py, pz, verts[ia], verts[ia + 1], verts[ia + 2], verts[ib], verts[ib + 1], verts[ib + 2], verts[ic], verts[ic + 1], verts[ic + 2]);
        if (hit.sq < bestSq) {
          bestSq = hit.sq; bestTri = t;
          result.qx = hit.x; result.qy = hit.y; result.qz = hit.z;
          result.u = hit.u; result.v = hit.v; result.w = hit.w;
        }
      }
    } else {
      if (sp + 2 > queryStack.length) {
        // Extremely deep tree; fall back to linear scan of remaining children is unnecessary for leaf size 8.
        continue;
      }
      queryStack[sp++] = nLeft[ni];
      queryStack[sp++] = nRight[ni];
    }
  }
  if (bestTri < 0) return false;
  result.sq = bestSq;
  result.tri = bestTri;
  const no = bestTri * 3;
  result.nx = member.normals[no]; result.ny = member.normals[no + 1]; result.nz = member.normals[no + 2];
  return true;
}

function distSqPointSegment(px, py, pz, ax, ay, az, bx, by, bz) {
  const abx = bx - ax, aby = by - ay, abz = bz - az;
  const len2 = abx * abx + aby * aby + abz * abz;
  let t = len2 > 0 ? ((px - ax) * abx + (py - ay) * aby + (pz - az) * abz) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = ax + t * abx - px, cy = ay + t * aby - py, cz = az + t * abz - pz;
  return cx * cx + cy * cy + cz * cz;
}

function pointNearTriangleEdge(member, tri, px, py, pz, margin) {
  const v = member.verts, t = member.tris;
  const ia = t[tri * 3] * 3, ib = t[tri * 3 + 1] * 3, ic = t[tri * 3 + 2] * 3;
  const m2 = margin * margin;
  if (distSqPointSegment(px, py, pz, v[ia], v[ia + 1], v[ia + 2], v[ib], v[ib + 1], v[ib + 2]) <= m2) return true;
  if (distSqPointSegment(px, py, pz, v[ib], v[ib + 1], v[ib + 2], v[ic], v[ic + 1], v[ic + 2]) <= m2) return true;
  if (distSqPointSegment(px, py, pz, v[ic], v[ic + 1], v[ic + 2], v[ia], v[ia + 1], v[ia + 2]) <= m2) return true;
  return false;
}

function hasConflictingFaceNearby(member, px, py, pz, radius, bestNx, bestNy, bestNz, ignoreTri, minNormalDot = 0.6) {
  const bvh = member.bvh;
  if (!bvh) return false;
  const { order, nMinX, nMinY, nMinZ, nMaxX, nMaxY, nMaxZ, nLeft, nRight, nStart, nCount } = bvh;
  const verts = member.verts, tris = member.tris, normals = member.normals;
  const maxSq = radius * radius;
  let sp = 0;
  queryStack[sp++] = 0;
  while (sp > 0) {
    const ni = queryStack[--sp];
    const dx = px < nMinX[ni] ? nMinX[ni] - px : px > nMaxX[ni] ? px - nMaxX[ni] : 0;
    const dy = py < nMinY[ni] ? nMinY[ni] - py : py > nMaxY[ni] ? py - nMaxY[ni] : 0;
    const dz = pz < nMinZ[ni] ? nMinZ[ni] - pz : pz > nMaxZ[ni] ? pz - nMaxZ[ni] : 0;
    if (dx * dx + dy * dy + dz * dz >= maxSq) continue;
    const cnt = nCount[ni];
    if (cnt > 0) {
      const start = nStart[ni];
      for (let k = 0; k < cnt; k++) {
        const t = order[start + k];
        if (t === ignoreTri) continue;
        const no = t * 3;
        const dotn = normals[no] * bestNx + normals[no + 1] * bestNy + normals[no + 2] * bestNz;
        if (dotn >= minNormalDot) continue;
        const ia = tris[t * 3] * 3, ib = tris[t * 3 + 1] * 3, ic = tris[t * 3 + 2] * 3;
        const hit = closestPointOnTriangle(px, py, pz, verts[ia], verts[ia + 1], verts[ia + 2], verts[ib], verts[ib + 1], verts[ib + 2], verts[ic], verts[ic + 1], verts[ic + 2]);
        if (hit.sq <= maxSq) return true;
      }
    } else {
      if (sp + 2 <= queryStack.length) { queryStack[sp++] = nLeft[ni]; queryStack[sp++] = nRight[ni]; }
    }
  }
  return false;
}

/* ---------- Member construction ---------- */

function classifyCategory(type, axes) {
  const t = String(type || '');
  if (/column|pillar/i.test(t)) return 'column';
  if (/beam|girder|joist|rafter/i.test(t)) return 'beam';
  if (/plate|slab|wall|footing|pad|baseplate/i.test(t)) return 'plate';
  if (/fastener|bolt|anchor|rod/i.test(t)) return 'fastener';
  if (/member|brace|strut|truss/i.test(t)) {
    const ext = axes.extents;
    const long = ext[0], mid = ext[1], short = ext[2];
    if (Math.abs(axes.long[2]) > 0.85 && long > 2 * Math.max(mid, short)) return 'column';
    return 'beam';
  }
  const ext = axes.extents;
  if (ext[0] > 2 * Math.max(ext[1], ext[2]) && Math.abs(axes.long[2]) > 0.85) return 'column';
  if (ext[0] > 2 * ext[2] && ext[0] > 0.25) return 'beam';
  return 'other';
}

function resolveMemberIdentity(elem, type, elementId, usedIds) {
  const guid = String(elem?.guid || '').trim();
  const mark = String(elem?.tag || '').trim();
  const name = String(elem?.name || '').trim();
  let base;
  if (guid) base = guid;
  else if (mark) base = `${type}:${mark}`;
  else if (name) base = `${type}:${name}`;
  else base = `${type}:#${elementId}`;
  let id = base, n = 1;
  while (usedIds.has(id)) id = `${base}#${++n}`;
  usedIds.add(id);
  return { id, guid: guid || null, mark: mark || null, name: name || null };
}

function buildMembers(model, excludedIds, seed) {
  const k = model.unitScale ?? 1;
  const elems = model.elems || {};
  const excluded = new Set();
  for (const id of excludedIds || []) excluded.add(Number.isFinite(+id) ? +id : id);
  const usedIds = new Set();
  const members = [];
  const classes = model.classes || [];
  for (const cls of classes) {
    const pos = cls.pos, idx = cls.idx, ranges = cls.ranges || [];
    const nor = cls.nor || null;
    const nVerts = pos.length / 3;
    for (let ri = 0; ri < ranges.length; ri++) {
      const [elemIdRaw, v0raw] = ranges[ri];
      const elemId = elemIdRaw;
      const v1raw = ri + 1 < ranges.length ? ranges[ri + 1][1] : nVerts;
      const v0 = Math.max(0, Math.min(nVerts, v0raw | 0));
      const v1 = Math.max(v0, Math.min(nVerts, v1raw | 0));
      const elem = elems[elemId] || elems[String(elemId)] || {};
      const type = elem.type || cls.name || 'Part';
      const ident = resolveMemberIdentity(elem, type, elemId, usedIds);
      const memberExcluded = excluded.has(elemId) || excluded.has(String(elemId));
      const nLocal = v1 - v0;
      const verts = new Float64Array(nLocal * 3);
      for (let i = 0; i < nLocal; i++) {
        verts[i * 3] = pos[(v0 + i) * 3] * k;
        verts[i * 3 + 1] = pos[(v0 + i) * 3 + 1] * k;
        verts[i * 3 + 2] = pos[(v0 + i) * 3 + 2] * k;
      }
      const triList = [];
      const triangleCount = idx ? Math.floor(idx.length / 3) : 0;
      for (let t = 0; t < triangleCount; t++) {
        const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
        if (a >= v0 && a < v1 && b >= v0 && b < v1 && c >= v0 && c < v1) triList.push(a - v0, b - v0, c - v0);
      }
      const tris = Uint32Array.from(triList);
      const T = tris.length / 3;
      if (!nLocal || !T) continue;
      const normals = new Float64Array(T * 3);
      const areas = new Float64Array(T);
      const triCum = new Float64Array(T);
      let totalArea = 0;
      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < nLocal; i++) {
        const x = verts[i * 3], y = verts[i * 3 + 1], z = verts[i * 3 + 2];
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
      for (let t = 0; t < T; t++) {
        const ia = tris[t * 3], ib = tris[t * 3 + 1], ic = tris[t * 3 + 2];
        const ax = verts[ia * 3], ay = verts[ia * 3 + 1], az = verts[ia * 3 + 2];
        const bx = verts[ib * 3], by = verts[ib * 3 + 1], bz = verts[ib * 3 + 2];
        const cx = verts[ic * 3], cy = verts[ic * 3 + 1], cz = verts[ic * 3 + 2];
        const ux = bx - ax, uy = by - ay, uz = bz - az;
        const vx = cx - ax, vy = cy - ay, vz = cz - az;
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const len = Math.hypot(nx, ny, nz);
        const area = len * 0.5;
        areas[t] = area;
        totalArea += area;
        triCum[t] = totalArea;
        if (len > 1e-14) { nx /= len; ny /= len; nz /= len; } else { nx = 0; ny = 0; nz = 1; }
        if (nor) {
          const gA = v0 + ia, gB = v0 + ib, gC = v0 + ic;
          const mx = (nor[gA * 3] || 0) + (nor[gB * 3] || 0) + (nor[gC * 3] || 0);
          const my = (nor[gA * 3 + 1] || 0) + (nor[gB * 3 + 1] || 0) + (nor[gC * 3 + 1] || 0);
          const mz = (nor[gA * 3 + 2] || 0) + (nor[gB * 3 + 2] || 0) + (nor[gC * 3 + 2] || 0);
          if (mx * nx + my * ny + mz * nz < 0) { nx = -nx; ny = -ny; nz = -nz; }
        }
        normals[t * 3] = nx; normals[t * 3 + 1] = ny; normals[t * 3 + 2] = nz;
      }
      // Area-weighted covariance of triangle centroids for oriented member axes.
      let meanX = 0, meanY = 0, meanZ = 0, wSum = 0;
      for (let t = 0; t < T; t++) {
        const w = areas[t];
        if (w <= 0) continue;
        const ia = tris[t * 3] * 3, ib = tris[t * 3 + 1] * 3, ic = tris[t * 3 + 2] * 3;
        meanX += w * (verts[ia] + verts[ib] + verts[ic]) / 3;
        meanY += w * (verts[ia + 1] + verts[ib + 1] + verts[ic + 1]) / 3;
        meanZ += w * (verts[ia + 2] + verts[ib + 2] + verts[ic + 2]) / 3;
        wSum += w;
      }
      if (wSum > 0) { meanX /= wSum; meanY /= wSum; meanZ /= wSum; }
      const cov = [0, 0, 0, 0, 0, 0, 0, 0, 0];
      for (let t = 0; t < T; t++) {
        const w = areas[t];
        if (w <= 0) continue;
        const ia = tris[t * 3] * 3, ib = tris[t * 3 + 1] * 3, ic = tris[t * 3 + 2] * 3;
        const gx = (verts[ia] + verts[ib] + verts[ic]) / 3;
        const gy = (verts[ia + 1] + verts[ib + 1] + verts[ic + 1]) / 3;
        const gz = (verts[ia + 2] + verts[ib + 2] + verts[ic + 2]) / 3;
        const cdx = gx - meanX, cdy = gy - meanY, cdz = gz - meanZ;
        cov[0] += w * cdx * cdx; cov[1] += w * cdx * cdy; cov[2] += w * cdx * cdz;
        cov[4] += w * cdy * cdy; cov[5] += w * cdy * cdz; cov[8] += w * cdz * cdz;
        // Analytic triangle covariance about the triangle centroid: A/12 * sum (v_i - g)(v_i - g)^T.
        const f = w / 12;
        for (const o of [ia, ib, ic]) {
          const vx = verts[o] - gx, vy = verts[o + 1] - gy, vz = verts[o + 2] - gz;
          cov[0] += f * vx * vx; cov[1] += f * vx * vy; cov[2] += f * vx * vz;
          cov[4] += f * vy * vy; cov[5] += f * vy * vz; cov[8] += f * vz * vz;
        }
      }
      if (wSum > 0) for (let i = 0; i < 9; i++) cov[i] /= wSum;
      cov[3] = cov[1]; cov[6] = cov[2]; cov[7] = cov[5];
      const eig = eigenSym3(cov);
      const e0 = eig[0].slice(), e1 = eig[1].slice();
      let e2 = eig[2].slice();
      // Canonical signs for deterministic axes.
      if (typeIsColumnLike(type) || Math.abs(e0[2]) > 0.85) {
        if (e0[2] < 0) { e0[0] = -e0[0]; e0[1] = -e0[1]; e0[2] = -e0[2]; }
      } else {
        const dom = Math.abs(e0[0]) >= Math.abs(e0[1]) ? 0 : 1;
        if (e0[dom] < 0) { e0[0] = -e0[0]; e0[1] = -e0[1]; e0[2] = -e0[2]; }
      }
      // Make e1 orthogonal to e0 and deterministic.
      let d01 = dot3(e0[0], e0[1], e0[2], e1[0], e1[1], e1[2]);
      e1[0] -= e0[0] * d01; e1[1] -= e0[1] * d01; e1[2] -= e0[2] * d01;
      let l1 = Math.hypot(e1[0], e1[1], e1[2]);
      if (l1 < 1e-8) {
        // Degenerate covariance: pick an arbitrary perpendicular.
        const ref = Math.abs(e0[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
        e1 = [e0[1] * ref[2] - e0[2] * ref[1], e0[2] * ref[0] - e0[0] * ref[2], e0[0] * ref[1] - e0[1] * ref[0]];
        l1 = Math.hypot(e1[0], e1[1], e1[2]) || 1;
      }
      e1[0] /= l1; e1[1] /= l1; e1[2] /= l1;
      const dom1 = Math.abs(e1[0]) >= Math.abs(e1[1]) && Math.abs(e1[0]) >= Math.abs(e1[2]) ? 0 : Math.abs(e1[1]) >= Math.abs(e1[2]) ? 1 : 2;
      if (e1[dom1] < 0) { e1[0] = -e1[0]; e1[1] = -e1[1]; e1[2] = -e1[2]; }
      e2 = [
        e0[1] * e1[2] - e0[2] * e1[1],
        e0[2] * e1[0] - e0[0] * e1[2],
        e0[0] * e1[1] - e0[1] * e1[0]
      ];
      const ext = [];
      for (const ax of [e0, e1, e2]) {
        let lo = Infinity, hi = -Infinity;
        for (let i = 0; i < nLocal; i++) {
          const proj = verts[i * 3] * ax[0] + verts[i * 3 + 1] * ax[1] + verts[i * 3 + 2] * ax[2];
          if (proj < lo) lo = proj; if (proj > hi) hi = proj;
        }
        ext.push(Math.max(0, hi - lo));
      }
      // Center in world coordinates; tRange along long axis.
      const center = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
      let tMin = Infinity, tMax = -Infinity;
      for (let i = 0; i < nLocal; i++) {
        const proj = (verts[i * 3] - center[0]) * e0[0] + (verts[i * 3 + 1] - center[1]) * e0[1] + (verts[i * 3 + 2] - center[2]) * e0[2];
        if (proj < tMin) tMin = proj; if (proj > tMax) tMax = proj;
      }
      const axes = { long: e0, mid: e1, short: e2, extents: ext, center, tMin, tMax };
      const category = classifyCategory(type, axes);
      const member = {
        index: members.length,
        id: ident.id,
        elementId: elemId,
        expressId: elemId,
        guid: ident.guid,
        mark: ident.mark,
        name: ident.name || String(elem.name || ''),
        section: String(elem.kind || ''),
        description: String(elem.about || ''),
        type,
        className: cls.name || null,
        category,
        geometryId: `${type}:${v0}:${v1 - v0}`,
        excluded: memberExcluded,
        bounds: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ], center },
        axes,
        vertexCount: nLocal,
        triangleCount: T,
        areaSquareMeters: totalArea,
        verts, tris, normals, areas, triCum,
        bvh: memberExcluded ? null : buildMemberBVH(verts, tris, normals),
        acc: null
      };
      if (!member.bvh) member.triAreas = areas;
      members.push(member);
    }
  }
  return { members, excluded };
}

function typeIsColumnLike(type) { return /column|pillar/i.test(String(type || '')); }

/* ---------- Spatial grids ---------- */

function buildMemberGrid(members, associationRadius, modelMin, modelMax) {
  const cell = Math.max(associationRadius * 2, 0.25);
  let nx = Math.max(1, Math.ceil((modelMax[0] - modelMin[0] + 2 * associationRadius) / cell) || 1);
  let ny = Math.max(1, Math.ceil((modelMax[1] - modelMin[1] + 2 * associationRadius) / cell) || 1);
  let nz = Math.max(1, Math.ceil((modelMax[2] - modelMin[2] + 2 * associationRadius) / cell) || 1);
  const limit = 6e6;
  let cellSize = cell;
  while (nx * ny * nz > limit) {
    cellSize *= 1.5;
    nx = Math.max(1, Math.ceil((modelMax[0] - modelMin[0] + 2 * associationRadius) / cellSize) || 1);
    ny = Math.max(1, Math.ceil((modelMax[1] - modelMin[1] + 2 * associationRadius) / cellSize) || 1);
    nz = Math.max(1, Math.ceil((modelMax[2] - modelMin[2] + 2 * associationRadius) / cellSize) || 1);
  }
  const origin = [modelMin[0] - associationRadius, modelMin[1] - associationRadius, modelMin[2] - associationRadius];
  const cells = new Map();
  const keyOf = (ix, iy, iz) => ix + nx * (iy + ny * iz);
  for (const m of members) {
    if (m.excluded) continue;
    const x0 = Math.max(0, Math.floor((m.bounds.min[0] - associationRadius - origin[0]) / cellSize));
    const y0 = Math.max(0, Math.floor((m.bounds.min[1] - associationRadius - origin[1]) / cellSize));
    const z0 = Math.max(0, Math.floor((m.bounds.min[2] - associationRadius - origin[2]) / cellSize));
    const x1 = Math.min(nx - 1, Math.floor((m.bounds.max[0] + associationRadius - origin[0]) / cellSize));
    const y1 = Math.min(ny - 1, Math.floor((m.bounds.max[1] + associationRadius - origin[1]) / cellSize));
    const z1 = Math.min(nz - 1, Math.floor((m.bounds.max[2] + associationRadius - origin[2]) / cellSize));
    for (let iz = z0; iz <= z1; iz++) for (let iy = y0; iy <= y1; iy++) for (let ix = x0; ix <= x1; ix++) {
      const key = keyOf(ix, iy, iz);
      let arr = cells.get(key);
      if (!arr) { arr = []; cells.set(key, arr); }
      arr.push(m);
    }
  }
  return {
    cellSize, nx, ny, nz, origin, cells, keyOf,
    candidates(px, py, pz, out) {
      out.length = 0;
      const ix = Math.floor((px - origin[0]) / cellSize), iy = Math.floor((py - origin[1]) / cellSize), iz = Math.floor((pz - origin[2]) / cellSize);
      if (ix < 0 || iy < 0 || iz < 0 || ix >= nx || iy >= ny || iz >= nz) return out;
      const arr = cells.get(keyOf(ix, iy, iz));
      if (arr) for (let i = 0; i < arr.length; i++) out.push(arr[i]);
      return out;
    }
  };
}

function buildPointGrids(points, count, modelMin, modelMax, coverageRadius, observationRadius) {
  // points: Float64Array xyz triples in steel-local meters (transformed).
  const covOrigin = [modelMin[0] - coverageRadius, modelMin[1] - coverageRadius, modelMin[2] - coverageRadius];
  const covNx = Math.max(1, Math.ceil((modelMax[0] - modelMin[0] + 2 * coverageRadius) / coverageRadius) || 1);
  const covNy = Math.max(1, Math.ceil((modelMax[1] - modelMin[1] + 2 * coverageRadius) / coverageRadius) || 1);
  const covNz = Math.max(1, Math.ceil((modelMax[2] - modelMin[2] + 2 * coverageRadius) / coverageRadius) || 1);
  const covHead = new Map();
  const covNext = new Int32Array(count).fill(-1);
  const obsOrigin = [modelMin[0] - observationRadius, modelMin[1] - observationRadius, modelMin[2] - observationRadius];
  const obsNx = Math.max(1, Math.ceil((modelMax[0] - modelMin[0] + 2 * observationRadius) / observationRadius) || 1);
  const obsNy = Math.max(1, Math.ceil((modelMax[1] - modelMin[1] + 2 * observationRadius) / observationRadius) || 1);
  const obsNz = Math.max(1, Math.ceil((modelMax[2] - modelMin[2] + 2 * observationRadius) / observationRadius) || 1);
  const obsCells = new Map();
  const covKey = (ix, iy, iz) => ix + covNx * (iy + covNy * iz);
  const obsKey = (ix, iy, iz) => ix + obsNx * (iy + obsNy * iz);
  const covX0 = modelMin[0] - coverageRadius, covY0 = modelMin[1] - coverageRadius, covZ0 = modelMin[2] - coverageRadius;
  const covX1 = modelMax[0] + coverageRadius, covY1 = modelMax[1] + coverageRadius, covZ1 = modelMax[2] + coverageRadius;
  const obsX0 = modelMin[0] - observationRadius, obsY0 = modelMin[1] - observationRadius, obsZ0 = modelMin[2] - observationRadius;
  const obsX1 = modelMax[0] + observationRadius, obsY1 = modelMax[1] + observationRadius, obsZ1 = modelMax[2] + observationRadius;
  for (let i = 0; i < count; i++) {
    const x = points[i * 3], y = points[i * 3 + 1], z = points[i * 3 + 2];
    if (x >= covX0 && x <= covX1 && y >= covY0 && y <= covY1 && z >= covZ0 && z <= covZ1) {
      const ix = clamp(Math.floor((x - covOrigin[0]) / coverageRadius), 0, covNx - 1);
      const iy = clamp(Math.floor((y - covOrigin[1]) / coverageRadius), 0, covNy - 1);
      const iz = clamp(Math.floor((z - covOrigin[2]) / coverageRadius), 0, covNz - 1);
      const key = covKey(ix, iy, iz);
      covNext[i] = covHead.get(key) ?? -1;
      covHead.set(key, i);
    }
    if (x >= obsX0 && x <= obsX1 && y >= obsY0 && y <= obsY1 && z >= obsZ0 && z <= obsZ1) {
      const ix = clamp(Math.floor((x - obsOrigin[0]) / observationRadius), 0, obsNx - 1);
      const iy = clamp(Math.floor((y - obsOrigin[1]) / observationRadius), 0, obsNy - 1);
      const iz = clamp(Math.floor((z - obsOrigin[2]) / observationRadius), 0, obsNz - 1);
      const key = obsKey(ix, iy, iz);
      obsCells.set(key, (obsCells.get(key) || 0) + 1);
    }
  }
  const coverageRadiusSq = coverageRadius * coverageRadius;
  return {
    hasPointWithinRadius(px, py, pz, radius = coverageRadius) {
      const cell = coverageRadius;
      const ix = Math.floor((px - covOrigin[0]) / cell), iy = Math.floor((py - covOrigin[1]) / cell), iz = Math.floor((pz - covOrigin[2]) / cell);
      const radiusSq = radius * radius;
      for (let dz = -1; dz <= 1; dz++) {
        const cz = iz + dz; if (cz < 0 || cz >= covNz) continue;
        for (let dy = -1; dy <= 1; dy++) {
          const cy = iy + dy; if (cy < 0 || cy >= covNy) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const cx = ix + dx; if (cx < 0 || cx >= covNx) continue;
            let p = covHead.get(covKey(cx, cy, cz));
            while (p !== undefined && p >= 0) {
              const ex = points[p * 3] - px, ey = points[p * 3 + 1] - py, ez = points[p * 3 + 2] - pz;
              if (ex * ex + ey * ey + ez * ez <= radiusSq) return true;
              p = covNext[p];
            }
          }
        }
      }
      return false;
    },
    countNearBox(min, max, radius = observationRadius) {
      const x0 = Math.max(0, Math.floor((min[0] - radius - obsOrigin[0]) / observationRadius));
      const y0 = Math.max(0, Math.floor((min[1] - radius - obsOrigin[1]) / observationRadius));
      const z0 = Math.max(0, Math.floor((min[2] - radius - obsOrigin[2]) / observationRadius));
      const x1 = Math.min(obsNx - 1, Math.floor((max[0] + radius - obsOrigin[0]) / observationRadius));
      const y1 = Math.min(obsNy - 1, Math.floor((max[1] + radius - obsOrigin[1]) / observationRadius));
      const z1 = Math.min(obsNz - 1, Math.floor((max[2] + radius - obsOrigin[2]) / observationRadius));
      let total = 0, visited = 0;
      for (let iz = z0; iz <= z1; iz++) for (let iy = y0; iy <= y1; iy++) for (let ix = x0; ix <= x1; ix++) {
        if (++visited > 300000) return total;
        total += obsCells.get(obsKey(ix, iy, iz)) || 0;
      }
      return total;
    }
  };
}

/* ---------- Deterministic spatially balanced point sampling ---------- */

export function selectSpatialSampleIndices(points, maxPoints, seed = 1337) {
  const n = Math.floor(points.length / 3);
  if (n <= maxPoints) {
    const all = new Uint32Array(n);
    for (let i = 0; i < n; i++) all[i] = i;
    return { indices: all, sampled: false };
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = points[i * 3], y = points[i * 3 + 1], z = points[i * 3 + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const sx = Math.max(maxX - minX, 1e-9), sy = Math.max(maxY - minY, 1e-9), sz = Math.max(maxZ - minZ, 1e-9);
  const targetCells = Math.max(64, Math.min(maxPoints, Math.floor(n / 2), 1200000));
  let cell = Math.cbrt((sx * sy * sz) / targetCells);
  cell = Math.max(cell, Math.max(sx, sy, sz) / 220);
  let nx = Math.max(1, Math.ceil(sx / cell)), ny = Math.max(1, Math.ceil(sy / cell)), nz = Math.max(1, Math.ceil(sz / cell));
  while (nx * ny * nz > 2400000) {
    cell *= 1.35;
    nx = Math.max(1, Math.ceil(sx / cell)); ny = Math.max(1, Math.ceil(sy / cell)); nz = Math.max(1, Math.ceil(sz / cell));
  }
  const cellCount = nx * ny * nz;
  const counts = new Int32Array(cellCount);
  const cellOf = k => {
    const x = points[k * 3], y = points[k * 3 + 1], z = points[k * 3 + 2];
    const ix = Math.min(nx - 1, Math.floor((x - minX) / cell));
    const iy = Math.min(ny - 1, Math.floor((y - minY) / cell));
    const iz = Math.min(nz - 1, Math.floor((z - minZ) / cell));
    return ix + nx * (iy + ny * iz);
  };
  for (let i = 0; i < n; i++) counts[cellOf(i)]++;
  let occupied = 0;
  for (let k = 0; k < cellCount; k++) if (counts[k] > 0) occupied++;
  // Counting-sort points by cell so each occupied cell is a contiguous run.
  const starts = new Int32Array(cellCount + 1);
  for (let k = 0; k < cellCount; k++) starts[k + 1] = starts[k] + counts[k];
  const cursor = starts.slice(0, cellCount);
  const order = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const k = cellOf(i);
    order[cursor[k]++] = i;
  }
  const perCell = Math.max(1, Math.ceil(maxPoints / Math.max(1, occupied)));
  const hashes = new Uint32Array(n);
  for (let i = 0; i < n; i++) hashes[i] = hashIndex(i, seed);
  const chosen = [];
  for (let k = 0; k < cellCount; k++) {
    const count = counts[k];
    if (!count) continue;
    const start = starts[k];
    if (count <= perCell) {
      for (let j = 0; j < count; j++) chosen.push([hashes[order[start + j]], order[start + j]]);
      continue;
    }
    // Pick the perCell points with the lowest deterministic hash by binary search over the 32-bit hash threshold.
    let lo = 0, hi = 0xFFFFFFFF;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      let c = 0;
      for (let j = 0; j < count; j++) if (hashes[order[start + j]] <= mid) c++;
      if (c >= perCell) hi = mid; else lo = mid + 1;
    }
    const threshold = lo;
    let taken = 0;
    const ties = [];
    for (let j = 0; j < count; j++) {
      const idx = order[start + j], h = hashes[idx];
      if (h < threshold) { chosen.push([h, idx]); taken++; }
      else if (h === threshold) ties.push(idx);
    }
    if (taken < perCell) {
      ties.sort((a, b) => a - b);
      for (let j = 0; j < ties.length && taken < perCell; j++, taken++) chosen.push([threshold, ties[j]]);
    }
  }
  chosen.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const take = chosen.slice(0, maxPoints).map(c => c[1]).sort((a, b) => a - b);
  return { indices: Uint32Array.from(take), sampled: true };
}

/* ---------- Point transform ---------- */

function applyMat4ColumnMajor(m, x, y, z, out) {
  if (!m) { out[0] = x; out[1] = y; out[2] = z; return; }
  out[0] = m[0] * x + m[4] * y + m[8] * z + m[12];
  out[1] = m[1] * x + m[5] * y + m[9] * z + m[13];
  out[2] = m[2] * x + m[6] * y + m[10] * z + m[14];
}

/* ---------- Member accumulator and statistics ---------- */

function createNormalAccum() {
  return { count: 0, a00: 0, a01: 0, a02: 0, a11: 0, a12: 0, a22: 0, b0: 0, b1: 0, b2: 0, sumSq: 0 };
}

function addNormalEquation(acc, nx, ny, nz, signed) {
  acc.count++;
  acc.a00 += nx * nx; acc.a01 += nx * ny; acc.a02 += nx * nz;
  acc.a11 += ny * ny; acc.a12 += ny * nz; acc.a22 += nz * nz;
  acc.b0 += nx * signed; acc.b1 += ny * signed; acc.b2 += nz * signed;
  acc.sumSq += signed * signed;
}

function solveNormalAccum(acc, minEvidence) {
  if (!acc || acc.count < minEvidence) {
    return { available: false, vector: [null, null, null], observable: [false, false, false], count: acc?.count || 0, rank: 0, dispersion: null };
  }
  const A = [acc.a00, acc.a01, acc.a02, acc.a01, acc.a11, acc.a12, acc.a02, acc.a12, acc.a22];
  const b = [acc.b0, acc.b1, acc.b2];
  const eig = eigenSym3Full(A);
  const maxVal = Math.max(0, eig.values[0] || 0);
  const tol = Math.max(maxVal * 1e-8, 1e-14);
  const t = [0, 0, 0];
  const rowProj = [0, 0, 0];
  let rank = 0;
  for (let i = 0; i < 3; i++) {
    const lam = eig.values[i], vec = eig.vectors[i];
    if (lam > tol) {
      rank++;
      const c = (vec[0] * b[0] + vec[1] * b[1] + vec[2] * b[2]) / lam;
      t[0] += c * vec[0]; t[1] += c * vec[1]; t[2] += c * vec[2];
      for (let a = 0; a < 3; a++) rowProj[a] += vec[a] * vec[a];
    }
  }
  if (rank === 0) {
    return { available: false, vector: [null, null, null], observable: [false, false, false], count: acc.count, rank: 0, dispersion: null };
  }
  const observable = rowProj.map(v => v >= 1 - 1e-6);
  // Residual dispersion: signed - n·t.
  const At = [
    A[0] * t[0] + A[1] * t[1] + A[2] * t[2],
    A[3] * t[0] + A[4] * t[1] + A[5] * t[2],
    A[6] * t[0] + A[7] * t[1] + A[8] * t[2]
  ];
  const residual = Math.max(0, acc.sumSq - 2 * (t[0] * b[0] + t[1] * b[1] + t[2] * b[2]) + (t[0] * At[0] + t[1] * At[1] + t[2] * At[2]));
  return {
    available: true,
    vector: [t[0], t[1], t[2]],
    observable,
    count: acc.count,
    rank,
    eigenValues: eig.values,
    dispersion: Math.sqrt(residual / acc.count)
  };
}

function ensureAcc(member, settings) {
  if (!member.acc) {
    member.acc = {
      cellSize: settings.densityCellMeters,
      confidentCount: 0,
      ambiguousCount: 0,
      cells: new Map(),
      normal: createNormalAccum(),
      bands: Array.from({ length: 4 }, () => ({ count: 0, tSum: 0, sideCount: 0, sideTSum: 0, normal: createNormalAccum() })),
      minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity
    };
  } else if (Number.isFinite(settings?.densityCellMeters)) {
    member.acc.cellSize = settings.densityCellMeters;
  }
  return member.acc;
}

function accumulateConfident(member, px, py, pz, qx, qy, qz, nx, ny, nz, signed, settings) {
  const acc = ensureAcc(member, settings);
  acc.confidentCount++;
  if (px < acc.minX) acc.minX = px; if (px > acc.maxX) acc.maxX = px;
  if (py < acc.minY) acc.minY = py; if (py > acc.maxY) acc.maxY = py;
  if (pz < acc.minZ) acc.minZ = pz; if (pz > acc.maxZ) acc.maxZ = pz;
  const cell = acc.cellSize;
  const bmin = member.bounds.min;
  const ix = Math.floor((px - bmin[0]) / cell), iy = Math.floor((py - bmin[1]) / cell), iz = Math.floor((pz - bmin[2]) / cell);
  const key = (ix * 65536 + iy) * 65536 + iz;
  let c = acc.cells.get(key);
  if (!c) { c = [0, 0, 0, 0]; acc.cells.set(key, c); }
  c[0]++; c[1] += signed; c[2] += signed * signed; c[3] += Math.abs(signed);
  addNormalEquation(acc.normal, nx, ny, nz, signed);
  const axLong = member.axes.long, ctr = member.bounds.center;
  const t = (px - ctr[0]) * axLong[0] + (py - ctr[1]) * axLong[1] + (pz - ctr[2]) * axLong[2];
  const span = Math.max(1e-9, member.axes.tMax - member.axes.tMin);
  const u = clamp((t - member.axes.tMin) / span, 0, 0.999999);
  const band = acc.bands[Math.min(3, Math.floor(u * 4))];
  band.count++; band.tSum += t;
  if (Math.abs(nz) < 0.5) { band.sideCount++; band.sideTSum += t; }
  addNormalEquation(band.normal, nx, ny, nz, signed);
}

function accumulateAmbiguous(member, settings) {
  const acc = ensureAcc(member, settings);
  acc.ambiguousCount++;
}

function computeStatsFromAcc(acc, toleranceMeters) {
  const means = [];
  const absMeans = [];
  for (const c of acc.cells.values()) if (c[0] > 0) {
    means.push(c[1] / c[0]);
    absMeans.push(c[3] / c[0]);
  }
  means.sort((a, b) => a - b);
  absMeans.sort((a, b) => a - b);
  const count = means.length;
  let sum = 0, sq = 0;
  for (const v of means) { sum += v; sq += v * v; }
  const mean = count ? sum / count : 0;
  const rms = count ? Math.sqrt(sq / count) : 0;
  const median = percentileSorted(means, 0.5);
  const p05 = percentileSorted(means, 0.05);
  const p95 = percentileSorted(means, 0.95);
  const min = count ? means[0] : 0, max = count ? means[count - 1] : 0;
  const p95Abs = percentileSorted(absMeans, 0.95);
  const maxAbs = count ? absMeans[count - 1] : 0;
  const meanAbs = count ? absMeans.reduce((a, b) => a + b, 0) / count : 0;
  let variance = 0;
  for (const v of means) variance += (v - mean) * (v - mean);
  const stddev = count ? Math.sqrt(variance / count) : 0;
  const directionEps = Math.max(1e-9, p95Abs * 0.02);
  let positiveCells = 0, negativeCells = 0;
  for (const v of means) {
    if (v > directionEps) positiveCells++;
    else if (v < -directionEps) negativeCells++;
  }
  const direction = positiveCells && negativeCells ? 'mixed' : positiveCells ? 'positive' : negativeCells ? 'negative' : 'none';
  return {
    sampleCount: count,
    pointCount: acc.confidentCount,
    supportCells: acc.cells.size,
    mean, median, rms, p05, p95, p95Abs, meanAbs, min, max, maxAbs, stddev,
    positiveCells, negativeCells, direction,
    toleranceMeters
  };
}

function displacementFromAcc(acc, settings) {
  const sol = solveNormalAccum(acc.normal, settings.minAxisEvidence);
  const axis = i => {
    const ok = sol.available && sol.observable[i];
    return {
      available: ok,
      meters: ok ? sol.vector[i] : null,
      evidencePoints: acc.normal.count,
      dispersionMeters: sol.dispersion,
      reason: ok ? undefined : 'Insufficient independent surface-normal evidence along this axis.'
    };
  };
  return {
    x: axis(0),
    y: axis(1),
    z: axis(2),
    vectorMeters: sol.available ? sol.vector : null,
    observableAxes: sol.observable,
    rank: sol.rank,
    residualDispersionMeters: sol.dispersion,
    evidencePoints: acc.normal.count
  };
}

function buildPlumbness(member, acc, settings, coverage) {
  const isVertical = member.category === 'column' || (Math.abs(member.axes.long[2]) > 0.85 && member.axes.extents[0] > 2 * Math.max(member.axes.extents[1], member.axes.extents[2]));
  if (!isVertical) return null;
  const bottom = acc.bands[0], top = acc.bands[3];
  const minBand = Math.max(4, Math.floor(settings.minAxisEvidence / 2));
  const height = member.axes.tMax - member.axes.tMin;
  const solB = solveNormalAccum(bottom.normal, minBand);
  const solT = solveNormalAccum(top.normal, minBand);
  if (!solB.available || !solT.available || bottom.count < minBand || top.count < minBand) {
    return {
      available: false, source: null, leanMeters: null, extrapolatedTopOffsetMeters: null, topOffsetMeters: null, tiltDeg: null,
      modelHeightMeters: height,
      bandEvidence: [bottom.count, top.count],
      uncertaintyMeters: null,
      confidence: { level: 'none', score: 0 },
      reason: 'Insufficient surface-normal evidence in upper and lower column bands.'
    };
  }
  const dx = solB.observable[0] && solT.observable[0] ? solT.vector[0] - solB.vector[0] : null;
  const dy = solB.observable[1] && solT.observable[1] ? solT.vector[1] - solB.vector[1] : null;
  if (dx == null && dy == null) {
    return {
      available: false, source: null, leanMeters: null, extrapolatedTopOffsetMeters: null, topOffsetMeters: null, tiltDeg: null,
      modelHeightMeters: height, bandEvidence: [bottom.count, top.count],
      uncertaintyMeters: null,
      confidence: { level: 'none', score: 0 },
      reason: 'Horizontal column displacement is not observable from the scanned surfaces.'
    };
  }
  const leanMeters = Math.hypot(dx ?? 0, dy ?? 0);
  const tBottom = bottom.sideCount >= minBand && bottom.count ? bottom.sideTSum / bottom.sideCount : bottom.count ? bottom.tSum / bottom.count : 0;
  const tTop = top.sideCount >= minBand && top.count ? top.sideTSum / top.sideCount : top.count ? top.tSum / top.count : 0;
  const dt = tTop - tBottom;
  const slope = dt > 1e-6 ? leanMeters / dt : 0;
  const extrapolatedTopOffsetMeters = slope * height;
  const horizAxis = Math.abs(member.axes.mid[2]) <= Math.abs(member.axes.short[2]) ? member.axes.mid : member.axes.short;
  const rotatedCrossSection = Math.min(Math.abs(horizAxis[0]), Math.abs(horizAxis[1])) > 0.15;
  const dispersionTerm = Math.sqrt(((solB.dispersion || 0) ** 2) / Math.max(1, bottom.count) + ((solT.dispersion || 0) ** 2) / Math.max(1, top.count));
  const samplingTerm = dt > 1e-6 ? dispersionTerm * height / dt * 2 : 0;
  const rotatedTerm = rotatedCrossSection ? 0.10 * Math.abs(extrapolatedTopOffsetMeters) : 0;
  const uncertaintyMeters = Math.hypot(samplingTerm, rotatedTerm);
  const solveConfidence = clamp(Math.min(bottom.count, top.count) / Math.max(1, minBand * 4), 0, 1);
  const confidenceScore = Math.round(clamp(solveConfidence * (rotatedCrossSection ? 0.65 : 1), 0, 1) * 1000) / 1000;
  return {
    available: true,
    source: 'surface-normal',
    leanMeters,
    extrapolatedTopOffsetMeters,
    topOffsetMeters: [dx, dy],
    componentsAvailable: [dx != null, dy != null],
    modelHeightMeters: height,
    bandSeparationMeters: dt,
    slope,
    tiltDeg: Math.atan(slope) * 180 / Math.PI,
    bandEvidence: [bottom.count, top.count],
    uncertaintyMeters,
    rotatedCrossSection,
    confidence: {
      level: rotatedCrossSection ? 'medium' : confidenceScore >= 0.6 ? 'high' : confidenceScore >= 0.3 ? 'medium' : 'low',
      score: confidenceScore,
      note: rotatedCrossSection
        ? 'Cross-section is rotated relative to world axes; band translations near face edges can understate lean by up to about 10%.'
        : null
    }
  };
}

function buildElevation(member, acc, settings, coverage) {
  const disp = displacementFromAcc(acc, settings);
  const zDisp = disp.z;
  const modelTop = member.bounds.max[2], modelBottom = member.bounds.min[2];
  const observedMax = acc.confidentCount ? acc.maxZ : null;
  const observedMin = acc.confidentCount ? acc.minZ : null;
  const topDelta = observedMax == null ? null : observedMax - modelTop;
  const bottomDelta = observedMin == null ? null : observedMin - modelBottom;
  const orientation = coverage?.byOrientation || null;
  const extentPlausible = topDelta != null && bottomDelta != null
    && Math.abs(topDelta) <= settings.associationRadiusMeters * 1.5
    && Math.abs(bottomDelta) <= settings.associationRadiusMeters * 1.5
    && (!orientation || (orientation.topSupported > 0 && orientation.bottomSupported > 0))
    && (Math.sign(topDelta) === Math.sign(bottomDelta) || Math.abs(topDelta) <= settings.toleranceMeters || Math.abs(bottomDelta) <= settings.toleranceMeters);
  const extentDelta = topDelta != null && bottomDelta != null ? (topDelta + bottomDelta) / 2 : null;
  const useExtent = extentPlausible && (zDisp.available ? Math.abs(extentDelta - zDisp.meters) <= Math.max(settings.toleranceMeters, 0.5 * Math.abs(extentDelta)) : true);
  const deltaZ = useExtent ? extentDelta : (zDisp.available ? zDisp.meters : null);
  return {
    available: deltaZ != null,
    deltaZMeters: deltaZ,
    source: useExtent ? 'extent' : zDisp.available ? 'surface-normal-axis' : 'unavailable',
    axisDeltaZMeters: zDisp.available ? zDisp.meters : null,
    extentDeltaZMeters: extentPlausible ? extentDelta : null,
    topDeltaMeters: topDelta,
    bottomDeltaMeters: bottomDelta,
    modelBottomMeters: modelBottom,
    modelTopMeters: modelTop,
    observedMinZMeters: observedMin,
    observedMaxZMeters: observedMax,
    evidencePoints: acc.normal.count,
    dispersionMeters: zDisp.dispersionMeters
  };
}

/* ---------- Coverage ---------- */

function sampleSurfacePoints(member, settings, pointGrid) {
  const area = member.areaSquareMeters;
  const n = clamp(Math.ceil(area / (settings.coverageSampleSpacingMeters ** 2)), settings.minCoverageSamples, settings.maxCoverageSamples);
  const rand = mulberry32((hashString(member.id) ^ settings.sampleSeed) >>> 0);
  const cum = member.triCum;
  const total = area;
  const T = member.triangleCount;
  if (T === 0 || total <= 0) return { sampleCount: 0, supportedSamples: 0, fraction: 0, byOrientation: { topSamples: 0, topSupported: 0, bottomSamples: 0, bottomSupported: 0, sideSamples: 0, sideSupported: 0 } };
  let supported = 0;
  const ori = { topSamples: 0, topSupported: 0, bottomSamples: 0, bottomSupported: 0, sideSamples: 0, sideSupported: 0 };
  for (let s = 0; s < n; s++) {
    const r = rand() * total;
    let lo = 0, hi = T - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] < r) lo = mid + 1; else hi = mid;
    }
    const t = lo;
    const ia = member.tris[t * 3] * 3, ib = member.tris[t * 3 + 1] * 3, ic = member.tris[t * 3 + 2] * 3;
    const r1 = Math.sqrt(rand()), r2 = rand();
    const u = 1 - r1, v = r1 * (1 - r2), w = r1 * r2;
    const px = u * member.verts[ia] + v * member.verts[ib] + w * member.verts[ic];
    const py = u * member.verts[ia + 1] + v * member.verts[ib + 1] + w * member.verts[ic + 1];
    const pz = u * member.verts[ia + 2] + v * member.verts[ib + 2] + w * member.verts[ic + 2];
    const hit = pointGrid.hasPointWithinRadius(px, py, pz);
    if (hit) supported++;
    const nz = member.normals[t * 3 + 2];
    if (nz > 0.7) { ori.topSamples++; if (hit) ori.topSupported++; }
    else if (nz < -0.7) { ori.bottomSamples++; if (hit) ori.bottomSupported++; }
    else { ori.sideSamples++; if (hit) ori.sideSupported++; }
  }
  return { sampleCount: n, supportedSamples: supported, fraction: supported / n, byOrientation: ori };
}

/* ---------- Measurement-specific tolerance criteria ---------- */

function criteriaVerdict({ applicable = true, available, reliable, passes }) {
  if (!applicable) return 'not-applicable';
  if (!available) return 'unevaluated';
  if (!reliable) return 'unevaluated';
  return passes ? 'pass' : 'fail';
}

export function buildMemberCriteria({ category, stats, elevation, plumbness, displacement, reliable, settings, unavailableReason = null }) {
  const surfaceAvailable = Boolean(stats && stats.sampleCount > 0);
  const surfaceTol = settings.surfaceToleranceMeters;
  const surfaceMedian = surfaceAvailable ? stats.median : null;
  const surfaceP95Abs = surfaceAvailable ? stats.p95Abs : null;
  const surfaceMeasured = surfaceAvailable ? Math.max(Math.abs(stats.median), stats.p95Abs) : null;
  const surfacePasses = surfaceAvailable && stats.p95Abs <= surfaceTol && Math.abs(stats.median) <= surfaceTol;
  const surfaceDeviation = {
    key: 'surfaceDeviation',
    label: 'Surface deviation',
    applicable: true,
    available: surfaceAvailable,
    evaluated: Boolean(reliable && surfaceAvailable),
    measuredMeters: surfaceMeasured,
    p95AbsMeters: surfaceP95Abs,
    medianMeters: surfaceMedian,
    toleranceMeters: surfaceTol,
    verdict: criteriaVerdict({ available: surfaceAvailable, reliable, passes: surfacePasses }),
    reason: uncoveredReason(unavailableReason, surfaceAvailable, reliable,
      surfacePasses
        ? `95th percentile |deviation| ${formatInspectionLength(surfaceP95Abs, 'in')} and median ${formatInspectionLength(surfaceMedian, 'in')} are within surface tolerance ${formatInspectionLength(surfaceTol, 'in')}.`
        : `Surface deviation exceeds tolerance: p95 |deviation| ${formatInspectionLength(surfaceP95Abs, 'in')}, median ${formatInspectionLength(surfaceMedian, 'in')}, tolerance ${formatInspectionLength(surfaceTol, 'in')}.`)
  };

  const beamApplicable = category === 'beam';
  const elevAvailable = Boolean(elevation?.available && Number.isFinite(elevation.deltaZMeters));
  const elevTol = settings.elevationToleranceMeters;
  const elevMeasured = elevAvailable ? Math.abs(elevation.deltaZMeters) : null;
  const elevPasses = elevAvailable && elevMeasured <= elevTol;
  const beamElevation = {
    key: 'beamElevation',
    label: 'Beam elevation',
    applicable: beamApplicable,
    available: elevAvailable,
    evaluated: Boolean(beamApplicable && elevAvailable && reliable),
    measuredMeters: elevMeasured,
    signedMeters: elevAvailable ? elevation.deltaZMeters : null,
    toleranceMeters: elevTol,
    source: elevation?.source ?? null,
    verdict: criteriaVerdict({ applicable: beamApplicable, available: elevAvailable, reliable, passes: elevPasses }),
    reason: !beamApplicable
      ? 'Not applicable to this member category.'
      : uncoveredReason(unavailableReason, elevAvailable, reliable,
        elevPasses
          ? `Elevation ${formatInspectionLength(elevation?.deltaZMeters, 'in')} is within tolerance ${formatInspectionLength(elevTol, 'in')}.`
          : `Elevation ${formatInspectionLength(elevation?.deltaZMeters, 'in')} exceeds tolerance ${formatInspectionLength(elevTol, 'in')}.`)
  };

  const colApplicable = category === 'column';
  const plumbAvailable = Boolean(plumbness?.available && Number.isFinite(plumbness.extrapolatedTopOffsetMeters));
  const plumbTol = settings.plumbnessToleranceMeters;
  const plumbMeasured = plumbAvailable ? Math.abs(plumbness.extrapolatedTopOffsetMeters) : null;
  const plumbPasses = plumbAvailable && plumbMeasured <= plumbTol;
  const columnPlumbness = {
    key: 'columnPlumbness',
    label: 'Column plumbness',
    applicable: colApplicable,
    available: plumbAvailable,
    evaluated: Boolean(colApplicable && plumbAvailable && reliable),
    measuredMeters: plumbMeasured,
    signedMeters: plumbAvailable ? plumbness.extrapolatedTopOffsetMeters : null,
    toleranceMeters: plumbTol,
    source: plumbness?.source ?? null,
    uncertaintyMeters: plumbness?.uncertaintyMeters ?? null,
    confidence: plumbness?.confidence ?? null,
    verdict: criteriaVerdict({ applicable: colApplicable, available: plumbAvailable, reliable, passes: plumbPasses }),
    reason: !colApplicable
      ? 'Not applicable to this member category.'
      : uncoveredReason(unavailableReason, plumbAvailable, reliable,
        plumbPasses
          ? `Plumbness ${formatInspectionLength(plumbMeasured, 'in')} is within tolerance ${formatInspectionLength(plumbTol, 'in')}.`
          : `Plumbness ${formatInspectionLength(plumbMeasured, 'in')} exceeds tolerance ${formatInspectionLength(plumbTol, 'in')}.`)
  };

  const dispTol = settings.displacementToleranceMeters;
  const axes = {};
  let anyAxis = false, allPass = true, worstAbs = 0, worstAxis = null, worstSigned = null;
  for (const axis of ['x', 'y', 'z']) {
    const ax = displacement?.[axis];
    const available = Boolean(ax?.available && Number.isFinite(ax.meters));
    if (available) {
      anyAxis = true;
      const abs = Math.abs(ax.meters);
      if (abs > worstAbs) { worstAbs = abs; worstAxis = axis; worstSigned = ax.meters; }
      if (abs > dispTol) allPass = false;
    }
    axes[axis] = {
      axis,
      available,
      evaluated: Boolean(available && reliable),
      meters: available ? ax.meters : null,
      absMeters: available ? Math.abs(ax.meters) : null,
      toleranceMeters: dispTol,
      exceeds: available ? Math.abs(ax.meters) > dispTol : null,
      verdict: available && reliable ? (Math.abs(ax.meters) > dispTol ? 'fail' : 'pass') : 'unevaluated',
      reason: available ? undefined : (ax?.reason || 'Insufficient independent surface-normal evidence along this axis.')
    };
  }
  const dispPasses = anyAxis && allPass;
  const directionalDisplacement = {
    key: 'directionalDisplacement',
    label: 'Directional displacement',
    applicable: true,
    available: anyAxis,
    evaluated: Boolean(anyAxis && reliable),
    measuredMeters: anyAxis ? worstAbs : null,
    signedMeters: anyAxis ? worstSigned : null,
    worstAxis,
    toleranceMeters: dispTol,
    axes,
    observableAxes: displacement?.observableAxes ? displacement.observableAxes.slice() : [false, false, false],
    verdict: criteriaVerdict({ available: anyAxis, reliable, passes: dispPasses }),
    reason: uncoveredReason(unavailableReason, anyAxis, reliable,
      dispPasses
        ? `Largest observable axis displacement ${formatInspectionLength(worstAbs, 'in')} is within tolerance ${formatInspectionLength(dispTol, 'in')}.`
        : `Directional displacement on ${worstAxis || 'an observable axis'} ${formatInspectionLength(worstSigned, 'in')} exceeds tolerance ${formatInspectionLength(dispTol, 'in')}.`)
  };

  return {
    surfaceDeviation,
    beamElevation,
    columnPlumbness,
    directionalDisplacement,
    overall: {
      evaluated: reliable,
      verdict: reliable
        ? (surfaceDeviation.verdict === 'fail' || beamElevation.verdict === 'fail' || columnPlumbness.verdict === 'fail' || directionalDisplacement.verdict === 'fail' ? 'fail' : 'pass')
        : 'unevaluated',
      failing: reliable
        ? [surfaceDeviation, beamElevation, columnPlumbness, directionalDisplacement].filter(c => c.verdict === 'fail').map(c => c.key)
        : []
    }
  };
}

function uncoveredReason(unavailableReason, available, reliable, evaluatedReason) {
  if (unavailableReason) return unavailableReason;
  if (!available) return 'No reliable evidence for this measurement; left unevaluated.';
  if (!reliable) return 'Member coverage, support or correspondence does not support a reliable verdict; left unevaluated.';
  return evaluatedReason;
}

/* ---------- Main entry point ---------- */

export function runInspection(input, options = {}) {
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  const settings = defaultInspectionSettings({ ...(input?.settings || {}), ...(options || {}) });
  const onProgress = settings.onProgress || (() => {});
  const shouldCancel = settings.shouldCancel || (() => false);
  const warnings = [];
  const model = input?.model;
  const cloud = input?.cloud;
  if (!model || !cloud) throw new Error('Inspection requires both model and cloud inputs.');

  const alignmentMatrix = Array.isArray(cloud.transform) || ArrayBuffer.isView(cloud.transform)
    ? Array.from(cloud.transform).map(Number)
    : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const alignmentMeta = input?.alignment && typeof input.alignment === 'object' ? input.alignment : {};
  const modelScale = Number.isFinite(model.unitScale) ? model.unitScale : 1;
  const cloudScale = Number.isFinite(cloud.unitScale) ? cloud.unitScale : 1;

  const buildResult = (extra = {}) => ({
    schema: INSPECTION_SCHEMA,
    algorithmVersion: INSPECTION_ALGORITHM_VERSION,
    status: 'complete',
    model: {
      name: model.name || null,
      units: model.units || 'm',
      origin: Array.isArray(model.origin) ? model.origin.slice() : [0, 0, 0],
      fingerprint: model.fingerprint || null,
      unitScale: modelScale
    },
    cloud: {
      name: cloud.name || null,
      units: cloud.units || 'm',
      origin: Array.isArray(cloud.origin) ? cloud.origin.slice() : [0, 0, 0],
      fingerprint: cloud.fingerprint || null,
      unitScale: cloudScale,
      pointCount: Number.isFinite(cloud.pointCount) ? cloud.pointCount : null,
      totalPoints: Number.isFinite(cloud.totalPoints) ? cloud.totalPoints : null,
      sampling: cloud.sampling && typeof cloud.sampling === 'object' ? { ...cloud.sampling } : null
    },
    alignment: {
      matrix: alignmentMatrix,
      method: alignmentMeta.method ?? null,
      committed: alignmentMeta.committed === true,
      state: alignmentMeta.state ?? null,
      updatedAt: alignmentMeta.updatedAt ?? null,
      snapshotAt: alignmentMeta.snapshotAt ?? null
    },
    config: {
      toleranceMeters: settings.toleranceMeters,
      surfaceToleranceMeters: settings.surfaceToleranceMeters,
      elevationToleranceMeters: settings.elevationToleranceMeters,
      plumbnessToleranceMeters: settings.plumbnessToleranceMeters,
      displacementToleranceMeters: settings.displacementToleranceMeters,
      minCoverage: settings.minCoverage,
      minSupportPoints: settings.minSupportPoints,
      minSupportCells: settings.minSupportCells,
      associationRadiusMeters: settings.associationRadiusMeters,
      coverageRadiusMeters: settings.coverageRadiusMeters,
      observationRadiusMeters: settings.observationRadiusMeters,
      ambiguityMarginMeters: settings.ambiguityMarginMeters,
      ambiguityRatioThreshold: settings.ambiguityRatioThreshold,
      normalAlignThreshold: settings.normalAlignThreshold,
      minAxisEvidence: settings.minAxisEvidence,
      densityCellMeters: settings.densityCellMeters,
      coverageSampleSpacingMeters: settings.coverageSampleSpacingMeters,
      minCoverageSamples: settings.minCoverageSamples,
      maxCoverageSamples: settings.maxCoverageSamples,
      maxAnalysisPoints: settings.maxAnalysisPoints,
      sampleSeed: settings.sampleSeed
    },
    limitations: INSPECTION_LIMITATIONS.slice(),
    warnings,
    ...extra
  });

  onProgress(0.01, 'Building member geometry');
  const excludedIds = options?.excludedIds ?? input?.excludedIds ?? [];
  const { members } = buildMembers(model, excludedIds, settings.sampleSeed);
  let totalTriangles = 0;
  for (const m of members) if (m.bvh) totalTriangles += m.triangleCount;
  if (!members.length) {
    warnings.push('The model contains no inspectable solid elements.');
    return buildResult({ members: [], totals: buildTotals([], [], settings), pointResults: null, timing: { totalMs: elapsed(t0) } });
  }

  // Model bounds.
  let modelMin = [Infinity, Infinity, Infinity], modelMax = [-Infinity, -Infinity, -Infinity];
  for (const m of members) {
    for (let a = 0; a < 3; a++) {
      if (m.bounds.min[a] < modelMin[a]) modelMin[a] = m.bounds.min[a];
      if (m.bounds.max[a] > modelMax[a]) modelMax[a] = m.bounds.max[a];
    }
  }

  onProgress(0.06, 'Reading and transforming scan points');
  const rawPositions = cloud.positions || cloud.pos;
  const rawCount = Math.floor((rawPositions?.length || 0) / 3);
  const sourceIndicesInput = cloud.sourceIndices ? Uint32Array.from(cloud.sourceIndices) : null;
  let sampleSelection;
  if (rawCount > settings.maxAnalysisPoints) {
    sampleSelection = selectSpatialSampleIndices(rawPositions, settings.maxAnalysisPoints, settings.sampleSeed);
  } else {
    const all = new Uint32Array(rawCount);
    for (let i = 0; i < rawCount; i++) all[i] = i;
    sampleSelection = { indices: all, sampled: false };
  }
  const count = sampleSelection.indices.length;
  const transformed = new Float64Array(count * 3);
  const tmp3 = [0, 0, 0];
  for (let j = 0; j < count; j++) {
    const idx = sampleSelection.indices[j];
    let px = rawPositions[idx * 3] * cloudScale, py = rawPositions[idx * 3 + 1] * cloudScale, pz = rawPositions[idx * 3 + 2] * cloudScale;
    applyMat4ColumnMajor(alignmentMatrix, px, py, pz, tmp3);
    transformed[j * 3] = tmp3[0]; transformed[j * 3 + 1] = tmp3[1]; transformed[j * 3 + 2] = tmp3[2];
    if ((j & 0x3fff) === 0) {
      if (shouldCancel()) return cancelledResult(buildResult, settings, model, cloud, alignmentMatrix, t0, warnings);
      if (j) onProgress(0.06 + 0.06 * (j / count), 'Transforming scan points');
    }
  }
  onProgress(0.12, 'Indexing scan and member geometry');
  const memberGrid = buildMemberGrid(members, settings.associationRadiusMeters, modelMin, modelMax);
  const pointGrid = buildPointGrids(transformed, count, modelMin, modelMax, settings.coverageRadiusMeters, settings.observationRadiusMeters);

  // Point association pass.
  onProgress(0.14, 'Associating scan points with member surfaces');
  const assocRadiusSq = settings.associationRadiusMeters ** 2;
  const ambigMargin = settings.ambiguityMarginMeters;
  const pointStates = settings.includePointResults ? new Uint8Array(count) : null;
  const pointDev = settings.includePointResults ? new Float32Array(count).fill(NaN) : null;
  const pointMember = settings.includePointResults ? new Int32Array(count).fill(-1) : null;
  const pointOutIndices = sourceIndicesInput ? new Uint32Array(count) : sampleSelection.indices;
  if (sourceIndicesInput) {
    for (let j = 0; j < count; j++) pointOutIndices[j] = sourceIndicesInput[sampleSelection.indices[j]];
  }
  const candList = [];
  const candDist = new Float64Array(512);
  const candMembers = new Array(512);
  const hit = { sq: 0, qx: 0, qy: 0, qz: 0, u: 0, v: 0, w: 0, nx: 0, ny: 0, nz: 0, tri: -1 };
  const progressEvery = settings.progressEveryPoints;
  const seedTolerance = settings.surfaceToleranceMeters;
  for (let j = 0; j < count; j++) {
    if ((j & (progressEvery - 1)) === 0) {
      if (shouldCancel()) return cancelledResult(buildResult, settings, model, cloud, alignmentMatrix, t0, warnings);
      if (j) onProgress(0.14 + 0.56 * (j / count), `Associating scan points, ${Math.round(j / count * 100)}%`);
    }
    const px = transformed[j * 3], py = transformed[j * 3 + 1], pz = transformed[j * 3 + 2];
    memberGrid.candidates(px, py, pz, candList);
    if (!candList.length) continue;
    let bestSq = assocRadiusSq, bestMember = null, bestCount = 0;
    let bqx = 0, bqy = 0, bqz = 0, bnx = 0, bny = 0, bnz = 0, bu = 1, bv = 0, bw = 0, btri = -1;
    for (let ci = 0; ci < candList.length; ci++) {
      const m = candList[ci];
      const found = closestOnMember(m, px, py, pz, assocRadiusSq, hit);
      if (!found) continue;
      if (bestCount < candDist.length) { candDist[bestCount] = hit.sq; candMembers[bestCount] = m; bestCount++; }
      if (hit.sq < bestSq) {
        bestSq = hit.sq; bestMember = m;
        bqx = hit.qx; bqy = hit.qy; bqz = hit.qz;
        bnx = hit.nx; bny = hit.ny; bnz = hit.nz;
        bu = hit.u; bv = hit.v; bw = hit.w; btri = hit.tri;
      }
    }
    if (!bestMember) continue;
    const bestDist = Math.sqrt(bestSq);
    let ambiguous = false;
    for (let ci = 0; ci < bestCount; ci++) {
      if (candMembers[ci] === bestMember) continue;
      const d = Math.sqrt(candDist[ci]);
      if (d <= bestDist + ambigMargin) {
        ambiguous = true;
        accumulateAmbiguous(candMembers[ci], settings);
      }
    }
    // Adjacent-face ambiguity on the same member (points near an edge/corner).
    if (!ambiguous && ambigMargin > 0 && Math.min(bu, bv, bw) < 0.05 && pointNearTriangleEdge(bestMember, btri, bqx, bqy, bqz, ambigMargin)) {
      if (hasConflictingFaceNearby(bestMember, px, py, pz, bestDist + ambigMargin, bnx, bny, bnz, btri)) {
        ambiguous = true;
      }
    }
    if (ambiguous) {
      accumulateAmbiguous(bestMember, settings);
      if (pointStates) pointStates[j] = POINT_STATES.ambiguous;
      continue;
    }
    const signed = (px - bqx) * bnx + (py - bqy) * bny + (pz - bqz) * bnz;
    accumulateConfident(bestMember, px, py, pz, bqx, bqy, bqz, bnx, bny, bnz, signed, settings);
    if (pointStates) {
      pointStates[j] = Math.abs(signed) <= seedTolerance
        ? POINT_STATES.acceptable
        : signed > 0 ? POINT_STATES.positive : POINT_STATES.negative;
      pointDev[j] = signed;
      pointMember[j] = bestMember.index;
    }
  }

  // Coverage and classification pass.
  onProgress(0.72, 'Analyzing coverage and classifying members');
  const membersOut = [];
  for (let mi = 0; mi < members.length; mi++) {
    if ((mi & 31) === 0) {
      if (shouldCancel()) return cancelledResult(buildResult, settings, model, cloud, alignmentMatrix, t0, warnings);
      onProgress(0.72 + 0.2 * (mi / members.length), `Analyzing coverage, ${Math.round(mi / members.length * 100)}%`);
    }
    const m = members[mi];
    if (m.excluded) {
      membersOut.push(memberNotInspected(m, 'Excluded or hidden member.', settings));
      continue;
    }
    if (!m.bvh) {
      membersOut.push(memberNotInspected(m, 'Member has no inspectable surface triangles.', settings));
      continue;
    }
    const acc = m.acc || ensureAcc(m, settings);
    const stats = computeStatsFromAcc(acc, settings.surfaceToleranceMeters);
    const coverageRaw = sampleSurfacePoints(m, settings, pointGrid);
    const coverage = {
      fraction: coverageRaw.fraction,
      supportedSamples: coverageRaw.supportedSamples,
      sampleCount: coverageRaw.sampleCount,
      coverageRadiusMeters: settings.coverageRadiusMeters,
      sampleSpacingMeters: settings.coverageSampleSpacingMeters,
      byOrientation: coverageRaw.byOrientation
    };
    const nearbyScanPoints = pointGrid.countNearBox(m.bounds.min, m.bounds.max, settings.observationRadiusMeters);
    const displacement = displacementFromAcc(acc, settings);
    const totalEvidence = acc.confidentCount + acc.ambiguousCount;
    const ambigRatio = totalEvidence > 0 ? acc.ambiguousCount / totalEvidence : 0;
    const ambiguity = {
      count: acc.ambiguousCount,
      ratio: ambigRatio,
      marginMeters: settings.ambiguityMarginMeters
    };
    const elevation = m.category === 'column' ? null : buildElevation(m, acc, settings, coverage);
    const plumbness = buildPlumbness(m, acc, settings, coverage);

    let classification, reason;
    const enoughSupport = acc.confidentCount >= settings.minSupportPoints && acc.cells.size >= settings.minSupportCells;
    const enoughCoverage = coverage.fraction >= settings.minCoverage;
    const ambiguousDominant = acc.ambiguousCount >= settings.minSupportPoints && ambigRatio >= settings.ambiguityRatioThreshold;
    const reliable = !ambiguousDominant && enoughSupport && enoughCoverage;
    const criteria = buildMemberCriteria({
      category: m.category, stats, elevation, plumbness, displacement, reliable, settings,
      unavailableReason: ambiguousDominant ? 'Ambiguous correspondence prevents a reliable measurement verdict.' : null
    });
    if (ambiguousDominant) {
      classification = 'ambiguous-correspondence';
      reason = `${Math.round(ambigRatio * 100)}% of nearby scan evidence could match multiple surfaces.`;
    } else if (!enoughSupport || !enoughCoverage) {
      if (coverage.fraction < 0.05) {
        if (nearbyScanPoints >= settings.minSupportPoints) {
          classification = 'potentially-missing';
          reason = `No surface scan support (coverage ${Math.round(coverage.fraction * 100)}%) although ${nearbyScanPoints.toLocaleString()} scan points exist nearby.`;
        } else {
          classification = 'unobserved';
          reason = 'No scan points near this member and no surface coverage.';
        }
      } else {
        classification = 'insufficient-coverage';
        reason = !enoughCoverage
          ? `Coverage ${Math.round(coverage.fraction * 100)}% is below the ${Math.round(settings.minCoverage * 100)}% minimum.`
          : `Support ${acc.confidentCount} points in ${acc.cells.size} spatial cells is below the minimum (${settings.minSupportPoints} points / ${settings.minSupportCells} cells).`;
      }
    } else {
      const failing = criteria.overall.failing.map(k => criteria[k]);
      const outside = failing.length > 0;
      classification = outside ? 'outside-tolerance' : 'within-tolerance';
      reason = outside
        ? failing.map(c => `${c.label}: measured ${formatInspectionLength(c.measuredMeters, 'in')} exceeds tolerance ${formatInspectionLength(c.toleranceMeters, 'in')}`).join('; ') + '.'
        : `Within tolerance: all evaluated applicable measurements are within their tolerance (surface p95 |deviation| ${formatInspectionLength(stats.p95Abs, 'in')}, median ${formatInspectionLength(stats.median, 'in')}).`;
    }
    const confidenceCap = plumbness?.available && plumbness.rotatedCrossSection ? 'medium' : null;
    const confidence = computeConfidence({ coverage: coverage.fraction, supportPoints: acc.confidentCount, supportCells: acc.cells.size, ambigRatio, classification, settings, cap: confidenceCap });
    membersOut.push({
      id: m.id,
      elementId: m.elementId,
      expressId: m.expressId,
      guid: m.guid,
      mark: m.mark,
      name: m.name,
      section: m.section,
      description: m.description,
      type: m.type,
      className: m.className,
      category: m.category,
      geometryId: m.geometryId,
      classification,
      classificationLabel: CLASSIFICATION_LABELS[classification],
      reason,
      confidence,
      ambiguous: ambiguity,
      criteria,
      stats,
      displacement,
      elevation,
      plumbness,
      coverage,
      nearbyScanPoints,
      bounds: { min: m.bounds.min.slice(), max: m.bounds.max.slice(), center: m.bounds.center.slice() },
      axes: {
        long: m.axes.long.slice(), mid: m.axes.mid.slice(), short: m.axes.short.slice(),
        extents: m.axes.extents.slice()
      },
      areaSquareMeters: m.areaSquareMeters,
      triangleCount: m.triangleCount
    });
  }

  const totals = buildTotals(membersOut, settings);
  const pointResults = settings.includePointResults ? {
    count,
    sourceIndices: pointOutIndices,
    states: pointStates,
    deviationMeters: pointDev,
    memberIndex: pointMember,
    sampled: sampleSelection.sampled,
    analyzedPointCount: count
  } : null;
  onProgress(1, `Inspection complete: ${membersOut.length} members`);
  return buildResult({
    members: membersOut,
    totals,
    pointResults,
    sampling: {
      algorithmVersion: INSPECTION_SAMPLING_ALGORITHM_VERSION,
      seed: settings.sampleSeed,
      inspectionPointBudget: settings.maxAnalysisPoints,
      importAlgorithmVersion: cloud.sampling?.algorithmVersion ?? null,
      importSeed: cloud.sampling?.seed ?? null,
      importPointBudget: cloud.sampling?.importPointBudget ?? null,
      retainedPointCount: cloud.sampling?.retainedPointCount ?? (Number.isFinite(cloud.pointCount) ? cloud.pointCount : rawCount),
      totalPointCount: cloud.sampling?.totalPointCount ?? (Number.isFinite(cloud.totalPoints) ? cloud.totalPoints : cloud.pointCount ?? null),
      inputPointCount: Number.isFinite(cloud.pointCount) ? cloud.pointCount : rawCount,
      analyzedPointCount: count,
      prefiltered: Boolean(sourceIndicesInput),
      spatiallySubsampled: sampleSelection.sampled,
      maxAnalysisPoints: settings.maxAnalysisPoints
    },
    timing: { totalMs: elapsed(t0) }
  });
}

function elapsed(t0) {
  const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  return Math.round((now - t0) * 100) / 100;
}

function cancelledResult(buildResult, settings, model, cloud, alignmentMatrix, t0, warnings) {
  warnings.push('Inspection was canceled before completion; no member was classified.');
  return buildResult({
    status: 'cancelled',
    members: [],
    totals: buildTotals([], settings),
    pointResults: null,
    timing: { totalMs: elapsed(t0) }
  });
}

function memberNotInspected(member, reason, settings) {
  const s = settings || defaultInspectionSettings();
  const criteria = buildMemberCriteria({
    category: member.category, stats: null, elevation: null, plumbness: null, displacement: null,
    reliable: false, settings: s, unavailableReason: reason
  });
  return {
    id: member.id,
    elementId: member.elementId,
    expressId: member.expressId,
    guid: member.guid,
    mark: member.mark,
    name: member.name,
    section: member.section,
    description: member.description,
    type: member.type,
    className: member.className,
    category: member.category,
    geometryId: member.geometryId,
    classification: 'not-inspected',
    classificationLabel: CLASSIFICATION_LABELS['not-inspected'],
    reason,
    confidence: { level: 'none', score: 0 },
    ambiguous: { count: 0, ratio: 0, marginMeters: null },
    criteria,
    stats: null,
    displacement: null,
    elevation: null,
    plumbness: null,
    coverage: null,
    nearbyScanPoints: 0,
    bounds: { min: member.bounds.min.slice(), max: member.bounds.max.slice(), center: member.bounds.center.slice() },
    axes: {
      long: member.axes.long.slice(), mid: member.axes.mid.slice(), short: member.axes.short.slice(),
      extents: member.axes.extents.slice()
    },
    areaSquareMeters: member.areaSquareMeters,
    triangleCount: member.triangleCount
  };
}

function computeConfidence({ coverage, supportPoints, supportCells, ambigRatio, classification, settings, cap = null }) {
  if (classification === 'not-inspected') return { level: 'none', score: 0 };
  if (classification === 'unobserved') return { level: 'low', score: 0 };
  const supportFactor = clamp(supportPoints / Math.max(1, settings.minSupportPoints * 4), 0, 1);
  const cellFactor = clamp(supportCells / Math.max(1, settings.minSupportCells * 4), 0, 1);
  const ambiguityFactor = clamp(1 - ambigRatio, 0, 1);
  const score = clamp(coverage * (0.4 + 0.3 * supportFactor + 0.3 * cellFactor) * ambiguityFactor, 0, 1);
  let level = score >= 0.75 && coverage >= 0.7 ? 'high' : score >= 0.4 ? 'medium' : 'low';
  if (cap) {
    const rank = { none: 0, low: 1, medium: 2, high: 3 };
    if (rank[level] > rank[cap]) level = cap;
  }
  return { level, score: Math.round(score * 1000) / 1000 };
}

function buildTotals(members, settings) {
  const counts = {};
  for (const c of CLASSIFICATIONS) counts[c] = 0;
  let coverageSum = 0, coverageCount = 0;
  const absMedians = [];
  let ambiguousMembers = 0;
  let measurable = 0;
  for (const m of members) {
    counts[m.classification] = (counts[m.classification] || 0) + 1;
    if (m.classification === 'not-inspected') continue;
    measurable++;
    if (m.coverage) { coverageSum += m.coverage.fraction; coverageCount++; }
    if (m.stats) absMedians.push(Math.abs(m.stats.median));
    if (m.ambiguous && m.ambiguous.count > 0) ambiguousMembers++;
  }
  absMedians.sort((a, b) => a - b);
  let sumAbs = 0;
  for (const v of absMedians) sumAbs += v;
  return {
    memberCount: members.length,
    inspectedCount: counts['within-tolerance'] + counts['outside-tolerance'],
    measurableMemberCount: measurable,
    counts,
    memberWeighted: {
      // Each member counts once regardless of scan density.
      meanAbsMedianMeters: absMedians.length ? sumAbs / absMedians.length : null,
      medianAbsMedianMeters: absMedians.length ? percentileSorted(absMedians, 0.5) : null,
      maxAbsMedianMeters: absMedians.length ? absMedians[absMedians.length - 1] : null,
      meanCoverage: coverageCount ? coverageSum / coverageCount : null,
      membersWithAmbiguousEvidence: ambiguousMembers
    },
    toleranceMeters: settings?.toleranceMeters ?? null
  };
}

/* ---------- Exports and summaries ---------- */

export function summarizeInspectionReport(report) {
  if (!report) return null;
  return {
    schema: report.schema,
    algorithmVersion: report.algorithmVersion,
    status: report.status,
    generatedAt: report.generatedAt || null,
    model: report.model ? { name: report.model.name, fingerprint: report.model.fingerprint, units: report.model.units, origin: report.model.origin } : null,
    cloud: report.cloud ? { name: report.cloud.name, fingerprint: report.cloud.fingerprint, units: report.cloud.units, origin: report.cloud.origin, analyzedPointCount: report.sampling?.analyzedPointCount ?? null } : null,
    alignment: report.alignment ? {
      matrix: report.alignment.matrix,
      method: report.alignment.method ?? null,
      committed: report.alignment.committed === true,
      state: report.alignment.state ?? null,
      updatedAt: report.alignment.updatedAt ?? null,
      snapshotAt: report.alignment.snapshotAt ?? null
    } : null,
    config: report.config,
    sampling: report.sampling || null,
    totals: report.totals,
    limitations: report.limitations,
    warnings: report.warnings,
    timing: report.timing || null
  };
}

export function validateInspectionReportForExport(report) {
  if (!report || typeof report !== 'object') throw new Error('No inspection report to export.');
  if (report.status !== 'complete') throw new Error(`Cannot export inspection report with status "${report.status}".`);
  if (report.stale === true || report.invalidated === true) throw new Error('Cannot export stale inspection results. Run inspection again.');
  const cfg = report.config || {};
  for (const key of INSPECTION_TOLERANCE_KEYS) {
    const v = cfg[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new Error(`Cannot export inspection report with invalid ${key}.`);
  }
  if (typeof cfg.minCoverage !== 'number' || !Number.isFinite(cfg.minCoverage) || cfg.minCoverage < 0 || cfg.minCoverage > 1) {
    throw new Error('Cannot export inspection report with invalid minCoverage.');
  }
  if (!Number.isFinite(cfg.minSupportPoints) || cfg.minSupportPoints < 1) throw new Error('Cannot export inspection report with invalid minSupportPoints.');
  const matrix = report.alignment?.matrix;
  if (!Array.isArray(matrix) && !ArrayBuffer.isView(matrix)) throw new Error('Cannot export inspection report without a valid alignment matrix.');
  if (matrix.length !== 16 || Array.from(matrix).some(v => !Number.isFinite(Number(v)))) throw new Error('Cannot export inspection report with an invalid alignment matrix.');
  if (!Array.isArray(report.members)) throw new Error('Cannot export inspection report without member results.');
  return report;
}

export function exportInspectionJson(report) {
  validateInspectionReportForExport(report);
  const payload = { ...report, exportedAt: new Date().toISOString() };
  return JSON.stringify(payload, null, 2);
}

function csvCell(v) {
  if (v == null) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function exportInspectionCsv(report) {
  validateInspectionReportForExport(report);
  const cfg = report.config || {};
  const header = [
    'member_id', 'element_id', 'express_id', 'guid', 'mark', 'name', 'section', 'type', 'category',
    'classification', 'classification_label', 'reason', 'point_count', 'support_cells', 'coverage_fraction',
    'confidence_level', 'confidence_score', 'ambiguous_point_count', 'ambiguous_ratio',
    'mean_m', 'median_m', 'rms_m', 'p05_m', 'p95_m', 'p95_abs_m', 'mean_abs_m', 'min_m', 'max_m', 'max_abs_m', 'stddev_m',
    'displacement_x_m', 'displacement_y_m', 'displacement_z_m',
    'displacement_x_available', 'displacement_y_available', 'displacement_z_available',
    'elevation_delta_z_m', 'elevation_available', 'plumb_lean_m', 'plumb_extrapolated_top_offset_m', 'plumb_tilt_deg', 'plumb_available', 'plumb_uncertainty_m', 'plumb_confidence_level',
    'surface_criterion_available', 'surface_criterion_evaluated', 'surface_criterion_measured_m', 'surface_criterion_tolerance_m', 'surface_criterion_verdict',
    'elevation_criterion_applicable', 'elevation_criterion_available', 'elevation_criterion_evaluated', 'elevation_criterion_measured_m', 'elevation_criterion_tolerance_m', 'elevation_criterion_verdict',
    'plumbness_criterion_applicable', 'plumbness_criterion_available', 'plumbness_criterion_evaluated', 'plumbness_criterion_measured_m', 'plumbness_criterion_tolerance_m', 'plumbness_criterion_verdict',
    'displacement_criterion_available', 'displacement_criterion_evaluated', 'displacement_criterion_measured_m', 'displacement_criterion_tolerance_m', 'displacement_criterion_verdict',
    'criteria_json',
    'model_fingerprint', 'scan_fingerprint', 'alignment_matrix', 'tolerance_m', 'tolerance_in',
    'surface_tolerance_m', 'elevation_tolerance_m', 'plumbness_tolerance_m', 'displacement_tolerance_m',
    'min_coverage', 'min_support_points', 'min_support_cells', 'association_radius_m', 'coverage_radius_m',
    'ambiguity_margin_m', 'algorithm_version', 'schema', 'sampling_config', 'limitations'
  ];
  const rows = [header.join(',')];
  const modelFp = report.model?.fingerprint ? JSON.stringify(report.model.fingerprint) : '';
  const cloudFp = report.cloud?.fingerprint ? JSON.stringify(report.cloud.fingerprint) : '';
  const align = report.alignment?.matrix ? JSON.stringify(report.alignment.matrix) : '';
  const sampling = report.sampling ? JSON.stringify({
    inputPointCount: report.sampling.inputPointCount,
    analyzedPointCount: report.sampling.analyzedPointCount,
    prefiltered: report.sampling.prefiltered,
    spatiallySubsampled: report.sampling.spatiallySubsampled,
    seed: report.sampling.seed,
    maxAnalysisPoints: report.sampling.maxAnalysisPoints,
    algorithmVersion: report.sampling.algorithmVersion,
    inspectionPointBudget: report.sampling.inspectionPointBudget,
    importAlgorithmVersion: report.sampling.importAlgorithmVersion,
    importSeed: report.sampling.importSeed,
    importPointBudget: report.sampling.importPointBudget,
    retainedPointCount: report.sampling.retainedPointCount,
    totalPointCount: report.sampling.totalPointCount,
    densityCellMeters: cfg.densityCellMeters,
    coverageSampleSpacingMeters: cfg.coverageSampleSpacingMeters
  }) : '';
  const limits = (report.limitations || []).join(' | ');
  const crit = (m, key) => m.criteria?.[key] || {};
  for (const m of report.members || []) {
    const s = m.stats || {};
    const d = m.displacement || {};
    const e = m.elevation || {};
    const p = m.plumbness || {};
    const sc = crit(m, 'surfaceDeviation');
    const ec = crit(m, 'beamElevation');
    const pc = crit(m, 'columnPlumbness');
    const dc = crit(m, 'directionalDisplacement');
    rows.push([
      m.id, m.elementId, m.expressId, m.guid, m.mark, m.name, m.section, m.type, m.category,
      m.classification, m.classificationLabel, m.reason,
      s.pointCount ?? '', s.supportCells ?? '', m.coverage ? m.coverage.fraction : '',
      m.confidence?.level, m.confidence?.score,
      m.ambiguous?.count ?? '', m.ambiguous?.ratio ?? '',
      s.mean ?? '', s.median ?? '', s.rms ?? '', s.p05 ?? '', s.p95 ?? '', s.p95Abs ?? '', s.meanAbs ?? '', s.min ?? '', s.max ?? '', s.maxAbs ?? '', s.stddev ?? '',
      d.x?.meters ?? '', d.y?.meters ?? '', d.z?.meters ?? '',
      d.x?.available ?? '', d.y?.available ?? '', d.z?.available ?? '',
      e.deltaZMeters ?? '', e.available ?? '', p.leanMeters ?? '', p.extrapolatedTopOffsetMeters ?? '', p.tiltDeg ?? '', p.available ?? '', p.uncertaintyMeters ?? '', p.confidence?.level ?? '',
      sc.available ?? '', sc.evaluated ?? '', sc.measuredMeters ?? '', sc.toleranceMeters ?? '', sc.verdict ?? '',
      ec.applicable ?? '', ec.available ?? '', ec.evaluated ?? '', ec.measuredMeters ?? '', ec.toleranceMeters ?? '', ec.verdict ?? '',
      pc.applicable ?? '', pc.available ?? '', pc.evaluated ?? '', pc.measuredMeters ?? '', pc.toleranceMeters ?? '', pc.verdict ?? '',
      dc.available ?? '', dc.evaluated ?? '', dc.measuredMeters ?? '', dc.toleranceMeters ?? '', dc.verdict ?? '',
      m.criteria ? JSON.stringify(m.criteria) : '',
      modelFp, cloudFp, align, cfg.toleranceMeters ?? '', (cfg.toleranceMeters ?? 0) / INSPECTION_IN,
      cfg.surfaceToleranceMeters ?? '', cfg.elevationToleranceMeters ?? '', cfg.plumbnessToleranceMeters ?? '', cfg.displacementToleranceMeters ?? '',
      cfg.minCoverage ?? '', cfg.minSupportPoints ?? '', cfg.minSupportCells ?? '', cfg.associationRadiusMeters ?? '', cfg.coverageRadiusMeters ?? '',
      cfg.ambiguityMarginMeters ?? '', report.algorithmVersion, report.schema, sampling, limits
    ].map(csvCell).join(','));
  }
  return rows.join('\n') + '\n';
}
