// Automatic concrete foundation recognition and rigid registration engine.
// Pure browser/Node/Worker ES module (zero external dependencies).
//
// Pipeline:
//   1. Concrete IFC element isolation (class + metadata rules + manual overrides)
//   2. Deterministic spatially-balanced voxel subsampling & PCA normal/planarity estimation
//   3. Bounded planar patch extraction (scan region-growing + RANSAC refinement; exact model mesh planes)
//   4. Structural feature graph (vertical walls, horizontal bearing levels, inside/outside corners,
//      parallel wall spacing, observable wall thicknesses, steps, piers/pilasters)
//   5. Global rigid hypothesis generation (dominant azimuths, wall-pair & corner intersections,
//      4-plane congruent set verification, elevation matching)
//   6. Defect-preserving constrained Tukey-biweight IRLS refinement on consensus/locked control surfaces
//   7. Independent check-surface deviation reporting, symmetry/ambiguity detection, honest confidence

const FT = 0.3048;
const IN = 0.0254;
const DEG = 180 / Math.PI;
const RAD = Math.PI / 180;

/* ---------- Deterministic 3D vector / matrix math (Float64) ---------- */
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0]
];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const len = a => Math.hypot(a[0], a[1], a[2]);
const norm = a => { const l = len(a); return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0]; };
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const wrapPi = a => { while (a <= -Math.PI) a += 2 * Math.PI; while (a > Math.PI) a -= 2 * Math.PI; return a; };
const apply3 = (R, v) => [
  R[0][0] * v[0] + R[0][1] * v[1] + R[0][2] * v[2],
  R[1][0] * v[0] + R[1][1] * v[1] + R[1][2] * v[2],
  R[2][0] * v[0] + R[2][1] * v[1] + R[2][2] * v[2]
];
const mul3 = (A, B) => [
  [
    A[0][0] * B[0][0] + A[0][1] * B[1][0] + A[0][2] * B[2][0],
    A[0][0] * B[0][1] + A[0][1] * B[1][1] + A[0][2] * B[2][1],
    A[0][0] * B[0][2] + A[0][1] * B[1][2] + A[0][2] * B[2][2]
  ],
  [
    A[1][0] * B[0][0] + A[1][1] * B[1][0] + A[1][2] * B[2][0],
    A[1][0] * B[0][1] + A[1][1] * B[1][1] + A[1][2] * B[2][1],
    A[1][0] * B[0][2] + A[1][1] * B[1][2] + A[1][2] * B[2][2]
  ],
  [
    A[2][0] * B[0][0] + A[2][1] * B[1][0] + A[2][2] * B[2][0],
    A[2][0] * B[0][1] + A[2][1] * B[1][1] + A[2][2] * B[2][1],
    A[2][0] * B[0][2] + A[2][1] * B[1][2] + A[2][2] * B[2][2]
  ]
];
const rotZ = a => { const c = Math.cos(a), s = Math.sin(a); return [[c, -s, 0], [s, c, 0], [0, 0, 1]]; };

function rodrigues(axis, angle) {
  const a = norm(axis);
  const c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
  const [x, y, z] = a;
  return [
    [t * x * x + c, t * x * y - s * z, t * x * z + s * y],
    [t * x * y + s * z, t * y * y + c, t * y * z - s * x],
    [t * x * z - s * y, t * y * z + s * x, t * z * z + c]
  ];
}

function mat4FromRt(R, t) {
  return [
    R[0][0], R[1][0], R[2][0], 0,
    R[0][1], R[1][1], R[2][1], 0,
    R[0][2], R[1][2], R[2][2], 0,
    t[0], t[1], t[2], 1
  ];
}

function eulerFromR(R) {
  const yaw = Math.atan2(R[1][0], R[0][0]) * DEG;
  const pitch = Math.asin(clamp(-R[2][0], -1, 1)) * DEG;
  const roll = Math.atan2(R[2][1], R[2][2]) * DEG;
  return { yaw, pitch, roll };
}

function rotationAngleDeg(R1, R2) {
  // Trace(R1^T R2)
  const tr =
    R1[0][0] * R2[0][0] + R1[1][0] * R2[1][0] + R1[2][0] * R2[2][0] +
    R1[0][1] * R2[0][1] + R1[1][1] * R2[1][1] + R1[2][1] * R2[2][1] +
    R1[0][2] * R2[0][2] + R1[1][2] * R2[1][2] + R1[2][2] * R2[2][2];
  return Math.acos(clamp((tr - 1) * 0.5, -1, 1)) * DEG;
}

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

// Fast 3x3 symmetric eigendecomposition (Jacobi, returns sorted descending eigenvalues & unit eigenvectors)
function eigen3Sym(xx, xy, xz, yy, yz, zz) {
  const A = [[xx, xy, xz], [xy, yy, yz], [xz, yz, zz]];
  const V = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let s = 0; s < 12; s++) {
    let p = 0, q = 1, maxOff = Math.abs(A[0][1]);
    if (Math.abs(A[0][2]) > maxOff) { p = 0; q = 2; maxOff = Math.abs(A[0][2]); }
    if (Math.abs(A[1][2]) > maxOff) { p = 1; q = 2; maxOff = Math.abs(A[1][2]); }
    if (maxOff < 1e-15) break;
    const t = 0.5 * Math.atan2(2 * A[p][q], A[q][q] - A[p][p]);
    const c = Math.cos(t), sn = Math.sin(t);
    for (let k = 0; k < 3; k++) {
      const a = A[k][p], b = A[k][q];
      A[k][p] = c * a - sn * b;
      A[k][q] = sn * a + c * b;
    }
    for (let k = 0; k < 3; k++) {
      const a = A[p][k], b = A[q][k];
      A[p][k] = c * a - sn * b;
      A[q][k] = sn * a + c * b;
      const e = V[k][p], f = V[k][q];
      V[k][p] = c * e - sn * f;
      V[k][q] = sn * e + c * f;
    }
  }
  const idx = [0, 1, 2].sort((i, j) => A[j][j] - A[i][i]);
  return {
    values: idx.map(i => Math.max(0, A[i][i])),
    vectors: idx.map(i => norm([V[0][i], V[1][i], V[2][i]]))
  };
}

function solveLinear(A, b) {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < n; i++) {
    let piv = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
    if (Math.abs(M[piv][i]) < 1e-14) return null;
    if (piv !== i) { const tmp = M[i]; M[i] = M[piv]; M[piv] = tmp; }
    const diag = M[i][i];
    for (let r = i + 1; r < n; r++) {
      const f = M[r][i] / diag;
      for (let c = i; c <= n; c++) M[r][c] -= f * M[i][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = M[i][n];
    for (let c = i + 1; c < n; c++) s -= M[i][c] * x[c];
    x[i] = s / M[i][i];
  }
  return x.every(Number.isFinite) ? x : null;
}

// Compute orthonormal plane basis (u, v) for normal n.
// For vertical planes (|nz| < 0.5), v is aligned with +Z (up) and u is horizontal (v x n).
function planeBasis(n) {
  if (Math.abs(n[2]) < 0.5) {
    const u = norm([-n[1], n[0], 0]);
    const v = norm(cross(n, u));
    return v[2] >= 0 ? { u, v } : { u: scale(u, -1), v: scale(v, -1) };
  }
  const ref = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = norm(cross(ref, n));
  const v = norm(cross(n, u));
  return { u, v };
}

/* ============================================================================
 * 1. CONCRETE ELEMENT ISOLATION
 * ========================================================================== */

const ALWAYS_CONCRETE_TYPE = /^IFC(FOOTING|WALL|WALLSTANDARDCASE|SLAB|PILE|CAISSON)/i;
const ALWAYS_NON_CONCRETE_TYPE = /^IFC(PLATE|MECHANICALFASTENER|FASTENER|REINFORCING|RAILING|DOOR|WINDOW|ROOF|COVERING|FURNISH|FLOW|DISTRIBUTION|PIPE|DUCT|CURTAINWALL)/i;
const STEEL_HINT = /\b(W|WT|WWF|HP|HSS|TS|C|MC|L|PL|PIPE|S|M)\s*\d|\b(steel|a992|a500|a36|a572|a325|a490|f1554|galv|anchor\s*rod|base\s*plate|wide\s*flange|metal\s*deck|stud|joist|girder|brace|purlin|girt)\b/i;
const CONCRETE_HINT = /\b(conc|concrete|footing|ftg|foundation|fnd|stem\s*wall|retaining|pier|pilaster|pedestal|pad|slab|curb|grade\s*beam|caisson|grout|cip|cast[\s-]?in[\s-]?place|precast|cmu|masonry|plinth|buttress)\b/i;

export function isConcreteElement(type, elem) {
  const t = String(type || elem?.type || '');
  const text = [elem?.name, elem?.kind, elem?.tag, elem?.about].filter(Boolean).join(' ');
  if (t === 'Mesh') return !STEEL_HINT.test(text); // Generic STL/OBJ/GLB fallback
  if (ALWAYS_NON_CONCRETE_TYPE.test(t)) return false;
  if (ALWAYS_CONCRETE_TYPE.test(t)) {
    if (STEEL_HINT.test(text) && !CONCRETE_HINT.test(text)) return false;
    return true;
  }
  if (STEEL_HINT.test(text) && !CONCRETE_HINT.test(text)) return false;
  if (CONCRETE_HINT.test(text)) return true;
  return false;
}

/**
 * Isolate concrete foundation elements from IFC/mesh classes with optional manual overrides.
 * @param {Array} classes - [{ name, pos, nor, idx, ranges, visible? }]
 * @param {Object} elems - { [id]: { type, name, kind, tag, about, guid } }
 * @param {Object} opts - { includeTypes?: Set|Array, excludeTypes?: Set|Array, hiddenIds?: Set|Array, onlyVisible?: boolean }
 */
export function classifyConcreteElements(classes, elems = {}, opts = {}) {
  const inc = opts.includeTypes ? new Set(opts.includeTypes) : null;
  const exc = opts.excludeTypes ? new Set(opts.excludeTypes) : new Set();
  const hidden = opts.hiddenIds ? new Set(opts.hiddenIds) : new Set();
  const onlyVisible = opts.onlyVisible === true;

  const summary = [];
  const concreteElementIds = new Set();
  const concreteClasses = [];

  for (const cls of classes || []) {
    if (onlyVisible && cls.visible === false) continue;
    const ranges = cls.ranges || [];
    let autoConcreteCount = 0;
    let includedCount = 0;
    const forceIn = inc ? inc.has(cls.name) : false;
    const forceOut = exc.has(cls.name);
    const keepIds = new Set();

    for (let r = 0; r < ranges.length; r++) {
      const id = ranges[r][0];
      if (hidden.has(id)) continue;
      const e = elems[id] || { type: cls.name };
      const autoYes = isConcreteElement(cls.name, e);
      if (autoYes) autoConcreteCount++;
      const use = forceOut ? false : forceIn ? true : (inc ? false : autoYes);
      if (use) {
        includedCount++;
        keepIds.add(id);
        concreteElementIds.add(id);
      }
    }

    summary.push({
      name: cls.name,
      totalElements: ranges.length,
      autoConcreteElements: autoConcreteCount,
      includedElements: includedCount,
      autoConcrete: autoConcreteCount > 0,
      included: includedCount > 0
    });
    if (includedCount > 0) concreteClasses.push({ cls, keepIds });
  }

  return { concreteClasses, concreteElementIds, summary };
}

/* ============================================================================
 * 2. EXACT MODEL PLANAR PATCH EXTRACTION
 * ========================================================================== */

function findElementForVertex(ranges, v) {
  let a = 0, b = ranges.length - 1;
  while (a < b) {
    const mid = (a + b + 1) >> 1;
    if (ranges[mid][1] <= v) a = mid; else b = mid - 1;
  }
  return ranges[a]?.[0];
}

function buildOccupancyGrid(uvPoints, minU, maxU, minV, maxV, cell = 0.25) {
  const nu = Math.max(1, Math.min(128, Math.ceil((maxU - minU) / cell)));
  const nv = Math.max(1, Math.min(128, Math.ceil((maxV - minV) / cell)));
  const du = Math.max(1e-6, (maxU - minU) / nu);
  const dv = Math.max(1e-6, (maxV - minV) / nv);
  const grid = new Uint8Array(nu * nv);
  for (let i = 0; i < uvPoints.length; i += 2) {
    const iu = clamp(Math.floor((uvPoints[i] - minU) / du), 0, nu - 1);
    const iv = clamp(Math.floor((uvPoints[i + 1] - minV) / dv), 0, nv - 1);
    grid[iv * nu + iu] = 1;
  }
  return { nu, nv, du, dv, minU, minV, grid };
}

function isOccupied(occ, u, v, padCells = 1) {
  if (!occ) return true;
  const iu = Math.floor((u - occ.minU) / occ.du);
  const iv = Math.floor((v - occ.minV) / occ.dv);
  const u0 = Math.max(0, iu - padCells), u1 = Math.min(occ.nu - 1, iu + padCells);
  const v0 = Math.max(0, iv - padCells), v1 = Math.min(occ.nv - 1, iv + padCells);
  for (let y = v0; y <= v1; y++) {
    const row = y * occ.nu;
    for (let x = u0; x <= u1; x++) if (occ.grid[row + x]) return true;
  }
  return false;
}

export function extractModelPlanes(classes, elems = {}, opts = {}) {
  const iso = classifyConcreteElements(classes, elems, opts);
  const minPatchArea = opts.minModelPatchArea ?? 0.08; // m^2 (~0.86 sq ft)
  const normalCosTol = Math.cos((opts.modelNormalTolDeg ?? 2.0) * RAD);
  const offsetTol = opts.modelOffsetTolM ?? 0.015;
  const gapTol = opts.modelMergeGapM ?? 0.25;

  // Step 1: Collect concrete triangles and bucket into coplanar groups
  const buckets = []; // { n, d, tris: [...] }
  const bucketHash = new Map();

  for (const { cls, keepIds } of iso.concreteClasses) {
    const pos = cls.pos, idx = cls.idx, ranges = cls.ranges || [];
    const nIdx = idx.length;
    for (let k = 0; k < nIdx; k += 3) {
      const i0 = idx[k], i1 = idx[k + 1], i2 = idx[k + 2];
      const elemId = ranges.length ? findElementForVertex(ranges, i0) : 0;
      if (ranges.length && !keepIds.has(elemId)) continue;
      const p0 = [pos[i0 * 3], pos[i0 * 3 + 1], pos[i0 * 3 + 2]];
      const p1 = [pos[i1 * 3], pos[i1 * 3 + 1], pos[i1 * 3 + 2]];
      const p2 = [pos[i2 * 3], pos[i2 * 3 + 1], pos[i2 * 3 + 2]];
      const cr = cross(sub(p1, p0), sub(p2, p0));
      const area2 = len(cr);
      if (area2 < 2e-5) continue;
      const area = 0.5 * area2;
      const n = scale(cr, 1 / area2);
      const d = dot(n, p0);

      // Quantized key for fast O(1) lookup, checking exact angle/offset match
      const qx = Math.round(n[0] * 18), qy = Math.round(n[1] * 18), qz = Math.round(n[2] * 18);
      const qd = Math.round(d / 0.03);
      let found = null;
      for (let dq = -1; dq <= 1 && !found; dq++) {
        const key = `${qx},${qy},${qz},${qd + dq}`;
        const list = bucketHash.get(key);
        if (!list) continue;
        for (const b of list) {
          if (dot(b.n, n) >= normalCosTol && Math.abs(b.d - d) <= offsetTol) { found = b; break; }
        }
      }
      if (!found) {
        found = { n, d, areaSum: 0, tris: [] };
        buckets.push(found);
        const key = `${qx},${qy},${qz},${qd}`;
        let list = bucketHash.get(key);
        if (!list) { list = []; bucketHash.set(key, list); }
        list.push(found);
      }
      found.tris.push({ p0, p1, p2, area, elemId });
      found.areaSum += area;
    }
  }

  // Step 2: Split each coplanar bucket into spatially connected components (2D UV proximity)
  const patches = [];
  let nextId = 1;
  for (const b of buckets) {
    if (b.areaSum < minPatchArea * 0.5) continue;
    const { u, v } = planeBasis(b.n);
    const origin = scale(b.n, b.d);
    const tris = b.tris.map(tr => {
      const uv0 = [dot(sub(tr.p0, origin), u), dot(sub(tr.p0, origin), v)];
      const uv1 = [dot(sub(tr.p1, origin), u), dot(sub(tr.p1, origin), v)];
      const uv2 = [dot(sub(tr.p2, origin), u), dot(sub(tr.p2, origin), v)];
      return {
        ...tr,
        uv0, uv1, uv2,
        u0: Math.min(uv0[0], uv1[0], uv2[0]),
        u1: Math.max(uv0[0], uv1[0], uv2[0]),
        v0: Math.min(uv0[1], uv1[1], uv2[1]),
        v1: Math.max(uv0[1], uv1[1], uv2[1])
      };
    });

    // Union-Find connected components on overlapping/nearby 2D triangle AABBs
    const m = tris.length;
    const parent = new Int32Array(m);
    for (let i = 0; i < m; i++) parent[i] = i;
    const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const unite = (x, y) => { const rx = find(x), ry = find(y); if (rx !== ry) parent[rx] = ry; };

    // Sweep-line by u0 for O(m log m) clustering even on dense tessellations
    const order = Array.from({ length: m }, (_, i) => i).sort((a, b) => tris[a].u0 - tris[b].u0);
    for (let ii = 0; ii < m; ii++) {
      const i = order[ii], ti = tris[i];
      for (let jj = ii + 1; jj < m; jj++) {
        const j = order[jj], tj = tris[j];
        if (tj.u0 > ti.u1 + gapTol) break;
        if (ti.v1 + gapTol >= tj.v0 && tj.v1 + gapTol >= ti.v0) unite(i, j);
      }
    }

    const comps = new Map();
    for (let i = 0; i < m; i++) {
      const r = find(i);
      let c = comps.get(r);
      if (!c) { c = []; comps.set(r, c); }
      c.push(tris[i]);
    }

    for (const comp of comps.values()) {
      let area = 0, cx = 0, cy = 0, cz = 0;
      let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
      let zMin = Infinity, zMax = -Infinity;
      const elemSet = new Set();
      const uvSamples = [];

      for (const tr of comp) {
        area += tr.area;
        const tc = [(tr.p0[0] + tr.p1[0] + tr.p2[0]) / 3, (tr.p0[1] + tr.p1[1] + tr.p2[1]) / 3, (tr.p0[2] + tr.p1[2] + tr.p2[2]) / 3];
        cx += tc[0] * tr.area; cy += tc[1] * tr.area; cz += tc[2] * tr.area;
        if (tr.u0 < minU) minU = tr.u0; if (tr.u1 > maxU) maxU = tr.u1;
        if (tr.v0 < minV) minV = tr.v0; if (tr.v1 > maxV) maxV = tr.v1;
        for (const p of [tr.p0, tr.p1, tr.p2]) { if (p[2] < zMin) zMin = p[2]; if (p[2] > zMax) zMax = p[2]; }
        elemSet.add(tr.elemId);
        // Rasterize triangle into UV occupancy points
        const steps = Math.max(2, Math.min(20, Math.ceil(Math.max(tr.u1 - tr.u0, tr.v1 - tr.v0) / 0.2)));
        for (let a = 0; a <= steps; a++) {
          for (let b2 = 0; b2 <= steps - a; b2++) {
            const wa = a / steps, wb = b2 / steps, wc = 1 - wa - wb;
            uvSamples.push(
              wa * tr.uv0[0] + wb * tr.uv1[0] + wc * tr.uv2[0],
              wa * tr.uv0[1] + wb * tr.uv1[1] + wc * tr.uv2[1]
            );
          }
        }
      }
      if (area < minPatchArea) continue;
      const centroid = [cx / area, cy / area, cz / area];
      const n = b.n.slice();
      const d = dot(n, centroid);
      const uCen = dot(sub(centroid, origin), u), vCen = dot(sub(centroid, origin), v);
      const localMinU = minU - uCen, localMaxU = maxU - uCen;
      const localMinV = minV - vCen, localMaxV = maxV - vCen;
      const localSamples = new Float32Array(uvSamples.length);
      for (let i = 0; i < uvSamples.length; i += 2) {
        localSamples[i] = uvSamples[i] - uCen;
        localSamples[i + 1] = uvSamples[i + 1] - vCen;
      }
      const width = localMaxU - localMinU, height = localMaxV - localMinV;
      const kind = Math.abs(n[2]) < 0.25 ? 'vertical' : Math.abs(n[2]) > 0.85 ? 'horizontal' : 'other';
      const role = kind === 'vertical'
        ? (width < 1.35 ? 'pier_face' : 'wall')
        : kind === 'horizontal'
          ? (n[2] < -0.5 ? 'underside' : area > 8 ? 'slab' : 'bearing_top')
          : 'sloped';
      const elemIds = [...elemSet];
      const primaryElem = elems[elemIds[0]];
      const label = primaryElem?.name || primaryElem?.kind || primaryElem?.type || `Model ${role} ${nextId}`;

      patches.push({
        id: `M${nextId++}`,
        source: 'model',
        kind,
        role,
        label,
        n,
        d,
        normalSignKnown: true,
        centroid,
        u,
        v,
        minU: localMinU,
        maxU: localMaxU,
        minV: localMinV,
        maxV: localMaxV,
        width,
        height,
        area,
        zMin,
        zMax,
        azimuth: kind === 'vertical' ? Math.atan2(n[1], n[0]) : null,
        triCount: comp.length,
        elemIds,
        occ: buildOccupancyGrid(localSamples, localMinU, localMaxU, localMinV, localMaxV, 0.22)
      });
    }
  }

  patches.sort((a, b) => b.area - a.area);
  return { patches, isolation: iso };
}

/* ============================================================================
 * 3. SCAN VOXELIZATION, PCA NORMALS & BOUNDED PLANAR PATCH EXTRACTION
 * ========================================================================== */

/**
 * Deterministic spatially-balanced voxel subsampling in scan-local meters.
 * Never mutates the input position array.
 */
export function voxelizeCloud(pos, unitScale = 1, opts = {}) {
  const totalPts = Math.floor(pos.length / 3);
  if (totalPts < 30) return { count: 0, voxelSize: 0.04, pts: new Float32Array(0), counts: new Uint32Array(0), keys: new Float64Array(0), min: [0, 0, 0], max: [0, 0, 0], gridMap: new Map() };

  // Deterministic stride for bounding-box estimation and reading very large clouds (> 2M points)
  const boxStride = Math.max(1, Math.floor(totalPts / 80000));
  const xs = [], ys = [], zs = [];
  for (let i = 0; i < totalPts; i += boxStride) {
    const x = pos[i * 3] * unitScale, y = pos[i * 3 + 1] * unitScale, z = pos[i * 3 + 2] * unitScale;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) { xs.push(x); ys.push(y); zs.push(z); }
  }
  if (xs.length < 20) return { count: 0, voxelSize: 0.04, pts: new Float32Array(0), counts: new Uint32Array(0), keys: new Float64Array(0), min: [0, 0, 0], max: [0, 0, 0], gridMap: new Map() };
  xs.sort((a, b) => a - b); ys.sort((a, b) => a - b); zs.sort((a, b) => a - b);
  const loIdx = Math.floor(xs.length * 0.005), hiIdx = Math.min(xs.length - 1, Math.ceil(xs.length * 0.995) - 1);
  const min = [xs[loIdx] - 0.5, ys[loIdx] - 0.5, zs[loIdx] - 0.5];
  const max = [xs[hiIdx] + 0.5, ys[hiIdx] + 0.5, zs[hiIdx] + 0.5];
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);

  const voxelSize = opts.voxelSize ?? clamp(diag / 450, 0.035, 0.08);
  const invV = 1 / voxelSize;
  const maxRead = opts.maxReadPoints ?? 1800000;
  const stride = Math.max(1, Math.floor(totalPts / maxRead));

  // Clamp integer voxel coords into safe range [0, 65535] for exact 53-bit integer hashing
  const ox = min[0], oy = min[1], oz = min[2];
  const MAX_DIM = 32767;
  const sumX = [], sumY = [], sumZ = [], cnt = [], ixArr = [], iyArr = [], izArr = [];
  const gridMap = new Map();

  for (let i = 0; i < totalPts; i += stride) {
    const x = pos[i * 3] * unitScale, y = pos[i * 3 + 1] * unitScale, z = pos[i * 3 + 2] * unitScale;
    if (!(x === x && y === y && z === z)) continue;
    const ix = Math.floor((x - ox) * invV);
    const iy = Math.floor((y - oy) * invV);
    const iz = Math.floor((z - oz) * invV);
    if (ix < -1000 || ix > MAX_DIM || iy < -1000 || iy > MAX_DIM || iz < -1000 || iz > 16000) continue;
    const key = (ix + 1024) + (iy + 1024) * 65536 + (iz + 1024) * 4294967296;
    let idx = gridMap.get(key);
    if (idx === undefined) {
      idx = sumX.length;
      gridMap.set(key, idx);
      sumX.push(x); sumY.push(y); sumZ.push(z); cnt.push(1);
      ixArr.push(ix); iyArr.push(iy); izArr.push(iz);
    } else {
      sumX[idx] += x; sumY[idx] += y; sumZ[idx] += z; cnt[idx]++;
    }
  }

  const count = sumX.length;
  const pts = new Float32Array(count * 3);
  const counts = new Uint32Array(count);
  const coords = new Int32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const c = cnt[i];
    pts[i * 3] = sumX[i] / c;
    pts[i * 3 + 1] = sumY[i] / c;
    pts[i * 3 + 2] = sumZ[i] / c;
    counts[i] = c;
    coords[i * 3] = ixArr[i];
    coords[i * 3 + 1] = iyArr[i];
    coords[i * 3 + 2] = izArr[i];
  }
  return { count, voxelSize, pts, counts, coords, min, max, diag, gridMap, totalInputPoints: totalPts, stride };
}

function estimateVoxelNormals(vox, opts = {}) {
  const n = vox.count, pts = vox.pts, coords = vox.coords, gridMap = vox.gridMap;
  const normals = new Float32Array(n * 3);
  const scatter = new Float32Array(n);
  const planarity = new Float32Array(n);
  const valid = new Uint8Array(n);
  const r = opts.normalStencilRadius ?? 2; // 5x5x5 voxel neighborhood (~16-20 cm diameter)
  const minNb = opts.minNormalNeighbors ?? 6;
  const nbBuf = new Int32Array(125);

  for (let i = 0; i < n; i++) {
    const ix = coords[i * 3], iy = coords[i * 3 + 1], iz = coords[i * 3 + 2];
    let k = 0, mx = 0, my = 0, mz = 0;
    for (let dz = -r; dz <= r; dz++) {
      const kz = (iz + dz + 1024) * 4294967296;
      for (let dy = -r; dy <= r; dy++) {
        const kyz = kz + (iy + dy + 1024) * 65536;
        for (let dx = -r; dx <= r; dx++) {
          const j = gridMap.get(kyz + (ix + dx + 1024));
          if (j !== undefined) {
            nbBuf[k++] = j;
            mx += pts[j * 3]; my += pts[j * 3 + 1]; mz += pts[j * 3 + 2];
          }
        }
      }
    }
    if (k < minNb) { scatter[i] = 1; continue; }
    mx /= k; my /= k; mz /= k;
    let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
    for (let a = 0; a < k; a++) {
      const j = nbBuf[a];
      const dx = pts[j * 3] - mx, dy = pts[j * 3 + 1] - my, dz = pts[j * 3 + 2] - mz;
      xx += dx * dx; xy += dx * dy; xz += dx * dz;
      yy += dy * dy; yz += dy * dz; zz += dz * dz;
    }
    const eig = eigen3Sym(xx, xy, xz, yy, yz, zz);
    const [l0, l1, l2] = eig.values;
    const tr = l0 + l1 + l2;
    if (tr < 1e-10) { scatter[i] = 1; continue; }
    const sc = l2 / tr;
    const pl = (l1 - l2) / (l0 + 1e-12);
    let nv = eig.vectors[2];
    // Canonical sign: horizontal normals point +Z; vertical normals point toward positive first dominant axis
    if (Math.abs(nv[2]) > 0.7) { if (nv[2] < 0) nv = scale(nv, -1); }
    else if (nv[0] < -1e-6 || (Math.abs(nv[0]) <= 1e-6 && nv[1] < 0)) nv = scale(nv, -1);
    normals[i * 3] = nv[0]; normals[i * 3 + 1] = nv[1]; normals[i * 3 + 2] = nv[2];
    scatter[i] = sc;
    planarity[i] = pl;
    if (sc < 0.045 && pl > 0.2) valid[i] = 1;
  }
  return { normals, scatter, planarity, valid };
}

function fitPlanePCAFromIndices(pts, indices) {
  const m = indices.length;
  let mx = 0, my = 0, mz = 0;
  for (let i = 0; i < m; i++) {
    const j = indices[i] * 3;
    mx += pts[j]; my += pts[j + 1]; mz += pts[j + 2];
  }
  mx /= m; my /= m; mz /= m;
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (let i = 0; i < m; i++) {
    const j = indices[i] * 3;
    const dx = pts[j] - mx, dy = pts[j + 1] - my, dz = pts[j + 2] - mz;
    xx += dx * dx; xy += dx * dy; xz += dx * dz;
    yy += dy * dy; yz += dy * dz; zz += dz * dz;
  }
  const eig = eigen3Sym(xx, xy, xz, yy, yz, zz);
  const n = eig.vectors[2];
  const c = [mx, my, mz];
  return { n, c, d: dot(n, c) };
}

// Deterministic RANSAC + trimmed least-squares plane refinement on a voxel cluster
function refineClusterPlane(pts, indices, band, seed = 0x51a7) {
  const m = indices.length;
  if (m < 6) return null;
  let plane = fitPlanePCAFromIndices(pts, indices);
  const rng = mulberry32(seed ^ m);
  let bestCount = 0;
  for (let i = 0; i < m; i++) {
    const j = indices[i] * 3;
    if (Math.abs(plane.n[0] * pts[j] + plane.n[1] * pts[j + 1] + plane.n[2] * pts[j + 2] - plane.d) <= band) bestCount++;
  }
  // If PCA already has < 85% inliers, run deterministic RANSAC to reject corner/clutter contamination
  if (bestCount < m * 0.85 && m >= 12) {
    const iters = Math.min(80, Math.max(25, Math.floor(m / 4)));
    for (let it = 0; it < iters; it++) {
      const ia = indices[Math.floor(rng() * m)] * 3;
      const ib = indices[Math.floor(rng() * m)] * 3;
      const ic = indices[Math.floor(rng() * m)] * 3;
      if (ia === ib || ib === ic || ia === ic) continue;
      const e1 = [pts[ib] - pts[ia], pts[ib + 1] - pts[ia + 1], pts[ib + 2] - pts[ia + 2]];
      const e2 = [pts[ic] - pts[ia], pts[ic + 1] - pts[ia + 1], pts[ic + 2] - pts[ia + 2]];
      const cr = cross(e1, e2), l = len(cr);
      if (l < 1e-6) continue;
      const n = scale(cr, 1 / l);
      const d = n[0] * pts[ia] + n[1] * pts[ia + 1] + n[2] * pts[ia + 2];
      let cnt = 0;
      for (let i = 0; i < m; i++) {
        const j = indices[i] * 3;
        if (Math.abs(n[0] * pts[j] + n[1] * pts[j + 1] + n[2] * pts[j + 2] - d) <= band) cnt++;
      }
      if (cnt > bestCount) { bestCount = cnt; plane = { n, c: [pts[ia], pts[ia + 1], pts[ia + 2]], d }; }
    }
  }
  // Two passes of tight least-squares refinement
  let inliers = indices;
  for (let pass = 0; pass < 2; pass++) {
    const next = [];
    for (let i = 0; i < indices.length; i++) {
      const j = indices[i] * 3;
      if (Math.abs(plane.n[0] * pts[j] + plane.n[1] * pts[j + 1] + plane.n[2] * pts[j + 2] - plane.d) <= band) next.push(indices[i]);
    }
    if (next.length < 6) return null;
    inliers = next;
    plane = fitPlanePCAFromIndices(pts, inliers);
  }
  let ss = 0;
  for (let i = 0; i < inliers.length; i++) {
    const j = inliers[i] * 3;
    const e = plane.n[0] * pts[j] + plane.n[1] * pts[j + 1] + plane.n[2] * pts[j + 2] - plane.d;
    ss += e * e;
  }
  return { ...plane, inliers, rms: Math.sqrt(ss / inliers.length), inlierRatio: inliers.length / m };
}

export function extractScanPlanes(vox, opts = {}) {
  const { normals, scatter, planarity, valid } = estimateVoxelNormals(vox, opts);
  const n = vox.count, pts = vox.pts, coords = vox.coords, gridMap = vox.gridMap, counts = vox.counts;
  const vs = vox.voxelSize;
  const growRadius = opts.growRadiusVoxels ?? 2;
  const normalCos = Math.cos((opts.growNormalDeg ?? 14) * RAD);
  const planeBand = opts.scanPlaneBandM ?? Math.max(0.022, vs * 0.6);
  const minVoxels = opts.minPatchVoxels ?? 10;
  const minArea = opts.minScanPatchArea ?? 0.08;

  // Sort valid planar voxels by lowest scatter (flattest surface centers first)
  const seeds = [];
  for (let i = 0; i < n; i++) if (valid[i]) seeds.push(i);
  seeds.sort((a, b) => (scatter[a] - scatter[b]) || (a - b));

  const visited = new Uint8Array(n);
  const rawClusters = [];
  const queue = [];

  for (let si = 0; si < seeds.length; si++) {
    const s = seeds[si];
    if (visited[s]) continue;
    visited[s] = 1;
    let nx = normals[s * 3], ny = normals[s * 3 + 1], nz = normals[s * 3 + 2];
    let cx = pts[s * 3], cy = pts[s * 3 + 1], cz = pts[s * 3 + 2];
    let d = nx * cx + ny * cy + nz * cz;
    const cluster = [s];
    queue.length = 0;
    queue.push(s);
    let qHead = 0, nextRefit = 24;

    while (qHead < queue.length) {
      const cur = queue[qHead++];
      const ix = coords[cur * 3], iy = coords[cur * 3 + 1], iz = coords[cur * 3 + 2];
      for (let dz = -growRadius; dz <= growRadius; dz++) {
        const kz = (iz + dz + 1024) * 4294967296;
        for (let dy = -growRadius; dy <= growRadius; dy++) {
          const kyz = kz + (iy + dy + 1024) * 65536;
          for (let dx = -growRadius; dx <= growRadius; dx++) {
            const j = gridMap.get(kyz + (ix + dx + 1024));
            if (j === undefined || visited[j]) continue;
            // Distance to running plane
            const px = pts[j * 3], py = pts[j * 3 + 1], pz = pts[j * 3 + 2];
            if (Math.abs(nx * px + ny * py + nz * pz - d) > planeBand) continue;
            // If j has a valid normal, verify normal consistency
            if (valid[j]) {
              const nd = Math.abs(nx * normals[j * 3] + ny * normals[j * 3 + 1] + nz * normals[j * 3 + 2]);
              if (nd < normalCos) continue;
            }
            visited[j] = 1;
            cluster.push(j);
            if (valid[j]) queue.push(j);
            if (cluster.length === nextRefit) {
              const p = fitPlanePCAFromIndices(pts, cluster);
              nx = p.n[0]; ny = p.n[1]; nz = p.n[2]; d = p.d;
              nextRefit = Math.floor(nextRefit * 1.8);
            }
          }
        }
      }
    }

    if (cluster.length < minVoxels) continue;
    const ref = refineClusterPlane(pts, cluster, planeBand, 0x9e3779b9 ^ rawClusters.length);
    if (!ref || ref.inliers.length < minVoxels || ref.rms > 0.025) continue;
    rawClusters.push(ref);
  }

  // Merge nearly-coplanar nearby fragments (e.g. a wall briefly interrupted by a column/equipment)
  const mergedCos = Math.cos(3.0 * RAD);
  const mergedOff = Math.max(0.025, vs * 0.7);
  const alive = new Uint8Array(rawClusters.length).fill(1);
  // Precompute AABBs for clusters
  const boxes = rawClusters.map(cl => {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (const idx of cl.inliers) {
      const x = pts[idx * 3], y = pts[idx * 3 + 1], z = pts[idx * 3 + 2];
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    return [x0, y0, z0, x1, y1, z1];
  });

  // Sort larger clusters first before merging
  const order = Array.from({ length: rawClusters.length }, (_, i) => i).sort((a, b) => rawClusters[b].inliers.length - rawClusters[a].inliers.length);
  for (let ii = 0; ii < order.length; ii++) {
    const i = order[ii];
    if (!alive[i]) continue;
    let ci = rawClusters[i], bi = boxes[i];
    for (let jj = ii + 1; jj < order.length; jj++) {
      const j = order[jj];
      if (!alive[j]) continue;
      const cj = rawClusters[j], bj = boxes[j];
      const nd = dot(ci.n, cj.n);
      if (Math.abs(nd) < mergedCos) continue;
      const off = Math.abs(dot(ci.n, cj.c) - ci.d);
      if (off > mergedOff) continue;
      // Only merge if within 0.85m spatially (keeps separate piers distinct while bridging brief occlusions)
      const gap = 0.85;
      if (bi[3] + gap < bj[0] || bj[3] + gap < bi[0] || bi[4] + gap < bj[1] || bj[4] + gap < bi[1] || bi[5] + gap < bj[2] || bj[5] + gap < bi[2]) continue;
      const combined = ci.inliers.concat(cj.inliers);
      const ref = refineClusterPlane(pts, combined, planeBand, 0x12345 ^ i);
      if (ref && ref.rms <= 0.025) {
        rawClusters[i] = ci = ref;
        bi = boxes[i] = [Math.min(bi[0], bj[0]), Math.min(bi[1], bj[1]), Math.min(bi[2], bj[2]), Math.max(bi[3], bj[3]), Math.max(bi[4], bj[4]), Math.max(bi[5], bj[5])];
        alive[j] = 0;
      }
    }
  }

  // Build final structured scan patches with 2D basis, extents, occupancy, and deterministic sample points
  const patches = [];
  let nextId = 1;
  for (let ci = 0; ci < rawClusters.length; ci++) {
    if (!alive[ci]) continue;
    const cl = rawClusters[ci];
    let nvec = cl.n.slice();
    const kind = Math.abs(nvec[2]) < 0.25 ? 'vertical' : Math.abs(nvec[2]) > 0.85 ? 'horizontal' : 'other';
    if (kind === 'horizontal' && nvec[2] < 0) nvec = scale(nvec, -1);
    const d = dot(nvec, cl.c);
    const { u, v } = planeBasis(nvec);
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    let zMin = Infinity, zMax = -Infinity, rawPts = 0;
    const uvArr = new Float32Array(cl.inliers.length * 2);

    for (let k = 0; k < cl.inliers.length; k++) {
      const idx = cl.inliers[k];
      rawPts += counts[idx];
      const px = pts[idx * 3], py = pts[idx * 3 + 1], pz = pts[idx * 3 + 2];
      const rx = px - cl.c[0], ry = py - cl.c[1], rz = pz - cl.c[2];
      const pu = rx * u[0] + ry * u[1] + rz * u[2];
      const pv = rx * v[0] + ry * v[1] + rz * v[2];
      uvArr[k * 2] = pu; uvArr[k * 2 + 1] = pv;
      if (pu < minU) minU = pu; if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv; if (pv > maxV) maxV = pv;
      if (pz < zMin) zMin = pz; if (pz > zMax) zMax = pz;
    }

    const width = maxU - minU, height = maxV - minV;
    const occ = buildOccupancyGrid(uvArr, minU, maxU, minV, maxV, Math.max(0.12, vs * 3));
    let occCells = 0;
    for (let k = 0; k < occ.grid.length; k++) if (occ.grid[k]) occCells++;
    // Area estimated from voxel footprint (tight upper-bounded by occupied grid cells)
    const area = Math.min(width * height, Math.max(cl.inliers.length * vs * vs, occCells * occ.du * occ.dv * 0.7));
    if (area < minArea || Math.min(width, height) < 0.08) continue;

    // Deterministic representative sample points for fast scoring & IRLS refinement (up to 120 per patch)
    const maxSamp = Math.min(cl.inliers.length, Math.max(24, Math.min(120, Math.round(area * 22))));
    const sampStep = cl.inliers.length / maxSamp;
    const samplePts = new Float32Array(maxSamp * 3);
    for (let k = 0; k < maxSamp; k++) {
      const idx = cl.inliers[Math.floor(k * sampStep)] * 3;
      samplePts[k * 3] = pts[idx];
      samplePts[k * 3 + 1] = pts[idx + 1];
      samplePts[k * 3 + 2] = pts[idx + 2];
    }

    const role = kind === 'vertical'
      ? (width < 1.35 ? 'pier_face' : 'wall')
      : kind === 'horizontal'
        ? (area > 8 ? 'slab' : 'bearing_top')
        : 'sloped';

    patches.push({
      id: `S${nextId++}`,
      source: 'scan',
      kind,
      role,
      label: `Scan ${role.replace('_', ' ')} ${nextId - 1}`,
      n: nvec,
      d,
      normalSignKnown: kind === 'horizontal', // vertical scan faces start sign-ambiguous until thickness/pairing resolves
      centroid: cl.c,
      u,
      v,
      minU,
      maxU,
      minV,
      maxV,
      width,
      height,
      area,
      zMin,
      zMax,
      azimuth: kind === 'vertical' ? Math.atan2(nvec[1], nvec[0]) : null,
      voxelCount: cl.inliers.length,
      pointCount: rawPts,
      rms: cl.rms,
      inlierRatio: cl.inlierRatio,
      occ,
      samplePts
    });
  }

  patches.sort((a, b) => b.area - a.area);
  return { patches, planarVoxelCount: seeds.length, totalVoxelCount: n };
}

/* ============================================================================
 * 4. STRUCTURAL FEATURE GRAPH EXTRACTION (SCAN & MODEL)
 * ========================================================================== */

export function extractFoundationFeatures(patches, opts = {}) {
  const vertical = patches.filter(p => p.kind === 'vertical');
  const horizontal = patches.filter(p => p.kind === 'horizontal' && p.role !== 'underside');

  // 4.1 Elevation levels (cluster horizontal bearing surfaces within 3 cm)
  const elevations = [];
  const hSorted = horizontal.slice().sort((a, b) => a.centroid[2] - b.centroid[2]);
  for (const h of hSorted) {
    let grp = elevations.find(e => Math.abs(e.z - h.centroid[2]) <= 0.03);
    if (!grp) { grp = { z: h.centroid[2], totalArea: 0, zWeighted: 0, patches: [] }; elevations.push(grp); }
    grp.patches.push(h);
    grp.totalArea += h.area;
    grp.zWeighted += h.centroid[2] * h.area;
    grp.z = grp.zWeighted / grp.totalArea;
  }
  elevations.sort((a, b) => a.z - b.z);

  // Elevation steps (differences between distinct elevation tiers)
  const steps = [];
  for (let i = 0; i < elevations.length; i++) {
    for (let j = i + 1; j < elevations.length; j++) {
      const dz = elevations[j].z - elevations[i].z;
      if (dz >= 0.05 && dz <= 4.0) {
        steps.push({ lowZ: elevations[i].z, highZ: elevations[j].z, deltaZ: dz, lowArea: elevations[i].totalArea, highArea: elevations[j].totalArea });
      }
    }
  }

  // 4.2 Wall thicknesses & parallel wall spacings
  const wallThicknesses = [];
  const parallelSpacings = [];
  const parCos = Math.cos(4.0 * RAD);

  for (let i = 0; i < vertical.length; i++) {
    const a = vertical[i];
    for (let j = i + 1; j < vertical.length; j++) {
      const b = vertical[j];
      const nd = dot(a.n, b.n);
      if (Math.abs(nd) < parCos) continue;
      // Perpendicular spacing
      const signedSep = dot(a.n, sub(b.centroid, a.centroid));
      const sep = Math.abs(signedSep);
      if (sep < 0.08) continue;
      // Lateral overlap along a.u
      const bu0 = dot(sub(add(b.centroid, scale(b.u, b.minU)), a.centroid), a.u);
      const bu1 = dot(sub(add(b.centroid, scale(b.u, b.maxU)), a.centroid), a.u);
      const bMinU = Math.min(bu0, bu1), bMaxU = Math.max(bu0, bu1);
      const latOverlap = Math.min(a.maxU, bMaxU) - Math.max(a.minU, bMinU);
      const zOverlap = Math.min(a.zMax, b.zMax) - Math.max(a.zMin, b.zMin);

      if (sep >= 0.12 && sep <= 1.20 && latOverlap >= Math.min(0.4, 0.35 * Math.min(a.width, b.width)) && zOverlap >= 0.15) {
        // Check if model normals genuinely face away from each other (opposite sides of a solid wall)
        const outwardAway = a.normalSignKnown && b.normalSignKnown
          ? (nd < -parCos && dot(a.n, sub(a.centroid, b.centroid)) > 0)
          : true;
        if (outwardAway) {
          wallThicknesses.push({ a: a.id, b: b.id, thickness: sep, overlap: latOverlap });
          // For scan walls, observing both opposing wall faces resolves outward normals (pointing away from solid center)!
          if (a.source === 'scan' && sep <= 0.85 && latOverlap >= 0.6 * Math.min(a.width, b.width)) {
            if (dot(a.n, sub(a.centroid, b.centroid)) < 0) {
              a.n = scale(a.n, -1); a.d = dot(a.n, a.centroid); a.azimuth = Math.atan2(a.n[1], a.n[0]);
            }
            if (dot(b.n, sub(b.centroid, a.centroid)) < 0) {
              b.n = scale(b.n, -1); b.d = dot(b.n, b.centroid); b.azimuth = Math.atan2(b.n[1], b.n[0]);
            }
            a.normalSignKnown = true;
            b.normalSignKnown = true;
          }
        }
      } else if (sep > 1.20 && latOverlap > -1.0) {
        parallelSpacings.push({ a: a.id, b: b.id, spacing: sep, sameDirection: nd > 0 });
      }
    }
  }

  // 4.3 Inside & outside corners from intersecting non-parallel vertical patches
  const corners = [];
  const minSin = Math.sin(20 * RAD);
  const cornerGap = opts.cornerGapM ?? 0.55;
  let cid = 1;
  for (let i = 0; i < vertical.length; i++) {
    const a = vertical[i];
    for (let j = i + 1; j < vertical.length; j++) {
      const b = vertical[j];
      const det = a.n[0] * b.n[1] - a.n[1] * b.n[0];
      if (Math.abs(det) < minSin) continue;
      // Check Z overlap
      const zLo = Math.max(a.zMin, b.zMin), zHi = Math.min(a.zMax, b.zMax);
      if (zHi - zLo < 0.12) continue;
      // 2D intersection of vertical planes in XY
      const da = a.n[0] * a.centroid[0] + a.n[1] * a.centroid[1];
      const db = b.n[0] * b.centroid[0] + b.n[1] * b.centroid[1];
      const x = (da * b.n[1] - db * a.n[1]) / det;
      const y = (a.n[0] * db - b.n[0] * da) / det;
      const z = 0.5 * (zLo + zHi);

      // Distance from intersection to each patch's horizontal segment [minU, maxU]
      const ua = (x - a.centroid[0]) * a.u[0] + (y - a.centroid[1]) * a.u[1];
      const ub = (x - b.centroid[0]) * b.u[0] + (y - b.centroid[1]) * b.u[1];
      const ga = ua < a.minU ? a.minU - ua : ua > a.maxU ? ua - a.maxU : 0;
      const gb = ub < b.minU ? b.minU - ub : ub > b.maxU ? ub - b.maxU : 0;
      if (ga > cornerGap || gb > cornerGap) continue;

      const angleDeg = Math.acos(clamp(Math.abs(a.n[0] * b.n[0] + a.n[1] * b.n[1]), 0, 1)) * DEG;
      let kind = 'unknown';
      if (a.normalSignKnown && b.normalSignKnown) {
        const sA = a.n[0] * (b.centroid[0] - x) + a.n[1] * (b.centroid[1] - y);
        const sB = b.n[0] * (a.centroid[0] - x) + b.n[1] * (a.centroid[1] - y);
        if (sA < -0.05 && sB < -0.05) kind = 'outside';
        else if (sA > 0.05 && sB > 0.05) kind = 'inside';
        else kind = 't_junction';
      }
      corners.push({
        id: `${a.source === 'model' ? 'MC' : 'SC'}${cid++}`,
        point: [x, y, z],
        zMin: zLo,
        zMax: zHi,
        patchA: a.id,
        patchB: b.id,
        angleDeg,
        kind,
        gap: Math.max(ga, gb),
        strength: Math.min(a.area, b.area)
      });
    }
  }
  corners.sort((a, b) => b.strength - a.strength);

  // 4.4 Piers and pilasters: clusters of 3-4 compact vertical faces within a 2.2m footprint
  const compact = vertical.filter(p => p.width >= 0.18 && p.width <= 2.2);
  const usedCompact = new Set();
  const piers = [];
  for (let i = 0; i < compact.length; i++) {
    if (usedCompact.has(compact[i].id)) continue;
    const grp = [compact[i]];
    usedCompact.add(compact[i].id);
    for (let j = i + 1; j < compact.length; j++) {
      if (usedCompact.has(compact[j].id)) continue;
      const dxy = Math.hypot(compact[j].centroid[0] - compact[i].centroid[0], compact[j].centroid[1] - compact[i].centroid[1]);
      if (dxy <= 1.8 && Math.min(compact[i].zMax, compact[j].zMax) > Math.max(compact[i].zMin, compact[j].zMin)) {
        grp.push(compact[j]);
        usedCompact.add(compact[j].id);
      }
    }
    if (grp.length >= 3) {
      let cx = 0, cy = 0, cz = 0;
      for (const p of grp) { cx += p.centroid[0]; cy += p.centroid[1]; cz += p.centroid[2]; }
      cx /= grp.length; cy /= grp.length; cz /= grp.length;
      const cap = horizontal.find(h => Math.hypot(h.centroid[0] - cx, h.centroid[1] - cy) < 1.2 && h.area < 4.5);
      piers.push({
        kind: grp.length >= 4 ? 'pier' : 'pilaster',
        center: [cx, cy, cz],
        faces: grp.map(p => p.id),
        capId: cap?.id || null,
        topZ: cap ? cap.centroid[2] : Math.max(...grp.map(p => p.zMax))
      });
    }
  }

  return {
    patches,
    vertical,
    horizontal,
    elevations,
    steps,
    wallThicknesses,
    parallelSpacings,
    corners,
    piers,
    fingerprint: {
      verticalCount: vertical.length,
      horizontalCount: horizontal.length,
      elevationLevels: elevations.map(e => +e.z.toFixed(3)),
      cornerCount: corners.length,
      thicknessCount: wallThicknesses.length,
      pierCount: piers.length
    }
  };
}

/* ============================================================================
 * 5. GLOBAL RIGID CANDIDATE GENERATION (YAW + 4-PlCS + CORNERS + ELEVATION)
 * ========================================================================== */

function generateCandidateYaws(scanF, modelF, maxYaws = 14) {
  const sVert = scanF.vertical.slice(0, 32);
  const mVert = modelF.vertical.slice(0, 48);
  const votes = [];

  for (const s of sVert) {
    for (const m of mVert) {
      const w = Math.sqrt(s.area * m.area);
      const aPos = wrapPi(m.azimuth - s.azimuth);
      votes.push({ a: aPos, w });
      // Always test flipped normal too (in case single-sided scan normal is opposite)
      votes.push({ a: wrapPi(aPos + Math.PI), w: s.normalSignKnown ? w * 0.65 : w });
    }
  }
  if (!votes.length) return [0];

  // 1-degree circular histogram smoothing & peak extraction
  const BINS = 360;
  const hist = new Float64Array(BINS);
  for (const v of votes) {
    const b = ((Math.round(v.a * DEG) % BINS) + BINS) % BINS;
    hist[b] += v.w;
    hist[(b + 1) % BINS] += v.w * 0.5;
    hist[(b + BINS - 1) % BINS] += v.w * 0.5;
  }

  // Pick local peaks separated by at least 4 degrees
  const peaks = [];
  for (let b = 0; b < BINS; b++) {
    if (hist[b] <= 0) continue;
    const prev = hist[(b + BINS - 1) % BINS], next = hist[(b + 1) % BINS];
    if (hist[b] >= prev && hist[b] >= next) peaks.push({ b, score: hist[b] });
  }
  peaks.sort((a, b) => b.score - a.score);

  const chosen = [];
  for (const pk of peaks) {
    if (chosen.length >= maxYaws) break;
    const approx = (pk.b > 180 ? pk.b - 360 : pk.b) * RAD;
    if (chosen.some(c => Math.abs(wrapPi(c - approx)) < 4 * RAD)) continue;
    // Refine yaw by circular weighted mean of votes within 3.5 degrees
    let sx = 0, sy = 0;
    for (const v of votes) {
      if (Math.abs(wrapPi(v.a - approx)) <= 3.5 * RAD) {
        sx += Math.cos(v.a) * v.w;
        sy += Math.sin(v.a) * v.w;
      }
    }
    chosen.push(sx || sy ? Math.atan2(sy, sx) : approx);
  }
  return chosen;
}

function segmentOverlap(a0, a1, b0, b1) {
  return Math.min(a1, b1) - Math.max(a0, b0);
}

function generateCandidatesForYaw(yaw, scanF, modelF, opts = {}) {
  const R = rotZ(yaw);
  const sVert = scanF.vertical.slice(0, 28);
  const mVert = modelF.vertical.slice(0, 44);
  const angCos = Math.cos(7.0 * RAD);
  const minPairSin = Math.sin(15.0 * RAD);
  const spanPad = 0.6;

  // Pre-rotate scan vertical walls
  const rotS = sVert.map(s => {
    const rn = apply3(R, s.n);
    const rc = apply3(R, s.centroid);
    const ru = apply3(R, s.u);
    return { s, rn, rc, ru };
  });

  // Compatible (scan, model) wall pairs under this yaw
  const compat = [];
  for (const rs of rotS) {
    for (const m of mVert) {
      const nd = rs.rn[0] * m.n[0] + rs.rn[1] * m.n[1];
      if (Math.abs(nd) < angCos) continue;
      // If scan normal sign is strongly confirmed from wall thickness, prefer same sign but still allow flip at lower priority
      const signOk = !rs.s.normalSignKnown || nd > 0;
      const rhs = m.d - (m.n[0] * rs.rc[0] + m.n[1] * rs.rc[1]);
      compat.push({
        rs, m, nd, sign: nd >= 0 ? 1 : -1, rhs,
        w: Math.sqrt(rs.s.area * m.area) * (signOk ? 1.0 : 0.45)
      });
    }
  }
  if (compat.length < 2) return [];
  compat.sort((a, b) => b.w - a.w);
  const topCompat = compat.slice(0, 90);

  // Cluster 2D translations (tx, ty) voted by non-parallel wall pairs + corners
  const xyClusters = []; // { tx, ty, w, count }
  const addXY = (tx, ty, w) => {
    for (const c of xyClusters) {
      if (Math.hypot(c.tx - tx, c.ty - ty) <= 0.16) {
        const nw = c.w + w;
        c.tx = (c.tx * c.w + tx * w) / nw;
        c.ty = (c.ty * c.w + ty * w) / nw;
        c.w = nw;
        c.count++;
        return;
      }
    }
    xyClusters.push({ tx, ty, w, count: 1 });
  };

  for (let i = 0; i < topCompat.length; i++) {
    const a = topCompat[i];
    for (let j = i + 1; j < topCompat.length; j++) {
      const b = topCompat[j];
      if (a.rs.s === b.rs.s || a.m === b.m) continue;
      const det = a.m.n[0] * b.m.n[1] - a.m.n[1] * b.m.n[0];
      if (Math.abs(det) < minPairSin) continue;

      const tx = (a.rhs * b.m.n[1] - b.rhs * a.m.n[1]) / det;
      const ty = (a.m.n[0] * b.rhs - b.m.n[0] * a.rhs) / det;
      if (!Number.isFinite(tx) || !Number.isFinite(ty)) continue;

      // Fast longitudinal span overlap check on BOTH walls (eliminates >90% false matches!)
      const sc1x = a.rs.rc[0] + tx - a.m.centroid[0], sc1y = a.rs.rc[1] + ty - a.m.centroid[1];
      const u1c = sc1x * a.m.u[0] + sc1y * a.m.u[1];
      const u1sgn = (a.rs.ru[0] * a.m.u[0] + a.rs.ru[1] * a.m.u[1]) >= 0 ? 1 : -1;
      const s1Lo = u1c + (u1sgn > 0 ? a.rs.s.minU : -a.rs.s.maxU);
      const s1Hi = u1c + (u1sgn > 0 ? a.rs.s.maxU : -a.rs.s.minU);
      if (segmentOverlap(s1Lo, s1Hi, a.m.minU - spanPad, a.m.maxU + spanPad) <= 0) continue;

      const sc2x = b.rs.rc[0] + tx - b.m.centroid[0], sc2y = b.rs.rc[1] + ty - b.m.centroid[1];
      const u2c = sc2x * b.m.u[0] + sc2y * b.m.u[1];
      const u2sgn = (b.rs.ru[0] * b.m.u[0] + b.rs.ru[1] * b.m.u[1]) >= 0 ? 1 : -1;
      const s2Lo = u2c + (u2sgn > 0 ? b.rs.s.minU : -b.rs.s.maxU);
      const s2Hi = u2c + (u2sgn > 0 ? b.rs.s.maxU : -b.rs.s.minU);
      if (segmentOverlap(s2Lo, s2Hi, b.m.minU - spanPad, b.m.maxU + spanPad) <= 0) continue;

      addXY(tx, ty, Math.sqrt(a.w * b.w));
    }
  }

  // Also inject corner-to-corner votes for this yaw
  const sCorners = scanF.corners.slice(0, 24), mCorners = modelF.corners.slice(0, 36);
  for (const sc of sCorners) {
    const rp = apply3(R, sc.point);
    for (const mc of mCorners) {
      if (Math.abs(sc.angleDeg - mc.angleDeg) > 8) continue;
      if (sc.kind !== 'unknown' && mc.kind !== 'unknown' && sc.kind !== mc.kind) continue;
      addXY(mc.point[0] - rp[0], mc.point[1] - rp[1], Math.sqrt(sc.strength * mc.strength) * 1.2);
    }
  }

  // Score XY clusters by quick 4-PlCS multi-wall congruence count
  for (const c of xyClusters) {
    let cong = 0;
    for (const cp of topCompat) {
      const off = Math.abs(cp.m.n[0] * (cp.rs.rc[0] + c.tx) + cp.m.n[1] * (cp.rs.rc[1] + c.ty) - cp.m.d);
      if (off <= 0.08) {
        const dx = cp.rs.rc[0] + c.tx - cp.m.centroid[0], dy = cp.rs.rc[1] + c.ty - cp.m.centroid[1];
        const uc = dx * cp.m.u[0] + dy * cp.m.u[1];
        const half = cp.rs.s.width * 0.5;
        if (segmentOverlap(uc - half, uc + half, cp.m.minU - 0.4, cp.m.maxU + 0.4) > 0) cong += cp.w;
      }
    }
    c.cong = cong;
  }
  xyClusters.sort((a, b) => (b.cong - a.cong) || (b.w - a.w));
  const topXY = xyClusters.slice(0, opts.maxXYPerYaw ?? 14);

  // Resolve tz (elevation) for each top XY cluster
  const sHoriz = scanF.horizontal.slice(0, 24);
  const mHoriz = modelF.horizontal.slice(0, 32);
  const candidates = [];

  for (const xy of topXY) {
    const zClusters = [];
    const addZ = (tz, w, fromHoriz) => {
      for (const zc of zClusters) {
        if (Math.abs(zc.tz - tz) <= 0.06) {
          const nw = zc.w + w;
          zc.tz = (zc.tz * zc.w + tz * w) / nw;
          zc.w = nw;
          zc.fromHoriz = zc.fromHoriz || fromHoriz;
          return;
        }
      }
      zClusters.push({ tz, w, fromHoriz });
    };

    // Match overlapping horizontal bearing surfaces (handles stepped multi-level foundations!)
    for (const sh of sHoriz) {
      const sc = apply3(R, sh.centroid);
      const sx = sc[0] + xy.tx, sy = sc[1] + xy.ty;
      const sr = Math.max(sh.width, sh.height) * 0.55 + 0.4;
      for (const mh of mHoriz) {
        const mr = Math.max(mh.width, mh.height) * 0.55 + 0.4;
        if (Math.hypot(sx - mh.centroid[0], sy - mh.centroid[1]) > sr + mr) continue;
        addZ(mh.centroid[2] - sc[2], Math.min(sh.area, mh.area) + 0.5, true);
      }
    }

    // Fallback when no horizontal surfaces exist or overlap: align vertical wall Z-top / Z-mid
    if (!zClusters.length) {
      for (const cp of topCompat) {
        const off = Math.abs(cp.m.n[0] * (cp.rs.rc[0] + xy.tx) + cp.m.n[1] * (cp.rs.rc[1] + xy.ty) - cp.m.d);
        if (off > 0.12) continue;
        addZ(cp.m.zMax - cp.rs.s.zMax, cp.w * 0.5, false);
        addZ(cp.m.centroid[2] - cp.rs.rc[2], cp.w * 0.3, false);
      }
    }
    if (!zClusters.length && mHoriz.length && sVert.length) {
      addZ(mHoriz[0].centroid[2] - sVert[0].zMax, 0.1, false);
    }

    zClusters.sort((a, b) => b.w - a.w);
    for (const zc of zClusters.slice(0, 3)) {
      candidates.push({
        yaw,
        R,
        t: [xy.tx, xy.ty, zc.tz],
        voteScore: xy.cong + zc.w,
        zFromHoriz: zc.fromHoriz
      });
    }
  }

  return candidates;
}

/* ============================================================================
 * 6. SCORING, DEFECT-PRESERVING CONTROL REFINEMENT & DEVIATION ANALYSIS
 * ========================================================================== */

// Exact distance from a 3D point p to a bounded model patch (using occupancy grid if available)
function pointToModelPatchDist(p, m, padUV = 0.08) {
  const rx = p[0] - m.centroid[0], ry = p[1] - m.centroid[1], rz = p[2] - m.centroid[2];
  const signed = rx * m.n[0] + ry * m.n[1] + rz * m.n[2];
  const u = rx * m.u[0] + ry * m.u[1] + rz * m.u[2];
  const v = rx * m.v[0] + ry * m.v[1] + rz * m.v[2];
  const du = u < m.minU - padUV ? (m.minU - padUV) - u : u > m.maxU + padUV ? u - (m.maxU + padUV) : 0;
  const dv = v < m.minV - padUV ? (m.minV - padUV) - v : v > m.maxV + padUV ? v - (m.maxV + padUV) : 0;
  if (du === 0 && dv === 0 && m.occ && !isOccupied(m.occ, u, v, 1)) {
    return { dist: Math.abs(signed) + 0.35, signed, inBounds: false };
  }
  return { dist: Math.hypot(signed, du, dv), signed, inBounds: du === 0 && dv === 0 };
}

// Fast coarse evaluation of a candidate (R, t) over scan patch sample points
function evaluateCandidateCoarse(R, t, scanF, modelF) {
  const tau = 0.08; // 80 mm Tukey cutoff for coarse ranking
  const tightTol = 0.025; // 25 mm (~1") tight agreement
  const normalCos = Math.cos(10 * RAD);

  let weightedScore = 0, totalAreaWeight = 0, tightAreaWeight = 0;
  let totalPts = 0, inlierPts = 0;
  const matchedModelIds = new Set();
  const matchedDirs = [];

  for (const s of scanF.patches) {
    if (s.kind === 'other') continue;
    const rn = apply3(R, s.n);
    // Filter compatible model patches by kind & normal alignment
    const mList = s.kind === 'vertical' ? modelF.vertical : modelF.horizontal;
    const compatM = [];
    for (const m of mList) {
      const nd = dot(rn, m.n);
      if (Math.abs(nd) >= normalCos) {
        if (s.kind === 'horizontal' && nd < 0) continue; // tops only match tops
        compatM.push({ m, nd });
      }
    }
    const pts = s.samplePts, np = pts.length / 3;
    const ptArea = s.area / Math.max(1, np);
    totalAreaWeight += s.area;
    totalPts += np;
    if (!compatM.length) continue;

    let bestPatchMatches = 0, bestM = null;
    const mHitCounts = new Map();

    for (let k = 0; k < np; k++) {
      const lx = pts[k * 3], ly = pts[k * 3 + 1], lz = pts[k * 3 + 2];
      const wx = R[0][0] * lx + R[0][1] * ly + R[0][2] * lz + t[0];
      const wy = R[1][0] * lx + R[1][1] * ly + R[1][2] * lz + t[1];
      const wz = R[2][0] * lx + R[2][1] * ly + R[2][2] * lz + t[2];
      const wp = [wx, wy, wz];

      let bestD = Infinity, hitM = null;
      for (const cm of compatM) {
        const res = pointToModelPatchDist(wp, cm.m, 0.12);
        // Penalize opposite normal if scan normal sign is verified from wall thickness
        const dEff = (s.normalSignKnown && cm.nd < 0) ? res.dist + 0.08 : res.dist;
        if (dEff < bestD) { bestD = dEff; hitM = cm.m; }
      }
      if (bestD < tau) {
        const u = bestD / tau;
        const tukey = (1 - u * u) * (1 - u * u);
        weightedScore += ptArea * tukey;
        if (bestD <= 0.05) {
          inlierPts++;
          const c = (mHitCounts.get(hitM) || 0) + 1;
          mHitCounts.set(hitM, c);
          if (c > bestPatchMatches) { bestPatchMatches = c; bestM = hitM; }
        }
        if (bestD <= tightTol) tightAreaWeight += ptArea;
      }
    }

    if (bestM && bestPatchMatches >= Math.max(3, np * 0.25)) {
      matchedModelIds.add(bestM.id);
      // Track independent normal directions
      let v = bestM.n.slice();
      for (const a of matchedDirs) { const d = dot(v, a); v = sub(v, scale(a, d)); }
      if (len(v) > 0.26 && matchedDirs.length < 3) matchedDirs.push(norm(v));
    }
  }

  // Corner agreement bonus (breaks symmetries on L-shapes, jogs, pilasters)
  let cornerBonus = 0;
  for (const sc of scanF.corners.slice(0, 24)) {
    const p = add(apply3(R, sc.point), t);
    for (const mc of modelF.corners) {
      if (Math.hypot(p[0] - mc.point[0], p[1] - mc.point[1]) <= 0.18 && Math.abs(sc.angleDeg - mc.angleDeg) <= 8) {
        cornerBonus += 0.35;
        break;
      }
    }
  }

  const scanCoverage = totalAreaWeight > 0 ? tightAreaWeight / totalAreaWeight : 0;
  const inlierRatio = totalPts > 0 ? inlierPts / totalPts : 0;
  const dirBonus = matchedDirs.length * 0.8;
  return {
    score: weightedScore + cornerBonus + dirBonus + matchedModelIds.size * 0.15,
    weightedScore,
    scanCoverage,
    inlierRatio,
    matchedPatches: matchedModelIds.size,
    lockedDirections: matchedDirs.length
  };
}

// Match each scan patch to its best corresponding model patch under (R, t)
export function matchPatches(R, t, scanF, modelF, opts = {}) {
  const maxDist = opts.maxMatchDistM ?? 0.20;
  const maxAngleDeg = opts.maxMatchAngleDeg ?? 10.0;
  const minCos = Math.cos(maxAngleDeg * RAD);
  const lockedMap = new Map();
  for (const lp of opts.lockedPairs || []) lockedMap.set(lp.scanPatchId, lp.modelPatchId);

  const pairs = [];
  for (const s of scanF.patches) {
    if (s.kind === 'other') continue;
    const rn = apply3(R, s.n);
    const rc = add(apply3(R, s.centroid), t);
    const mList = s.kind === 'vertical' ? modelF.vertical : modelF.horizontal;
    const lockedId = lockedMap.get(s.id);

    let best = null;
    for (const m of mList) {
      if (lockedId && m.id !== lockedId) continue;
      const nd = dot(rn, m.n);
      if (s.kind === 'horizontal' && nd < minCos) continue;
      if (!lockedId && Math.abs(nd) < minCos) continue;

      const pts = s.samplePts, np = pts.length / 3;
      let inBoundsCount = 0, sumSigned = 0, sumAbs = 0;
      const absList = [];
      for (let k = 0; k < np; k++) {
        const wp = [
          R[0][0] * pts[k * 3] + R[0][1] * pts[k * 3 + 1] + R[0][2] * pts[k * 3 + 2] + t[0],
          R[1][0] * pts[k * 3] + R[1][1] * pts[k * 3 + 1] + R[1][2] * pts[k * 3 + 2] + t[1],
          R[2][0] * pts[k * 3] + R[2][1] * pts[k * 3 + 1] + R[2][2] * pts[k * 3 + 2] + t[2]
        ];
        const r = pointToModelPatchDist(wp, m, 0.18);
        if (r.inBounds) {
          inBoundsCount++;
          sumSigned += r.signed;
          const a = Math.abs(r.signed);
          sumAbs += a;
          absList.push(a);
        }
      }
      const overlapRatio = inBoundsCount / Math.max(1, np);
      if (!lockedId && overlapRatio < 0.25) continue;

      const signedOffsetM = inBoundsCount > 0 ? sumSigned / inBoundsCount : dot(sub(rc, m.centroid), m.n);
      const meanAbs = inBoundsCount > 0 ? sumAbs / inBoundsCount : Math.abs(signedOffsetM);
      absList.sort((a, b) => a - b);
      const medAbs = absList.length ? absList[Math.floor(absList.length / 2)] : meanAbs;
      if (!lockedId && medAbs > maxDist) continue;

      const angleDeg = Math.acos(clamp(Math.abs(nd), 0, 1)) * DEG;
      const signPenalty = (s.normalSignKnown && nd < 0) ? 0.12 : 0;
      const cost = medAbs + angleDeg * 0.004 + signPenalty - overlapRatio * 0.02;
      if (!best || cost < best.cost) {
        best = {
          scanPatch: s,
          modelPatch: m,
          signedOffsetM,
          absOffsetM: Math.abs(signedOffsetM),
          medianAbsM: medAbs,
          angleDeg,
          normalSignFlip: nd < 0,
          overlapRatio,
          inBoundsCount,
          locked: !!lockedId,
          cost
        };
      }
    }
    if (best) pairs.push(best);
  }
  return pairs;
}

// Constrained defect-preserving Tukey-biweight IRLS point-to-plane refinement.
// Strictly preserves rigid R in SO(3) (det=1, scale=1). Excludes shifted/skewed/discrepant surfaces
// so construction defects remain accurately measurable after registration!
function refineRigidControl(R0, t0, scanF, modelF, opts = {}) {
  let R = R0.map(r => r.slice());
  let t = t0.slice();
  const allowTilt = opts.allowTilt === true;
  const lockedPairs = opts.lockedPairs || [];

  // Compute rotation pivot near scan centroid in model space
  let pcx = 0, pcy = 0, pcz = 0, pw = 0;
  for (const s of scanF.patches) {
    const p = add(apply3(R, s.centroid), t);
    pcx += p[0] * s.area; pcy += p[1] * s.area; pcz += p[2] * s.area; pw += s.area;
  }
  const pivot = pw > 0 ? [pcx / pw, pcy / pw, pcz / pw] : [0, 0, 0];

  // Helper: run IRLS iterations with given DoF (4 = yaw + xyz, 6 = full SO(3) + xyz)
  const runIRLS = (Rin, tin, use6DoF, iters) => {
    let curR = Rin.map(r => r.slice());
    let curT = tin.slice();
    let controlPairs = [];

    for (let it = 0; it < iters; it++) {
      const wideTilt = use6DoF && it < 3;
      const pairs = matchPatches(curR, curT, scanF, modelF, {
        maxMatchDistM: wideTilt ? 0.55 : (it < 3 ? 0.14 : 0.08),
        maxMatchAngleDeg: wideTilt ? 9.0 : (it < 3 ? 6.0 : 3.5),
        lockedPairs
      });
      if (!pairs.length) break;

      // Robust scale estimate (MAD) across matched patch offsets to isolate true in-spec control surfaces
      const offsets = pairs.map(p => p.medianAbsM).sort((a, b) => a - b);
      const medOff = offsets[Math.floor(offsets.length * 0.45)] || 0.005;
      // Adaptive tight Tukey cutoff: tightens down to 16-24 mm so 1.5" (38 mm) defects get ZERO weight!
      const tukeyCut = wideTilt ? Math.max(0.25, medOff * 3.5)
        : it < 2 ? 0.055
          : clamp(Math.max(0.016, medOff * 3.5), 0.016, 0.028);
      const angCut = wideTilt ? 7.5 : (it < 2 ? 3.5 : 1.6);

      // Select control pairs: locked pairs ALWAYS included; others only if inside tight angle & offset band
      const active = pairs.filter(p => p.locked || (p.angleDeg <= angCut && p.medianAbsM <= tukeyCut));
      const working = active.length >= 2 ? active : pairs.filter(p => p.angleDeg <= (wideTilt ? 9.0 : 5.0) && p.medianAbsM <= (wideTilt ? 0.55 : 0.08));
      if (!working.length) break;
      controlPairs = working;

      const N = use6DoF ? 6 : 4;
      const A = Array.from({ length: N }, () => new Array(N).fill(0));
      const b = new Array(N).fill(0);
      let usedPts = 0;

      for (const pr of working) {
        const s = pr.scanPatch, m = pr.modelPatch;
        const pts = s.samplePts, np = pts.length / 3;
        // Balance weight across patches so one giant slab doesn't overwhelm vertical walls
        const patchWeight = (pr.locked ? 6.0 : 1.0) * Math.min(4.0, Math.sqrt(s.area)) / Math.max(1, np);

        for (let k = 0; k < np; k++) {
          const wp = [
            curR[0][0] * pts[k * 3] + curR[0][1] * pts[k * 3 + 1] + curR[0][2] * pts[k * 3 + 2] + curT[0],
            curR[1][0] * pts[k * 3] + curR[1][1] * pts[k * 3 + 1] + curR[1][2] * pts[k * 3 + 2] + curT[1],
            curR[2][0] * pts[k * 3] + curR[2][1] * pts[k * 3 + 1] + curR[2][2] * pts[k * 3 + 2] + curT[2]
          ];
          const r = pointToModelPatchDist(wp, m, wideTilt ? 0.25 : 0.14);
          if (!r.inBounds) continue;
          const e = r.signed;
          const cut = pr.locked ? 0.18 : tukeyCut;
          if (Math.abs(e) >= cut) continue;
          const u = e / cut;
          const w = patchWeight * (1 - u * u) * (1 - u * u);
          if (w <= 1e-12) continue;

          // Point-to-plane Jacobian around pivot: n . (dt + omega x (wp - pivot)) = n . dt + ((wp - pivot) x n) . omega
          const rx = wp[0] - pivot[0], ry = wp[1] - pivot[1], rz = wp[2] - pivot[2];
          const cx = ry * m.n[2] - rz * m.n[1];
          const cy = rz * m.n[0] - rx * m.n[2];
          const cz = rx * m.n[1] - ry * m.n[0];
          const J = use6DoF
            ? [m.n[0], m.n[1], m.n[2], cx, cy, cz]
            : [m.n[0], m.n[1], m.n[2], cz];
          for (let i = 0; i < N; i++) {
            b[i] -= w * J[i] * e;
            for (let j = i; j < N; j++) A[i][j] += w * J[i] * J[j];
          }
          usedPts++;
        }
      }
      if (usedPts < 12) break;
      for (let i = 0; i < N; i++) for (let j = 0; j < i; j++) A[i][j] = A[j][i];
      // Tiny Levenberg-Marquardt damping for unconstrained directions (never moves unconstrained axes!)
      const scaleA = Math.max(A[0][0], A[1][1], A[2][2], 1e-6);
      for (let i = 0; i < N; i++) A[i][i] += scaleA * 1e-5;

      const dx = solveLinear(A, b);
      if (!dx) break;
      // Clamp single-step update for stability
      const stepT = Math.hypot(dx[0], dx[1], dx[2]);
      const omega = use6DoF ? [dx[3], dx[4], dx[5]] : [0, 0, dx[3]];
      const stepAng = len(omega);
      if (stepT > 0.8 || stepAng > 0.25) break;

      const dR = stepAng > 1e-12 ? rodrigues(omega, stepAng) : [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
      // Update: p' = dR * (p - pivot) + pivot + dt = dR * (curR * s + curT) + (pivot - dR * pivot + dt)
      curR = mul3(dR, curR);
      // Enforce exact upright SO(3) when 4-DoF
      if (!use6DoF) curR = rotZ(Math.atan2(curR[1][0], curR[0][0]));
      const dRp = apply3(dR, pivot);
      const curRt = apply3(dR, curT);
      curT = [
        curRt[0] + pivot[0] - dRp[0] + dx[0],
        curRt[1] + pivot[1] - dRp[1] + dx[1],
        curRt[2] + pivot[2] - dRp[2] + dx[2]
      ];
      if (!wideTilt && stepT < 1e-5 && stepAng < 1e-6) break;
    }
    return { R: curR, t: curT, controlPairs };
  };

  // Always refine upright first
  const upright = runIRLS(R, t, false, 12);
  let best = { ...upright, usedTilt: false, tiltWarning: null };

  // Optional 6-DoF tilt check ONLY when requested and supported by reliable plane evidence
  if (allowTilt) {
    const tilted = runIRLS(upright.R, upright.t, true, 14);
    const tiltDeg = rotationAngleDeg(upright.R, tilted.R);
    // Estimate angular uncertainty from well-conditioned supporting control patches (median across major patches)
    const patchUncs = [];
    const dirs = [];
    for (const p of tilted.controlPairs) {
      const minor = Math.min(p.scanPatch.width, p.scanPatch.height);
      const rms = p.scanPatch.rms;
      if (minor > 0.15) patchUncs.push(Math.atan2(3 * rms, Math.max(minor, 2 * rms)) * DEG);
      let v = p.modelPatch.n.slice();
      for (const a of dirs) v = sub(v, scale(a, dot(v, a)));
      if (len(v) > 0.26 && dirs.length < 3) dirs.push(norm(v));
    }
    patchUncs.sort((a, b) => a - b);
    const uncDeg = patchUncs.length ? patchUncs[Math.floor(patchUncs.length * 0.5)] : 90;
    const uprightScore = evaluateCandidateCoarse(upright.R, upright.t, scanF, modelF);
    const tiltedScore = evaluateCandidateCoarse(tilted.R, tilted.t, scanF, modelF);

    if (
      dirs.length >= 3 &&
      tiltDeg > Math.max(0.25, 2 * uncDeg) &&
      uncDeg <= 1.5 &&
      (tiltedScore.weightedScore > uprightScore.weightedScore * 1.03 || tilted.controlPairs.length > upright.controlPairs.length + 1)
    ) {
      best = {
        ...tilted,
        usedTilt: true,
        tiltWarning: `Solved pitch and roll (${tiltDeg.toFixed(2)}° off level) from well-conditioned foundation planes.`
      };
    } else if (tiltDeg > 0.25) {
      best.tiltWarning = `Detected ${tiltDeg.toFixed(2)}° suggested tilt, but plane evidence did not justify pitch/roll; kept scan level.`;
    }
  }

  return best;
}

/**
 * Compute detailed signed surface deviation report & independent check-surface breakdown.
 * Designed for direct reuse in Phase 5 concrete inspection and signed deviation maps!
 */
export function measureSurfaceDeviations(R, t, scanF, modelF, opts = {}) {
  const defectOffsetTolM = opts.defectOffsetTolM ?? (0.5 * IN); // 1/2" default
  const defectAngleTolDeg = opts.defectAngleTolDeg ?? 1.0;
  const controlSet = new Set((opts.controlPairs || []).map(p => `${p.scanPatch.id}->${p.modelPatch.id}`));

  const pairs = matchPatches(R, t, scanF, modelF, {
    maxMatchDistM: opts.reportMaxDistM ?? 0.25,
    maxMatchAngleDeg: opts.reportMaxAngleDeg ?? 12.0,
    lockedPairs: opts.lockedPairs
  });

  const surfaces = [];
  const controlResiduals = [];
  const checkResiduals = [];
  const matchedDirs = [];
  const matchedModelIds = new Set();
  let matchedScanArea = 0;

  for (const pr of pairs) {
    const minorSpan = Math.min(pr.scanPatch.width, pr.scanPatch.height);
    const angUncDeg = minorSpan > 0 ? Math.atan2(3 * Math.max(pr.scanPatch.rms, 0.0015), Math.max(minorSpan, 0.01)) * DEG : 10;
    const effectiveAngleTol = Math.max(defectAngleTolDeg, 1.6 * angUncDeg);
    const isDiscrepant = pr.absOffsetM > defectOffsetTolM || (minorSpan >= 0.35 && pr.angleDeg > effectiveAngleTol);
    const key = `${pr.scanPatch.id}->${pr.modelPatch.id}`;
    const role = pr.locked ? 'locked'
      : isDiscrepant ? 'discrepant'
        : controlSet.has(key) ? 'control'
          : 'check';

    if (role === 'control' || role === 'locked') {
      controlResiduals.push(pr.signedOffsetM);
      // Track constrained directions ONLY from control/locked surfaces
      let v = pr.modelPatch.n.slice();
      for (const a of matchedDirs) v = sub(v, scale(a, dot(v, a)));
      if (len(v) > 0.26 && matchedDirs.length < 3) matchedDirs.push(norm(v));
    } else {
      checkResiduals.push(pr.signedOffsetM);
    }
    matchedModelIds.add(pr.modelPatch.id);
    matchedScanArea += pr.scanPatch.area * pr.overlapRatio;

    surfaces.push({
      scanPatchId: pr.scanPatch.id,
      modelPatchId: pr.modelPatch.id,
      modelLabel: pr.modelPatch.label,
      kind: pr.modelPatch.kind,
      modelRole: pr.modelPatch.role,
      status: role,
      signedOffsetM: pr.signedOffsetM,
      signedOffsetIn: pr.signedOffsetM / IN,
      absOffsetM: pr.absOffsetM,
      angleDeg: pr.angleDeg,
      rmsM: pr.scanPatch.rms,
      overlapRatio: pr.overlapRatio,
      scanArea: pr.scanPatch.area,
      modelArea: pr.modelPatch.area,
      normalSignFlip: pr.normalSignFlip
    });
  }

  // Matched corners
  const matchedCorners = [];
  for (const sc of scanF.corners) {
    const p = add(apply3(R, sc.point), t);
    let best = null;
    for (const mc of modelF.corners) {
      const dist = Math.hypot(p[0] - mc.point[0], p[1] - mc.point[1]);
      const dAng = Math.abs(sc.angleDeg - mc.angleDeg);
      if (dist <= 0.18 && dAng <= 8 && (!best || dist < best.dist)) {
        best = { scanCornerId: sc.id, modelCornerId: mc.id, scanPoint: p, modelPoint: mc.point, distM: dist, angleDiffDeg: dAng, kind: mc.kind };
      }
    }
    if (best) matchedCorners.push(best);
  }

  const totalScanArea = scanF.patches.reduce((s, p) => s + (p.kind === 'other' ? 0 : p.area), 0);
  const totalModelArea = modelF.patches.reduce((s, p) => s + (p.kind === 'other' || p.role === 'underside' ? 0 : p.area), 0);
  const matchedModelArea = modelF.patches.filter(p => matchedModelIds.has(p.id)).reduce((s, p) => s + p.area, 0);

  const rmsOf = arr => arr.length ? Math.sqrt(arr.reduce((s, x) => s + x * x, 0) / arr.length) : 0;
  const controlRmsM = rmsOf(controlResiduals);
  const checkRmsM = rmsOf(checkResiduals);
  const discrepant = surfaces.filter(s => s.status === 'discrepant');

  // Check directional breakdown (X/Y horizontal walls vs Z vertical elevation)
  const hasZ = surfaces.some(s => s.kind === 'horizontal' && s.status !== 'discrepant');
  const vertNormals = surfaces.filter(s => s.kind === 'vertical' && s.status !== 'discrepant').map(s => modelF.patches.find(p => p.id === s.modelPatchId)?.n).filter(Boolean);
  let maxVertAngleDeg = 0;
  for (let i = 0; i < vertNormals.length; i++) {
    for (let j = i + 1; j < vertNormals.length; j++) {
      const a = Math.acos(clamp(Math.abs(dot(vertNormals[i], vertNormals[j])), 0, 1)) * DEG;
      if (a > maxVertAngleDeg) maxVertAngleDeg = a;
    }
  }
  const hasXY = maxVertAngleDeg >= 15;

  return {
    surfaces,
    matchedCorners,
    discrepantCount: discrepant.length,
    controlCount: controlResiduals.length,
    checkCount: checkResiduals.length,
    controlRmsM,
    checkRmsM,
    scanCoverage: totalScanArea > 0 ? clamp(matchedScanArea / totalScanArea, 0, 1) : 0,
    modelCoverage: totalModelArea > 0 ? clamp(matchedModelArea / totalModelArea, 0, 1) : 0,
    lockedDirections: matchedDirs.length,
    constraints: { hasXY, hasZ, maxVertAngleDeg }
  };
}

/* ============================================================================
 * 7. TOP-LEVEL AUTOMATIC FOUNDATION REGISTRATION ENTRYPOINT
 * ========================================================================== */

function worldMatrixFromLocal(R, tLocal, modelOrigin, scanOrigin, scanUnitScale) {
  // steelWorld = R * scanWorldMeters + tWorld
  // where modelLocal = steelWorld - modelOrigin
  // and   scanLocalMeters = scanWorldMeters - scanOrigin * scanUnitScale
  // => tWorld = modelOrigin + tLocal - R * (scanOrigin * scanUnitScale)
  const sOm = [scanOrigin[0] * scanUnitScale, scanOrigin[1] * scanUnitScale, scanOrigin[2] * scanUnitScale];
  const Rso = apply3(R, sOm);
  const tWorld = [
    modelOrigin[0] + tLocal[0] - Rso[0],
    modelOrigin[1] + tLocal[1] - Rso[1],
    modelOrigin[2] + tLocal[2] - Rso[2]
  ];
  return {
    tWorld,
    TWorld: mat4FromRt(R, tWorld),
    translationFt: [tWorld[0] / FT, tWorld[1] / FT, tWorld[2] / FT]
  };
}

/**
 * Automatic concrete foundation recognition & rigid registration.
 *
 * @param {Object} input
 *   - model: { classes, elems, origin }
 *   - scan:  { pos: Float32Array, origin: [x,y,z], unitScale: number }
 * @param {Object} opts
 *   - includeTypes, excludeTypes, hiddenIds, onlyVisible
 *   - allowTilt (default false)
 *   - lockedPairs: [{ scanPatchId, modelPatchId }]
 *   - maxCandidates (default 6)
 *   - voxelSize (optional override)
 *   - onProgress(fraction, message)
 *   - shouldCancel() -> boolean
 */
export function autoAlignFoundation(input, opts = {}) {
  const tStart = performance.now();
  const progress = (f, msg) => { if (opts.onProgress) opts.onProgress(f, msg); };
  const cancelled = () => opts.shouldCancel && opts.shouldCancel();
  const fail = (error, extra = {}) => ({
    ok: false,
    error,
    warnings: [],
    candidates: [],
    elapsedMs: performance.now() - tStart,
    ...extra
  });

  if (!input?.model?.classes?.length) return fail('No model geometry provided.');
  if (!input?.scan?.pos?.length) return fail('No point cloud provided.');

  const modelOrigin = input.model.origin || [0, 0, 0];
  const scanOrigin = input.scan.origin || [0, 0, 0];
  const unitScale = input.scan.unitScale ?? 1;

  // Stage 1: Isolate concrete & extract exact model planar patches
  progress(0.06, 'Isolating concrete geometry from model…');
  const modelOut = extractModelPlanes(input.model.classes, input.model.elems || {}, opts);
  if (cancelled()) return fail('Canceled by user.', { canceled: true });
  if (!modelOut.patches.length) {
    return fail('No concrete foundation surfaces found in the model. Check concrete type overrides or unhide foundation parts.', {
      isolation: modelOut.isolation.summary
    });
  }
  const modelF = extractFoundationFeatures(modelOut.patches, { cornerGapM: 0.35 });
  if (modelF.vertical.length < 2) {
    return fail('The isolated concrete model has fewer than two vertical wall surfaces. Include concrete wall or footing classes in the filter.', {
      isolation: modelOut.isolation.summary,
      modelFeatures: modelF.fingerprint
    });
  }

  // Stage 2: Deterministic voxelization & scan planar patch extraction
  progress(0.18, 'Voxel-sampling scan for balanced density…');
  let vox = voxelizeCloud(input.scan.pos, unitScale, opts);
  if (cancelled()) return fail('Canceled by user.', { canceled: true });
  if (vox.count < 40) return fail('Too few valid scan points to recognize foundation surfaces.');

  progress(0.36, `Detecting planar concrete surfaces (${vox.count.toLocaleString()} voxels)…`);
  let scanOut = extractScanPlanes(vox, opts);
  if (cancelled()) return fail('Canceled by user.', { canceled: true });
  // Adaptive fallback for ultra-sparse scans: coarsen voxel size once if fewer than 2 vertical walls emerged
  if (!opts.voxelSize && scanOut.patches.filter(p => p.kind === 'vertical').length < 2 && vox.voxelSize < 0.09) {
    const coarseVox = voxelizeCloud(input.scan.pos, unitScale, { ...opts, voxelSize: Math.min(0.11, vox.voxelSize * 1.75) });
    if (coarseVox.count >= 40) {
      const coarseOut = extractScanPlanes(coarseVox, opts);
      if (coarseOut.patches.filter(p => p.kind === 'vertical').length > scanOut.patches.filter(p => p.kind === 'vertical').length) {
        vox = coarseVox;
        scanOut = coarseOut;
      }
    }
  }
  if (!scanOut.patches.length) {
    return fail('No flat planar surfaces were detected in the scan. Check scan file units or try guided six-click alignment.');
  }
  const scanF = extractFoundationFeatures(scanOut.patches, { cornerGapM: 0.55 });
  if (scanF.vertical.length < 1) {
    return fail('No vertical wall faces were detected in the scan. Check scan units and orientation.');
  }

  // Stage 3: Global candidate rigid transform generation
  progress(0.56, `Generating alignment candidates (${scanF.vertical.length} scan walls, ${modelF.vertical.length} model walls)…`);
  const yaws = generateCandidateYaws(scanF, modelF, opts.maxYaws ?? 14);
  const rawCands = [];
  for (let yi = 0; yi < yaws.length; yi++) {
    if (cancelled()) return fail('Canceled by user.', { canceled: true });
    const list = generateCandidatesForYaw(yaws[yi], scanF, modelF, opts);
    for (const c of list) rawCands.push(c);
  }
  if (!rawCands.length) {
    return fail('Could not form any geometrically valid wall-pair alignments between the scan and model concrete. Check file units or use six-click alignment.', {
      isolation: modelOut.isolation.summary,
      scanFeatures: scanF.fingerprint,
      modelFeatures: modelF.fingerprint
    });
  }

  // Deduplicate coarse hypotheses while keeping diversity across orientations
  rawCands.sort((a, b) => b.voteScore - a.voteScore);
  const uniqueCoarse = [];
  for (const c of rawCands) {
    if (uniqueCoarse.length >= 90) break;
    const dup = uniqueCoarse.some(u =>
      Math.abs(wrapPi(u.yaw - c.yaw)) < 3.5 * RAD &&
      Math.hypot(u.t[0] - c.t[0], u.t[1] - c.t[1], u.t[2] - c.t[2]) < 0.16
    );
    if (!dup) uniqueCoarse.push(c);
  }

  // Stage 4: Fast full-cloud coarse evaluation
  progress(0.72, `Evaluating ${uniqueCoarse.length} candidate poses…`);
  const scoredCoarse = [];
  for (const c of uniqueCoarse) {
    if (cancelled()) return fail('Canceled by user.', { canceled: true });
    const ev = evaluateCandidateCoarse(c.R, c.t, scanF, modelF);
    scoredCoarse.push({ ...c, coarse: ev });
  }
  scoredCoarse.sort((a, b) => b.coarse.score - a.coarse.score);

  // Pick top diverse candidates to refine (ensures symmetric rotations like 180 deg are preserved!)
  const toRefine = [];
  for (const c of scoredCoarse) {
    if (toRefine.length >= 10) break;
    const near = toRefine.some(u =>
      rotationAngleDeg(u.R, c.R) < 4.0 &&
      Math.hypot(u.t[0] - c.t[0], u.t[1] - c.t[1], u.t[2] - c.t[2]) < 0.18
    );
    if (!near) toRefine.push(c);
  }

  // Stage 5: Defect-preserving constrained refinement & independent check validation
  progress(0.86, `Refining top ${toRefine.length} candidates on control surfaces…`);
  const refined = [];
  for (const c of toRefine) {
    if (cancelled()) return fail('Canceled by user.', { canceled: true });
    const ref = refineRigidControl(c.R, c.t, scanF, modelF, opts);
    const ev = evaluateCandidateCoarse(ref.R, ref.t, scanF, modelF);
    const dev = measureSurfaceDeviations(ref.R, ref.t, scanF, modelF, {
      ...opts,
      controlPairs: ref.controlPairs
    });

    // Deduplicate after refinement (two close coarse seeds may converge to the exact same rigid pose)
    const dup = refined.find(u =>
      rotationAngleDeg(u.R, ref.R) < 2.0 &&
      Math.hypot(u.t[0] - ref.t[0], u.t[1] - ref.t[1], u.t[2] - ref.t[2]) < 0.08
    );

    // Evaluate explicit operator-locked reference pairs (strongly breaks symmetries!)
    let lockBonus = 0, lockViolations = 0;
    for (const lp of opts.lockedPairs || []) {
      const hit = dev.surfaces.find(s => s.scanPatchId === lp.scanPatchId && s.modelPatchId === lp.modelPatchId);
      if (hit && hit.absOffsetM <= 0.12 && hit.angleDeg <= 6.0 && hit.overlapRatio >= 0.2) lockBonus += 15.0;
      else { lockBonus -= 25.0; lockViolations++; }
    }

    const compositeScore =
      ev.weightedScore * (0.65 + 0.35 * ev.inlierRatio) +
      dev.matchedCorners.length * 0.45 +
      dev.lockedDirections * 1.0 +
      Math.min(dev.controlCount, 12) * 0.25 -
      Math.min(0.05, dev.controlRmsM) * 8.0 +
      lockBonus;

    if (dup) {
      if (compositeScore > dup.score) Object.assign(dup, { R: ref.R, t: ref.t, ref, ev, dev, score: compositeScore, lockViolations });
    } else {
      refined.push({ R: ref.R, t: ref.t, ref, ev, dev, score: compositeScore, lockViolations });
    }
  }

  refined.sort((a, b) => b.score - a.score);
  const maxKeep = opts.maxCandidates ?? 6;
  const topList = refined.slice(0, maxKeep);

  // Stage 6: Symmetry/ambiguity detection & honest confidence reporting
  const best = topList[0];
  const second = topList[1] || null;
  const scoreMargin = second ? (best.score - second.score) / Math.max(Math.abs(best.score), 1e-6) : 1.0;
  const secondDeltaDeg = second ? rotationAngleDeg(best.R, second.R) : 0;
  const secondDeltaM = second ? Math.hypot(best.t[0] - second.t[0], best.t[1] - second.t[1], best.t[2] - second.t[2]) : 0;
  const isAmbiguous = !!second && scoreMargin < 0.08 && (secondDeltaDeg > 5 || secondDeltaM > 0.25);

  const candidates = topList.map((item, rank) => {
    const world = worldMatrixFromLocal(item.R, item.t, modelOrigin, scanOrigin, unitScale);
    const rot = eulerFromR(item.R);
    const warnings = [];
    if (item.ref.tiltWarning) warnings.push(item.ref.tiltWarning);

    if (rank === 0 && isAmbiguous) {
      warnings.push(
        `Ambiguous or symmetric match: Candidate #2 (${secondDeltaDeg.toFixed(1)}° / ${(secondDeltaM / FT).toFixed(2)} ft away) scores within ${(scoreMargin * 100).toFixed(1)}% of #1. Inspect alternatives or lock a known reference wall before accepting.`
      );
    }
    if (!item.dev.constraints.hasXY) {
      warnings.push('Horizontal X/Y position is under-constrained: fewer than two non-parallel vertical wall directions were reliably matched.');
    }
    if (!item.dev.constraints.hasZ) {
      warnings.push('Vertical Z elevation is weakly constrained: no matching horizontal concrete bearing surface was confirmed.');
    }
    if (item.ev.inlierRatio < 0.35) {
      warnings.push(`Only ${Math.round(item.ev.inlierRatio * 100)}% of scan planar voxels match concrete surfaces (possible clutter, wrong scan units, or low overlap).`);
    }
    if (item.dev.discrepantCount > 0) {
      const worst = item.dev.surfaces.filter(s => s.status === 'discrepant').sort((a, b) => b.absOffsetM - a.absOffsetM)[0];
      warnings.push(
        `${item.dev.discrepantCount} surface${item.dev.discrepantCount > 1 ? 's show' : ' shows'} construction deviation from design (largest: ${worst.modelLabel}, ${worst.signedOffsetIn >= 0 ? '+' : ''}${worst.signedOffsetIn.toFixed(2)}", ${worst.angleDeg.toFixed(2)}°) and ${item.dev.discrepantCount > 1 ? 'were' : 'was'} held out of control refinement.`
      );
    }

    let confidence = 'high';
    if (
      (rank === 0 && isAmbiguous) ||
      item.dev.lockedDirections < 3 ||
      !item.dev.constraints.hasXY ||
      item.ev.inlierRatio < 0.35 ||
      item.dev.controlRmsM > 0.020
    ) {
      confidence = 'low';
    } else if (
      (rank === 0 && second && scoreMargin < 0.16) ||
      !item.dev.constraints.hasZ ||
      item.ev.inlierRatio < 0.55 ||
      item.dev.controlRmsM > 0.010
    ) {
      confidence = 'medium';
    }

    return {
      rank: rank + 1,
      score: item.score,
      confidence,
      ambiguous: rank === 0 ? isAmbiguous : false,
      scoreMargin: rank === 0 ? scoreMargin : null,
      R: item.R,
      tLocal: item.t,
      TLocal: mat4FromRt(item.R, item.t),
      tWorld: world.tWorld,
      TWorld: world.TWorld,
      translationFt: world.translationFt,
      rotationDeg: rot,
      usedTilt: item.ref.usedTilt,
      inlierRatio: item.ev.inlierRatio,
      scanCoverage: item.dev.scanCoverage,
      modelCoverage: item.dev.modelCoverage,
      controlRmsM: item.dev.controlRmsM,
      checkRmsM: item.dev.checkRmsM,
      lockedDirections: item.dev.lockedDirections,
      constraints: item.dev.constraints,
      controlCount: item.dev.controlCount,
      checkCount: item.dev.checkCount,
      discrepantCount: item.dev.discrepantCount,
      surfaces: item.dev.surfaces,
      matchedCorners: item.dev.matchedCorners,
      warnings
    };
  });

  // Compact run-length rectangles for non-rectangular patches (e.g. L-shaped wall tops) so 3D overlays hug real geometry
  const extractOccRects = p => {
    if (!p.occ || p.area >= 0.55 * p.width * p.height) return null;
    const { nu, nv, du, dv, minU, minV, grid } = p.occ;
    const rects = [];
    for (let y = 0; y < nv; y++) {
      const row = y * nu;
      let x = 0;
      while (x < nu) {
        while (x < nu && !grid[row + x]) x++;
        if (x >= nu) break;
        const x0 = x;
        while (x < nu && grid[row + x]) x++;
        rects.push([minU + x0 * du, minU + x * du, minV + y * dv, minV + (y + 1) * dv]);
      }
    }
    return rects.length <= 220 ? rects : null;
  };

  // Compact serializable geometry for UI surface & corner visualization (avoid sending huge Float32Arrays twice)
  const packPatchViz = p => ({
    id: p.id,
    source: p.source,
    kind: p.kind,
    role: p.role,
    label: p.label,
    n: p.n,
    centroid: p.centroid,
    u: p.u,
    v: p.v,
    minU: p.minU,
    maxU: p.maxU,
    minV: p.minV,
    maxV: p.maxV,
    width: p.width,
    height: p.height,
    area: p.area,
    rms: p.rms ?? 0,
    pointCount: p.pointCount ?? 0,
    normalSignKnown: p.normalSignKnown,
    occRects: extractOccRects(p)
  });

  progress(1.0, 'Foundation recognition complete.');
  return {
    ok: true,
    candidates,
    ambiguous: isAmbiguous,
    confidence: candidates[0].confidence,
    isolation: modelOut.isolation.summary,
    scanFeatures: {
      ...scanF.fingerprint,
      voxelCount: vox.count,
      voxelSize: vox.voxelSize,
      wallThicknesses: scanF.wallThicknesses,
      steps: scanF.steps,
      piers: scanF.piers,
      corners: scanF.corners.slice(0, 40),
      patches: scanF.patches.map(packPatchViz)
    },
    modelFeatures: {
      ...modelF.fingerprint,
      wallThicknesses: modelF.wallThicknesses,
      steps: modelF.steps,
      piers: modelF.piers,
      corners: modelF.corners.slice(0, 60),
      patches: modelF.patches.map(packPatchViz)
    },
    elapsedMs: performance.now() - tStart
  };
}
