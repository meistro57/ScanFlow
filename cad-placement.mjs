// Canonical Advance Steel / CAD point-cloud placement math, diagnostics, correspondence and export.
// Zero dependencies; shared by index.html (Manual alignment + CAD Placement panel) and Node tests.
//
// Coordinate frame conventions (right-handed, Z-up):
//   - Model WCS (modelWorldMeters): IFC / Advance Steel WCS in meters (+X East/Right, +Y North/Back, +Z Up).
//     Scene model vertices are stored in float32 as: p_model_local = p_model_world_m - M.origin (meters).
//   - Scan file frame (scanFileUnits): raw coordinates in the E57/LAS/LAZ/PLY/PTS file (in scanUnits).
//     ScanFlow's GPU buffers subtract a rounded double-precision rendering origin C.origin (in scanUnits):
//       p_scan_stored = p_scan_file - C.origin
//     Applying unitScale k (meters per scan file unit):
//       p_scan_world_m = k * p_scan_file
//       p_scan_local_m = k * p_scan_stored = p_scan_world_m - k * C.origin
//   - Canonical world rigid transform W (4x4 column-major, meters):
//       p_model_world_m = W * p_scan_world_m = R * p_scan_world_m + t_world_m
//     W maps the original scan file insertion origin (0, 0, 0) to t_world_m in model WCS,
//     independent of C.origin (renderer rebase), downsampling, or cloud centroid.
//   - Advance Steel / AutoCAD Properties palette convention (WCS, level cloud):
//       p_cad_wcs = R_z(rotationZ) * p_cloud + [X, Y, Z]
//     where rotationZ is counter-clockwise (CCW) positive about +Z when viewed from +Z toward XY.
//   - RCP/RCS vs E57 correspondence:
//     If an attached RCP/RCS cloud has its (0,0,0) origin at o_rcp_in_e57 (meters) in the E57 frame
//     and optional relative yaw deltaYaw (CCW about +Z):
//       p_e57_m = R_z(deltaYaw) * p_rcp_m + o_rcp_in_e57 = T_corr * p_rcp_m
//       W_cad   = W_e57 * T_corr
//       => R_cad = R_e57 * R_z(deltaYaw),  t_cad = t_e57 + R_e57 * o_rcp_in_e57

export const CAD_PLACEMENT_SCHEMA = 'scanflow.cad-placement.v1';
export const DEFAULT_TILT_TOLERANCE_DEG = 0.005; // ~0.000087 rad (~1/32" over 30 ft)
export const DEFAULT_VERIFY_TOLERANCE_M = 0.003175; // 1/8 inch (3.175 mm)

export const CAD_UNITS = Object.freeze({
  ft: Object.freeze({ code: 'ft', label: 'Decimal feet (ft)', shortLabel: 'ft', toMeters: 0.3048 }),
  in: Object.freeze({ code: 'in', label: 'Decimal inches (in)', shortLabel: 'in', toMeters: 0.0254 }),
  mm: Object.freeze({ code: 'mm', label: 'Millimetres (mm)', shortLabel: 'mm', toMeters: 0.001 }),
  m: Object.freeze({ code: 'm', label: 'Meters (m)', shortLabel: 'm', toMeters: 1 }),
  usft: Object.freeze({ code: 'usft', label: 'US survey feet (usft)', shortLabel: 'usft', toMeters: 1200 / 3937 })
});

const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

export function getUnitInfo(unitCode = 'ft') {
  return CAD_UNITS[unitCode] || CAD_UNITS.ft;
}

export function fromMeters(meters, unitCode = 'ft') {
  return meters / getUnitInfo(unitCode).toMeters;
}

export function toMeters(value, unitCode = 'ft') {
  return value * getUnitInfo(unitCode).toMeters;
}

/**
 * Normalize an angle in degrees to (-180, 180], avoiding -0 and -180.
 */
export function normalizeSignedDeg(deg) {
  if (!Number.isFinite(deg)) return 0;
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (a <= -180 + 1e-12) a = 180;
  if (Math.abs(a) < 1e-12) a = 0;
  return a;
}

/**
 * Normalize an angle in degrees to [0, 360), avoiding -0 and 360.
 */
export function normalizeUnsignedDeg(deg) {
  if (!Number.isFinite(deg)) return 0;
  let a = ((deg % 360) + 360) % 360;
  if (a >= 360 - 1e-12 || Math.abs(a) < 1e-12) a = 0;
  return a;
}

/**
 * Format a finite number cleanly for display or clipboard copy without "-0.0000".
 * Passing precision === 'full' emits full float64 precision (up to 12 significant fractional digits without scientific noise for normal CAD ranges).
 */
export function formatNumber(value, precision = 4) {
  if (!Number.isFinite(value)) return '';
  if (precision === 'full') {
    const cleaned = Math.abs(value) < 1e-13 ? 0 : value;
    // Preserve full double precision without trailing zeros where clean
    return Number(cleaned.toPrecision(15)).toString();
  }
  const dp = Math.max(0, Math.min(12, Number.isInteger(precision) ? precision : 4));
  const rounded = Math.abs(value) < 0.5 * 10 ** (-dp) ? 0 : value;
  const str = rounded.toFixed(dp);
  return str === '-' + (0).toFixed(dp) ? (0).toFixed(dp) : str;
}

export function identityMat4() {
  return [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1
  ];
}

export function multiplyMat4(a, b) {
  const out = new Array(16);
  for (let col = 0; col < 4; col++) {
    const b0 = b[col * 4], b1 = b[col * 4 + 1], b2 = b[col * 4 + 2], b3 = b[col * 4 + 3];
    out[col * 4]     = a[0] * b0 + a[4] * b1 + a[8]  * b2 + a[12] * b3;
    out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9]  * b2 + a[13] * b3;
    out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3;
    out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3;
  }
  return out;
}

export function applyMat4Point(m, p) {
  const x = p[0], y = p[1], z = p[2];
  return [
    m[0] * x + m[4] * y + m[8]  * z + m[12],
    m[1] * x + m[5] * y + m[9]  * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14]
  ];
}

export function applyMat3Vec(R, v) {
  return [
    R[0][0] * v[0] + R[0][1] * v[1] + R[0][2] * v[2],
    R[1][0] * v[0] + R[1][1] * v[1] + R[1][2] * v[2],
    R[2][0] * v[0] + R[2][1] * v[1] + R[2][2] * v[2]
  ];
}

export function applyMat3TransposeVec(R, v) {
  return [
    R[0][0] * v[0] + R[1][0] * v[1] + R[2][0] * v[2],
    R[0][1] * v[0] + R[1][1] * v[1] + R[2][1] * v[2],
    R[0][2] * v[0] + R[1][2] * v[1] + R[2][2] * v[2]
  ];
}

export function extractRotation3x3(m) {
  return [
    [m[0], m[4], m[8]],
    [m[1], m[5], m[9]],
    [m[2], m[6], m[10]]
  ];
}

export function columnMajorToRowMajor(m) {
  return [
    m[0], m[4], m[8],  m[12],
    m[1], m[5], m[9],  m[13],
    m[2], m[6], m[10], m[14],
    m[3], m[7], m[11], m[15]
  ];
}

export function invertRigidMat4(m) {
  const R = extractRotation3x3(m);
  const t = [m[12], m[13], m[14]];
  const Rt = applyMat3TransposeVec(R, t);
  return [
    R[0][0], R[0][1], R[0][2], 0,
    R[1][0], R[1][1], R[1][2], 0,
    R[2][0], R[2][1], R[2][2], 0,
    -Rt[0],  -Rt[1],  -Rt[2],  1
  ];
}

/**
 * Convert ScanFlow's internal local rigid transform C.T (mapping scanLocalMeters -> modelLocalMeters)
 * to the canonical world rigid transform W (mapping scanWorldMeters -> modelWorldMeters).
 * Uses float64 difference grouping (modelOrigin - R*(k*scanOrigin)) + tLocal to preserve precision
 * under large survey / State Plane coordinates.
 */
export function localToWorldMatrix(localElements, modelOriginM = [0, 0, 0], scanOriginUnits = [0, 0, 0], scanUnitScale = 1) {
  const R = extractRotation3x3(localElements);
  const k = scanUnitScale;
  const sOm = [scanOriginUnits[0] * k, scanOriginUnits[1] * k, scanOriginUnits[2] * k];
  const Rso = applyMat3Vec(R, sOm);
  const tx = (modelOriginM[0] - Rso[0]) + localElements[12];
  const ty = (modelOriginM[1] - Rso[1]) + localElements[13];
  const tz = (modelOriginM[2] - Rso[2]) + localElements[14];
  return [
    localElements[0], localElements[1], localElements[2], 0,
    localElements[4], localElements[5], localElements[6], 0,
    localElements[8], localElements[9], localElements[10], 0,
    tx, ty, tz, 1
  ];
}

/**
 * Convert canonical world rigid transform W (mapping scanWorldMeters -> modelWorldMeters)
 * back to ScanFlow's internal local rigid transform C.T (mapping scanLocalMeters -> modelLocalMeters).
 */
export function worldToLocalMatrix(worldElements, modelOriginM = [0, 0, 0], scanOriginUnits = [0, 0, 0], scanUnitScale = 1) {
  const R = extractRotation3x3(worldElements);
  const k = scanUnitScale;
  const sOm = [scanOriginUnits[0] * k, scanOriginUnits[1] * k, scanOriginUnits[2] * k];
  const Rso = applyMat3Vec(R, sOm);
  const tx = (worldElements[12] - modelOriginM[0]) + Rso[0];
  const ty = (worldElements[13] - modelOriginM[1]) + Rso[1];
  const tz = (worldElements[14] - modelOriginM[2]) + Rso[2];
  return [
    worldElements[0], worldElements[1], worldElements[2], 0,
    worldElements[4], worldElements[5], worldElements[6], 0,
    worldElements[8], worldElements[9], worldElements[10], 0,
    tx, ty, tz, 1
  ];
}

/**
 * Compose a canonical 4x4 column-major world matrix (in meters) from Advance Steel / CAD
 * Properties values: absolute insertion X, Y, Z (in `unit`) and CCW rotation about +Z (in degrees).
 * Optionally accepts pitchDeg and rollDeg (intrinsic Z-Y-X: R = Rz(yaw) * Ry(pitch) * Rx(roll)).
 */
export function composeCadWorldMatrix({ x = 0, y = 0, z = 0, rotationZDeg = 0, pitchDeg = 0, rollDeg = 0, unit = 'ft' }) {
  const scale = getUnitInfo(unit).toMeters;
  const tx = x * scale, ty = y * scale, tz = z * scale;
  const cz = Math.cos(rotationZDeg * DEG_TO_RAD), sz = Math.sin(rotationZDeg * DEG_TO_RAD);
  if (Math.abs(pitchDeg) < 1e-15 && Math.abs(rollDeg) < 1e-15) {
    return [
      cz,  sz, 0, 0,
      -sz, cz, 0, 0,
      0,   0,  1, 0,
      tx,  ty, tz, 1
    ];
  }
  const cy = Math.cos(pitchDeg * DEG_TO_RAD), sy = Math.sin(pitchDeg * DEG_TO_RAD);
  const cx = Math.cos(rollDeg * DEG_TO_RAD),  sx = Math.sin(rollDeg * DEG_TO_RAD);
  // R = Rz * Ry * Rx
  const r00 = cz * cy;
  const r01 = cz * sy * sx - sz * cx;
  const r02 = cz * sy * cx + sz * sx;
  const r10 = sz * cy;
  const r11 = sz * sy * sx + cz * cx;
  const r12 = sz * sy * cx - cz * sx;
  const r20 = -sy;
  const r21 = cy * sx;
  const r22 = cy * cx;
  return [
    r00, r10, r20, 0,
    r01, r11, r21, 0,
    r02, r12, r22, 0,
    tx,  ty,  tz,  1
  ];
}

/**
 * Convert a proper 3x3 rotation matrix to a canonical unit quaternion { x, y, z, w } with w >= 0.
 * Uses Shepperd's method for numerical stability across all angles including +/-180 deg.
 */
export function rotation3x3ToQuaternion(R) {
  const r00 = R[0][0], r01 = R[0][1], r02 = R[0][2];
  const r10 = R[1][0], r11 = R[1][1], r12 = R[1][2];
  const r20 = R[2][0], r21 = R[2][1], r22 = R[2][2];
  const trace = r00 + r11 + r22;
  let x, y, z, w;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    w = 0.25 * s;
    x = (r21 - r12) / s;
    y = (r02 - r20) / s;
    z = (r10 - r01) / s;
  } else if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1.0 + r00 - r11 - r22) * 2;
    w = (r21 - r12) / s;
    x = 0.25 * s;
    y = (r01 + r10) / s;
    z = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = Math.sqrt(1.0 + r11 - r00 - r22) * 2;
    w = (r02 - r20) / s;
    x = (r01 + r10) / s;
    y = 0.25 * s;
    z = (r12 + r21) / s;
  } else {
    const s = Math.sqrt(1.0 + r22 - r00 - r11) * 2;
    w = (r10 - r01) / s;
    x = (r02 + r20) / s;
    y = (r12 + r21) / s;
    z = 0.25 * s;
  }
  const len = Math.hypot(x, y, z, w) || 1;
  x /= len; y /= len; z /= len; w /= len;
  if (w < 0) { x = -x; y = -y; z = -z; w = -w; }
  return {
    x: Math.abs(x) < 1e-15 ? 0 : x,
    y: Math.abs(y) < 1e-15 ? 0 : y,
    z: Math.abs(z) < 1e-15 ? 0 : z,
    w: Math.abs(w) < 1e-15 ? 0 : w
  };
}

/**
 * Reconstruct a 4x4 column-major rigid matrix from quaternion {x,y,z,w} and translation [tx,ty,tz] (meters).
 */
export function rigidMat4FromQuaternionTranslation(q, t) {
  const len = Math.hypot(q.x, q.y, q.z, q.w) || 1;
  const x = q.x / len, y = q.y / len, z = q.z / len, w = q.w / len;
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;
  return [
    1 - 2 * (yy + zz), 2 * (xy + wz),     2 * (xz - wy),     0,
    2 * (xy - wz),     1 - 2 * (xx + zz), 2 * (yz + wx),     0,
    2 * (xz + wy),     2 * (yz - wx),     1 - 2 * (xx + yy), 0,
    t[0],              t[1],              t[2],              1
  ];
}

function checkRigid3x3(R) {
  const det =
    R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1]) -
    R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0]) +
    R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);
  let maxOrthoErr = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const d = R[0][i] * R[0][j] + R[1][i] * R[1][j] + R[2][i] * R[2][j];
      const err = Math.abs(d - (i === j ? 1 : 0));
      if (err > maxOrthoErr) maxOrthoErr = err;
    }
  }
  const isRigid = Math.abs(det - 1) < 1e-4 && maxOrthoErr < 1e-4;
  return { det, orthoError: maxOrthoErr, isRigid };
}

/**
 * Compute the worst-case positional error (in meters) across the 8 corners of the cloud's
 * bounding box if a tilted 3D rigid transform were naively flattened to X/Y/Z + yaw-only.
 */
export function computeMaxTiltFlatteningError(worldElements, yawDeg, cloudBoundsWorldMeters) {
  if (!cloudBoundsWorldMeters || !Array.isArray(cloudBoundsWorldMeters.min) || !Array.isArray(cloudBoundsWorldMeters.max)) {
    return null;
  }
  const lo = cloudBoundsWorldMeters.min, hi = cloudBoundsWorldMeters.max;
  if (!lo.every(Number.isFinite) || !hi.every(Number.isFinite)) return null;
  const flatW = composeCadWorldMatrix({
    x: worldElements[12],
    y: worldElements[13],
    z: worldElements[14],
    rotationZDeg: yawDeg,
    unit: 'm'
  });
  let maxErr = 0;
  for (let k = 0; k < 8; k++) {
    const p = [k & 1 ? hi[0] : lo[0], k & 2 ? hi[1] : lo[1], k & 4 ? hi[2] : lo[2]];
    const a = applyMat4Point(worldElements, p);
    const b = applyMat4Point(flatW, p);
    const d = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    if (d > maxErr) maxErr = d;
  }
  return maxErr;
}

/**
 * Decompose a canonical 4x4 column-major world matrix (in meters) into Advance Steel / CAD
 * insertion coordinates, yaw/pitch/roll, axis-independent tilt magnitude, quaternion, and flags.
 * Never mutates or rounds the underlying matrix.
 */
export function decomposeWorldTransform(worldElements, options = {}) {
  const tiltToleranceDeg = options.tiltToleranceDeg ?? DEFAULT_TILT_TOLERANCE_DEG;
  const m = Array.from(worldElements);
  const R = extractRotation3x3(m);
  const tMeters = [m[12], m[13], m[14]];
  const { det, orthoError, isRigid } = checkRigid3x3(R);

  // Intrinsic Z-Y-X (Tait-Bryan: R = Rz(yaw) * Ry(pitch) * Rx(roll))
  // Matches foundation-solver.mjs and foundation-auto.mjs.
  const sinPitch = clamp(-R[2][0], -1, 1);
  let yawDeg, pitchDeg, rollDeg;
  if (Math.abs(R[2][0]) > 1 - 1e-9) {
    pitchDeg = (R[2][0] < 0 ? 90 : -90);
    rollDeg = 0;
    yawDeg = normalizeSignedDeg(Math.atan2(-R[0][1], R[1][1]) * RAD_TO_DEG);
  } else {
    pitchDeg = Math.asin(sinPitch) * RAD_TO_DEG;
    yawDeg = normalizeSignedDeg(Math.atan2(R[1][0], R[0][0]) * RAD_TO_DEG);
    rollDeg = normalizeSignedDeg(Math.atan2(R[2][1], R[2][2]) * RAD_TO_DEG);
  }
  if (Math.abs(pitchDeg) < 1e-12) pitchDeg = 0;

  const yawDeg360 = normalizeUnsignedDeg(yawDeg);
  const totalTiltDeg = Math.acos(clamp(R[2][2], -1, 1)) * RAD_TO_DEG;
  const cleanTiltDeg = totalTiltDeg < 1e-12 ? 0 : totalTiltDeg;
  const hasTilt = cleanTiltDeg > tiltToleranceDeg || Math.abs(pitchDeg) > tiltToleranceDeg || Math.abs(rollDeg) > tiltToleranceDeg;
  const canReproduceWithXYZAndYaw = isRigid && !hasTilt;

  const quaternion = rotation3x3ToQuaternion(R);
  const maxTiltErrorMeters = hasTilt
    ? computeMaxTiltFlatteningError(m, yawDeg, options.cloudBoundsWorldMeters)
    : 0;

  const insertionByUnit = {};
  for (const code of Object.keys(CAD_UNITS)) {
    insertionByUnit[code] = [
      fromMeters(tMeters[0], code),
      fromMeters(tMeters[1], code),
      fromMeters(tMeters[2], code)
    ];
  }

  let tiltWarning = null;
  if (!isRigid) {
    tiltWarning = `Transform is not a pure rigid motion (det=${det.toFixed(6)}, ortho error=${orthoError.toExponential(2)}). Advance Steel X/Y/Z + Z-rotation cannot reproduce it.`;
  } else if (hasTilt) {
    const errTxt = maxTiltErrorMeters != null
      ? ` Flattening to yaw-only would introduce up to ${formatNumber(fromMeters(maxTiltErrorMeters, 'in'), 2)}" (${formatNumber(fromMeters(maxTiltErrorMeters, 'mm'), 1)} mm) positional error across the scan extent.`
      : '';
    tiltWarning = `Scan has 3D pitch/roll (Pitch ${formatNumber(pitchDeg, 4)}°, Roll ${formatNumber(rollDeg, 4)}°, Total tilt ${formatNumber(cleanTiltDeg, 4)}°). Advance Steel X/Y/Z + Z-rotation CANNOT reproduce this transform.${errTxt} Do not silently flatten — re-align level or export the full 3D rigid matrix / quaternion.`;
  }

  return {
    translationMeters: tMeters,
    insertionByUnit,
    yawDeg,
    yawDeg360,
    pitchDeg,
    rollDeg,
    totalTiltDeg: cleanTiltDeg,
    hasTilt,
    isRigid,
    det,
    orthoError,
    canReproduceWithXYZAndYaw,
    maxTiltErrorMeters,
    maxTiltErrorInches: maxTiltErrorMeters != null ? fromMeters(maxTiltErrorMeters, 'in') : null,
    tiltWarning,
    rotationMatrix3x3: R,
    quaternionXYZW: quaternion,
    matrixColumnMajorMeters: m,
    matrixRowMajorMeters: columnMajorToRowMajor(m)
  };
}

/* ---------- RCP/RCS vs E57 Correspondence & Known-Point Verification ---------- */

export function defaultCorrespondence() {
  return {
    status: 'unverified', // 'unverified' | 'offset-unverified' | 'verified' | 'mismatch'
    originOffsetE57Meters: [0, 0, 0], // coordinates of attached RCP/RCS (0,0,0) in E57 frame (meters)
    rotationOffsetDeg: 0,             // optional CCW Z-rotation from RCP/RCS frame into E57 frame (deg)
    lastVerification: null,
    note: ''
  };
}

export function hasCustomCorrespondence(corr) {
  if (!corr) return false;
  const o = corr.originOffsetE57Meters || [0, 0, 0];
  const r = corr.rotationOffsetDeg || 0;
  return Math.hypot(o[0] || 0, o[1] || 0, o[2] || 0) > 1e-12 || Math.abs(r) > 1e-12;
}

/**
 * Build T_corr (4x4 column-major, meters) mapping RCP/RCS meters -> E57 meters:
 *   p_e57_m = R_z(rotationOffsetDeg) * p_rcp_m + originOffsetE57Meters
 */
export function composeCorrespondenceMatrix(corr) {
  if (!corr || !hasCustomCorrespondence(corr)) return identityMat4();
  const o = corr.originOffsetE57Meters || [0, 0, 0];
  return composeCadWorldMatrix({
    x: o[0] || 0,
    y: o[1] || 0,
    z: o[2] || 0,
    rotationZDeg: corr.rotationOffsetDeg || 0,
    unit: 'm'
  });
}

/**
 * Apply RCP/RCS <-> E57 correspondence to the E57 world transform:
 *   W_cad = W_e57 * T_corr
 * So p_cad_m = W_cad * p_rcp_m = R_e57 * (R_corr * p_rcp_m + o_rcp_in_e57) + t_e57.
 */
export function applyCorrespondenceToWorld(worldE57Elements, corr) {
  if (!corr || !hasCustomCorrespondence(corr)) return Array.from(worldE57Elements);
  return multiplyMat4(worldE57Elements, composeCorrespondenceMatrix(corr));
}

/**
 * Mode A: Derive RCP/RCS -> E57 correspondence from a recognizable physical point measured in both
 * the E57 file (e57PointMeters) and the raw RCP/RCS file attached at (0,0,0), 0 deg (rcpPointMeters).
 * Optionally accepts a second physical point pair (e57Point2Meters, rcpPoint2Meters) to check for
 * unit mismatch or relative Z-rotation between RCP/RCS and E57.
 */
export function deriveCorrespondenceFromRawPoint({
  e57PointMeters,
  rcpPointMeters,
  e57Point2Meters = null,
  rcpPoint2Meters = null,
  toleranceMeters = DEFAULT_VERIFY_TOLERANCE_M
}) {
  if (!e57PointMeters?.every(Number.isFinite) || !rcpPointMeters?.every(Number.isFinite)) {
    return { ok: false, error: 'Both E57 and raw RCP/RCS coordinates must be finite numbers.' };
  }
  let rotationOffsetDeg = 0;
  const warnings = [];
  let lengthDiscrepancyMeters = null;
  let scaleRatio = null;

  if (e57Point2Meters?.every(Number.isFinite) && rcpPoint2Meters?.every(Number.isFinite)) {
    const de = [e57Point2Meters[0] - e57PointMeters[0], e57Point2Meters[1] - e57PointMeters[1], e57Point2Meters[2] - e57PointMeters[2]];
    const dr = [rcpPoint2Meters[0] - rcpPointMeters[0], rcpPoint2Meters[1] - rcpPointMeters[1], rcpPoint2Meters[2] - rcpPointMeters[2]];
    const le = Math.hypot(de[0], de[1], de[2]);
    const lr = Math.hypot(dr[0], dr[1], dr[2]);
    lengthDiscrepancyMeters = Math.abs(le - lr);
    if (le > 1e-3 && lr > 1e-3) {
      scaleRatio = le / lr;
      if (Math.abs(scaleRatio - 1) > 0.005) {
        warnings.push(`Distance between the two points differs between E57 (${le.toFixed(4)} m) and RCP/RCS (${lr.toFixed(4)} m, ratio ${scaleRatio.toFixed(5)}). Check whether ReCap/Advance Steel units differ from ScanFlow's scan units.`);
      }
      const he = Math.hypot(de[0], de[1]), hr = Math.hypot(dr[0], dr[1]);
      if (he > 0.05 && hr > 0.05) {
        const yawDiff = normalizeSignedDeg((Math.atan2(de[1], de[0]) - Math.atan2(dr[1], dr[0])) * RAD_TO_DEG);
        if (Math.abs(yawDiff) > 0.01) {
          rotationOffsetDeg = yawDiff;
          warnings.push(`Detected ${formatNumber(yawDiff, 4)}° horizontal rotation difference between the RCP/RCS and E57 axes (applied to correspondence).`);
        }
      }
    }
  }

  // p_e57 = Rz(rotationOffsetDeg) * p_rcp + originOffsetE57Meters
  const cz = Math.cos(rotationOffsetDeg * DEG_TO_RAD), sz = Math.sin(rotationOffsetDeg * DEG_TO_RAD);
  const rotRcp = [
    cz * rcpPointMeters[0] - sz * rcpPointMeters[1],
    sz * rcpPointMeters[0] + cz * rcpPointMeters[1],
    rcpPointMeters[2]
  ];
  const originOffsetE57Meters = [
    e57PointMeters[0] - rotRcp[0],
    e57PointMeters[1] - rotRcp[1],
    e57PointMeters[2] - rotRcp[2]
  ];

  let residualPoint2Meters = null;
  if (e57Point2Meters?.every(Number.isFinite) && rcpPoint2Meters?.every(Number.isFinite)) {
    const Tcorr = composeCorrespondenceMatrix({ originOffsetE57Meters, rotationOffsetDeg });
    const mapped2 = applyMat4Point(Tcorr, rcpPoint2Meters);
    residualPoint2Meters = Math.hypot(
      mapped2[0] - e57Point2Meters[0],
      mapped2[1] - e57Point2Meters[1],
      mapped2[2] - e57Point2Meters[2]
    );
    if (residualPoint2Meters > toleranceMeters && !warnings.length) {
      warnings.push(`Second check point residual is ${formatNumber(fromMeters(residualPoint2Meters, 'in'), 3)}" (${formatNumber(fromMeters(residualPoint2Meters, 'mm'), 1)} mm).`);
    }
  }

  return {
    ok: true,
    originOffsetE57Meters,
    rotationOffsetDeg,
    lengthDiscrepancyMeters,
    scaleRatio,
    residualPoint2Meters,
    warnings
  };
}

/**
 * Mode B: Verify a known physical point AFTER entering ScanFlow's CAD placement in Advance Steel.
 * Compares expected CAD WCS coordinates (W_e57 * e57PointMeters) with observed Advance Steel WCS
 * coordinates (observedCadPointMeters). If mismatched, computes the exact updated E57-frame
 * correspondence offset assuming parallel RCP/E57 axes (and optionally checks a second point to
 * detect unit or rotation differences).
 */
export function verifyKnownPointInCad({
  worldE57Elements,
  correspondence = null,
  e57PointMeters,
  observedCadPointMeters,
  e57Point2Meters = null,
  observedCadPoint2Meters = null,
  toleranceMeters = DEFAULT_VERIFY_TOLERANCE_M
}) {
  if (!e57PointMeters?.every(Number.isFinite) || !observedCadPointMeters?.every(Number.isFinite)) {
    return { ok: false, error: 'Expected and observed coordinates must be finite numbers.' };
  }
  const expectedCadPointMeters = applyMat4Point(worldE57Elements, e57PointMeters);
  const deltaCadMeters = [
    expectedCadPointMeters[0] - observedCadPointMeters[0],
    expectedCadPointMeters[1] - observedCadPointMeters[1],
    expectedCadPointMeters[2] - observedCadPointMeters[2]
  ];
  const errorMeters = Math.hypot(deltaCadMeters[0], deltaCadMeters[1], deltaCadMeters[2]);

  // Convert CAD WCS discrepancy back into E57 frame: dO_e57 = R_e57^T * deltaCadMeters
  const Re57 = extractRotation3x3(worldE57Elements);
  const deltaOffsetE57Meters = applyMat3TransposeVec(Re57, deltaCadMeters);
  const currentOffset = correspondence?.originOffsetE57Meters || [0, 0, 0];
  const suggestedOriginOffsetE57Meters = [
    currentOffset[0] + deltaOffsetE57Meters[0],
    currentOffset[1] + deltaOffsetE57Meters[1],
    currentOffset[2] + deltaOffsetE57Meters[2]
  ];

  const warnings = [];
  let point2ErrorMeters = null;
  let scaleRatio = null;
  let relativeYawDeg = null;
  let passed = errorMeters <= toleranceMeters;

  if (e57Point2Meters?.every(Number.isFinite) && observedCadPoint2Meters?.every(Number.isFinite)) {
    const exp2 = applyMat4Point(worldE57Elements, e57Point2Meters);
    point2ErrorMeters = Math.hypot(
      exp2[0] - observedCadPoint2Meters[0],
      exp2[1] - observedCadPoint2Meters[1],
      exp2[2] - observedCadPoint2Meters[2]
    );
    if (point2ErrorMeters > toleranceMeters) passed = false;

    const de = [exp2[0] - expectedCadPointMeters[0], exp2[1] - expectedCadPointMeters[1], exp2[2] - expectedCadPointMeters[2]];
    const da = [observedCadPoint2Meters[0] - observedCadPointMeters[0], observedCadPoint2Meters[1] - observedCadPointMeters[1], observedCadPoint2Meters[2] - observedCadPointMeters[2]];
    const le = Math.hypot(de[0], de[1], de[2]), la = Math.hypot(da[0], da[1], da[2]);
    if (le > 1e-3 && la > 1e-3) {
      scaleRatio = le / la;
      if (Math.abs(scaleRatio - 1) > 0.005) {
        warnings.push(`Point-to-point distance differs in Advance Steel (expected ${le.toFixed(4)} m vs observed ${la.toFixed(4)} m, ratio ${scaleRatio.toFixed(5)}). Check point-cloud or drawing units.`);
      }
      const he = Math.hypot(de[0], de[1]), ha = Math.hypot(da[0], da[1]);
      if (he > 0.05 && ha > 0.05) {
        relativeYawDeg = normalizeSignedDeg((Math.atan2(de[1], de[0]) - Math.atan2(da[1], da[0])) * RAD_TO_DEG);
        if (Math.abs(relativeYawDeg) > 0.02) {
          warnings.push(`Second check point indicates a ${formatNumber(relativeYawDeg, 3)}° horizontal rotation discrepancy between RCP/RCS and E57 (not a pure origin shift).`);
        }
      }
    }
  }

  return {
    ok: true,
    passed,
    status: passed ? 'verified' : 'mismatch',
    toleranceMeters,
    expectedCadPointMeters,
    observedCadPointMeters,
    deltaCadMeters,
    errorMeters,
    errorInches: fromMeters(errorMeters, 'in'),
    errorMm: fromMeters(errorMeters, 'mm'),
    errorFt: fromMeters(errorMeters, 'ft'),
    point2ErrorMeters,
    scaleRatio,
    relativeYawDeg,
    suggestedOriginOffsetE57Meters,
    suggestedRotationOffsetDeg: normalizeSignedDeg((correspondence?.rotationOffsetDeg || 0) + (relativeYawDeg || 0)),
    warnings
  };
}

/* ---------- Canonical Report, Copy Summary, CSV & Full-Precision JSON ---------- */

function correspondenceLabel(corr) {
  const status = corr?.status || (hasCustomCorrespondence(corr) ? 'offset-unverified' : 'unverified');
  if (status === 'verified') return hasCustomCorrespondence(corr) ? 'Verified (custom RCP/E57 offset)' : 'Verified (shared origin)';
  if (status === 'mismatch') return 'Mismatch detected — check RCP/E57 origin or units';
  if (status === 'offset-unverified' || hasCustomCorrespondence(corr)) return 'Custom RCP/E57 offset applied (unverified)';
  return 'Unverified (assumes attached CAD cloud shares E57 origin & units)';
}

/**
 * Build the complete canonical CAD Placement report from a world transform (E57 -> Model WCS)
 * plus optional correspondence offset, display preferences, cloud bounds and source metadata.
 */
export function buildCadPlacementReport({
  worldE57Elements,
  correspondence = null,
  displayUnit = 'ft',
  precision = 4,
  status = 'committed', // 'committed' | 'preview' | 'initial'
  alignmentMethod = 'initial',
  previewLabel = null,
  updatedAt = null,
  cloudBoundsWorldMeters = null,
  model = null,
  cloud = null,
  appVersion = '1.6.0',
  tiltToleranceDeg = DEFAULT_TILT_TOLERANCE_DEG
}) {
  const unitInfo = getUnitInfo(displayUnit);
  const corr = {
    ...defaultCorrespondence(),
    ...(correspondence || {})
  };
  const customOffset = hasCustomCorrespondence(corr);
  if (!correspondence?.status) {
    corr.status = customOffset ? 'offset-unverified' : 'unverified';
  }

  const worldCadElements = applyCorrespondenceToWorld(worldE57Elements, corr);
  const decomp = decomposeWorldTransform(worldCadElements, { tiltToleranceDeg, cloudBoundsWorldMeters });
  const insDisplay = decomp.insertionByUnit[unitInfo.code];

  const display = {
    unit: unitInfo.code,
    unitLabel: unitInfo.label,
    unitShort: unitInfo.shortLabel,
    precision,
    x: formatNumber(insDisplay[0], precision),
    y: formatNumber(insDisplay[1], precision),
    z: formatNumber(insDisplay[2], precision),
    rotationZDeg: formatNumber(decomp.yawDeg, precision),
    rotationZDeg360: formatNumber(decomp.yawDeg360, precision),
    pitchDeg: formatNumber(decomp.pitchDeg, precision),
    rollDeg: formatNumber(decomp.rollDeg, precision),
    totalTiltDeg: formatNumber(decomp.totalTiltDeg, precision)
  };

  return {
    app: 'ScanFlow',
    schema: CAD_PLACEMENT_SCHEMA,
    appVersion,
    exportedAt: new Date().toISOString(),
    alignmentStatus: {
      state: status, // 'committed' | 'preview' | 'initial'
      isCommitted: status === 'committed',
      isPreview: status === 'preview',
      previewLabel: status === 'preview' ? previewLabel : null,
      method: alignmentMethod,
      updatedAt: updatedAt || null,
      isSample: Boolean(model?.sample || cloud?.sample)
    },
    display,
    values: {
      fullPrecision: true,
      insertion: {
        ft: decomp.insertionByUnit.ft,
        in: decomp.insertionByUnit.in,
        mm: decomp.insertionByUnit.mm,
        m: decomp.insertionByUnit.m,
        usft: decomp.insertionByUnit.usft
      },
      rotationZDeg: decomp.yawDeg,
      rotationZDeg360: decomp.yawDeg360,
      pitchDeg: decomp.pitchDeg,
      rollDeg: decomp.rollDeg,
      totalTiltDeg: decomp.totalTiltDeg
    },
    tilt: {
      hasTilt: decomp.hasTilt,
      isLevel: !decomp.hasTilt,
      canReproduceWithXYZAndYaw: decomp.canReproduceWithXYZAndYaw,
      totalTiltDeg: decomp.totalTiltDeg,
      pitchDeg: decomp.pitchDeg,
      rollDeg: decomp.rollDeg,
      maxTiltErrorMeters: decomp.maxTiltErrorMeters,
      maxTiltErrorInches: decomp.maxTiltErrorInches,
      tiltToleranceDeg,
      warning: decomp.tiltWarning
    },
    transform: {
      matrixColumnMajorMeters: decomp.matrixColumnMajorMeters,
      matrixRowMajorMeters: decomp.matrixRowMajorMeters,
      rotationMatrix3x3: decomp.rotationMatrix3x3,
      quaternionXYZW: decomp.quaternionXYZW,
      translationMeters: decomp.translationMeters,
      e57WorldMatrixColumnMajorMeters: Array.from(worldE57Elements),
      correspondenceMatrixColumnMajorMeters: composeCorrespondenceMatrix(corr),
      isRigid: decomp.isRigid,
      determinant: decomp.det,
      orthogonalityError: decomp.orthoError
    },
    correspondence: {
      status: corr.status,
      label: correspondenceLabel(corr),
      hasCustomOffset: customOffset,
      verified: corr.status === 'verified',
      originOffsetE57Meters: corr.originOffsetE57Meters.slice(),
      originOffsetDisplay: corr.originOffsetE57Meters.map(v => fromMeters(v, unitInfo.code)),
      rotationOffsetDeg: corr.rotationOffsetDeg || 0,
      lastVerification: corr.lastVerification || null,
      note: corr.note || ''
    },
    source: {
      model: model ? {
        name: model.name || null,
        format: model.format || null,
        schema: model.schema || null,
        size: Number.isFinite(model.size) ? model.size : null,
        unit: model.unit || 'm',
        rebasedOriginMeters: Array.isArray(model.origin) ? model.origin.slice() : [0, 0, 0],
        contentHash: model.identity?.contentHash || null,
        sample: Boolean(model.sample)
      } : null,
      cloud: cloud ? {
        name: cloud.name || null,
        format: cloud.format || null,
        size: Number.isFinite(cloud.size) ? cloud.size : null,
        scanUnits: cloud.unit || 'm',
        rebasedOriginScanUnits: Array.isArray(cloud.origin) ? cloud.origin.slice() : [0, 0, 0],
        pointCount: Number.isFinite(cloud.pointCount) ? cloud.pointCount : null,
        totalPoints: Number.isFinite(cloud.totalPoints) ? cloud.totalPoints : null,
        contentHash: cloud.identity?.contentHash || null,
        sample: Boolean(cloud.sample)
      } : null
    },
    conventions: {
      cadSystem: 'Advance Steel / AutoCAD WCS',
      worldUnits: 'meters (exact internal storage; display & export also provided in ft, in, mm)',
      upAxis: '+Z (right-handed: +X East/Right, +Y North/Back, +Z Up)',
      rotationSign: 'CCW positive about +Z when viewed from +Z toward XY',
      eulerOrder: 'Intrinsic Z-Y-X (R = Rz(yaw) * Ry(pitch) * Rx(roll))',
      transformDirection: 'scan_to_model_wcs: p_model_wcs_m = R * p_attached_cloud_m + t_m',
      insertionOrigin: 'Original scan file (0,0,0) origin (adjusted by explicit RCP/E57 correspondence offset if supplied) — NOT the viewer recentering pivot, rebased rendering origin C.origin, or point-cloud centroid.',
      matrixOrder: 'column-major (matrixColumnMajorMeters) and row-major (matrixRowMajorMeters) both included',
      fieldValidationStatus: 'Deterministic math and round-trip checks verified on synthetic datasets; verify on live Advance Steel / ReCap project files with a known physical check point.'
    }
  };
}

export function formatCadPlacementCopyText(report) {
  const d = report.display;
  const lines = [
    `ScanFlow CAD Placement / Advance Steel (${report.alignmentStatus.isPreview ? 'PREVIEW — UNCOMMITTED' : report.alignmentStatus.isCommitted ? 'Committed' : 'Initial'})`,
    `Model: ${report.source.model?.name || '(none)'}${report.source.model?.schema ? ' (' + report.source.model.schema + ')' : ''}`,
    `Scan:  ${report.source.cloud?.name || '(none)'} (file units: ${report.source.cloud?.scanUnits || 'm'})`,
    `Method: ${report.alignmentStatus.method}`,
    `CAD Units: ${d.unitLabel} | Insertion Origin: original scan 0,0,0`,
    `Position X (${d.unitShort}): ${d.x}`,
    `Position Y (${d.unitShort}): ${d.y}`,
    `Position Z (${d.unitShort}): ${d.z}`,
    `Rotation Z (deg, CCW): ${d.rotationZDeg}  [0-360: ${d.rotationZDeg360}]`,
    `Pitch / Roll (deg): ${d.pitchDeg} / ${d.rollDeg} (Total tilt: ${d.totalTiltDeg}°)`,
    `RCP/E57 Correspondence: ${report.correspondence.label}`
  ];
  if (report.correspondence.hasCustomOffset) {
    const o = report.correspondence.originOffsetDisplay;
    lines.push(`RCP Origin in E57 (${d.unitShort}): dX=${formatNumber(o[0], d.precision)}, dY=${formatNumber(o[1], d.precision)}, dZ=${formatNumber(o[2], d.precision)}, dRotZ=${formatNumber(report.correspondence.rotationOffsetDeg, d.precision)}°`);
  }
  if (!report.tilt.canReproduceWithXYZAndYaw) {
    const q = report.transform.quaternionXYZW;
    lines.push(`WARNING: ${report.tilt.warning}`);
    lines.push(`Quaternion (x,y,z,w): ${q.x}, ${q.y}, ${q.z}, ${q.w}`);
    lines.push(`Matrix 4x4 (col-major, m): ${report.transform.matrixColumnMajorMeters.join(', ')}`);
  }
  return lines.join('\n');
}

function csvCell(val) {
  const s = val == null ? '' : String(val);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * Export full-precision CAD placement as RFC-4180 CSV (field/value/units/notes format)
 * so both Excel users and downstream CAD scripts get exact unrounded IEEE-754 values.
 */
export function exportCadPlacementCsv(report) {
  const ins = report.values.insertion;
  const q = report.transform.quaternionXYZW;
  const rows = [
    ['Field', 'Value', 'Units', 'Notes'],
    ['Schema', report.schema, '', `ScanFlow v${report.appVersion}`],
    ['ExportedAt', report.exportedAt, 'ISO-8601', ''],
    ['AlignmentState', report.alignmentStatus.state, '', report.alignmentStatus.previewLabel || report.alignmentStatus.method],
    ['AlignmentMethod', report.alignmentStatus.method, '', report.alignmentStatus.isSample ? 'Built-in sample dataset' : ''],
    ['ModelFile', report.source.model?.name || '', report.source.model?.unit || '', report.source.model?.contentHash || ''],
    ['ScanFile', report.source.cloud?.name || '', report.source.cloud?.scanUnits || '', report.source.cloud?.contentHash || ''],
    ['DisplayUnit', report.display.unit, report.display.unitLabel, `Display precision: ${report.display.precision}`],
    ['PositionX_ft', ins.ft[0], 'ft', 'Absolute insertion X of original scan origin (0,0,0) in model WCS'],
    ['PositionY_ft', ins.ft[1], 'ft', 'Absolute insertion Y of original scan origin (0,0,0) in model WCS'],
    ['PositionZ_ft', ins.ft[2], 'ft', 'Absolute insertion Z of original scan origin (0,0,0) in model WCS'],
    ['PositionX_in', ins.in[0], 'in', 'Full precision'],
    ['PositionY_in', ins.in[1], 'in', 'Full precision'],
    ['PositionZ_in', ins.in[2], 'in', 'Full precision'],
    ['PositionX_mm', ins.mm[0], 'mm', 'Full precision'],
    ['PositionY_mm', ins.mm[1], 'mm', 'Full precision'],
    ['PositionZ_mm', ins.mm[2], 'mm', 'Full precision'],
    ['PositionX_m', ins.m[0], 'm', 'Full precision'],
    ['PositionY_m', ins.m[1], 'm', 'Full precision'],
    ['PositionZ_m', ins.m[2], 'm', 'Full precision'],
    ['RotationZ_deg', report.values.rotationZDeg, 'deg', 'CCW positive about +Z (-180 to +180)'],
    ['RotationZ_0to360_deg', report.values.rotationZDeg360, 'deg', 'CCW positive about +Z (0 to 360)'],
    ['Pitch_deg', report.values.pitchDeg, 'deg', 'Intrinsic Z-Y-X'],
    ['Roll_deg', report.values.rollDeg, 'deg', 'Intrinsic Z-Y-X'],
    ['TotalTilt_deg', report.values.totalTiltDeg, 'deg', 'Angle between rotated scan +Z and CAD +Z'],
    ['CanReproduceWithXYZAndYaw', report.tilt.canReproduceWithXYZAndYaw, 'boolean', report.tilt.warning || 'Level rigid transform'],
    ['MaxTiltFlatteningError_m', report.tilt.maxTiltErrorMeters ?? '', 'm', 'Worst-case bounding-box corner error if flattened to yaw-only'],
    ['CorrespondenceStatus', report.correspondence.status, '', report.correspondence.label],
    ['CorrespondenceOffsetX_m', report.correspondence.originOffsetE57Meters[0], 'm', 'RCP/RCS origin (0,0,0) in E57 frame'],
    ['CorrespondenceOffsetY_m', report.correspondence.originOffsetE57Meters[1], 'm', 'RCP/RCS origin (0,0,0) in E57 frame'],
    ['CorrespondenceOffsetZ_m', report.correspondence.originOffsetE57Meters[2], 'm', 'RCP/RCS origin (0,0,0) in E57 frame'],
    ['CorrespondenceRotationZ_deg', report.correspondence.rotationOffsetDeg, 'deg', 'Optional CCW Z-rotation from RCP/RCS to E57'],
    ['QuaternionX', q.x, '', 'Full 3D rigid orientation (x,y,z,w)'],
    ['QuaternionY', q.y, '', ''],
    ['QuaternionZ', q.z, '', ''],
    ['QuaternionW', q.w, '', ''],
    ['MatrixColumnMajor_m', report.transform.matrixColumnMajorMeters.join(' '), 'm', '4x4 column-major: p_model_m = M * p_cloud_m'],
    ['MatrixRowMajor_m', report.transform.matrixRowMajorMeters.join(' '), 'm', '4x4 row-major: p_model_m = M * p_cloud_m']
  ];
  return rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export function exportCadPlacementJson(report) {
  return JSON.stringify(report, null, 2);
}
