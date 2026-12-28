// Deterministic synthetic concrete foundation & laser-scan generator for testing and benchmarking.
// Produces IFC-style triangle meshes (same shape as ScanFlow's M.classes / M.elems) and raw scan
// point clouds with known rigid ground-truth transforms and configurable construction defects.

export const FT = 0.3048;
export const IN = 0.0254;

export function makeRng(seed = 12345) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gauss(rng) {
  let u = 0, v = 0;
  while (u < 1e-12) u = rng();
  while (v < 1e-12) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function rotZ(rad) {
  const c = Math.cos(rad), s = Math.sin(rad);
  return [[c, -s, 0], [s, c, 0], [0, 0, 1]];
}
export function rotY(rad) {
  const c = Math.cos(rad), s = Math.sin(rad);
  return [[c, 0, s], [0, 1, 0], [-s, 0, c]];
}
export function rotX(rad) {
  const c = Math.cos(rad), s = Math.sin(rad);
  return [[1, 0, 0], [0, c, -s], [0, s, c]];
}
export function mul3(A, B) {
  return A.map(r => [
    r[0] * B[0][0] + r[1] * B[1][0] + r[2] * B[2][0],
    r[0] * B[0][1] + r[1] * B[1][1] + r[2] * B[2][1],
    r[0] * B[0][2] + r[1] * B[1][2] + r[2] * B[2][2]
  ]);
}
export function transpose3(A) {
  return [[A[0][0], A[1][0], A[2][0]], [A[0][1], A[1][1], A[2][1]], [A[0][2], A[1][2], A[2][2]]];
}
export function apply3(R, p) {
  return [
    R[0][0] * p[0] + R[0][1] * p[1] + R[0][2] * p[2],
    R[1][0] * p[0] + R[1][1] * p[1] + R[1][2] * p[2],
    R[2][0] * p[0] + R[2][1] * p[1] + R[2][2] * p[2]
  ];
}
export function eulerZYX(yawDeg, pitchDeg = 0, rollDeg = 0) {
  const d = Math.PI / 180;
  return mul3(mul3(rotZ(yawDeg * d), rotY(pitchDeg * d)), rotX(rollDeg * d));
}
export function mat4FromRt(R, t) {
  return [
    R[0][0], R[1][0], R[2][0], 0,
    R[0][1], R[1][1], R[2][1], 0,
    R[0][2], R[1][2], R[2][2], 0,
    t[0], t[1], t[2], 1
  ];
}

// Create an oriented box primitive (center, size [sx, sy, sz], yaw rad)
export function boxSolid(def) {
  return {
    id: def.id,
    name: def.name || def.id,
    ifcType: def.ifcType || 'IFCWALL',
    kind: def.kind || 'Concrete',
    cx: def.cx, cy: def.cy, cz: def.cz,
    sx: def.sx, sy: def.sy, sz: def.sz,
    yaw: def.yaw || 0,
    isConcrete: def.isConcrete !== false,
    tag: def.tag || ''
  };
}

// Helper: wall defined from (x1,y1) to (x2,y2), thickness t, bottom z0, top z1
export function wallSolid(id, x1, y1, x2, y2, thickness, z0, z1, extra = {}) {
  const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
  return boxSolid({
    id,
    name: extra.name || id,
    ifcType: extra.ifcType || 'IFCWALL',
    kind: extra.kind || 'CIP Concrete Wall',
    cx: (x1 + x2) / 2,
    cy: (y1 + y2) / 2,
    cz: (z0 + z1) / 2,
    sx: len,
    sy: thickness,
    sz: z1 - z0,
    yaw: Math.atan2(dy, dx),
    isConcrete: extra.isConcrete !== false,
    tag: extra.tag || id
  });
}

// Emit 12 outward-facing triangles (24 vertices with flat normals) for an oriented box
function appendBoxMesh(bucket, s, elemId) {
  const v0 = bucket.v;
  const hx = s.sx / 2, hy = s.sy / 2, hz = s.sz / 2;
  const c = Math.cos(s.yaw), sn = Math.sin(s.yaw);
  const toWorld = (lx, ly, lz) => [
    s.cx + c * lx - sn * ly,
    s.cy + sn * lx + c * ly,
    s.cz + lz
  ];
  const nWorld = (nx, ny, nz) => [c * nx - sn * ny, sn * nx + c * ny, nz];
  const faces = [
    { n: [1, 0, 0], pts: [[hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz], [hx, -hy, hz]] },
    { n: [-1, 0, 0], pts: [[-hx, hy, -hz], [-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz]] },
    { n: [0, 1, 0], pts: [[hx, hy, -hz], [-hx, hy, -hz], [-hx, hy, hz], [hx, hy, hz]] },
    { n: [0, -1, 0], pts: [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]] },
    { n: [0, 0, 1], pts: [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]] },
    { n: [0, 0, -1], pts: [[-hx, hy, -hz], [hx, hy, -hz], [hx, -hy, -hz], [-hx, -hy, -hz]] }
  ];
  for (const f of faces) {
    const base = bucket.v;
    const nw = nWorld(...f.n);
    for (const pt of f.pts) {
      const pw = toWorld(...pt);
      bucket.pos.push(pw[0], pw[1], pw[2]);
      bucket.nor.push(nw[0], nw[1], nw[2]);
      bucket.v++;
    }
    bucket.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  bucket.ranges.push([elemId, v0]);
}

export function buildModelFromSolids(solids, modelOrigin = [0, 0, 0]) {
  const byType = new Map();
  const elems = {};
  let nextId = 1;
  for (const s of solids) {
    let b = byType.get(s.ifcType);
    if (!b) { b = { name: s.ifcType, pos: [], nor: [], idx: [], ranges: [], v: 0 }; byType.set(s.ifcType, b); }
    const id = nextId++;
    elems[id] = { type: s.ifcType, name: s.name, kind: s.kind, tag: s.tag, about: s.isConcrete ? 'Concrete foundation' : 'Structural steel', guid: `GUID-${id}` };
    const shifted = { ...s, cx: s.cx - modelOrigin[0], cy: s.cy - modelOrigin[1], cz: s.cz - modelOrigin[2] };
    appendBoxMesh(b, shifted, id);
  }
  const classes = [...byType.values()].map(b => ({
    name: b.name,
    pos: new Float32Array(b.pos),
    nor: new Float32Array(b.nor),
    idx: new Uint32Array(b.idx),
    ranges: b.ranges
  }));
  return { classes, elems, origin: modelOrigin.slice() };
}

// Sample scan points on visible box faces with optional defects, occlusion, density variation, noise, outliers
export function sampleScanFromSolids(solids, opts = {}) {
  const rng = makeRng(opts.seed ?? 2026);
  const density = opts.pointsPerSqm ?? 260;
  const noiseSigma = opts.noiseSigma ?? 0.0025; // 2.5 mm typical TLS noise
  const dropSolidIds = new Set(opts.dropSolidIds || []);
  const skipBottom = opts.skipBottom !== false;
  const defects = opts.defects || {}; // map solidId -> { dx, dy, dz, dyawDeg }
  const densityField = opts.densityField || null; // fn(x,y,z) -> multiplier
  const keepPoint = opts.keepPoint || null; // optional occlusion filter fn(x,y,z,solid) -> bool

  const worldPts = [];
  for (const s0 of solids) {
    if (!s0.isConcrete && !opts.includeSteelInScan) continue;
    if (dropSolidIds.has(s0.id)) continue;
    const def = defects[s0.id] || {};
    const s = {
      ...s0,
      cx: s0.cx + (def.dx || 0),
      cy: s0.cy + (def.dy || 0),
      cz: s0.cz + (def.dz || 0),
      yaw: s0.yaw + ((def.dyawDeg || 0) * Math.PI / 180)
    };
    const hx = s.sx / 2, hy = s.sy / 2, hz = s.sz / 2;
    const c = Math.cos(s.yaw), sn = Math.sin(s.yaw);
    const faces = [
      { axis: 'x', sign: 1, area: s.sy * s.sz },
      { axis: 'x', sign: -1, area: s.sy * s.sz },
      { axis: 'y', sign: 1, area: s.sx * s.sz },
      { axis: 'y', sign: -1, area: s.sx * s.sz },
      { axis: 'z', sign: 1, area: s.sx * s.sy }
    ];
    if (!skipBottom) faces.push({ axis: 'z', sign: -1, area: s.sx * s.sy });

    for (const f of faces) {
      let n = Math.max(8, Math.round(f.area * density));
      if (opts.maxPointsPerFace) n = Math.min(n, opts.maxPointsPerFace);
      for (let k = 0; k < n; k++) {
        let lx = (rng() - 0.5) * s.sx;
        let ly = (rng() - 0.5) * s.sy;
        let lz = (rng() - 0.5) * s.sz;
        let nx = 0, ny = 0, nz = 0;
        if (f.axis === 'x') { lx = f.sign * hx; nx = f.sign; }
        else if (f.axis === 'y') { ly = f.sign * hy; ny = f.sign; }
        else { lz = f.sign * hz; nz = f.sign; }
        const wx = s.cx + c * lx - sn * ly;
        const wy = s.cy + sn * lx + c * ly;
        const wz = s.cz + lz;
        if (densityField && rng() > densityField(wx, wy, wz)) continue;
        if (keepPoint && !keepPoint(wx, wy, wz, s)) continue;
        const wnx = c * nx - sn * ny, wny = sn * nx + c * ny, wnz = nz;
        const err = noiseSigma ? gauss(rng) * noiseSigma : 0;
        worldPts.push([wx + wnx * err, wy + wny * err, wz + wnz * err]);
      }
    }
  }

  // Optional clutter / outlier points (equipment, formwork, dirt piles)
  const outlierRatio = opts.outlierRatio ?? 0;
  if (outlierRatio > 0 && worldPts.length > 0) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const p of worldPts) {
      if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
      if (p[2] < minZ) minZ = p[2]; if (p[2] > maxZ) maxZ = p[2];
    }
    const nOut = Math.round(worldPts.length * outlierRatio);
    for (let i = 0; i < nOut; i++) {
      worldPts.push([
        minX - 1.5 + rng() * (maxX - minX + 3.0),
        minY - 1.5 + rng() * (maxY - minY + 3.0),
        minZ - 0.3 + rng() * (maxZ - minZ + 1.5)
      ]);
    }
  }

  // Apply inverse ground-truth transform so trueT * scanMeters = modelLocal
  // Ground truth: modelWorld = Rtrue * scanWorldMeters + tTrueWorld
  // In local coords: modelLocal = modelWorld - modelOrigin
  //                  scanLocalMeters = scanWorldMeters - scanOriginMeters
  //                  => modelLocal = Rtrue * scanLocalMeters + (Rtrue * scanOriginMeters + tTrueWorld - modelOrigin)
  const Rtrue = opts.Rtrue || eulerZYX(opts.yawDeg ?? 0, opts.pitchDeg ?? 0, opts.rollDeg ?? 0);
  const tTrueWorld = opts.tWorld || [0, 0, 0];
  const modelOrigin = opts.modelOrigin || [0, 0, 0];
  const scanUnitScale = opts.scanUnitScale ?? 1; // e.g. 0.3048 if scan file is in feet
  const Rinv = transpose3(Rtrue);

  const scanWorldM = worldPts.map(pw => {
    const d = [pw[0] - tTrueWorld[0], pw[1] - tTrueWorld[1], pw[2] - tTrueWorld[2]];
    return apply3(Rinv, d);
  });

  // Compute rounded double-precision scan origin in scan file units (same convention as ScanFlow Sink)
  const first = scanWorldM[0] || [0, 0, 0];
  const scanOriginUnits = opts.scanOriginUnits || [
    Math.round(first[0] / scanUnitScale),
    Math.round(first[1] / scanUnitScale),
    Math.round(first[2] / scanUnitScale)
  ];

  const pos = new Float32Array(scanWorldM.length * 3);
  for (let i = 0; i < scanWorldM.length; i++) {
    pos[i * 3] = scanWorldM[i][0] / scanUnitScale - scanOriginUnits[0];
    pos[i * 3 + 1] = scanWorldM[i][1] / scanUnitScale - scanOriginUnits[1];
    pos[i * 3 + 2] = scanWorldM[i][2] / scanUnitScale - scanOriginUnits[2];
  }

  // Exact local ground-truth rigid transform: modelLocal = Rtrue * scanLocalMeters + tLocal
  const scanOriginM = scanOriginUnits.map(v => v * scanUnitScale);
  const Rso = apply3(Rtrue, scanOriginM);
  const tLocal = [
    Rso[0] + tTrueWorld[0] - modelOrigin[0],
    Rso[1] + tTrueWorld[1] - modelOrigin[1],
    Rso[2] + tTrueWorld[2] - modelOrigin[2]
  ];

  return {
    pos,
    origin: scanOriginUnits,
    unitScale: scanUnitScale,
    count: scanWorldM.length,
    truth: {
      R: Rtrue,
      tLocal,
      TLocal: mat4FromRt(Rtrue, tLocal),
      tWorld: tTrueWorld,
      TWorld: mat4FromRt(Rtrue, tTrueWorld)
    }
  };
}

// 1. Asymmetric commercial foundation: L-shaped perimeter walls, interior divider, stepped footing,
//    pilasters, freestanding concrete piers, and optional steel frame (to verify concrete isolation).
export function buildCommercialFoundation(opts = {}) {
  const t = 0.3048; // 12" wall thickness
  const solids = [
    // Perimeter L-shape (asymmetric: 18m south, 12m west, 10m north-west, 5m step-in, 8m north-east, 7m east)
    wallSolid('wall_south', 0, 0, 18, 0, t, 0, 1.2, { name: 'South Stem Wall' }),
    wallSolid('wall_west', 0, 0, 0, 12, t, 0, 1.2, { name: 'West Stem Wall' }),
    wallSolid('wall_north_w', 0, 12, 10, 12, t, 0, 1.2, { name: 'North-West Stem Wall' }),
    wallSolid('wall_jog', 10, 12, 10, 7, t, 0, 1.2, { name: 'Jog Stem Wall' }),
    wallSolid('wall_north_e', 10, 7, 18, 7, t, 0, 1.2, { name: 'North-East Stem Wall' }),
    wallSolid('wall_east', 18, 0, 18, 7, t, 0, 1.2, { name: 'East Stem Wall' }),

    // Interior stepped wall (higher elevation top at 1.65 m)
    wallSolid('wall_interior', 6.5, 0.15, 6.5, 8.5, 0.254, 0, 1.65, { name: 'Interior Stepped Wall' }),

    // Strip footing ledge protruding along south & west (lower bearing surface at 0.30 m)
    wallSolid('footing_south', -0.35, -0.35, 18.35, -0.35, 0.9, -0.3, 0.3, { ifcType: 'IFCFOOTING', name: 'South Footing' }),
    wallSolid('footing_west', -0.35, -0.35, -0.35, 12.35, 0.9, -0.3, 0.3, { ifcType: 'IFCFOOTING', name: 'West Footing' }),

    // Pilasters along west & north-west walls
    boxSolid({ id: 'pilaster_1', ifcType: 'IFCCOLUMN', kind: 'Concrete Pilaster', name: 'Pilaster P1', cx: 0.30, cy: 4.0, cz: 0.6, sx: 0.45, sy: 0.60, sz: 1.2 }),
    boxSolid({ id: 'pilaster_2', ifcType: 'IFCCOLUMN', kind: 'Concrete Pilaster', name: 'Pilaster P2', cx: 0.30, cy: 8.5, cz: 0.6, sx: 0.45, sy: 0.60, sz: 1.2 }),

    // Freestanding concrete piers + spread footings
    boxSolid({ id: 'pier_1', ifcType: 'IFCFOOTING', kind: 'Concrete Pier', name: 'Pier C1', cx: 12.5, cy: 3.5, cz: 0.55, sx: 0.75, sy: 0.75, sz: 1.1 }),
    boxSolid({ id: 'pier_1_pad', ifcType: 'IFCFOOTING', kind: 'Spread Footing', name: 'Pad C1', cx: 12.5, cy: 3.5, cz: 0.12, sx: 1.8, sy: 1.8, sz: 0.24 }),
    boxSolid({ id: 'pier_2', ifcType: 'IFCFOOTING', kind: 'Concrete Pier', name: 'Pier C2', cx: 3.5, cy: 5.5, cz: 0.50, sx: 0.65, sy: 0.65, sz: 1.0 })
  ];

  if (opts.includeSteel !== false) {
    // Structural steel columns and beams sitting on top of the foundation (should be isolated out!)
    solids.push(
      boxSolid({ id: 'steel_col_1', ifcType: 'IFCCOLUMN', kind: 'W10x33', name: 'Column C1', cx: 12.5, cy: 3.5, cz: 3.6, sx: 0.25, sy: 0.25, sz: 5.0, isConcrete: false }),
      boxSolid({ id: 'steel_col_2', ifcType: 'IFCCOLUMN', kind: 'W10x33', name: 'Column C2', cx: 0, cy: 0, cz: 3.7, sx: 0.25, sy: 0.25, sz: 5.0, isConcrete: false }),
      boxSolid({ id: 'steel_beam_1', ifcType: 'IFCBEAM', kind: 'W16x26', name: 'Beam B1', cx: 6.25, cy: 3.5, cz: 6.0, sx: 12.5, sy: 0.2, sz: 0.4, isConcrete: false }),
      boxSolid({ id: 'steel_plate_1', ifcType: 'IFCPLATE', kind: 'PL1x16', name: 'Base Plate BP1', cx: 12.5, cy: 3.5, cz: 1.12, sx: 0.4, sy: 0.4, sz: 0.025, isConcrete: false })
    );
  }
  return solids;
}

// 2. Perfectly symmetric rectangular foundation (180° rotational symmetry)
export function buildSymmetricFoundation(square = false) {
  const L = 14, W = square ? 14 : 9, t = 0.3048;
  return [
    wallSolid('sym_s', -L / 2, -W / 2, L / 2, -W / 2, t, 0, 1.2, { name: 'South Wall' }),
    wallSolid('sym_n', -L / 2, W / 2, L / 2, W / 2, t, 0, 1.2, { name: 'North Wall' }),
    wallSolid('sym_w', -L / 2, -W / 2, -L / 2, W / 2, t, 0, 1.2, { name: 'West Wall' }),
    wallSolid('sym_e', L / 2, -W / 2, L / 2, W / 2, t, 0, 1.2, { name: 'East Wall' })
  ];
}

// 3. Stepped multi-level foundation (3 distinct elevation levels)
export function buildSteppedFoundation() {
  const t = 0.3048;
  return [
    // Low tier (top Z = 0.6 m)
    wallSolid('step_s_low', 0, 0, 7, 0, t, -0.4, 0.6, { name: 'Low South Wall' }),
    wallSolid('step_w_low', 0, 0, 0, 8, t, -0.4, 0.6, { name: 'Low West Wall' }),
    boxSolid({ id: 'slab_low', ifcType: 'IFCSLAB', kind: 'Concrete Slab', name: 'Low Slab', cx: 3.5, cy: 4.0, cz: 0.1, sx: 6.7, sy: 7.7, sz: 0.2 }),
    // Mid tier (top Z = 1.25 m)
    wallSolid('step_s_mid', 7, 0, 14, 0, t, 0, 1.25, { name: 'Mid South Wall' }),
    wallSolid('step_div_1', 7, 0, 7, 8, t, -0.4, 1.25, { name: 'Step Wall 1' }),
    wallSolid('step_n_mid', 0, 8, 14, 8, t, 0, 1.25, { name: 'North Wall' }),
    // High tier (top Z = 2.05 m)
    wallSolid('step_e_high', 14, 0, 14, 11, t, 0.4, 2.05, { name: 'High East Wall' }),
    wallSolid('step_n_high', 8, 11, 14, 11, t, 0.4, 2.05, { name: 'High North Wall' }),
    wallSolid('step_w_high', 8, 8, 8, 11, t, 0.4, 2.05, { name: 'High West Jog' }),
    boxSolid({ id: 'pier_high', ifcType: 'IFCFOOTING', kind: 'Concrete Pier', name: 'High Pier', cx: 11, cy: 4.5, cz: 0.9, sx: 0.8, sy: 0.8, sz: 1.8 })
  ];
}

// 4. Non-orthogonal / angled wing foundation (includes 45° chamfered wing)
export function buildAngledFoundation() {
  const t = 0.3048;
  return [
    wallSolid('ang_s', 0, 0, 12, 0, t, 0, 1.3, { name: 'South Wall' }),
    wallSolid('ang_w', 0, 0, 0, 10, t, 0, 1.3, { name: 'West Wall' }),
    wallSolid('ang_n', 0, 10, 7, 10, t, 0, 1.3, { name: 'North Wall' }),
    wallSolid('ang_diag', 7, 10, 12, 5, t, 0, 1.3, { name: '45-deg Chamfer Wall' }),
    wallSolid('ang_e', 12, 0, 12, 5, t, 0, 1.3, { name: 'East Wall' }),
    boxSolid({ id: 'ang_pier', ifcType: 'IFCFOOTING', kind: 'Concrete Pier', name: 'Interior Pier', cx: 5.5, cy: 4.5, cz: 0.75, sx: 0.7, sy: 0.7, sz: 1.5 })
  ];
}
