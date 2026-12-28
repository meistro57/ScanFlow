import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAD_PLACEMENT_SCHEMA,
  CAD_UNITS,
  fromMeters,
  toMeters,
  formatNumber,
  localToWorldMatrix,
  worldToLocalMatrix,
  composeCadWorldMatrix,
  decomposeWorldTransform,
  applyMat4Point,
  rigidMat4FromQuaternionTranslation,
  applyCorrespondenceToWorld,
  deriveCorrespondenceFromRawPoint,
  verifyKnownPointInCad,
  buildCadPlacementReport,
  formatCadPlacementCopyText,
  exportCadPlacementCsv,
  exportCadPlacementJson
} from '../cad-placement.mjs';
import { createProjectManifest, parseProjectManifest } from '../project-manifest.mjs';
import { autoAlignFoundation } from '../foundation-auto.mjs';
import {
  buildCommercialFoundation,
  buildModelFromSolids,
  sampleScanFromSolids
} from './synthetic-foundations.mjs';

const FT = 0.3048;
const DEG = Math.PI / 180;

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/**
 * Independent Advance Steel / AutoCAD WCS placement evaluator:
 * Takes a raw cloud point (in cloud units -> meters), applies CCW rotation about +Z,
 * and adds absolute insertion point [X, Y, Z] (in display units -> meters).
 * Deliberately independent of cad-placement.mjs matrix helpers.
 */
function evaluateAdvanceSteelPlacement(rawCloudPtUnits, cloudUnitScale, cadX, cadY, cadZ, cadRotZDeg, cadUnit = 'ft') {
  const sx = rawCloudPtUnits[0] * cloudUnitScale;
  const sy = rawCloudPtUnits[1] * cloudUnitScale;
  const sz = rawCloudPtUnits[2] * cloudUnitScale;
  const rad = cadRotZDeg * DEG;
  const c = Math.cos(rad), s = Math.sin(rad);
  const cadScale = CAD_UNITS[cadUnit].toMeters;
  return [
    c * sx - s * sy + cadX * cadScale,
    s * sx + c * sy + cadY * cadScale,
    sz + cadZ * cadScale
  ];
}

/**
 * Independent ScanFlow renderer pipeline evaluator:
 * Simulates Sink origin subtraction, GPU cloud.matrix = C.T * scale(k), and model world offset M.origin.
 */
function evaluateScanFlowSceneToModelWorld(rawScanPtUnits, scanOriginUnits, scanUnitScale, localT, modelOriginM) {
  const stored = [
    rawScanPtUnits[0] - scanOriginUnits[0],
    rawScanPtUnits[1] - scanOriginUnits[1],
    rawScanPtUnits[2] - scanOriginUnits[2]
  ];
  const localMeters = [stored[0] * scanUnitScale, stored[1] * scanUnitScale, stored[2] * scanUnitScale];
  const modelLocal = applyMat4Point(localT, localMeters);
  return [
    modelLocal[0] + modelOriginM[0],
    modelLocal[1] + modelOriginM[1],
    modelLocal[2] + modelOriginM[2]
  ];
}

const INDEPENDENT_POINTS = [
  [0, 0, 0],
  [12.345, -7.89, 4.12],
  [512.75, -284.5, 29.3],
  [-45.2, 88.6, -3.4],
  [1200.125, 842.625, 42.875]
];

test('deterministic CAD placement round-trip validated against independent 3D points', () => {
  const modelOriginM = [125, -80, 14];
  const scanOriginUnits = [420, -310, 22];
  const scanUnitScale = 1; // meters
  const truePlacement = { x: 142.375, y: -68.8125, z: 11.4375, rotationZDeg: 37.25, unit: 'ft' };

  const worldW = composeCadWorldMatrix(truePlacement);
  const localT = worldToLocalMatrix(worldW, modelOriginM, scanOriginUnits, scanUnitScale);

  // Read back from ScanFlow internal localT
  const worldBack = localToWorldMatrix(localT, modelOriginM, scanOriginUnits, scanUnitScale);
  const report = buildCadPlacementReport({
    worldE57Elements: worldBack,
    displayUnit: 'ft',
    precision: 6,
    status: 'committed',
    alignmentMethod: 'manual'
  });

  assert.equal(report.tilt.canReproduceWithXYZAndYaw, true);
  assert.equal(report.tilt.hasTilt, false);
  assert.ok(Math.abs(report.values.insertion.ft[0] - truePlacement.x) < 1e-12);
  assert.ok(Math.abs(report.values.insertion.ft[1] - truePlacement.y) < 1e-12);
  assert.ok(Math.abs(report.values.insertion.ft[2] - truePlacement.z) < 1e-12);
  assert.ok(Math.abs(report.values.rotationZDeg - truePlacement.rotationZDeg) < 1e-12);

  // Validate against independent points using both ScanFlow's scene pipeline and Advance Steel's formula
  for (const pt of INDEPENDENT_POINTS) {
    const sfWorld = evaluateScanFlowSceneToModelWorld(pt, scanOriginUnits, scanUnitScale, localT, modelOriginM);
    const cadWorld = evaluateAdvanceSteelPlacement(
      pt, scanUnitScale,
      report.values.insertion.ft[0], report.values.insertion.ft[1], report.values.insertion.ft[2],
      report.values.rotationZDeg, 'ft'
    );
    assert.ok(dist3(sfWorld, cadWorld) < 1e-9, `Point mismatch: ${dist3(sfWorld, cadWorld)} m`);
  }
});

test('off-center cloud placement uses original scan (0,0,0) origin and is invariant to C.origin rebasing', () => {
  const modelOriginM = [40, 25, 3];
  const truePlacement = { x: -35.5, y: 120.25, z: 6.75, rotationZDeg: -53.125, unit: 'ft' };
  const worldW = composeCadWorldMatrix(truePlacement);

  // Cloud points sit far off-center around (520, -285, 25), NOT near (0,0,0)
  // Simulate two completely different Sink rebased origins (e.g. different first random point)
  const localT1 = worldToLocalMatrix(worldW, modelOriginM, [520, -285, 25], 1);
  const localT2 = worldToLocalMatrix(worldW, modelOriginM, [538, -271, 31], 1);

  const w1 = localToWorldMatrix(localT1, modelOriginM, [520, -285, 25], 1);
  const w2 = localToWorldMatrix(localT2, modelOriginM, [538, -271, 31], 1);
  const d1 = decomposeWorldTransform(w1);
  const d2 = decomposeWorldTransform(w2);

  // Both must produce identical CAD insertion coordinates matching the original scan (0,0,0)
  for (let i = 0; i < 3; i++) {
    assert.ok(Math.abs(d1.insertionByUnit.ft[i] - d2.insertionByUnit.ft[i]) < 1e-11);
    assert.ok(Math.abs(d1.insertionByUnit.ft[i] - [truePlacement.x, truePlacement.y, truePlacement.z][i]) < 1e-11);
  }
  assert.ok(Math.abs(d1.yawDeg - truePlacement.rotationZDeg) < 1e-11);

  // Confirm that raw scan (0,0,0) actually maps to the reported CAD insertion point!
  const scanZeroInModel = evaluateScanFlowSceneToModelWorld([0, 0, 0], [520, -285, 25], 1, localT1, modelOriginM);
  assert.ok(dist3(scanZeroInModel, d1.translationMeters) < 1e-11);
});

test('positive, negative, zero, +/-90 and near +/-180 degree rotations round-trip cleanly', () => {
  const angles = [0, 0.0001, -0.0001, 37.5, -142.75, 90, -90, 179.999, -179.999, 180, -180];
  const modelOriginM = [12, -18, 4];
  const scanOriginUnits = [75, 40, -5];

  for (const ang of angles) {
    const worldW = composeCadWorldMatrix({ x: 25.4, y: -19.2, z: 3.1, rotationZDeg: ang, unit: 'ft' });
    const localT = worldToLocalMatrix(worldW, modelOriginM, scanOriginUnits, 1);
    const backW = localToWorldMatrix(localT, modelOriginM, scanOriginUnits, 1);
    const rep = buildCadPlacementReport({ worldE57Elements: backW, displayUnit: 'ft', precision: 4 });

    // No "-0.0000" display strings
    assert.notEqual(rep.display.rotationZDeg, '-0.0000');
    assert.ok(rep.values.rotationZDeg > -180 && rep.values.rotationZDeg <= 180);
    assert.ok(rep.values.rotationZDeg360 >= 0 && rep.values.rotationZDeg360 < 360);

    // Independent point verification for both signed and [0,360) representations
    for (const pt of INDEPENDENT_POINTS) {
      const sfWorld = evaluateScanFlowSceneToModelWorld(pt, scanOriginUnits, 1, localT, modelOriginM);
      const cadSigned = evaluateAdvanceSteelPlacement(
        pt, 1, rep.values.insertion.ft[0], rep.values.insertion.ft[1], rep.values.insertion.ft[2], rep.values.rotationZDeg, 'ft'
      );
      const cad360 = evaluateAdvanceSteelPlacement(
        pt, 1, rep.values.insertion.ft[0], rep.values.insertion.ft[1], rep.values.insertion.ft[2], rep.values.rotationZDeg360, 'ft'
      );
      assert.ok(dist3(sfWorld, cadSigned) < 1e-9, `Signed mismatch at ${ang} deg`);
      assert.ok(dist3(sfWorld, cad360) < 1e-9, `0-360 mismatch at ${ang} deg`);
    }
  }
});

test('large survey / State Plane coordinates preserve sub-millimeter float64 precision', () => {
  // ~2.5 million ft East, ~14.2 million ft North (typical State Plane)
  const modelOriginM = [762000, 4328000, 380];
  const scanOriginUnits = [2500120, 14200350, 1245]; // scan file in US survey feet or international feet
  const scanUnitScale = FT;
  const truePlacement = { x: 2500042.6875, y: 14199875.3125, z: 1248.5625, rotationZDeg: 118.425, unit: 'ft' };

  const worldW = composeCadWorldMatrix(truePlacement);
  const localT = worldToLocalMatrix(worldW, modelOriginM, scanOriginUnits, scanUnitScale);
  const backW = localToWorldMatrix(localT, modelOriginM, scanOriginUnits, scanUnitScale);
  const rep = buildCadPlacementReport({ worldE57Elements: backW, displayUnit: 'ft', precision: 6 });

  // Verify translation accuracy well below 0.01 mm (1e-5 m) even at 4,300 km from origin
  assert.ok(Math.abs(rep.values.insertion.m[0] - truePlacement.x * FT) < 1e-5);
  assert.ok(Math.abs(rep.values.insertion.m[1] - truePlacement.y * FT) < 1e-5);
  assert.ok(Math.abs(rep.values.insertion.m[2] - truePlacement.z * FT) < 1e-5);

  // Test independent points near the site (~2.5M ft, 14.2M ft)
  const sitePointsFt = [
    [2500120, 14200350, 1245],
    [2500180.5, 14200412.25, 1260.75],
    [2500095.25, 14200310.75, 1238.125]
  ];
  for (const pt of sitePointsFt) {
    const sfWorld = evaluateScanFlowSceneToModelWorld(pt, scanOriginUnits, scanUnitScale, localT, modelOriginM);
    const cadWorld = evaluateAdvanceSteelPlacement(
      pt, scanUnitScale,
      rep.values.insertion.ft[0], rep.values.insertion.ft[1], rep.values.insertion.ft[2],
      rep.values.rotationZDeg, 'ft'
    );
    assert.ok(dist3(sfWorld, cadWorld) < 1e-5, `State Plane point error: ${dist3(sfWorld, cadWorld)} m`);
  }
});

test('unit conversions (m, ft, usft, in, mm) and display precision never round the stored transform', () => {
  const scanUnitsList = ['m', 'ft', 'usft', 'in', 'mm'];
  const truePlacement = { x: 18.123456789, y: -42.987654321, z: 3.14159265, rotationZDeg: -72.345678, unit: 'ft' };
  const worldW = composeCadWorldMatrix(truePlacement);

  for (const su of scanUnitsList) {
    const k = CAD_UNITS[su].toMeters;
    const scanOriginUnits = [100, -50, 12];
    const modelOriginM = [15, -20, 2];
    const localT = worldToLocalMatrix(worldW, modelOriginM, scanOriginUnits, k);
    const backW = localToWorldMatrix(localT, modelOriginM, scanOriginUnits, k);

    const repFt2 = buildCadPlacementReport({ worldE57Elements: backW, displayUnit: 'ft', precision: 2 });
    const repIn4 = buildCadPlacementReport({ worldE57Elements: backW, displayUnit: 'in', precision: 4 });
    const repMmFull = buildCadPlacementReport({ worldE57Elements: backW, displayUnit: 'mm', precision: 'full' });

    // Formatted strings reflect chosen display precision & unit
    assert.equal(repFt2.display.x, '18.12');
    assert.equal(repIn4.display.x, formatNumber(truePlacement.x * 12, 4));
    assert.ok(Math.abs(Number(repMmFull.display.x) - truePlacement.x * 304.8) < 1e-9);

    // Stored values & matrix remain identical at full float64 precision regardless of display precision!
    assert.deepEqual(repFt2.transform.matrixColumnMajorMeters, repMmFull.transform.matrixColumnMajorMeters);
    assert.ok(Math.abs(repFt2.values.insertion.ft[0] - truePlacement.x) < 1e-12);
    assert.ok(Math.abs(repFt2.values.insertion.in[0] - truePlacement.x * 12) < 1e-11);
    assert.ok(Math.abs(repFt2.values.insertion.mm[0] - truePlacement.x * 304.8) < 1e-10);

    // Independent point check in inches and mm CAD units
    const pt = [105.5, -42.25, 18.75];
    const sfWorld = evaluateScanFlowSceneToModelWorld(pt, scanOriginUnits, k, localT, modelOriginM);
    const cadIn = evaluateAdvanceSteelPlacement(pt, k, ...repIn4.values.insertion.in, repIn4.values.rotationZDeg, 'in');
    const cadMm = evaluateAdvanceSteelPlacement(pt, k, ...repMmFull.values.insertion.mm, repMmFull.values.rotationZDeg, 'mm');
    assert.ok(dist3(sfWorld, cadIn) < 1e-9);
    assert.ok(dist3(sfWorld, cadMm) < 1e-9);
  }
});

test('auto-alignment integration produces accurate Advance Steel CAD placement on independent foundation points', () => {
  const modelOrigin = [120, 85, 5];
  const solids = buildCommercialFoundation({ includeSteel: true }).map(s => ({
    ...s,
    cx: s.cx + modelOrigin[0],
    cy: s.cy + modelOrigin[1],
    cz: s.cz + modelOrigin[2]
  }));
  const model = buildModelFromSolids(solids, modelOrigin);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: 48.7,
    tWorld: [138.4, 72.4, 7.35],
    modelOrigin,
    scanUnitScale: FT,
    noiseSigma: 0.0015,
    seed: 1101
  });
  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  const top = res.candidates[0];
  assert.ok(top);

  const worldW = localToWorldMatrix(top.TLocal, model.origin, scan.origin, scan.unitScale);
  const report = buildCadPlacementReport({
    worldE57Elements: worldW,
    displayUnit: 'ft',
    precision: 4,
    status: 'committed',
    alignmentMethod: 'auto-foundation'
  });

  assert.equal(report.tilt.canReproduceWithXYZAndYaw, true);
  // Check independent synthetic raw scan points transformed through the reported CAD placement vs ground truth
  const truthWorld = composeCadWorldMatrix({
    x: scan.truth.tWorld[0], y: scan.truth.tWorld[1], z: scan.truth.tWorld[2],
    rotationZDeg: 48.7, unit: 'm'
  });
  const testPtsScanFt = [
    [scan.origin[0] + 10, scan.origin[1] + 5, scan.origin[2] + 2],
    [scan.origin[0] - 15, scan.origin[1] + 22, scan.origin[2] + 4],
    [scan.origin[0] + 30, scan.origin[1] - 12, scan.origin[2] + 1]
  ];
  for (const ptFt of testPtsScanFt) {
    const cadWorld = evaluateAdvanceSteelPlacement(
      ptFt, FT,
      report.values.insertion.ft[0], report.values.insertion.ft[1], report.values.insertion.ft[2],
      report.values.rotationZDeg, 'ft'
    );
    const truthPt = applyMat4Point(truthWorld, [ptFt[0] * FT, ptFt[1] * FT, ptFt[2] * FT]);
    const errMm = dist3(cadWorld, truthPt) * 1000;
    assert.ok(errMm < 5.0, `Auto-aligned CAD placement point error too high: ${errMm.toFixed(2)} mm`);
  }
});

test('synthetic RCP/RCS vs E57 origin offset (with nonzero rotation) derives, verifies and reconstructs exact points', () => {
  const trueE57Placement = { x: 120.5, y: -45.25, z: 8.75, rotationZDeg: 63.4, unit: 'ft' };
  const worldE57 = composeCadWorldMatrix(trueE57Placement);

  // Synthetic ReCap export shifted the RCP origin by o_rcp_in_e57 (meters) relative to the E57 file:
  // p_e57_m = p_rcp_m + o_rcp_in_e57
  const trueOriginOffsetE57M = [15.5, -22.25, 3.75];
  const physicalPtE57M = [42.8, 19.3, 5.1];
  const physicalPtRcpM = [
    physicalPtE57M[0] - trueOriginOffsetE57M[0],
    physicalPtE57M[1] - trueOriginOffsetE57M[1],
    physicalPtE57M[2] - trueOriginOffsetE57M[2]
  ];

  // 1) Before correspondence: report must honestly label status as unverified
  const unverifiedRep = buildCadPlacementReport({ worldE57Elements: worldE57, displayUnit: 'ft' });
  assert.equal(unverifiedRep.correspondence.status, 'unverified');
  assert.equal(unverifiedRep.correspondence.verified, false);
  assert.match(unverifiedRep.correspondence.label, /unverified/i);

  // 2) Simulate Mark entering the unadjusted E57 placement into Advance Steel for the RCP file:
  const observedWrongCadM = evaluateAdvanceSteelPlacement(
    physicalPtRcpM, 1,
    unverifiedRep.values.insertion.ft[0], unverifiedRep.values.insertion.ft[1], unverifiedRep.values.insertion.ft[2],
    unverifiedRep.values.rotationZDeg, 'ft'
  );

  // Mode B verification MUST detect the mismatch and solve the exact E57-frame offset!
  const verifyMismatch = verifyKnownPointInCad({
    worldE57Elements: worldE57,
    e57PointMeters: physicalPtE57M,
    observedCadPointMeters: observedWrongCadM
  });
  assert.equal(verifyMismatch.ok, true);
  assert.equal(verifyMismatch.passed, false);
  assert.equal(verifyMismatch.status, 'mismatch');
  assert.ok(verifyMismatch.errorMeters > 20);
  assert.ok(dist3(verifyMismatch.suggestedOriginOffsetE57Meters, trueOriginOffsetE57M) < 1e-11);

  // 3) Mode A derivation from raw RCP coordinate also recovers exact originOffsetE57Meters
  const derived = deriveCorrespondenceFromRawPoint({
    e57PointMeters: physicalPtE57M,
    rcpPointMeters: physicalPtRcpM
  });
  assert.equal(derived.ok, true);
  assert.ok(dist3(derived.originOffsetE57Meters, trueOriginOffsetE57M) < 1e-12);

  // 4) Apply the derived correspondence offset and check independent RCP points in Advance Steel!
  const corr = { status: 'offset-unverified', originOffsetE57Meters: derived.originOffsetE57Meters, rotationOffsetDeg: 0 };
  const adjustedRep = buildCadPlacementReport({ worldE57Elements: worldE57, correspondence: corr, displayUnit: 'ft' });
  assert.equal(adjustedRep.correspondence.hasCustomOffset, true);

  for (const ptE57 of INDEPENDENT_POINTS) {
    const ptRcp = [ptE57[0] - trueOriginOffsetE57M[0], ptE57[1] - trueOriginOffsetE57M[1], ptE57[2] - trueOriginOffsetE57M[2]];
    const expectedModelWcs = applyMat4Point(worldE57, ptE57);
    const actualCadWcs = evaluateAdvanceSteelPlacement(
      ptRcp, 1,
      adjustedRep.values.insertion.ft[0], adjustedRep.values.insertion.ft[1], adjustedRep.values.insertion.ft[2],
      adjustedRep.values.rotationZDeg, 'ft'
    );
    assert.ok(dist3(expectedModelWcs, actualCadWcs) < 1e-9, `Adjusted RCP point error: ${dist3(expectedModelWcs, actualCadWcs)} m`);
  }

  // 5) Re-verifying with Mode B now passes!
  const observedGoodCadM = evaluateAdvanceSteelPlacement(
    physicalPtRcpM, 1,
    adjustedRep.values.insertion.ft[0], adjustedRep.values.insertion.ft[1], adjustedRep.values.insertion.ft[2],
    adjustedRep.values.rotationZDeg, 'ft'
  );
  const verifyPass = verifyKnownPointInCad({
    worldE57Elements: worldE57,
    correspondence: corr,
    e57PointMeters: physicalPtE57M,
    observedCadPointMeters: observedGoodCadM
  });
  assert.equal(verifyPass.passed, true);
  assert.equal(verifyPass.status, 'verified');
  assert.ok(verifyPass.errorMeters < 1e-11);
});

test('two-point verification detects RCP/E57 unit mismatch and relative yaw rotation', () => {
  const worldE57 = composeCadWorldMatrix({ x: 10, y: 20, z: 3, rotationZDeg: 25, unit: 'm' });
  const p1E57 = [5, 2, 1];
  const p2E57 = [25, 12, 4];

  // Case 1: RCP has relative +15 deg yaw and origin shift
  const relYaw = 15;
  const off = [4, -6, 1.5];
  const cr = Math.cos(-relYaw * DEG), sr = Math.sin(-relYaw * DEG);
  const toRcp = p => {
    const dx = p[0] - off[0], dy = p[1] - off[1], dz = p[2] - off[2];
    return [cr * dx - sr * dy, sr * dx + cr * dy, dz];
  };
  const p1Rcp = toRcp(p1E57), p2Rcp = toRcp(p2E57);
  const derivedYaw = deriveCorrespondenceFromRawPoint({
    e57PointMeters: p1E57, rcpPointMeters: p1Rcp,
    e57Point2Meters: p2E57, rcpPoint2Meters: p2Rcp
  });
  assert.equal(derivedYaw.ok, true);
  assert.ok(Math.abs(derivedYaw.rotationOffsetDeg - relYaw) < 1e-9);
  assert.ok(derivedYaw.residualPoint2Meters < 1e-11);
  assert.ok(derivedYaw.warnings.some(w => /rotation/i.test(w)));

  // Composite CAD matrix must map arbitrary RCP points to exact model WCS!
  const wCad = applyCorrespondenceToWorld(worldE57, {
    originOffsetE57Meters: derivedYaw.originOffsetE57Meters,
    rotationOffsetDeg: derivedYaw.rotationOffsetDeg
  });
  const dCad = decomposeWorldTransform(wCad);
  for (const pE57 of [p1E57, p2E57, [-8, 17, 2.5]]) {
    const expected = applyMat4Point(worldE57, pE57);
    const actual = evaluateAdvanceSteelPlacement(toRcp(pE57), 1, ...dCad.insertionByUnit.m, dCad.yawDeg, 'm');
    assert.ok(dist3(expected, actual) < 1e-9);
  }

  // Case 2: Unit mismatch (RCP coordinates scaled by ft/m = 3.28084)
  const p1Scaled = p1E57.map(v => v / FT);
  const p2Scaled = p2E57.map(v => v / FT);
  const derivedScale = deriveCorrespondenceFromRawPoint({
    e57PointMeters: p1E57, rcpPointMeters: p1Scaled,
    e57Point2Meters: p2E57, rcpPoint2Meters: p2Scaled
  });
  assert.ok(Math.abs(derivedScale.scaleRatio - FT) < 1e-6);
  assert.ok(derivedScale.warnings.some(w => /units/i.test(w)));
});

test('tilted transforms are flagged honestly, never silently flattened, and reproduce exactly via 3D matrix/quaternion', () => {
  const tiltedW = composeCadWorldMatrix({
    x: 45.2, y: -30.8, z: 6.4,
    rotationZDeg: 32.5,
    pitchDeg: 2.4,
    rollDeg: -1.7,
    unit: 'ft'
  });
  const boundsM = { min: [-20, -15, 0], max: [20, 15, 10] };
  const rep = buildCadPlacementReport({
    worldE57Elements: tiltedW,
    displayUnit: 'ft',
    precision: 4,
    cloudBoundsWorldMeters: boundsM,
    status: 'committed',
    alignmentMethod: 'guided-foundation'
  });

  assert.equal(rep.tilt.hasTilt, true);
  assert.equal(rep.tilt.canReproduceWithXYZAndYaw, false);
  assert.ok(Math.abs(rep.values.rotationZDeg - 32.5) < 1e-9);
  assert.ok(Math.abs(rep.values.pitchDeg - 2.4) < 1e-9);
  assert.ok(Math.abs(rep.values.rollDeg - (-1.7)) < 1e-9);
  assert.ok(rep.values.totalTiltDeg > 2.9);
  assert.ok(rep.tilt.maxTiltErrorMeters > 0.5, 'Expected significant flattening error across 40 m cloud');
  assert.match(rep.tilt.warning, /CANNOT reproduce/i);

  // Prove yaw-only flattening fails dramatically on independent points, while full matrix & quaternion are exact
  const qMat = rigidMat4FromQuaternionTranslation(rep.transform.quaternionXYZW, rep.transform.translationMeters);
  let maxFlatErr = 0;
  for (const pt of [[20, 15, 5], [-20, 15, 10], [15, -15, 0]]) {
    const truth = applyMat4Point(tiltedW, pt);
    const fromMatrix = applyMat4Point(rep.transform.matrixColumnMajorMeters, pt);
    const fromQuat = applyMat4Point(qMat, pt);
    const fromFlattened = evaluateAdvanceSteelPlacement(
      pt, 1,
      rep.values.insertion.ft[0], rep.values.insertion.ft[1], rep.values.insertion.ft[2],
      rep.values.rotationZDeg, 'ft'
    );
    assert.ok(dist3(truth, fromMatrix) < 1e-12);
    assert.ok(dist3(truth, fromQuat) < 1e-12);
    maxFlatErr = Math.max(maxFlatErr, dist3(truth, fromFlattened));
  }
  assert.ok(maxFlatErr > 0.5, `Expected yaw-only flattening error > 0.5 m, got ${maxFlatErr}`);
});

test('save/load portable project manifest and undo stack preserve CAD placement and correspondence', () => {
  const modelOriginM = [50, 75, 4];
  const scanOriginUnits = [10, 20, 1];
  const w1 = composeCadWorldMatrix({ x: 12.5, y: -8.25, z: 1.5, rotationZDeg: 22.5, unit: 'ft' });
  const w2 = composeCadWorldMatrix({ x: 64.75, y: 19.125, z: -2.25, rotationZDeg: -115.75, unit: 'ft' });
  const corr = { status: 'verified', originOffsetE57Meters: [1.25, -2.5, 0.5], rotationOffsetDeg: 0, note: 'Column C1 verified' };

  // Simulate move + undo history stack
  const t1 = worldToLocalMatrix(w1, modelOriginM, scanOriginUnits, 1);
  const t2 = worldToLocalMatrix(w2, modelOriginM, scanOriginUnits, 1);
  const undoStack = [{ T: t1.slice(), method: 'manual' }];
  let currentT = t2.slice();

  // Save project manifest from current state (t2)
  const { manifest } = createProjectManifest({
    appVersion: '1.6.0',
    title: 'Bay 4 CAD Placement',
    model: { name: 'bay4.ifc', size: 1000, unit: 'm', origin: modelOriginM },
    cloud: { name: 'bay4.e57', size: 2000, unit: 'm', origin: scanOriginUnits },
    alignment: { matrix: localToWorldMatrix(currentT, modelOriginM, scanOriginUnits, 1), scanUnits: 'm', method: 'auto-foundation' },
    cadPlacement: { displayUnit: 'in', precision: 6, correspondence: corr }
  });

  const parsed = parseProjectManifest(JSON.stringify(manifest));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.manifest.cadPlacement.displayUnit, 'in');
  assert.equal(parsed.manifest.cadPlacement.precision, 6);
  assert.deepEqual(parsed.manifest.cadPlacement.correspondence.originOffsetE57Meters, corr.originOffsetE57Meters);

  // Restore reloaded alignment into localT and verify identical CAD placement
  const restoredLocal = worldToLocalMatrix(parsed.manifest.alignment.matrix, modelOriginM, scanOriginUnits, 1);
  const repBefore = buildCadPlacementReport({ worldE57Elements: localToWorldMatrix(currentT, modelOriginM, scanOriginUnits, 1), correspondence: corr, displayUnit: 'in', precision: 6 });
  const repAfter = buildCadPlacementReport({ worldE57Elements: localToWorldMatrix(restoredLocal, modelOriginM, scanOriginUnits, 1), correspondence: parsed.manifest.cadPlacement.correspondence, displayUnit: 'in', precision: 6 });
  assert.deepEqual(repAfter.values.insertion.in, repBefore.values.insertion.in);
  assert.equal(repAfter.values.rotationZDeg, repBefore.values.rotationZDeg);

  // Undo restores exact t1 placement
  currentT = undoStack.pop().T;
  const repUndo = buildCadPlacementReport({ worldE57Elements: localToWorldMatrix(currentT, modelOriginM, scanOriginUnits, 1), displayUnit: 'ft' });
  assert.ok(Math.abs(repUndo.values.insertion.ft[0] - 12.5) < 1e-12);
  assert.ok(Math.abs(repUndo.values.rotationZDeg - 22.5) < 1e-12);
});

test('CSV, full-precision JSON and Copy-all exports preserve exact unrounded values and preview vs committed status', () => {
  const worldW = composeCadWorldMatrix({ x: 88.1234567, y: -14.9876543, z: 5.5555555, rotationZDeg: -134.876543, unit: 'ft' });
  const rep = buildCadPlacementReport({
    worldE57Elements: worldW,
    displayUnit: 'ft',
    precision: 4,
    status: 'committed',
    alignmentMethod: 'faces',
    model: { name: 'plant.ifc', format: 'ifc', schema: 'IFC2X3', unit: 'm', origin: [10, 20, 0] },
    cloud: { name: 'plant.e57', format: 'e57', unit: 'm', origin: [50, 60, 2], pointCount: 5000000, totalPoints: 18000000 }
  });

  // Preview report distinction
  const prevRep = buildCadPlacementReport({
    worldE57Elements: worldW,
    displayUnit: 'ft',
    precision: 4,
    status: 'preview',
    previewLabel: 'Auto-align candidate #1'
  });
  assert.equal(rep.alignmentStatus.isCommitted, true);
  assert.equal(rep.alignmentStatus.isPreview, false);
  assert.equal(prevRep.alignmentStatus.isCommitted, false);
  assert.equal(prevRep.alignmentStatus.isPreview, true);
  assert.match(formatCadPlacementCopyText(prevRep), /PREVIEW — UNCOMMITTED/);
  assert.match(formatCadPlacementCopyText(rep), /Committed/);

  // JSON round-trip (full precision)
  const parsedJson = JSON.parse(exportCadPlacementJson(rep));
  assert.equal(parsedJson.schema, CAD_PLACEMENT_SCHEMA);
  assert.equal(parsedJson.values.fullPrecision, true);
  assert.ok(Math.abs(parsedJson.values.insertion.ft[0] - 88.1234567) < 1e-12);
  assert.ok(Math.abs(parsedJson.values.rotationZDeg - (-134.876543)) < 1e-12);
  assert.equal(parsedJson.source.model.name, 'plant.ifc');
  assert.equal(parsedJson.source.cloud.name, 'plant.e57');
  assert.equal(parsedJson.conventions.upAxis.includes('+Z'), true);

  // CSV parsing & full-precision value check
  const csv = exportCadPlacementCsv(rep);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], 'Field,Value,Units,Notes');
  const map = new Map(lines.slice(1).map(l => {
    const idx = l.indexOf(',');
    const idx2 = l.indexOf(',', idx + 1);
    return [l.slice(0, idx), l.slice(idx + 1, idx2)];
  }));
  assert.equal(map.get('Schema'), CAD_PLACEMENT_SCHEMA);
  assert.equal(map.get('AlignmentState'), 'committed');
  assert.ok(Math.abs(Number(map.get('PositionX_ft')) - 88.1234567) < 1e-12);
  assert.ok(Math.abs(Number(map.get('PositionY_ft')) - (-14.9876543)) < 1e-12);
  assert.ok(Math.abs(Number(map.get('RotationZ_deg')) - (-134.876543)) < 1e-12);
  assert.equal(map.get('CanReproduceWithXYZAndYaw'), 'true');

  // Reconstruct independent point directly from exported CSV numbers!
  const pt = [11.2, -33.4, 7.6];
  const fromTruth = applyMat4Point(worldW, pt);
  const fromCsv = evaluateAdvanceSteelPlacement(
    pt, 1,
    Number(map.get('PositionX_ft')), Number(map.get('PositionY_ft')), Number(map.get('PositionZ_ft')),
    Number(map.get('RotationZ_deg')), 'ft'
  );
  assert.ok(dist3(fromTruth, fromCsv) < 1e-11);
});
