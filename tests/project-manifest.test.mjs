import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROJECT_SCHEMA,
  MANIFEST_VERSION,
  sanitizeUrlForManifest,
  createProjectManifest,
  parseProjectManifest,
  compareFileIdentity
} from '../project-manifest.mjs';

function sampleState() {
  return {
    appVersion: '1.5.0',
    title: 'North Warehouse Steel & Slab',
    model: {
      name: 'warehouse-steel.ifc',
      size: 4_520_100,
      format: 'ifc',
      unit: 'm',
      origin: [100, 200, 10],
      schema: 'IFC2X3',
      identity: {
        name: 'warehouse-steel.ifc',
        size: 4_520_100,
        lastModified: 1735000000000,
        etag: '"ifc-v2"',
        contentHash: 'sha256-sample:aaaa1111bbbb2222cccc3333dddd4444'
      },
      source: {
        type: 'cloud',
        provider: 'google-drive',
        providerLabel: 'Google Drive',
        url: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view?key=SECRET_KEY&token=BAD'
      }
    },
    cloud: {
      name: 'foundation-scan.e57',
      size: 850_000_000,
      format: 'e57',
      unit: 'ft',
      budget: 1.5e7,
      origin: [5000, 4000, 100],
      pointCount: 15_000_000,
      totalPoints: 42_000_000,
      identity: {
        name: 'foundation-scan.e57',
        size: 850_000_000,
        etag: '"e57-v1"',
        contentHash: 'sha256-sample:99998888777766665555444433332222'
      },
      source: {
        type: 'cloud',
        provider: 'direct-https',
        providerLabel: 'Direct HTTPS (Signed S3 / APS)',
        url: 'https://bucket.s3.us-east-1.amazonaws.com/scans/foundation-scan.e57?X-Amz-Signature=abc123&X-Amz-Security-Token=should_strip'
      }
    },
    alignment: {
      matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 12.5, -4.25, 0.75, 1],
      scanUnits: 'ft',
      method: 'auto-foundation'
    },
    appearance: {
      showModel: true,
      showCloud: true,
      showEdges: false,
      primerRed: true,
      steelOpacity: 85,
      pointSize: 9,
      colorMode: 3
    },
    visibility: {
      hiddenElements: [101, 205],
      hiddenClasses: ['IFCMECHANICALFASTENER']
    },
    camera: {
      projection: 'orthographic',
      position: [15, -20, 12],
      target: [5, 4, 2],
      orthoHeight: 18.5,
      orthoZoom: 1.4
    },
    sectionBox: {
      normalized: [0.1, 0.9, 0.2, 0.85, 0.0, 0.75]
    },
    inspection: {
      toleranceInches: 0.25,
      devMaxInches: 6,
      measurements: [{ a: [0, 0, 0], b: [3, 4, 0], label: "16'-4 7/8\"" }],
      annotations: [{ position: [1, 2, 3], title: 'Beam B1 low 1.5"', note: 'Field verified' }]
    },
    foundationAuto: {
      confidence: 'high',
      ambiguous: false,
      selectedRank: 1,
      usedTilt: false,
      controlRmsM: 0.0021,
      inlierRatio: 0.91,
      scanCoverage: 0.86,
      modelCoverage: 0.88,
      lockedDirections: 3,
      rotationDeg: { yaw: 24.5, pitch: 0, roll: 0 },
      translationFt: [10.2, -5.4, 0.5],
      lockedPairs: [{ scanPatchId: 1, modelPatchId: 4 }],
      concreteTypeOverrides: ['IFCWALL', 'IFCFOOTING'],
      discrepantSurfaces: [{ modelLabel: 'West Wall', status: 'discrepant', signedOffsetIn: 1.45, angleDeg: 0.12 }]
    }
  };
}

test('project manifest omits private cloud URLs by default and never embeds credentials', () => {
  const { manifest, warnings } = createProjectManifest(sampleState(), { includeCloudUrls: false });
  assert.equal(manifest.app, 'ScanFlow');
  assert.equal(manifest.schema, PROJECT_SCHEMA);
  assert.equal(manifest.manifestVersion, MANIFEST_VERSION);
  assert.equal(manifest.privacy.containsCloudUrls, false);
  assert.equal(manifest.privacy.containsCredentials, false);
  assert.equal(manifest.model.source.url, null);
  assert.equal(manifest.model.source.shareUrlIncluded, false);
  assert.equal(manifest.cloud.source.url, null);
  assert.equal(manifest.cloud.source.shareUrlIncluded, false);
  assert.ok(warnings.some(w => /omitted/i.test(w)));

  const serialized = JSON.stringify(manifest);
  assert.equal(serialized.includes('SECRET_KEY'), false);
  assert.equal(serialized.includes('should_strip'), false);
});

test('project manifest includes sanitized cloud URLs only with explicit consent and round-trips all fields', () => {
  const { manifest, warnings } = createProjectManifest(sampleState(), { includeCloudUrls: true });
  assert.equal(manifest.privacy.containsCloudUrls, true);
  assert.equal(manifest.model.source.shareUrlIncluded, true);
  assert.equal(manifest.model.source.url.includes('SECRET_KEY'), false);
  assert.equal(manifest.model.source.url.includes('token='), false);
  assert.equal(manifest.cloud.source.url.includes('X-Amz-Security-Token'), false);
  assert.ok(warnings.some(w => /expire/i.test(w)));

  const parsed = parseProjectManifest(JSON.stringify(manifest));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kind, 'project');
  const m = parsed.manifest;
  assert.deepEqual(m.alignment.matrix, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 12.5, -4.25, 0.75, 1]);
  assert.equal(m.alignment.scanUnits, 'ft');
  assert.equal(m.appearance.colorMode, 3);
  assert.equal(m.appearance.primerRed, true);
  assert.deepEqual(m.visibility.hiddenElements, [101, 205]);
  assert.deepEqual(m.visibility.hiddenClasses, ['IFCMECHANICALFASTENER']);
  assert.equal(m.camera.projection, 'orthographic');
  assert.deepEqual(m.sectionBox.normalized, [0.1, 0.9, 0.2, 0.85, 0.0, 0.75]);
  assert.equal(m.inspection.toleranceInches, 0.25);
  assert.equal(m.inspection.measurements.length, 1);
  assert.equal(m.inspection.annotations.length, 1);
  assert.equal(m.foundationAuto.confidence, 'high');
  assert.equal(m.foundationAuto.discrepantSurfaces.length, 1);
});

test('parseProjectManifest remains backwards-compatible with legacy scan-alignment.json and rejects invalid manifests', () => {
  const legacy = JSON.stringify({
    app: 'ScanFlow',
    version: '1.4.0',
    model: 'frame.ifc',
    scan: 'site.e57',
    scanUnits: 'm',
    matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  });
  const res = parseProjectManifest(legacy);
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'legacy-alignment');

  assert.equal(parseProjectManifest('not json').ok, false);
  assert.equal(parseProjectManifest(JSON.stringify({ app: 'OtherApp' })).ok, false);
  assert.equal(parseProjectManifest(JSON.stringify({ app: 'ScanFlow', schema: PROJECT_SCHEMA, manifestVersion: 99 })).ok, false);
  assert.equal(parseProjectManifest(JSON.stringify({ app: 'ScanFlow', schema: PROJECT_SCHEMA, manifestVersion: 1, alignment: { matrix: [1, 2] } })).ok, false);
});

test('sanitizeUrlForManifest removes embedded userinfo and credential parameters', () => {
  const res = sanitizeUrlForManifest('https://alice:hunter2@files.example.com/a.ifc?api_key=123&access_token=abc&dl=1');
  assert.equal(res.url, 'https://files.example.com/a.ifc?dl=1');
  assert.deepEqual(res.strippedParams.sort(), ['access_token', 'api_key']);
});

test('compareFileIdentity detects exact match, renamed match, and changed geometry warnings', () => {
  const expected = sampleState().model;

  // Exact match
  const exact = compareFileIdentity(expected, { ...expected.identity });
  assert.equal(exact.status, 'exact');
  assert.equal(exact.reasons.length, 0);

  // Same content hash & size, renamed file
  const renamed = compareFileIdentity(expected, { ...expected.identity, name: 'warehouse-steel-copy.ifc' });
  assert.equal(renamed.status, 'probable');
  assert.match(renamed.reasons[0], /renamed/i);

  // Different content hash (revised model geometry!)
  const changedHash = compareFileIdentity(expected, {
    ...expected.identity,
    contentHash: 'sha256-sample:ffffffffffffffffffffffffffffffff'
  });
  assert.equal(changedHash.status, 'changed');
  assert.match(changedHash.reasons[0], /fingerprint differs/i);

  // Different size without hash
  const changedSize = compareFileIdentity(
    { name: 'scan.e57', size: 1000, identity: { name: 'scan.e57', size: 1000 } },
    { name: 'scan.e57', size: 2048 }
  );
  assert.equal(changedSize.status, 'changed');
  assert.match(changedSize.reasons[0], /size changed/i);

  // Different ETag without hash
  const changedEtag = compareFileIdentity(
    { name: 'scan.e57', size: 1000, identity: { name: 'scan.e57', size: 1000, etag: '"v1"' } },
    { name: 'scan.e57', size: 1000, etag: '"v2"' }
  );
  assert.equal(changedEtag.status, 'changed');
  assert.match(changedEtag.reasons[0], /ETag/i);
});
