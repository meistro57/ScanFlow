import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyConcreteElements,
  extractModelPlanes,
  voxelizeCloud,
  extractScanPlanes,
  extractFoundationFeatures,
  autoAlignFoundation
} from '../foundation-auto.mjs';
import {
  FT, IN,
  buildCommercialFoundation,
  buildSymmetricFoundation,
  buildSteppedFoundation,
  buildAngledFoundation,
  buildModelFromSolids,
  sampleScanFromSolids
} from './synthetic-foundations.mjs';

function det3(R) {
  return R[0][0] * (R[1][1] * R[2][2] - R[1][2] * R[2][1])
    - R[0][1] * (R[1][0] * R[2][2] - R[1][2] * R[2][0])
    + R[0][2] * (R[1][0] * R[2][1] - R[1][1] * R[2][0]);
}

function orthogonalityErr(R) {
  let maxErr = 0;
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const v = R[0][i] * R[0][j] + R[1][i] * R[1][j] + R[2][i] * R[2][j];
      maxErr = Math.max(maxErr, Math.abs(v - (i === j ? 1 : 0)));
    }
  }
  return maxErr;
}

function poseErrors(cand, truth) {
  const tr =
    cand.R[0][0] * truth.R[0][0] + cand.R[1][0] * truth.R[1][0] + cand.R[2][0] * truth.R[2][0] +
    cand.R[0][1] * truth.R[0][1] + cand.R[1][1] * truth.R[1][1] + cand.R[2][1] * truth.R[2][1] +
    cand.R[0][2] * truth.R[0][2] + cand.R[1][2] * truth.R[1][2] + cand.R[2][2] * truth.R[2][2];
  const rotErrDeg = Math.acos(Math.max(-1, Math.min(1, (tr - 1) * 0.5))) * 180 / Math.PI;
  const transLocalErrM = Math.hypot(
    cand.tLocal[0] - truth.tLocal[0],
    cand.tLocal[1] - truth.tLocal[1],
    cand.tLocal[2] - truth.tLocal[2]
  );
  const transWorldErrM = Math.hypot(
    cand.tWorld[0] - truth.tWorld[0],
    cand.tWorld[1] - truth.tWorld[1],
    cand.tWorld[2] - truth.tWorld[2]
  );
  return { rotErrDeg, transLocalErrM, transWorldErrM };
}

test('concrete isolation excludes structural steel while keeping concrete walls, footings and pilasters', () => {
  const solids = buildCommercialFoundation({ includeSteel: true });
  const model = buildModelFromSolids(solids);
  const iso = classifyConcreteElements(model.classes, model.elems);

  // Steel beams, plates, and W10x33 steel columns must be excluded; concrete pilasters (IFCCOLUMN) kept!
  const keptTypes = new Set([...iso.concreteElementIds].map(id => `${model.elems[id].type}:${model.elems[id].kind}`));
  assert.ok(keptTypes.has('IFCWALL:CIP Concrete Wall'));
  assert.ok(keptTypes.has('IFCFOOTING:Concrete Pier'));
  assert.ok(keptTypes.has('IFCCOLUMN:Concrete Pilaster'));
  assert.ok(!keptTypes.has('IFCCOLUMN:W10x33'));
  assert.ok(!keptTypes.has('IFCBEAM:W16x26'));
  assert.ok(!keptTypes.has('IFCPLATE:PL1x16'));
});

test('structural feature extraction identifies walls, bearing levels, corners, wall thickness and piers', () => {
  const solids = buildCommercialFoundation({ includeSteel: true });
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, { yawDeg: 42, tWorld: [10, -5, 2], seed: 101 });

  const mOut = extractModelPlanes(model.classes, model.elems);
  const mFeat = extractFoundationFeatures(mOut.patches);
  const vox = voxelizeCloud(scan.pos, scan.unitScale);
  const sOut = extractScanPlanes(vox);
  const sFeat = extractFoundationFeatures(sOut.patches);

  assert.ok(mFeat.vertical.length >= 12, `expected >=12 model vertical patches, got ${mFeat.vertical.length}`);
  assert.ok(mFeat.elevations.length >= 3, `expected >=3 model elevation levels, got ${mFeat.elevations.length}`);
  assert.ok(mFeat.wallThicknesses.length >= 4, `expected >=4 wall thicknesses, got ${mFeat.wallThicknesses.length}`);
  assert.ok(mFeat.corners.length >= 8, `expected >=8 model corners, got ${mFeat.corners.length}`);
  assert.ok(mFeat.corners.some(c => c.kind === 'outside'), 'should classify outside corners');
  assert.ok(mFeat.corners.some(c => c.kind === 'inside'), 'should classify inside corners');
  assert.ok(mFeat.piers.length >= 2, `expected >=2 piers/pilasters, got ${mFeat.piers.length}`);

  assert.ok(sFeat.vertical.length >= 10, `expected >=10 scan vertical patches, got ${sFeat.vertical.length}`);
  assert.ok(sFeat.elevations.length >= 3, `expected >=3 scan elevation levels, got ${sFeat.elevations.length}`);
  assert.ok(sFeat.wallThicknesses.length >= 3, `expected >=3 observed scan wall thicknesses, got ${sFeat.wallThicknesses.length}`);
  assert.ok(sFeat.corners.length >= 6, `expected >=6 scan corners, got ${sFeat.corners.length}`);
});

test('arbitrary rotation and translation on asymmetric commercial foundation recovers exact rigid pose', () => {
  const solids = buildCommercialFoundation({ includeSteel: true });
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: 137.4,
    tWorld: [-42.8, 19.35, -3.62],
    noiseSigma: 0.0025,
    seed: 1001
  });
  const posCopy = scan.pos.slice();

  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.ambiguous, false);
  assert.equal(res.confidence, 'high');

  const top = res.candidates[0];
  const err = poseErrors(top, scan.truth);
  assert.ok(err.rotErrDeg < 0.15, `rotation error ${err.rotErrDeg.toFixed(4)} deg too high`);
  assert.ok(err.transLocalErrM < 0.008, `translation error ${(err.transLocalErrM * 1000).toFixed(2)} mm too high`);
  assert.ok(Math.abs(det3(top.R) - 1) < 1e-9, 'transform must be pure rotation det=+1');
  assert.ok(orthogonalityErr(top.R) < 1e-9, 'transform must never stretch or skew');
  assert.deepEqual(scan.pos, posCopy, 'original scan point cloud must never be mutated');
});

test('intentional construction defects (shifted wall, out-of-square wall, misplaced pier) remain measurable after registration', () => {
  const solids = buildCommercialFoundation({ includeSteel: true });
  const model = buildModelFromSolids(solids);

  // Introduce 3 realistic field construction defects:
  // 1. East Stem Wall shifted outward +1.5" (+0.0381 m) in X
  // 2. North-East Stem Wall built 2.5 deg out of square
  // 3. Pier C1 misplaced by (+0.06 m, -0.045 m) (~3" diagonal)
  const scan = sampleScanFromSolids(solids, {
    yawDeg: -68.2,
    tWorld: [14.5, -22.1, 1.85],
    noiseSigma: 0.0025,
    defects: {
      wall_east: { dx: 1.5 * IN },
      wall_north_e: { dyawDeg: 2.5 },
      pier_1: { dx: 0.06, dy: -0.045 }
    },
    seed: 2002
  });

  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  const top = res.candidates[0];
  const err = poseErrors(top, scan.truth);

  // Registration must lock onto the accurate walls (NOT average into the defects!)
  assert.ok(err.rotErrDeg < 0.25, `defects dragged rotation by ${err.rotErrDeg.toFixed(3)} deg`);
  assert.ok(err.transLocalErrM < 0.012, `defects dragged translation by ${(err.transLocalErrM * 1000).toFixed(1)} mm`);

  // Verify the East Stem Wall 1.5" shift is still visibly measurable in the deviation report!
  const eastFaces = top.surfaces.filter(s => /East Stem Wall/i.test(s.modelLabel) && s.kind === 'vertical');
  assert.ok(eastFaces.length > 0, 'East Stem Wall should be matched for inspection');
  const maxEastShiftIn = Math.max(...eastFaces.map(s => Math.abs(s.signedOffsetIn)));
  assert.ok(maxEastShiftIn >= 1.15 && maxEastShiftIn <= 1.85, `East Stem Wall 1.5" defect should remain ~1.5" (measured ${maxEastShiftIn.toFixed(2)}")`);
  assert.ok(eastFaces.some(s => s.status === 'discrepant'), 'East Stem Wall must be flagged discrepant');

  // Verify the North-East wall 2.5 deg skew is still visible on its main wall faces!
  const neFaces = top.surfaces.filter(s => /North-East Stem Wall/i.test(s.modelLabel) && s.kind === 'vertical' && s.modelRole === 'wall');
  assert.ok(neFaces.length > 0, 'North-East Stem Wall main faces should be matched');
  const maxNeAng = Math.max(...neFaces.map(s => s.angleDeg));
  assert.ok(maxNeAng >= 2.1 && maxNeAng <= 2.9, `North-East wall 2.5 deg skew should remain visible (measured ${maxNeAng.toFixed(2)} deg)`);

  // Verify Pier C1 displacement is preserved (~2.4" in X or ~1.8" in Y)
  const pierFaces = top.surfaces.filter(s => /Pier C1/i.test(s.modelLabel) && s.kind === 'vertical');
  assert.ok(pierFaces.length > 0, 'Pier C1 should be matched');
  const maxPierShiftM = Math.max(...pierFaces.map(s => s.absOffsetM));
  assert.ok(maxPierShiftM >= 0.035, `Pier C1 displacement should remain measurable (measured ${(maxPierShiftM * 1000).toFixed(1)} mm)`);
});

test('partial / occluded point cloud (missing ~45% of foundation) still aligns accurately', () => {
  const solids = buildCommercialFoundation({ includeSteel: true });
  const model = buildModelFromSolids(solids);
  // Drop East wall, North-East wall, Pier 1, South Footing, and occlude everything with X > 11.5m
  const scan = sampleScanFromSolids(solids, {
    yawDeg: 215.7,
    tWorld: [5.2, 8.8, -1.1],
    dropSolidIds: ['wall_east', 'wall_north_e', 'pier_1', 'pier_1_pad', 'footing_south'],
    keepPoint: (x) => x <= 11.5,
    noiseSigma: 0.003,
    seed: 3003
  });

  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  const top = res.candidates[0];
  const err = poseErrors(top, scan.truth);
  assert.ok(err.rotErrDeg < 0.25, `partial scan rotation error ${err.rotErrDeg.toFixed(3)} deg`);
  assert.ok(err.transLocalErrM < 0.012, `partial scan translation error ${(err.transLocalErrM * 1000).toFixed(1)} mm`);
  assert.ok(top.modelCoverage < 0.75, 'partial scan should honestly report partial model coverage');
});

test('inconsistent point density (10x denser near one corner) and heavy noise + 25% clutter outliers', () => {
  const solids = buildCommercialFoundation({ includeSteel: false });
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: -124.0,
    tWorld: [-8.0, -14.0, 2.5],
    pointsPerSqm: 500,
    // Simulate a scanner sitting near (2, 2): 100% density nearby, dropping to 10% across the site
    densityField: (x, y) => Math.max(0.10, Math.min(1.0, 3.0 / Math.max(1.5, Math.hypot(x - 2, y - 2)))),
    noiseSigma: 0.006, // 6 mm rough concrete noise
    outlierRatio: 0.25, // 25% random equipment/formwork/dirt clutter
    seed: 4004
  });

  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  const top = res.candidates[0];
  const err = poseErrors(top, scan.truth);
  assert.ok(err.rotErrDeg < 0.35, `noisy/cluttered rotation error ${err.rotErrDeg.toFixed(3)} deg`);
  assert.ok(err.transLocalErrM < 0.015, `noisy/cluttered translation error ${(err.transLocalErrM * 1000).toFixed(1)} mm`);
});

test('purely symmetrical rectangular foundation is honestly flagged as ambiguous with 180-deg alternative', () => {
  const solids = buildSymmetricFoundation(false);
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: 33.0,
    tWorld: [4, -6, 0.5],
    noiseSigma: 0.002,
    seed: 5005
  });

  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.ambiguous, true, 'exact 180-deg symmetric rectangle must be flagged ambiguous');
  assert.equal(res.confidence, 'low', 'ambiguous symmetric match must not claim high confidence');
  assert.ok(res.candidates.length >= 2, 'must present alternative symmetric candidate');
  assert.ok(res.candidates[0].warnings.some(w => /ambiguous|symmetric/i.test(w)), 'must emit explicit ambiguity warning');

  // Verify the true pose is among the top 2 candidates (0 deg or 180 deg)
  const errs = res.candidates.slice(0, 2).map(c => poseErrors(c, scan.truth));
  assert.ok(errs.some(e => e.rotErrDeg < 0.3 && e.transLocalErrM < 0.015), 'true pose must be in top 2 symmetric candidates');
});

test('stepped multi-level foundation (3 elevation tiers) locks all elevations accurately', () => {
  const solids = buildSteppedFoundation();
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: 91.5,
    tWorld: [22.0, -11.4, -4.3],
    noiseSigma: 0.003,
    seed: 6006
  });

  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.ambiguous, false);
  const top = res.candidates[0];
  const err = poseErrors(top, scan.truth);
  assert.ok(err.rotErrDeg < 0.2, `stepped foundation rotation error ${err.rotErrDeg.toFixed(3)} deg`);
  assert.ok(err.transLocalErrM < 0.01, `stepped foundation translation error ${(err.transLocalErrM * 1000).toFixed(1)} mm`);
  assert.ok(res.scanFeatures.steps.length >= 2, 'must recognize multiple elevation steps');
});

test('non-orthogonal 45-degree chamfered foundation aligns cleanly', () => {
  const solids = buildAngledFoundation();
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: -152.3,
    tWorld: [-17.2, 31.6, 0.9],
    noiseSigma: 0.0025,
    seed: 7007
  });

  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  const top = res.candidates[0];
  const err = poseErrors(top, scan.truth);
  assert.ok(err.rotErrDeg < 0.2, `angled foundation rotation error ${err.rotErrDeg.toFixed(3)} deg`);
  assert.ok(err.transLocalErrM < 0.01, `angled foundation translation error ${(err.transLocalErrM * 1000).toFixed(1)} mm`);
});

test('unit conversion (scan in feet, model in meters) and huge State Plane coordinate offsets preserve precision', () => {
  const modelOrigin = [512450, 4821930, 245]; // > 4,800 km State Plane / UTM meters!
  const solids = buildCommercialFoundation({ includeSteel: true }).map(s => ({
    ...s,
    cx: s.cx + modelOrigin[0],
    cy: s.cy + modelOrigin[1],
    cz: s.cz + modelOrigin[2]
  }));
  const model = buildModelFromSolids(solids, modelOrigin);

  const scan = sampleScanFromSolids(solids, {
    yawDeg: 54.6,
    tWorld: [512412.75, 4821985.30, 241.80],
    modelOrigin,
    scanUnitScale: FT, // Scan coordinates in decimal feet!
    noiseSigma: 0.0025,
    seed: 8008
  });

  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  const top = res.candidates[0];
  const err = poseErrors(top, scan.truth);
  assert.ok(err.rotErrDeg < 0.15, `large-offset/feet rotation error ${err.rotErrDeg.toFixed(4)} deg`);
  assert.ok(err.transLocalErrM < 0.008, `large-offset/feet local translation error ${(err.transLocalErrM * 1000).toFixed(2)} mm`);
  assert.ok(err.transWorldErrM < 0.012, `large-offset/feet world translation error ${(err.transWorldErrM * 1000).toFixed(2)} mm`);
});

test('reliable tilt recovery when scan is pitched/rolled and allowTilt is enabled', () => {
  const solids = buildCommercialFoundation({ includeSteel: false });
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: 28.0,
    pitchDeg: 1.8,
    rollDeg: -1.2,
    tWorld: [3.0, -4.0, 0.8],
    noiseSigma: 0.002,
    seed: 9009
  });

  const res = autoAlignFoundation({ model, scan }, { allowTilt: true });
  assert.equal(res.ok, true, res.error);
  const top = res.candidates[0];
  assert.equal(top.usedTilt, true, 'should engage pitch/roll solver when coherent tilt exceeds uncertainty');
  const err = poseErrors(top, scan.truth);
  assert.ok(err.rotErrDeg < 0.35, `tilted rotation error ${err.rotErrDeg.toFixed(3)} deg`);
  assert.ok(err.transLocalErrM < 0.015, `tilted translation error ${(err.transLocalErrM * 1000).toFixed(1)} mm`);
});

test('level scan stays strictly level even when allowTilt is enabled', () => {
  const solids = buildCommercialFoundation({ includeSteel: false });
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: 47.0,
    pitchDeg: 0,
    rollDeg: 0,
    tWorld: [-5.0, 7.0, 0.3],
    noiseSigma: 0.004,
    seed: 9010
  });
  const res = autoAlignFoundation({ model, scan }, { allowTilt: true });
  assert.equal(res.ok, true, res.error);
  const top = res.candidates[0];
  assert.equal(top.usedTilt, false, 'level scan should not add bogus pitch/roll');
  assert.ok(Math.abs(top.rotationDeg.pitch) < 1e-9);
  assert.ok(Math.abs(top.rotationDeg.roll) < 1e-9);
});

test('square 4-way symmetric foundation flags ambiguity and provides multiple 90-degree alternatives', () => {
  const solids = buildSymmetricFoundation(true);
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, { yawDeg: 17.5, tWorld: [2, 3, -1], noiseSigma: 0.002, seed: 5055 });
  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.ambiguous, true);
  assert.equal(res.confidence, 'low');
  assert.ok(res.candidates.length >= 4, `expected 4 symmetric 90-deg candidates, got ${res.candidates.length}`);
});

test('cancellation callback aborts processing cleanly without error crash', () => {
  const solids = buildCommercialFoundation({ includeSteel: true });
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, { yawDeg: 10, tWorld: [1, 2, 3], seed: 12 });
  let calls = 0;
  const res = autoAlignFoundation({ model, scan }, { shouldCancel: () => ++calls >= 2 });
  assert.equal(res.ok, false);
  assert.equal(res.canceled, true);
});

test('interior-only single-sided scan (backfilled exterior) aligns without wall-thickness hints', () => {
  const solids = buildCommercialFoundation({ includeSteel: true });
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: 112.0,
    tWorld: [10, 5, -2],
    seed: 1101,
    keepPoint: (x, y, z, s) => {
      if (s.id === 'wall_south' && y < 0) return false;
      if (s.id === 'wall_west' && x < 0) return false;
      if (s.id === 'wall_north_w' && y > 12) return false;
      if (s.id === 'wall_east' && x > 18) return false;
      if (s.id === 'wall_north_e' && y > 7) return false;
      if (s.id === 'wall_jog' && x > 10) return false;
      if (s.id === 'footing_south' || s.id === 'footing_west') return false;
      return true;
    }
  });
  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  const err = poseErrors(res.candidates[0], scan.truth);
  assert.ok(err.rotErrDeg < 0.25, `interior-only rot err ${err.rotErrDeg.toFixed(3)} deg`);
  assert.ok(err.transLocalErrM < 0.012, `interior-only trans err ${(err.transLocalErrM * 1000).toFixed(1)} mm`);
});

test('walls-only scan without horizontal tops aligns XY/yaw and honestly warns about weak Z constraint', () => {
  const solids = buildCommercialFoundation({ includeSteel: true });
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: -45.0,
    tWorld: [-12, 8, 3],
    seed: 1202,
    keepPoint: (x, y, z, s) => z < (s.cz + s.sz / 2 - 0.03)
  });
  const res = autoAlignFoundation({ model, scan });
  assert.equal(res.ok, true, res.error);
  const top = res.candidates[0];
  assert.equal(top.constraints.hasZ, false);
  assert.equal(top.confidence, 'low');
  assert.ok(top.warnings.some(w => /Vertical Z elevation is weakly constrained/i.test(w)));
  const err = poseErrors(top, scan.truth);
  assert.ok(err.rotErrDeg < 0.25);
  const xyErr = Math.hypot(top.tLocal[0] - scan.truth.tLocal[0], top.tLocal[1] - scan.truth.tLocal[1]);
  assert.ok(xyErr < 0.012, `walls-only XY error ${(xyErr * 1000).toFixed(1)} mm`);
});

test('manual reference locking resolves a symmetric foundation unambiguously', () => {
  const solids = buildSymmetricFoundation(false);
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: 40,
    tWorld: [3, -2, 0.5],
    noiseSigma: 0.002,
    seed: 5050
  });

  const initial = autoAlignFoundation({ model, scan });
  assert.equal(initial.ok, true);
  assert.equal(initial.ambiguous, true);
  // Pick a matched vertical wall from the true candidate and lock it
  const trueCand = initial.candidates.find(c => poseErrors(c, scan.truth).rotErrDeg < 1.0);
  assert.ok(trueCand);
  const lockSurf = trueCand.surfaces.find(s => s.kind === 'vertical');
  const locked = autoAlignFoundation({ model, scan }, {
    lockedPairs: [{ scanPatchId: lockSurf.scanPatchId, modelPatchId: lockSurf.modelPatchId }]
  });
  assert.equal(locked.ok, true);
  assert.equal(locked.ambiguous, false, 'locking an asymmetric reference must resolve 180-deg ambiguity');
  assert.equal(locked.confidence, 'high');
  const err = poseErrors(locked.candidates[0], scan.truth);
  assert.ok(err.rotErrDeg < 0.2 && err.transLocalErrM < 0.01);
  const matchedLocked = locked.candidates[0].surfaces.find(s => s.scanPatchId === lockSurf.scanPatchId);
  assert.ok(matchedLocked);
  assert.equal(matchedLocked.status, 'locked');
});

test('performance and memory benchmark on dense 400,000-point foundation scan', () => {
  const solids = buildCommercialFoundation({ includeSteel: true });
  const model = buildModelFromSolids(solids);
  const scan = sampleScanFromSolids(solids, {
    yawDeg: 73.2,
    tWorld: [18.5, -9.2, 1.4],
    pointsPerSqm: 2400, // ~300k-450k points
    noiseSigma: 0.0025,
    seed: 9999
  });

  const memBefore = process.memoryUsage().heapUsed;
  const res = autoAlignFoundation({ model, scan });
  const memAfter = process.memoryUsage().heapUsed;
  const deltaMb = Math.max(0, (memAfter - memBefore) / (1024 * 1024));

  assert.equal(res.ok, true, res.error);
  const err = poseErrors(res.candidates[0], scan.truth);
  assert.ok(err.rotErrDeg < 0.2, `dense benchmark rot err ${err.rotErrDeg.toFixed(3)} deg`);
  assert.ok(err.transLocalErrM < 0.01, `dense benchmark trans err ${(err.transLocalErrM * 1000).toFixed(1)} mm`);
  assert.ok(res.elapsedMs < 5000, `expected < 5000 ms for ${scan.count} points, took ${res.elapsedMs.toFixed(0)} ms`);
  console.log(`[Benchmark] ${scan.count.toLocaleString()} pts -> ${res.scanFeatures.voxelCount.toLocaleString()} voxels, ${res.elapsedMs.toFixed(1)} ms, heap delta ${deltaMb.toFixed(1)} MB, rotErr ${err.rotErrDeg.toFixed(4)} deg, transErr ${(err.transLocalErrM * 1000).toFixed(2)} mm`);
});
