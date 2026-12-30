import test from 'node:test';
import assert from 'node:assert/strict';
import {
  runInspection,
  defaultInspectionSettings,
  parseLengthToMeters,
  formatInspectionLength,
  formatLengthForInput,
  inspectionMemberColorKey,
  summarizeInspectionReport,
  exportInspectionJson,
  exportInspectionCsv,
  selectSpatialSampleIndices,
  INSPECTION_SCHEMA,
  INSPECTION_ALGORITHM_VERSION,
  INSPECTION_IN,
  INSPECTION_LIMITATIONS,
  CLASSIFICATIONS,
  POINT_STATES,
  INSPECTION_COLORS
} from '../inspection-engine.mjs';
import { createProjectManifest, parseProjectManifest } from '../project-manifest.mjs';
import {
  fixtureBeamLow,
  fixtureColumnLean,
  fixtureSurfaceSigns,
  fixtureMixedMembers,
  fixturePartialOcclusion,
  fixtureNonuniformDensity,
  fixtureParallelAmbiguous,
  fixtureClutterAndConcrete,
  fixtureRotatedMembers,
  fixtureUnits,
  fixtureLargeOffsets,
  fixtureCancellation
} from './synthetic-inspection.mjs';

const IN = INSPECTION_IN;
const byGuid = (r, guid) => r.members.find(m => m.guid === guid);
const byMark = (r, mark) => r.members.find(m => m.mark === mark);

function assertDeterministic(reportA, reportB) {
  assert.deepEqual(reportA.members, reportB.members);
  assert.deepEqual(reportA.totals, reportB.totals);
  assert.deepEqual(reportA.config, reportB.config);
  assert.deepEqual(reportA.sampling, reportB.sampling);
  assert.equal(reportA.schema, INSPECTION_SCHEMA);
  assert.equal(reportA.algorithmVersion, INSPECTION_ALGORITHM_VERSION);
}

test('beam B1 positioned 1.5 inches low is outside tolerance with measured elevation', () => {
  const fx = fixtureBeamLow();
  const r = runInspection(fx.input);
  assert.equal(r.status, 'complete');
  assert.equal(r.schema, INSPECTION_SCHEMA);
  assert.equal(r.members.length, 1);
  const m = r.members[0];
  assert.equal(m.mark, 'B1');
  assert.equal(m.guid, 'GUID-B1');
  assert.equal(m.category, 'beam');
  assert.equal(m.classification, 'outside-tolerance');
  assert.ok(m.stats.p95Abs > 0.0127);
  assert.ok(m.coverage.fraction >= 0.9);
  assert.equal(m.confidence.level, 'high');
  assert.ok(m.elevation.available);
  assert.ok(Math.abs(m.elevation.deltaZMeters - fx.expected.elevationDeltaMeters) < 0.0002, `measured ${m.elevation.deltaZMeters}`);
  assert.ok(['positive', 'negative'].includes(inspectionMemberColorKey(m)));
  assert.ok(m.displacement.z.available);
  assert.ok(Math.abs(m.displacement.z.meters - fx.expected.elevationDeltaMeters) < 0.0015);
});

test('column C6 leaning 1 inch is outside tolerance with measured plumbness', () => {
  const fx = fixtureColumnLean();
  const r = runInspection(fx.input);
  const m = byMark(r, 'C6');
  assert.equal(m.category, 'column');
  assert.equal(m.classification, 'outside-tolerance');
  assert.ok(m.plumbness.available);
  assert.ok(Math.abs(m.plumbness.extrapolatedTopOffsetMeters - 1 * IN) < 0.0004, `lean ${m.plumbness.extrapolatedTopOffsetMeters}`);
  const expectedDeg = Math.atan((1 * IN) / (23 * 0.3048)) * 180 / Math.PI;
  assert.ok(Math.abs(m.plumbness.tiltDeg - expectedDeg) < 0.01);
  assert.ok(m.plumbness.tiltDeg > 0.15 && m.plumbness.tiltDeg < 0.3);
  assert.ok(['positive', 'negative'].includes(inspectionMemberColorKey(m)));
});

test('positive and negative surface deviations preserve reliable normal sign', () => {
  const fx = fixtureSurfaceSigns();
  const r = runInspection(fx.input);
  const pos = byMark(r, 'CP'), neg = byMark(r, 'CN');
  assert.equal(pos.classification, 'outside-tolerance');
  assert.equal(neg.classification, 'outside-tolerance');
  assert.ok(Math.abs(pos.stats.median - 0.75 * IN) < 0.0004);
  assert.ok(Math.abs(neg.stats.median + 0.75 * IN) < 0.0004);
  assert.ok(pos.stats.median > 0 && neg.stats.median < 0);
  assert.equal(inspectionMemberColorKey(pos), 'positive');
  assert.equal(inspectionMemberColorKey(neg), 'negative');
  assert.equal(INSPECTION_COLORS.positive !== INSPECTION_COLORS.negative, true);
  assert.equal(INSPECTION_COLORS.acceptable !== INSPECTION_COLORS.insufficient, true);
});

test('classification distinguishes within tolerance, partial coverage, missing and unobserved members', () => {
  const fx = fixtureMixedMembers();
  const r = runInspection(fx.input);
  assert.equal(byGuid(r, 'GUID-BG').classification, 'within-tolerance');
  assert.equal(byGuid(r, 'GUID-CG').classification, 'within-tolerance');
  assert.equal(byGuid(r, 'GUID-BP').classification, 'insufficient-coverage');
  assert.equal(byGuid(r, 'GUID-BM').classification, 'potentially-missing');
  assert.equal(byGuid(r, 'GUID-BU').classification, 'unobserved');
  // An unobserved member is never reported as compliant or definitively missing.
  const unobs = byGuid(r, 'GUID-BU');
  assert.equal(unobs.stats.pointCount, 0);
  assert.equal(unobs.coverage.fraction, 0);
  assert.equal(unobs.nearbyScanPoints, 0);
  assert.equal(r.totals.counts['within-tolerance'], 2);
  assert.equal(r.totals.counts['insufficient-coverage'], 1);
  assert.equal(r.totals.counts['potentially-missing'], 1);
  assert.equal(r.totals.counts.unobserved, 1);
  assert.equal(r.totals.memberCount, 5);
  assert.equal(r.totals.inspectedCount, 2);
});

test('hidden or excluded members are reported as not inspected', () => {
  const fx = fixtureMixedMembers();
  const hiddenElementId = fx.members.find(m => m.guid === 'GUID-BG').elementId;
  const r = runInspection(fx.input, { excludedIds: [hiddenElementId] });
  const m = byGuid(r, 'GUID-BG');
  assert.equal(m.classification, 'not-inspected');
  assert.equal(m.stats, null);
  assert.equal(r.totals.counts['not-inspected'], 1);
});

test('partial scan coverage and occlusion are classified insufficient coverage, not compliant', () => {
  const fx = fixturePartialOcclusion();
  const r = runInspection(fx.input);
  const m = byMark(r, 'BO');
  assert.equal(m.classification, 'insufficient-coverage');
  assert.ok(m.coverage.fraction < 0.3 && m.coverage.fraction > 0.05);
  assert.ok(m.stats.pointCount >= 20);
  assert.match(m.reason, /Coverage/);
  // Only the top face was scanned, so only the vertical axis is observable.
  assert.equal(m.displacement.x.available, false);
  assert.equal(m.displacement.y.available, false);
  assert.equal(m.displacement.z.available, true);
});

test('inspection tolerances and coverage requirements are configurable', () => {
  const low = fixtureBeamLow();
  const loose = runInspection(low.input, { toleranceMeters: 2 * IN });
  assert.equal(loose.members[0].classification, 'within-tolerance');
  const partial = fixturePartialOcclusion();
  const lenient = runInspection(partial.input, { minCoverage: 0.15 });
  assert.equal(lenient.members[0].classification, 'within-tolerance');
});

test('progress reporting is monotonic and reaches completion', () => {
  const fx = fixtureBeamLow();
  const progress = [];
  const r = runInspection(fx.input, { onProgress: (f, msg) => progress.push({ f, msg }) });
  assert.equal(r.status, 'complete');
  assert.ok(progress.length >= 4);
  let prev = -1;
  for (const p of progress) {
    assert.ok(Number.isFinite(p.f) && p.f >= 0 && p.f <= 1);
    assert.ok(p.f >= prev - 1e-9);
    assert.equal(typeof p.msg, 'string');
    prev = p.f;
  }
  assert.ok(progress.some(p => p.f === 1));
});

test('nonuniform scan density does not change per-member or project statistics', () => {
  const { uniform, dense } = fixtureNonuniformDensity();
  const ru = runInspection(uniform.input);
  const rd = runInspection(dense.input);
  const a = ru.members[0], b = rd.members[0];
  assert.equal(a.classification, b.classification);
  assert.equal(a.id, b.id);
  assert.ok(Math.abs(a.stats.median - b.stats.median) < 1e-6);
  assert.ok(Math.abs(a.stats.p95Abs - b.stats.p95Abs) < 5e-5);
  assert.ok(Math.abs(a.stats.rms - b.stats.rms) < 5e-5);
  assert.ok(Math.abs(a.elevation.deltaZMeters - b.elevation.deltaZMeters) < 1e-5);
  assert.ok(Math.abs(a.coverage.fraction - b.coverage.fraction) < 0.02);
  assert.deepEqual(ru.totals.counts, rd.totals.counts);
  assert.ok(Math.abs(ru.totals.memberWeighted.meanAbsMedianMeters - rd.totals.memberWeighted.meanAbsMedianMeters) < 1e-6);
  assert.ok(Math.abs(ru.totals.memberWeighted.meanCoverage - rd.totals.memberWeighted.meanCoverage) < 0.02);
});

test('nearby parallel members produce ambiguous correspondence and never a confident sign', () => {
  const fx = fixtureParallelAmbiguous();
  const r = runInspection(fx.input);
  const pa = byGuid(r, 'GUID-PA'), pb = byGuid(r, 'GUID-PB');
  for (const m of [pa, pb]) {
    assert.equal(m.classification, 'ambiguous-correspondence');
    assert.equal(m.stats.pointCount, 0);
    assert.equal(m.stats.sampleCount, 0);
    assert.ok(m.ambiguous.count >= 20);
    assert.ok(m.ambiguous.ratio >= 0.5);
    assert.equal(m.displacement.vectorMeters, null);
    assert.equal(m.elevation.available, false);
    assert.equal(m.confidence.level, 'low');
  }
  // Ambiguous point evidence is excluded from signed statistics.
  const states = r.pointResults.states;
  let amb = 0;
  for (const s of states) if (s === POINT_STATES.ambiguous) amb++;
  assert.ok(amb > 100);
});

test('clutter and adjacent concrete do not corrupt member results', () => {
  const fx = fixtureClutterAndConcrete();
  const r = runInspection(fx.input);
  const m = byMark(r, 'BC');
  assert.equal(m.classification, 'within-tolerance');
  assert.ok(m.coverage.fraction >= 0.9);
  assert.ok(m.stats.pointCount > 1000);
  assert.ok(m.stats.p95Abs < 0.002);
  assert.ok(r.members.length === 1);
});

test('rotated member coordinate systems preserve axes, signs, elevation and plumbness', () => {
  const fx = fixtureRotatedMembers();
  const r = runInspection(fx.input);
  const br = byGuid(r, 'GUID-BR'), cr = byGuid(r, 'GUID-CR');
  const ax = Math.cos(30 * Math.PI / 180), ay = Math.sin(30 * Math.PI / 180);
  const dot = Math.abs(br.axes.long[0] * ax + br.axes.long[1] * ay + br.axes.long[2] * 0);
  assert.ok(dot > 0.999, `axis dot ${dot}`);
  assert.ok(Math.abs(Math.abs(br.axes.long[2])) < 0.06);
  assert.equal(br.classification, 'outside-tolerance');
  assert.ok(Math.abs(br.stats.median - 0.75 * IN) < 0.0005);
  assert.equal(cr.category, 'column');
  assert.ok(cr.plumbness.available);
  // Rotated columns keep horizontal plumbness observable in world axes.
  assert.ok(Math.abs(Math.abs(cr.plumbness.extrapolatedTopOffsetMeters) - 1 * IN) < 0.15 * IN, `rotated lean ${cr.plumbness.extrapolatedTopOffsetMeters}`);
  assert.equal(cr.classification, 'outside-tolerance');
});

test('feet, inches and millimetres produce equivalent metric findings', () => {
  const results = ['ft', 'in', 'mm'].map(u => runInspection(fixtureUnits(u).input).members[0]);
  for (const m of results) {
    assert.equal(m.classification, 'outside-tolerance');
  }
  for (let i = 1; i < results.length; i++) {
    assert.ok(Math.abs(results[i].stats.median - results[0].stats.median) < 1e-5);
    assert.ok(Math.abs(results[i].elevation.deltaZMeters - results[0].elevation.deltaZMeters) < 1e-5);
    assert.ok(Math.abs(results[i].coverage.fraction - results[0].coverage.fraction) < 1e-6);
  }
  assert.ok(Math.abs(results[0].elevation.deltaZMeters + 0.75 * IN) < 0.0002);
});

test('unit parsing and formatting support decimal feet, fractional inches and millimetres', () => {
  assert.ok(Math.abs(parseLengthToMeters('1/2', 'in') - 0.5 * IN) < 1e-12);
  assert.ok(Math.abs(parseLengthToMeters('1 1/2', 'in') - 1.5 * IN) < 1e-12);
  assert.ok(Math.abs(parseLengthToMeters('1-1/2"', 'in') - 1.5 * IN) < 1e-12);
  assert.ok(Math.abs(parseLengthToMeters('2', 'in') - 2 * IN) < 1e-12);
  assert.ok(Math.abs(parseLengthToMeters('0.5', 'ft') - 0.5 * 0.3048) < 1e-12);
  assert.ok(Math.abs(parseLengthToMeters('12.7', 'mm') - 0.0127) < 1e-12);
  assert.ok(Math.abs(parseLengthToMeters('-1/4', 'in') + 0.25 * IN) < 1e-12);
  assert.throws(() => parseLengthToMeters('abc', 'in'));
  assert.throws(() => parseLengthToMeters('1/0', 'in'));
  assert.equal(formatInspectionLength(0.5 * IN, 'in'), '1/2"');
  assert.equal(formatInspectionLength(1.5 * IN, 'in'), '1 1/2"');
  assert.equal(formatInspectionLength(-1.5 * IN, 'in'), '-1 1/2"');
  assert.equal(formatInspectionLength(0.5 * 0.3048, 'ft'), '0.5000 ft');
  assert.equal(formatInspectionLength(0.0127, 'mm'), '12.7 mm');
  assert.ok(Math.abs(parseLengthToMeters(formatLengthForInput(0.75 * IN, 'in'), 'in') - 0.75 * IN) < 1e-12);
  assert.ok(Math.abs(parseLengthToMeters(formatLengthForInput(0.5 * 0.3048, 'ft'), 'ft') - 0.5 * 0.3048) < 1e-12);
  assert.ok(Math.abs(parseLengthToMeters(formatLengthForInput(0.0127, 'mm'), 'mm') - 0.0127) < 1e-12);
});

test('large survey-coordinate offsets preserve double-precision results and alignment metadata', () => {
  const { small, large } = fixtureLargeOffsets();
  const rs = runInspection(small.input);
  const rl = runInspection(large.input);
  const a = rs.members[0], b = rl.members[0];
  assert.equal(a.classification, b.classification);
  assert.ok(Math.abs(a.stats.median - b.stats.median) < 1e-7);
  assert.ok(Math.abs(a.stats.p95Abs - b.stats.p95Abs) < 1e-7);
  assert.ok(Math.abs(a.elevation.deltaZMeters - b.elevation.deltaZMeters) < 1e-7);
  assert.ok(Math.abs(a.coverage.fraction - b.coverage.fraction) < 1e-9);
  assert.deepEqual(rl.alignment.matrix, large.input.cloud.transform);
  assert.deepEqual(rl.model.origin, large.worldOffset);
  assert.equal(rl.cloud.units, 'ft');
  assert.equal(rl.alignment.matrix.length, 16);
});

test('inspection cancellation stops processing and returns no classifications', () => {
  const fx = fixtureCancellation();
  let progressCalls = 0;
  const result = runInspection(fx.input, {
    onProgress: () => { progressCalls++; },
    shouldCancel: () => progressCalls >= 2
  });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.members.length, 0);
  assert.equal(result.pointResults, null);
  assert.equal(result.totals.memberCount, 0);
  assert.match(result.warnings.join(' '), /canceled/i);
  for (const c of CLASSIFICATIONS) assert.equal(result.totals.counts[c], 0);
});

test('alignment changes are honored without mutating input transforms or silently realigning', () => {
  const fx = fixtureBeamLow();
  const beforeTransform = fx.input.cloud.transform.slice();
  const beforePositions = fx.input.cloud.positions.slice(0, 30);
  let progressCalls = 0;

  // A run cancelled mid-processing produces no stale classifications.
  const cancelled = runInspection(fx.input, {
    onProgress: () => { progressCalls++; },
    shouldCancel: () => progressCalls >= 2
  });
  assert.equal(cancelled.status, 'cancelled');

  // Simulate a committed alignment change: shift the scan 1 m above the model.
  const shifted = {
    ...fx.input,
    cloud: { ...fx.input.cloud, transform: fx.input.cloud.transform.slice() }
  };
  shifted.cloud.transform[14] += 1.0;
  const r = runInspection(shifted);
  assert.equal(r.members.length, 1);
  assert.notEqual(r.members[0].classification, 'within-tolerance');
  assert.equal(r.members[0].coverage.fraction, 0);
  assert.deepEqual(fx.input.cloud.transform, beforeTransform);
  assert.deepEqual(fx.input.cloud.positions.slice(0, 30), beforePositions);
});

test('exports contain full metadata, classifications, limitations and round-trip cleanly', () => {
  const fx = fixtureMixedMembers();
  const r = runInspection(fx.input);
  const json = exportInspectionJson(r);
  const parsed = JSON.parse(json);
  assert.equal(parsed.schema, INSPECTION_SCHEMA);
  assert.equal(parsed.algorithmVersion, INSPECTION_ALGORITHM_VERSION);
  assert.equal(parsed.members.length, r.members.length);
  assert.deepEqual(parsed.model.fingerprint, fx.input.model.fingerprint);
  assert.deepEqual(parsed.cloud.fingerprint, fx.input.cloud.fingerprint);
  assert.deepEqual(parsed.alignment.matrix, fx.input.cloud.transform);
  assert.ok(Array.isArray(parsed.limitations) && parsed.limitations.length >= 5);
  assert.ok(parsed.config.toleranceMeters > 0);
  assert.ok(parsed.sampling.analyzedPointCount > 0);
  assert.equal(typeof parsed.exportedAt, 'string');

  const csv = exportInspectionCsv(r);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, r.members.length + 1);
  const header = lines[0].split(',');
  for (const col of ['member_id', 'guid', 'classification', 'coverage_fraction', 'confidence_level', 'median_m', 'p95_abs_m', 'model_fingerprint', 'scan_fingerprint', 'alignment_matrix', 'tolerance_m', 'algorithm_version', 'sampling_config', 'limitations']) {
    assert.ok(header.includes(col), `missing CSV column ${col}`);
  }
  assert.ok(csv.includes('scanflow.inspection.v1'));
  assert.ok(csv.includes(INSPECTION_LIMITATIONS[0].slice(0, 30)));
  // Every member classification appears in the CSV.
  for (const c of ['within-tolerance', 'insufficient-coverage', 'potentially-missing', 'unobserved']) {
    assert.ok(csv.includes(c));
  }
  // CSV rows have consistent column count and quoted JSON fields are valid CSV.
  for (const line of lines) {
    let inQuote = false, count = 1;
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '"') {
        if (inQuote && line[i + 1] === '"') { i++; continue; }
        inQuote = !inQuote;
      }
      if (!inQuote && line[i] === ',') count++;
    }
    assert.equal(count, header.length);
  }
});

test('same input produces deterministic reports and spatially balanced sampling', () => {
  const fx = fixtureMixedMembers();
  const a = runInspection(fx.input);
  const b = runInspection(fx.input);
  assertDeterministic(a, b);
  assert.deepEqual(Array.from(a.pointResults.states), Array.from(b.pointResults.states));

  // Deterministic spatial sampling balances dense and sparse regions.
  const points = new Float64Array(4000 * 3);
  for (let i = 0; i < 4000; i++) {
    const dense = i < 3000;
    const r = dense ? i / 3000 : (i - 3000) / 1000;
    points[i * 3] = dense ? r * 0.1 : 10 + r * 0.1;
    points[i * 3 + 1] = (i * 37 % 100) / 1000;
    points[i * 3 + 2] = (i * 53 % 100) / 1000;
  }
  const sel = selectSpatialSampleIndices(points, 500, 42);
  assert.equal(sel.sampled, true);
  assert.ok(sel.indices.length <= 500 && sel.indices.length > 100);
  let denseKept = 0, sparseKept = 0;
  for (const i of sel.indices) if (i < 3000) denseKept++; else sparseKept++;
  // Sparse region must not be starved even though the dense region has 3x points.
  assert.ok(sparseKept >= 100, `sparse kept ${sparseKept}`);
  assert.ok(denseKept >= 150, `dense kept ${denseKept}`);
  assert.ok(denseKept <= 400, `dense kept ${denseKept}`);
  // Deterministic selection.
  assert.deepEqual(Array.from(selectSpatialSampleIndices(points, 500, 42).indices), Array.from(sel.indices));
});

test('inspection report summary and portable project manifest preserve settings and summaries', () => {
  const fx = fixtureMixedMembers();
  const r = runInspection(fx.input);
  const summary = summarizeInspectionReport(r);
  assert.equal(summary.schema, INSPECTION_SCHEMA);
  assert.equal(summary.algorithmVersion, INSPECTION_ALGORITHM_VERSION);
  assert.deepEqual(summary.totals.counts, r.totals.counts);
  assert.deepEqual(summary.alignment.matrix, fx.input.cloud.transform);
  assert.ok(summary.config.toleranceMeters > 0);

  const { manifest, warnings } = createProjectManifest({
    appVersion: '1.7.0',
    model: { name: fx.input.model.name, size: 1234, format: 'ifc', unit: 'm', origin: [0, 0, 0], identity: fx.input.model.fingerprint },
    cloud: { name: fx.input.cloud.name, size: 5678, format: 'e57', unit: 'm', origin: [0, 0, 0], pointCount: 10, identity: fx.input.cloud.fingerprint },
    alignment: { matrix: fx.input.cloud.transform, scanUnits: 'm', method: 'faces' },
    structuralInspection: {
      settings: {
        unit: 'in',
        toleranceMeters: 0.5 * IN,
        minCoverage: 0.3,
        minSupportPoints: 20,
        minSupportCells: 8,
        associationRadiusMeters: 6 * IN,
        coverageRadiusMeters: 2 * IN,
        observationRadiusMeters: 24 * IN,
        ambiguityMarginMeters: 0.125 * IN,
        densityCellMeters: 3 * IN,
        coverageSampleSpacingMeters: 0.15,
        maxAnalysisPoints: 1500000,
        sampleSeed: 1337
      },
      summary: { ...summary, generatedAt: '2026-12-30T12:00:00.000Z' }
    }
  });
  assert.deepEqual(warnings, []);
  assert.equal(manifest.schema, 'scanflow.project.v1');
  assert.equal(manifest.manifestVersion, 1);
  assert.equal(manifest.structuralInspection.settings.toleranceMeters, 0.5 * IN);
  assert.equal(manifest.structuralInspection.settings.unit, 'in');
  assert.equal(manifest.structuralInspection.summary.algorithmVersion, INSPECTION_ALGORITHM_VERSION);
  assert.deepEqual(manifest.structuralInspection.summary.totals.counts, r.totals.counts);
  assert.equal(manifest.structuralInspection.summary.generatedAt, '2026-12-30T12:00:00.000Z');
  // No private cloud URLs or credentials are introduced.
  assert.equal(manifest.privacy.containsCloudUrls, false);
  assert.equal(manifest.privacy.containsCredentials, false);
  assert.ok(!JSON.stringify(manifest).includes('password'));

  const raw = JSON.stringify(manifest);
  const parsed = parseProjectManifest(raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kind, 'project');
  assert.deepEqual(parsed.manifest.structuralInspection, manifest.structuralInspection);

  // Backwards compatibility: manifests without structuralInspection still parse.
  const without = { ...manifest };
  delete without.structuralInspection;
  assert.equal(parseProjectManifest(JSON.stringify(without)).ok, true);
});

test('default settings are configurable and geometry/normal inputs are not modified', () => {
  const d = defaultInspectionSettings();
  assert.equal(d.toleranceMeters, 0.5 * IN);
  assert.equal(d.minCoverage, 0.3);
  assert.ok(d.maxAnalysisPoints > 0);
  const custom = defaultInspectionSettings({ toleranceMeters: 0.001, minCoverage: 0.75, minSupportPoints: 5, sampleSeed: 99 });
  assert.equal(custom.toleranceMeters, 0.001);
  assert.equal(custom.minCoverage, 0.75);
  assert.equal(custom.minSupportPoints, 5);
  assert.equal(custom.sampleSeed, 99);

  const fx = fixtureBeamLow();
  const pos0 = fx.input.model.classes[0].pos.slice();
  const idx0 = fx.input.model.classes[0].idx.slice();
  const cf0 = fx.input.cloud.positions.slice();
  runInspection(fx.input, { toleranceMeters: 0.02 });
  assert.deepEqual(fx.input.model.classes[0].pos, pos0);
  assert.deepEqual(fx.input.model.classes[0].idx, idx0);
  assert.deepEqual(fx.input.cloud.positions, cf0);
});
