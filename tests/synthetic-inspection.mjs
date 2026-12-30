// Deterministic synthetic steel-and-scan fixtures for structural inspection tests.
// No Three.js / DOM dependencies: boxes are built directly as triangle meshes in
// steel-local meters and transformed to the requested model/scan file units.

import { INSPECTION_IN } from '../inspection-engine.mjs';

const FT = 0.3048;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), 1 | t);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rotationMatrix(axis, deg) {
  const [ax, ay, az] = axis;
  const len = Math.hypot(ax, ay, az) || 1;
  const x = ax / len, y = ay / len, z = az / len;
  const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), t = 1 - c;
  return [
    t * x * x + c, t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c, t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c
  ];
}

export function applyRotationPoint(m, p) {
  return [
    m[0] * p[0] + m[1] * p[1] + m[2] * p[2],
    m[3] * p[0] + m[4] * p[1] + m[5] * p[2],
    m[6] * p[0] + m[7] * p[1] + m[8] * p[2]
  ];
}

export function applyRotationVector(m, v) {
  return applyRotationPoint(m, v);
}

export function makeBoxFaces(center, size, rotAxis = [0, 0, 1], rotDeg = 0) {
  const R = rotDeg ? rotationMatrix(rotAxis, rotDeg) : [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const [hx, hy, hz] = size.map(v => v / 2);
  const defs = [
    ['+x', [1, 0, 0], [hx, -hy, -hz], [0, 2 * hy, 0], [0, 0, 2 * hz]],
    ['-x', [-1, 0, 0], [-hx, -hy, -hz], [0, 2 * hy, 0], [0, 0, 2 * hz]],
    ['+y', [0, 1, 0], [-hx, hy, -hz], [2 * hx, 0, 0], [0, 0, 2 * hz]],
    ['-y', [0, -1, 0], [-hx, -hy, -hz], [2 * hx, 0, 0], [0, 0, 2 * hz]],
    ['+z', [0, 0, 1], [-hx, -hy, hz], [2 * hx, 0, 0], [0, 2 * hy, 0]],
    ['-z', [0, 0, -1], [-hx, -hy, -hz], [2 * hx, 0, 0], [0, 2 * hy, 0]]
  ];
  const faces = defs.map(([name, n, o, e1, e2]) => {
    const rn = applyRotationVector(R, n);
    const ro = applyRotationPoint(R, o);
    const r1 = applyRotationVector(R, e1), r2 = applyRotationVector(R, e2);
    const p0 = [center[0] + ro[0], center[1] + ro[1], center[2] + ro[2]];
    const p1 = [p0[0] + r1[0], p0[1] + r1[1], p0[2] + r1[2]];
    const p2 = [p0[0] + r2[0], p0[1] + r2[1], p0[2] + r2[2]];
    const p3 = [p0[0] + r1[0] + r2[0], p0[1] + r1[1] + r2[1], p0[2] + r1[2] + r2[2]];
    const a = Math.hypot(...r1), b = Math.hypot(...r2);
    return { name, normal: rn, p0, e1: r1, e2: r2, area: a * b, corners: [p0, p1, p3, p2] };
  });
  return faces;
}

export function makeBoxGeometry(center, size, rotAxis = [0, 0, 1], rotDeg = 0) {
  const faces = makeBoxFaces(center, size, rotAxis, rotDeg);
  // 24 vertices (4 per face) with outward per-face normals.
  const pos = new Float64Array(24 * 3), nor = new Float64Array(24 * 3);
  const idx = [];
  let v = 0;
  for (const f of faces) {
    const base = v;
    // p0, p1, p3, p2 are in CCW order around normal? Verify with cross.
    const order = [f.p0, f.p0.map((c, i) => c + f.e1[i]), f.p0.map((c, i) => c + f.e1[i] + f.e2[i]), f.p0.map((c, i) => c + f.e2[i])];
    let triNormal = cross(sub(order[1], order[0]), sub(order[2], order[0]));
    const flip = dot(triNormal, f.normal) < 0;
    for (let k = 0; k < 4; k++) {
      const p = order[k];
      pos[v * 3] = p[0]; pos[v * 3 + 1] = p[1]; pos[v * 3 + 2] = p[2];
      nor[v * 3] = f.normal[0]; nor[v * 3 + 1] = f.normal[1]; nor[v * 3 + 2] = f.normal[2];
      v++;
    }
    if (!flip) idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    else idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
  }
  const verts = [];
  for (let i = 0; i < 24; i++) verts.push([pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]]);
  const tris = [];
  for (let i = 0; i < idx.length; i += 3) tris.push([verts[idx[i]], verts[idx[i + 1]], verts[idx[i + 2]]]);
  let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const p of verts) for (let a = 0; a < 3; a++) { if (p[a] < min[a]) min[a] = p[a]; if (p[a] > max[a]) max[a] = p[a]; }
  return { pos, nor, idx: Uint32Array.from(idx), faces, bounds: { min, max }, tris };
}

function sub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

function invertRigid3(m) {
  // m: row-major 3x3 rotation (orthonormal).
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

export function createFixtureBuilder(opts = {}) {
  const modelUnit = opts.modelUnit || 'm';
  const cloudUnit = opts.cloudUnit || 'm';
  const modelScale = { m: 1, ft: 0.3048, in: INSPECTION_IN, mm: 0.001, usft: 1200 / 3937 }[modelUnit];
  const cloudScale = { m: 1, ft: 0.3048, in: INSPECTION_IN, mm: 0.001, usft: 1200 / 3937 }[cloudUnit];
  const float32Model = opts.float32Model !== false;
  const worldOffset = opts.worldOffset || [0, 0, 0];
  const alignRot = opts.alignRotDeg ? rotationMatrix(opts.alignRotAxis || [0, 0, 1], opts.alignRotDeg) : [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const alignInv = invertRigid3(alignRot);
  const alignTranslation = opts.alignTranslation || [0, 0, 0];
  const invTranslation = applyRotationPoint(alignInv, alignTranslation);

  const members = [];
  const scanLocal = [];
  let nextElemId = 1;
  const rng = mulberry32(opts.seed ?? 123456);

  function addMember(def) {
    const elemId = def.elementId ?? nextElemId++;
    const geom = makeBoxGeometry(def.center, def.size, def.rotAxis || [0, 0, 1], def.rotDeg || 0);
    const member = {
      elementId: elemId,
      id: def.id || def.mark || `M${elemId}`,
      type: def.type || 'IFCBEAM',
      name: def.name || 'Member',
      mark: def.mark || '',
      guid: def.guid || '',
      section: def.section || '',
      description: def.description || '',
      center: def.center,
      size: def.size,
      rotAxis: def.rotAxis || [0, 0, 1],
      rotDeg: def.rotDeg || 0,
      geom,
      faces: geom.faces,
      tris: geom.tris
    };
    members.push(member);
    return member;
  }

  function sampleFaces(faces, params) {
    const density = params.density ?? 1600;
    const rand = params.rand || mulberry32(params.seed ?? (rng() * 0xffffffff) >>> 0);
    const include = params.faces ? new Set(params.faces) : null;
    const noise = params.noise ?? 0;
    const normalOffset = params.normalOffset ?? 0;
    const translate = params.translate || [0, 0, 0];
    const jitter = params.jitter ?? 0;
    const points = [];
    for (const f of faces) {
      if (include && !include.has(f.name)) continue;
      const n = Math.max(1, Math.round(f.area * density));
      for (let k = 0; k < n; k++) {
        const u = f.name.startsWith('-') ? rand() : rand();
        const v = rand();
        let p = [
          f.p0[0] + f.e1[0] * u + f.e2[0] * v,
          f.p0[1] + f.e1[1] * u + f.e2[1] * v,
          f.p0[2] + f.e1[2] * u + f.e2[2] * v
        ];
        if (params.pointTransform) p = params.pointTransform(p, f.normal);
        const nOff = normalOffset + (noise ? gaussian(rand) * noise : 0);
        p = [p[0] + f.normal[0] * nOff, p[1] + f.normal[1] * nOff, p[2] + f.normal[2] * nOff];
        if (jitter) {
          // Small tangential spread to avoid perfectly aligned grids.
          const e1len = Math.hypot(...f.e1) || 1, e2len = Math.hypot(...f.e2) || 1;
          const j1 = (rand() - 0.5) * jitter / e1len, j2 = (rand() - 0.5) * jitter / e2len;
          p = [p[0] + f.e1[0] * j1 + f.e2[0] * j2, p[1] + f.e1[1] * j1 + f.e2[1] * j2, p[2] + f.e1[2] * j1 + f.e2[2] * j2];
        }
        p = [p[0] + translate[0], p[1] + translate[1], p[2] + translate[2]];
        points.push(p);
      }
    }
    return points;
  }

  function scanMember(memberOrId, params = {}) {
    const member = typeof memberOrId === 'object' ? memberOrId : members.find(m => m.id === memberOrId || m.mark === memberOrId || m.elementId === memberOrId);
    if (!member) throw new Error('Unknown fixture member: ' + memberOrId);
    const pts = sampleFaces(member.faces, params);
    for (const p of pts) scanLocal.push(p);
    return pts;
  }

  function scanBox(def, params = {}) {
    const faces = makeBoxFaces(def.center, def.size, def.rotAxis || [0, 0, 1], def.rotDeg || 0);
    const pts = sampleFaces(faces, params);
    for (const p of pts) scanLocal.push(p);
    return pts;
  }

  function addPoints(points) {
    for (const p of points) scanLocal.push(p);
  }

  function randomClutter({ center, size, count, seed = 777 }) {
    const rand = mulberry32(seed);
    const pts = [];
    for (let i = 0; i < count; i++) {
      pts.push([
        center[0] + (rand() - 0.5) * size[0],
        center[1] + (rand() - 0.5) * size[1],
        center[2] + (rand() - 0.5) * size[2]
      ]);
    }
    addPoints(pts);
    return pts;
  }

  function build(extraInput = {}) {
    const classMap = new Map();
    const elems = {};
    for (const m of members) {
      const type = m.type;
      if (!classMap.has(type)) classMap.set(type, { name: type, pos: [], nor: [], idx: [], ranges: [], v: 0 });
      const c = classMap.get(type);
      const v0 = c.v;
      for (let i = 0; i < m.geom.pos.length; i += 3) {
        const p = [m.geom.pos[i], m.geom.pos[i + 1], m.geom.pos[i + 2]];
        c.pos.push(
          (p[0] + worldOffset[0]) / modelScale,
          (p[1] + worldOffset[1]) / modelScale,
          (p[2] + worldOffset[2]) / modelScale
        );
      }
      for (let i = 0; i < m.geom.nor.length; i++) c.nor.push(m.geom.nor[i]);
      for (let i = 0; i < m.geom.idx.length; i++) c.idx.push(m.geom.idx[i] + c.v);
      c.v += m.geom.pos.length / 3;
      c.ranges.push([m.elementId, v0]);
      elems[m.elementId] = {
        type: m.type, name: m.name, kind: m.section, tag: m.mark, about: m.description, guid: m.guid
      };
    }
    const classes = [...classMap.values()].map(c => ({
      name: c.name,
      pos: float32Model ? new Float32Array(c.pos) : new Float64Array(c.pos),
      nor: float32Model ? new Float32Array(c.nor) : new Float64Array(c.nor),
      idx: new Uint32Array(c.idx),
      ranges: c.ranges
    }));
    const rawPositions = new Float64Array(scanLocal.length * 3);
    for (let i = 0; i < scanLocal.length; i++) {
      const p = [scanLocal[i][0] + worldOffset[0], scanLocal[i][1] + worldOffset[1], scanLocal[i][2] + worldOffset[2]];
      const q = applyRotationPoint(alignInv, p);
      rawPositions[i * 3] = (q[0] - invTranslation[0]) / cloudScale;
      rawPositions[i * 3 + 1] = (q[1] - invTranslation[1]) / cloudScale;
      rawPositions[i * 3 + 2] = (q[2] - invTranslation[2]) / cloudScale;
    }
    const transform = [
      alignRot[0], alignRot[3], alignRot[6], 0,
      alignRot[1], alignRot[4], alignRot[7], 0,
      alignRot[2], alignRot[5], alignRot[8], 0,
      alignTranslation[0], alignTranslation[1], alignTranslation[2], 1
    ];
    const input = {
      model: {
        name: opts.modelName || 'Synthetic steel model',
        units: modelUnit,
        origin: worldOffset.slice(),
        unitScale: modelScale,
        fingerprint: { name: opts.modelName || 'synthetic.ifc', size: 1234, contentHash: 'model-fixture-hash' },
        classes,
        elems
      },
      cloud: {
        name: opts.cloudName || 'Synthetic scan',
        units: cloudUnit,
        origin: [0, 0, 0],
        unitScale: cloudScale,
        pointCount: scanLocal.length,
        totalPoints: scanLocal.length,
        fingerprint: { name: opts.cloudName || 'synthetic.e57', size: 5678, contentHash: 'scan-fixture-hash' },
        positions: rawPositions,
        transform
      },
      ...extraInput
    };
    return { input, members, scanLocal: scanLocal.slice(), worldOffset: worldOffset.slice() };
  }

  return { addMember, scanMember, scanBox, addPoints, randomClutter, build, members, rng, worldOffset };
}

function gaussian(rand) {
  let u = 0, v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/* ---------- Canonical deterministic fixtures ---------- */

export function fixtureBeamLow() {
  // Beam B1 (20 ft, W12-like box) positioned 1.5 inches low in the scan.
  const b = createFixtureBuilder({ seed: 101 });
  const beam = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'B1', guid: 'GUID-B1', section: 'W12x26', center: [3.048, 1.0, 3.5], size: [6.096, 0.165, 0.31] });
  b.scanMember(beam, { seed: 111, density: 1700, translate: [0, 0, -1.5 * INSPECTION_IN], noise: 0.00006 });
  return { ...b.build(), expected: { elevationDeltaMeters: -1.5 * INSPECTION_IN, mark: 'B1' } };
}

export function fixtureColumnLean() {
  // Column C6 (23 ft) leaning 1 inch at the top, rotating about its base.
  const b = createFixtureBuilder({ seed: 102 });
  const h = 23 * FT;
  const center = [2.0, 1.5, h / 2];
  const col = b.addMember({ type: 'IFCCOLUMN', name: 'Column', mark: 'C6', guid: 'GUID-C6', section: 'W10x33', center, size: [0.202, 0.247, h] });
  const theta = (1 * INSPECTION_IN) / h;
  const pivot = [center[0], center[1], 0];
  const c = Math.cos(theta), s = Math.sin(theta);
  const pointTransform = p => {
    const dz = p[2] - pivot[2];
    const dx = p[0] - pivot[0];
    // Rotation about +Y by theta: x' = x cos + z sin, z' = -x sin + z cos.
    return [pivot[0] + dx * c + dz * s, p[1], pivot[2] - dx * s + dz * c];
  };
  b.scanMember(col, { seed: 121, density: 900, pointTransform, noise: 0.00006 });
  return { ...b.build(), expected: { plumbLeanMeters: 1 * INSPECTION_IN, mark: 'C6', heightMeters: h, angleRad: theta } };
}

export function fixtureSurfaceSigns() {
  const b = createFixtureBuilder({ seed: 103 });
  const pos = b.addMember({ type: 'IFCBEAM', name: 'Beam outward', mark: 'CP', guid: 'GUID-CP', section: 'W14x22', center: [0, 0, 1], size: [4.0, 0.25, 0.35] });
  const neg = b.addMember({ type: 'IFCBEAM', name: 'Beam inward', mark: 'CN', guid: 'GUID-CN', section: 'W14x22', center: [0, 4.0, 1], size: [4.0, 0.25, 0.35] });
  b.scanMember(pos, { seed: 131, density: 1400, normalOffset: 0.75 * INSPECTION_IN, noise: 0.00004 });
  b.scanMember(neg, { seed: 132, density: 1400, normalOffset: -0.75 * INSPECTION_IN, noise: 0.00004 });
  return { ...b.build(), expected: { positive: 0.75 * INSPECTION_IN, negative: -0.75 * INSPECTION_IN } };
}

export function fixtureMixedMembers() {
  const b = createFixtureBuilder({ seed: 104 });
  const goodBeam = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'BG', guid: 'GUID-BG', section: 'W12x26', center: [2.5, 0, 2.5], size: [5.0, 0.2, 0.3] });
  const goodCol = b.addMember({ type: 'IFCCOLUMN', name: 'Column', mark: 'CG', guid: 'GUID-CG', section: 'W10x33', center: [0, 1.5, 1.8], size: [0.24, 0.24, 3.6] });
  const partial = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'BP', guid: 'GUID-BP', section: 'W12x26', center: [2.5, 3.0, 2.5], size: [5.0, 0.35, 0.6] });
  const missing = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'BM', guid: 'GUID-BM', section: 'W12x26', center: [2.5, 3.45, 2.5], size: [5.0, 0.2, 0.3] });
  const unobserved = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'BU', guid: 'GUID-BU', section: 'W12x26', center: [50, 50, 5], size: [5.0, 0.2, 0.3] });
  b.scanMember(goodBeam, { seed: 141, density: 1400, noise: 0.00005 });
  b.scanMember(goodCol, { seed: 142, density: 1400, noise: 0.00005 });
  // Partial coverage: scan only the top face so coverage stays below the 30% minimum.
  b.scanMember(partial, { seed: 143, density: 1600, faces: ['+z'], noise: 0.00004 });
  return {
    ...b.build(),
    expected: {
      within: ['GUID-BG', 'GUID-CG'],
      insufficient: ['GUID-BP'],
      missing: ['GUID-BM'],
      unobserved: ['GUID-BU']
    }
  };
}

export function fixturePartialOcclusion() {
  const b = createFixtureBuilder({ seed: 105 });
  const m = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'BO', guid: 'GUID-BO', section: 'W12x26', center: [0, 0, 1], size: [4.0, 0.35, 0.6] });
  // Only the top flange face is scanned (one of six faces, area weighted -> < minCoverage).
  b.scanMember(m, { seed: 151, density: 1800, faces: ['+z'], noise: 0.00004 });
  return { ...b.build(), expected: { mark: 'BO' } };
}

export function fixtureNonuniformDensity() {
  const make = densityFactor => {
    const b = createFixtureBuilder({ seed: 106 });
    const beam = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'BD', guid: 'GUID-BD', section: 'W12x26', center: [2.0, 0, 2.0], size: [4.0, 0.2, 0.3] });
    const pts = b.scanMember(beam, { seed: 161, density: 1200, translate: [0, 0, -0.75 * INSPECTION_IN], noise: 0.00004 });
    if (densityFactor > 1) {
      // Duplicate points on one half of the beam many times (dense region).
      const extra = [];
      for (const p of pts) if (p[0] > 2.0) for (let k = 0; k < densityFactor; k++) extra.push([p[0], p[1], p[2]]);
      b.addPoints(extra);
    }
    return b.build();
  };
  return { uniform: make(1), dense: make(12) };
}

export function fixtureParallelAmbiguous() {
  const b = createFixtureBuilder({ seed: 107 });
  const a = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'PA', guid: 'GUID-PA', section: 'W12x26', center: [2.0, 0.0, 2.0], size: [4.0, 0.1, 0.3] });
  const c = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'PB', guid: 'GUID-PB', section: 'W12x26', center: [2.0, 0.36, 2.0], size: [4.0, 0.1, 0.3] });
  // Points on the mid-plane y=0.18 between the two beams: 0.13 m from each side
  // face (inside the 6-inch association radius, outside the 2-inch coverage radius).
  const pts = [];
  const rand = mulberry32(171);
  for (let i = 0; i < 4; i++) for (let j = 0; j < 40; j++) for (let k = 0; k < 12; k++) {
    const x = 0.1 + (3.8 * i) / 3 + (rand() - 0.5) * 0.03;
    const z = 1.86 + (0.28 * k) / 11;
    pts.push([x, 0.18 + (rand() - 0.5) * 0.0005, z]);
  }
  b.addPoints(pts);
  return { ...b.build(), expected: { ids: ['GUID-PA', 'GUID-PB'] } };
}

export function fixtureClutterAndConcrete() {
  const b = createFixtureBuilder({ seed: 108 });
  const beam = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'BC', guid: 'GUID-BC', section: 'W12x26', center: [2.0, 0, 2.0], size: [4.0, 0.2, 0.3] });
  b.scanMember(beam, { seed: 181, density: 1400, noise: 0.00005 });
  // Adjacent concrete slab surface 0.6 m below the beam and a wall 0.8 m away.
  b.scanBox({ center: [2.0, 0, 1.1], size: [5.0, 2.0, 0.2] }, { seed: 182, density: 700, noise: 0.001 });
  b.scanBox({ center: [2.0, 0.9, 1.8], size: [5.0, 0.2, 3.0] }, { seed: 183, density: 700, noise: 0.001 });
  b.randomClutter({ center: [2.0, -0.7, 1.6], size: [4.0, 0.8, 1.2], count: 1500, seed: 184 });
  return { ...b.build(), expected: { mark: 'BC' } };
}

export function fixtureRotatedMembers() {
  const b = createFixtureBuilder({ seed: 109 });
  const beam = b.addMember({ type: 'IFCBEAM', name: 'Beam rotated', mark: 'BR', guid: 'GUID-BR', section: 'W12x26', center: [1.0, 1.0, 2.0], size: [4.0, 0.2, 0.3], rotAxis: [0, 0, 1], rotDeg: 30 });
  b.scanMember(beam, { seed: 191, density: 1400, normalOffset: 0.75 * INSPECTION_IN, noise: 0.00004 });
  const h = 4.0;
  const col = b.addMember({ type: 'IFCCOLUMN', name: 'Column rotated', mark: 'CR', guid: 'GUID-CR', section: 'W10x33', center: [4.0, 2.0, h / 2], size: [0.24, 0.24, h], rotAxis: [0, 0, 1], rotDeg: 25 });
  const theta = (1.0 * INSPECTION_IN) / h;
  const pivot = [4.0, 2.0, 0];
  const c = Math.cos(theta), s = Math.sin(theta);
  const pointTransform = p => {
    const dz = p[2] - pivot[2], dx = p[0] - pivot[0];
    return [pivot[0] + dx * c + dz * s, p[1], pivot[2] - dx * s + dz * c];
  };
  b.scanMember(col, { seed: 192, density: 1100, pointTransform, noise: 0.00004 });
  return { ...b.build(), expected: { beamRotationDeg: 30, columnRotationDeg: 25, leanMeters: 1.0 * INSPECTION_IN, beamOffsetMeters: 0.75 * INSPECTION_IN } };
}

export function fixtureUnits(unitName) {
  const b = createFixtureBuilder({ seed: 110, modelUnit: unitName, cloudUnit: unitName });
  const beam = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'BU', guid: 'GUID-BU', section: 'W12x26', center: [1.0, 1.0, 1.5], size: [3.0, 0.2, 0.3] });
  b.scanMember(beam, { seed: 201, density: 1200, translate: [0, 0, -0.75 * INSPECTION_IN], noise: 0.00005 });
  return { ...b.build(), expected: { elevationDeltaMeters: -0.75 * INSPECTION_IN } };
}

export function fixtureLargeOffsets() {
  const make = (worldOffset, cloudUnit, alignRotDeg) => {
    const b = createFixtureBuilder({
      seed: 111,
      modelUnit: 'm',
      cloudUnit,
      worldOffset,
      alignRotDeg,
      alignRotAxis: [0, 0, 1],
      float32Model: false
    });
    const beam = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'BX', guid: 'GUID-BX', section: 'W12x26', center: [2.0, 1.0, 2.0], size: [4.0, 0.2, 0.3] });
    b.scanMember(beam, { seed: 211, density: 1200, translate: [0, 0, -0.5 * INSPECTION_IN], noise: 0.00004 });
    return b.build();
  };
  const small = make([0, 0, 0], 'm', 0);
  const large = make([4300000 * FT, 2100000 * FT, 1200 * FT], 'ft', 37);
  return { small, large };
}

export function fixtureCancellation() {
  const b = createFixtureBuilder({ seed: 112 });
  const beam = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'BK', guid: 'GUID-BK', section: 'W12x26', center: [2.0, 0, 2.0], size: [4.0, 0.2, 0.3] });
  for (let k = 0; k < 6; k++) {
    const c = b.addMember({ type: 'IFCBEAM', name: 'Beam', mark: 'BK' + k, guid: 'GUID-BK' + k, section: 'W12x26', center: [2.0, k * 1.2 - 3, 2.0], size: [4.0, 0.2, 0.3] });
    b.scanMember(c, { seed: 221 + k, density: 1400, noise: 0.00004 });
  }
  b.scanMember(beam, { seed: 231, density: 1400, noise: 0.00004 });
  return b.build();
}
