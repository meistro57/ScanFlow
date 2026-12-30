// Portable, versioned ScanFlow project manifest (scanflow.project.v1).
// Retains file references, file identities, alignment, units, visibility, camera,
// section box, measurements, annotations, tolerances, and automatic foundation alignment summary.
// Privacy-first: never stores credentials/API keys, and only includes cloud share URLs with explicit consent.

export const PROJECT_SCHEMA = 'scanflow.project.v1';
export const MANIFEST_VERSION = 1;

const VALID_UNITS = new Set(['m', 'ft', 'usft', 'in', 'mm']);
const SENSITIVE_QUERY_KEYS = /^(key|api_?key|access_?token|refresh_?token|id_?token|token|auth|password|passwd|secret|client_secret|authorization|x-amz-security-token|session|cookie)$/i;
const EXPIRING_SIGNED_KEYS = /^(x-amz-signature|x-amz-credential|x-amz-expires|signature|sig|se|sp|sv|x-goog-signature)$/i;

function isFiniteTuple(arr, len) {
  return Array.isArray(arr) && arr.length === len && arr.every(v => typeof v === 'number' && Number.isFinite(v));
}

function cleanString(val, maxLen = 400) {
  if (typeof val !== 'string') return null;
  const s = val.trim();
  return s ? s.slice(0, maxLen) : null;
}

export function sanitizeUrlForManifest(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return { url: null, strippedParams: [], isExpiringSigned: false };
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { url: null, strippedParams: [], isExpiringSigned: false };
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'))) {
    return { url: null, strippedParams: [], isExpiringSigned: false };
  }
  parsed.username = '';
  parsed.password = '';

  const strippedParams = [];
  let isExpiringSigned = false;
  for (const key of [...parsed.searchParams.keys()]) {
    if (SENSITIVE_QUERY_KEYS.test(key)) {
      parsed.searchParams.delete(key);
      strippedParams.push(key);
    } else if (EXPIRING_SIGNED_KEYS.test(key)) {
      isExpiringSigned = true;
    }
  }
  return { url: parsed.toString(), strippedParams, isExpiringSigned };
}

function buildIdentity(id) {
  if (!id || typeof id !== 'object') return null;
  return {
    name: cleanString(id.name, 260),
    size: Number.isFinite(id.size) ? id.size : null,
    lastModified: Number.isFinite(id.lastModified) ? id.lastModified : null,
    etag: cleanString(id.etag, 160),
    remoteLastModified: cleanString(id.remoteLastModified, 80),
    contentHash: cleanString(id.contentHash, 128)
  };
}

function buildFileSource(src, includeCloudUrls) {
  if (!src || typeof src !== 'object') return { type: 'local', provider: null, url: null, shareUrlIncluded: false };
  if (src.type !== 'cloud') return { type: 'local', provider: null, url: null, shareUrlIncluded: false };
  if (!includeCloudUrls) {
    return {
      type: 'cloud',
      provider: cleanString(src.provider, 64),
      providerLabel: cleanString(src.providerLabel, 80),
      url: null,
      shareUrlIncluded: false
    };
  }
  const clean = sanitizeUrlForManifest(src.url);
  return {
    type: 'cloud',
    provider: cleanString(src.provider, 64),
    providerLabel: cleanString(src.providerLabel, 80),
    url: clean.url,
    shareUrlIncluded: Boolean(clean.url),
    isExpiringSignedUrl: clean.isExpiringSigned || undefined
  };
}

function buildAutoFoundationSummary(af) {
  if (!af || typeof af !== 'object') return null;
  return {
    confidence: cleanString(af.confidence, 24),
    ambiguous: Boolean(af.ambiguous),
    selectedRank: Number.isInteger(af.selectedRank) ? af.selectedRank : 1,
    usedTilt: Boolean(af.usedTilt),
    controlRmsM: Number.isFinite(af.controlRmsM) ? af.controlRmsM : null,
    inlierRatio: Number.isFinite(af.inlierRatio) ? af.inlierRatio : null,
    scanCoverage: Number.isFinite(af.scanCoverage) ? af.scanCoverage : null,
    modelCoverage: Number.isFinite(af.modelCoverage) ? af.modelCoverage : null,
    lockedDirections: Number.isInteger(af.lockedDirections) ? af.lockedDirections : null,
    rotationDeg: af.rotationDeg && typeof af.rotationDeg === 'object' ? {
      yaw: Number.isFinite(af.rotationDeg.yaw) ? af.rotationDeg.yaw : 0,
      pitch: Number.isFinite(af.rotationDeg.pitch) ? af.rotationDeg.pitch : 0,
      roll: Number.isFinite(af.rotationDeg.roll) ? af.rotationDeg.roll : 0
    } : null,
    translationFt: isFiniteTuple(af.translationFt, 3) ? af.translationFt.slice() : null,
    lockedPairs: Array.isArray(af.lockedPairs)
      ? af.lockedPairs.filter(p => p && p.scanPatchId != null && p.modelPatchId != null).map(p => ({
        scanPatchId: p.scanPatchId,
        modelPatchId: p.modelPatchId
      }))
      : [],
    concreteTypeOverrides: Array.isArray(af.concreteTypeOverrides)
      ? af.concreteTypeOverrides.filter(t => typeof t === 'string')
      : null,
    discrepantSurfaces: Array.isArray(af.discrepantSurfaces)
      ? af.discrepantSurfaces.slice(0, 64).map(s => ({
        modelLabel: cleanString(s.modelLabel, 120),
        status: cleanString(s.status, 24),
        signedOffsetIn: Number.isFinite(s.signedOffsetIn) ? Number(s.signedOffsetIn.toFixed(3)) : null,
        angleDeg: Number.isFinite(s.angleDeg) ? Number(s.angleDeg.toFixed(3)) : null
      }))
      : []
  };
}

const INSPECTION_SETTING_KEYS = [
  'toleranceMeters', 'surfaceToleranceMeters', 'elevationToleranceMeters', 'plumbnessToleranceMeters', 'displacementToleranceMeters',
  'minCoverage', 'minSupportPoints', 'minSupportCells',
  'associationRadiusMeters', 'coverageRadiusMeters', 'observationRadiusMeters',
  'ambiguityMarginMeters', 'ambiguityRatioThreshold', 'normalAlignThreshold',
  'minAxisEvidence', 'densityCellMeters', 'coverageSampleSpacingMeters',
  'minCoverageSamples', 'maxCoverageSamples', 'maxAnalysisPoints', 'sampleSeed'
];

function finiteNumberMap(obj, keys) {
  if (!obj || typeof obj !== 'object') return null;
  const out = {};
  for (const k of keys) if (Number.isFinite(obj[k])) out[k] = obj[k];
  return Object.keys(out).length ? out : null;
}

function buildStructuralInspectionPayload(si) {
  if (!si || typeof si !== 'object') return null;
  const settings = si.settings && typeof si.settings === 'object' ? {
    unit: ['ft', 'in', 'mm', 'm'].includes(si.settings.unit) ? si.settings.unit : 'in',
    ...(finiteNumberMap(si.settings, INSPECTION_SETTING_KEYS) || {})
  } : null;
  const s = si.summary && typeof si.summary === 'object' ? si.summary : null;
  let summary = null;
  if (s) {
    const counts = {};
    const rawCounts = s.totals?.counts || {};
    for (const k of Object.keys(rawCounts)) if (Number.isFinite(rawCounts[k])) counts[k] = rawCounts[k];
    const mw = s.totals?.memberWeighted || {};
    summary = {
      schema: cleanString(s.schema, 64),
      algorithmVersion: cleanString(s.algorithmVersion, 32),
      status: cleanString(s.status, 24),
      generatedAt: cleanString(s.generatedAt, 40),
      model: s.model ? {
        name: cleanString(s.model.name, 260),
        units: VALID_UNITS.has(s.model.units) ? s.model.units : null,
        fingerprint: buildIdentity(s.model.fingerprint)
      } : null,
      cloud: s.cloud ? {
        name: cleanString(s.cloud.name, 260),
        units: VALID_UNITS.has(s.cloud.units) ? s.cloud.units : null,
        fingerprint: buildIdentity(s.cloud.fingerprint),
        analyzedPointCount: Number.isFinite(s.cloud.analyzedPointCount) ? s.cloud.analyzedPointCount : null
      } : null,
      alignment: s.alignment && isFiniteTuple(s.alignment.matrix, 16) ? {
        matrix: s.alignment.matrix.slice(),
        method: cleanString(s.alignment.method, 64),
        committed: s.alignment.committed === true,
        state: cleanString(s.alignment.state, 32),
        updatedAt: cleanString(s.alignment.updatedAt, 40),
        snapshotAt: cleanString(s.alignment.snapshotAt, 40)
      } : null,
      config: finiteNumberMap(s.config, INSPECTION_SETTING_KEYS),
      sampling: s.sampling && typeof s.sampling === 'object' ? {
        inputPointCount: Number.isFinite(s.sampling.inputPointCount) ? s.sampling.inputPointCount : null,
        analyzedPointCount: Number.isFinite(s.sampling.analyzedPointCount) ? s.sampling.analyzedPointCount : null,
        prefiltered: Boolean(s.sampling.prefiltered),
        spatiallySubsampled: Boolean(s.sampling.spatiallySubsampled),
        seed: Number.isFinite(s.sampling.seed) ? s.sampling.seed : null,
        maxAnalysisPoints: Number.isFinite(s.sampling.maxAnalysisPoints) ? s.sampling.maxAnalysisPoints : null,
        algorithmVersion: cleanString(s.sampling.algorithmVersion, 32),
        inspectionPointBudget: Number.isFinite(s.sampling.inspectionPointBudget) ? s.sampling.inspectionPointBudget : null,
        importAlgorithmVersion: cleanString(s.sampling.importAlgorithmVersion, 32),
        importSeed: Number.isFinite(s.sampling.importSeed) ? s.sampling.importSeed : null,
        importPointBudget: Number.isFinite(s.sampling.importPointBudget) ? s.sampling.importPointBudget : null,
        retainedPointCount: Number.isFinite(s.sampling.retainedPointCount) ? s.sampling.retainedPointCount : null,
        totalPointCount: Number.isFinite(s.sampling.totalPointCount) ? s.sampling.totalPointCount : null
      } : null,
      totals: s.totals ? {
        memberCount: Number.isFinite(s.totals.memberCount) ? s.totals.memberCount : null,
        inspectedCount: Number.isFinite(s.totals.inspectedCount) ? s.totals.inspectedCount : null,
        measurableMemberCount: Number.isFinite(s.totals.measurableMemberCount) ? s.totals.measurableMemberCount : null,
        counts,
        memberWeighted: {
          meanAbsMedianMeters: Number.isFinite(mw.meanAbsMedianMeters) ? mw.meanAbsMedianMeters : null,
          medianAbsMedianMeters: Number.isFinite(mw.medianAbsMedianMeters) ? mw.medianAbsMedianMeters : null,
          maxAbsMedianMeters: Number.isFinite(mw.maxAbsMedianMeters) ? mw.maxAbsMedianMeters : null,
          meanCoverage: Number.isFinite(mw.meanCoverage) ? mw.meanCoverage : null,
          membersWithAmbiguousEvidence: Number.isFinite(mw.membersWithAmbiguousEvidence) ? mw.membersWithAmbiguousEvidence : 0
        },
        toleranceMeters: Number.isFinite(s.totals.toleranceMeters) ? s.totals.toleranceMeters : null
      } : null,
      limitations: Array.isArray(s.limitations) ? s.limitations.filter(l => typeof l === 'string').slice(0, 32).map(l => l.slice(0, 500)) : [],
      warnings: Array.isArray(s.warnings) ? s.warnings.filter(w => typeof w === 'string').slice(0, 32).map(w => w.slice(0, 500)) : [],
      timing: s.timing && typeof s.timing === 'object' ? { totalMs: Number.isFinite(s.timing.totalMs) ? s.timing.totalMs : null } : null
    };
  }
  if (!settings && !summary) return null;
  return { settings, summary };
}

export function createProjectManifest(state, options = {}) {
  const includeCloudUrls = Boolean(options.includeCloudUrls);
  const warnings = [];

  const modelRef = state.model ? {
    name: cleanString(state.model.name, 260),
    size: Number.isFinite(state.model.size) ? state.model.size : null,
    format: cleanString(state.model.format, 32),
    unit: VALID_UNITS.has(state.model.unit) ? state.model.unit : 'm',
    origin: isFiniteTuple(state.model.origin, 3) ? state.model.origin.slice() : [0, 0, 0],
    schema: cleanString(state.model.schema, 40),
    identity: buildIdentity(state.model.identity),
    source: buildFileSource(state.model.source, includeCloudUrls)
  } : null;

  const cloudRef = state.cloud ? {
    name: cleanString(state.cloud.name, 260),
    size: Number.isFinite(state.cloud.size) ? state.cloud.size : null,
    format: cleanString(state.cloud.format, 32),
    unit: VALID_UNITS.has(state.cloud.unit) ? state.cloud.unit : 'm',
    budget: Number.isFinite(state.cloud.budget) ? state.cloud.budget : 5e6,
    origin: isFiniteTuple(state.cloud.origin, 3) ? state.cloud.origin.slice() : [0, 0, 0],
    pointCount: Number.isFinite(state.cloud.pointCount) ? state.cloud.pointCount : null,
    totalPoints: Number.isFinite(state.cloud.totalPoints) ? state.cloud.totalPoints : null,
    identity: buildIdentity(state.cloud.identity),
    source: buildFileSource(state.cloud.source, includeCloudUrls)
  } : null;

  if (includeCloudUrls) {
    if (modelRef?.source?.isExpiringSignedUrl || cloudRef?.source?.isExpiringSignedUrl) {
      warnings.push('One or more included URLs appear to be temporary pre-signed links that may expire.');
    }
  } else if (state.model?.source?.type === 'cloud' || state.cloud?.source?.type === 'cloud') {
    warnings.push('Cloud share URLs were omitted for privacy. Recipients can open the local files or re-export with "Include cloud share URLs" checked.');
  }

  const alignment = state.alignment && isFiniteTuple(state.alignment.matrix, 16) ? {
    matrix: state.alignment.matrix.slice(),
    scanUnits: VALID_UNITS.has(state.alignment.scanUnits) ? state.alignment.scanUnits : (cloudRef?.unit || 'm'),
    method: cleanString(state.alignment.method, 64) || 'manual',
    note: 'matrix is column-major, in meters: steel file coordinates = matrix x scan file coordinates',
    updatedAt: state.alignment.updatedAt || new Date().toISOString()
  } : null;

  const camera = state.camera && isFiniteTuple(state.camera.position, 3) && isFiniteTuple(state.camera.target, 3) ? {
    projection: state.camera.projection === 'orthographic' ? 'orthographic' : 'perspective',
    position: state.camera.position.slice(),
    target: state.camera.target.slice(),
    orthoHeight: Number.isFinite(state.camera.orthoHeight) ? state.camera.orthoHeight : null,
    orthoZoom: Number.isFinite(state.camera.orthoZoom) ? state.camera.orthoZoom : 1
  } : null;

  const sectionBox = state.sectionBox && isFiniteTuple(state.sectionBox.normalized, 6) ? {
    normalized: state.sectionBox.normalized.map(v => Math.max(0, Math.min(1, v)))
  } : null;

  const rawMeasurements = state.inspection?.measurements ?? state.measurements;
  const measurements = Array.isArray(rawMeasurements)
    ? rawMeasurements
      .filter(m => m && isFiniteTuple(m.a, 3) && isFiniteTuple(m.b, 3))
      .slice(0, 500)
      .map(m => ({
        a: m.a.slice(),
        b: m.b.slice(),
        label: cleanString(m.label, 80),
        note: cleanString(m.note, 240)
      }))
    : [];

  const rawAnnotations = state.inspection?.annotations ?? state.annotations;
  const annotations = Array.isArray(rawAnnotations)
    ? rawAnnotations
      .filter(a => a && isFiniteTuple(a.position, 3) && cleanString(a.title || a.note, 240))
      .slice(0, 500)
      .map(a => ({
        position: a.position.slice(),
        title: cleanString(a.title, 120) || 'Note',
        note: cleanString(a.note, 500) || '',
        createdAt: cleanString(a.createdAt, 40) || new Date().toISOString()
      }))
    : [];

  const manifest = {
    app: 'ScanFlow',
    schema: PROJECT_SCHEMA,
    manifestVersion: MANIFEST_VERSION,
    appVersion: cleanString(state.appVersion, 32) || '1.7.0',
    createdAt: new Date().toISOString(),
    project: {
      title: cleanString(options.title ?? state.title, 160) || 'ScanFlow Project',
      notes: cleanString(options.notes ?? state.notes, 2000) || ''
    },
    privacy: {
      containsCloudUrls: Boolean(modelRef?.source?.shareUrlIncluded || cloudRef?.source?.shareUrlIncluded),
      containsCredentials: false
    },
    conventions: {
      worldUnits: 'm',
      upAxis: 'Z',
      matrixOrder: 'column-major'
    },
    model: modelRef,
    cloud: cloudRef,
    alignment,
    appearance: state.appearance ? {
      showModel: state.appearance.showModel !== false,
      showCloud: state.appearance.showCloud !== false,
      showEdges: state.appearance.showEdges !== false,
      primerRed: Boolean(state.appearance.primerRed),
      steelOpacity: Number.isFinite(state.appearance.steelOpacity) ? Math.max(5, Math.min(100, state.appearance.steelOpacity)) : 100,
      pointSize: Number.isFinite(state.appearance.pointSize) ? Math.max(1, Math.min(24, state.appearance.pointSize)) : 7,
      colorMode: Number.isInteger(state.appearance.colorMode) ? Math.max(0, Math.min(3, state.appearance.colorMode)) : 0
    } : null,
    visibility: {
      hiddenElements: Array.isArray(state.visibility?.hiddenElements)
        ? state.visibility.hiddenElements.filter(id => Number.isInteger(id) || typeof id === 'string').slice(0, 10000)
        : [],
      hiddenClasses: Array.isArray(state.visibility?.hiddenClasses)
        ? state.visibility.hiddenClasses.filter(c => typeof c === 'string').slice(0, 500)
        : []
    },
    camera,
    sectionBox,
    inspection: {
      toleranceInches: Number.isFinite(state.inspection?.toleranceInches) ? state.inspection.toleranceInches : 0.5,
      devMaxInches: Number.isFinite(state.inspection?.devMaxInches) ? state.inspection.devMaxInches : 6,
      measurements,
      annotations
    },
    foundationAuto: buildAutoFoundationSummary(state.foundationAuto),
    ...(state.structuralInspection ? { structuralInspection: buildStructuralInspectionPayload(state.structuralInspection) } : {}),
    ...(state.cadPlacement ? {
      cadPlacement: {
        displayUnit: VALID_UNITS.has(state.cadPlacement.displayUnit) ? state.cadPlacement.displayUnit : 'ft',
        precision: state.cadPlacement.precision === 'full' ? 'full' : (Number.isInteger(state.cadPlacement.precision) ? Math.max(0, Math.min(12, state.cadPlacement.precision)) : 4),
        correspondence: state.cadPlacement.correspondence && typeof state.cadPlacement.correspondence === 'object' ? {
          status: cleanString(state.cadPlacement.correspondence.status, 32) || 'unverified',
          originOffsetE57Meters: isFiniteTuple(state.cadPlacement.correspondence.originOffsetE57Meters, 3)
            ? state.cadPlacement.correspondence.originOffsetE57Meters.slice()
            : [0, 0, 0],
          rotationOffsetDeg: Number.isFinite(state.cadPlacement.correspondence.rotationOffsetDeg)
            ? state.cadPlacement.correspondence.rotationOffsetDeg
            : 0,
          note: cleanString(state.cadPlacement.correspondence.note, 300) || ''
        } : null
      }
    } : {})
  };

  return { manifest, warnings };
}

export function isLegacyAlignmentObject(obj) {
  return Boolean(
    obj &&
    typeof obj === 'object' &&
    obj.app === 'ScanFlow' &&
    obj.schema !== PROJECT_SCHEMA &&
    isFiniteTuple(obj.matrix, 16) &&
    VALID_UNITS.has(obj.scanUnits)
  );
}

export function parseProjectManifest(raw) {
  let obj;
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { ok: false, error: 'File is not valid JSON.' };
  }
  if (!obj || typeof obj !== 'object') return { ok: false, error: 'Invalid project file format.' };
  if (obj.app !== 'ScanFlow') return { ok: false, error: 'This JSON file is not a ScanFlow project or alignment file.' };

  if (isLegacyAlignmentObject(obj)) {
    return { ok: true, kind: 'legacy-alignment', data: obj };
  }

  if (obj.schema !== PROJECT_SCHEMA) {
    return { ok: false, error: `Unsupported ScanFlow project schema "${obj.schema || 'unknown'}".` };
  }
  if (obj.manifestVersion !== 1) {
    return { ok: false, error: `Unsupported ScanFlow project manifest version ${obj.manifestVersion}.` };
  }

  if (obj.alignment != null) {
    if (!isFiniteTuple(obj.alignment.matrix, 16)) {
      return { ok: false, error: 'Project alignment matrix is missing or malformed.' };
    }
    if (obj.alignment.scanUnits && !VALID_UNITS.has(obj.alignment.scanUnits)) {
      return { ok: false, error: `Unsupported scan unit "${obj.alignment.scanUnits}" in project manifest.` };
    }
  }

  // Defense-in-depth: strip any credential-looking fields and sanitize URLs on load
  const sanitizeRef = ref => {
    if (!ref || typeof ref !== 'object') return null;
    const source = ref.source && typeof ref.source === 'object' ? { ...ref.source } : { type: 'local', url: null, shareUrlIncluded: false };
    delete source.apiKey;
    delete source.token;
    delete source.authorization;
    delete source.password;
    delete source.credentials;
    if (source.url) {
      const cleaned = sanitizeUrlForManifest(source.url);
      source.url = cleaned.url;
      source.shareUrlIncluded = Boolean(cleaned.url);
    } else {
      source.url = null;
      source.shareUrlIncluded = false;
    }
    return { ...ref, source };
  };

  const sanitized = {
    ...obj,
    model: sanitizeRef(obj.model),
    cloud: sanitizeRef(obj.cloud)
  };
  delete sanitized.credentials;
  delete sanitized.apiKeys;
  delete sanitized.tokens;

  return { ok: true, kind: 'project', manifest: sanitized };
}

/* ---------- Source-file identity comparison (detects changed geometry before applying alignment) ---------- */

export function compareFileIdentity(expectedRef, actualIdentity, actualName = null, actualSize = null) {
  if (!expectedRef) return { status: 'unknown', reasons: [] };
  const expId = expectedRef.identity || {};
  const expName = expId.name || expectedRef.name || null;
  const expSize = Number.isFinite(expId.size) ? expId.size : (Number.isFinite(expectedRef.size) ? expectedRef.size : null);
  const expHash = expId.contentHash || null;
  const expEtag = expId.etag || null;

  const actName = actualIdentity?.name || actualName || null;
  const actSize = Number.isFinite(actualIdentity?.size) ? actualIdentity.size : (Number.isFinite(actualSize) ? actualSize : null);
  const actHash = actualIdentity?.contentHash || null;
  const actEtag = actualIdentity?.etag || null;

  const reasons = [];

  if (expHash && actHash) {
    if (expHash !== actHash) {
      reasons.push('File content fingerprint differs from the file saved in this project.');
      if (expSize != null && actSize != null && expSize !== actSize) {
        reasons.push(`File size changed (${expSize.toLocaleString()} bytes saved vs ${actSize.toLocaleString()} bytes loaded).`);
      }
      return { status: 'changed', reasons, expectedName: expName, actualName: actName };
    }
    if (expSize != null && actSize != null && expSize !== actSize) {
      reasons.push(`File size changed (${expSize.toLocaleString()} bytes saved vs ${actSize.toLocaleString()} bytes loaded).`);
      return { status: 'changed', reasons, expectedName: expName, actualName: actName };
    }
    if (expName && actName && expName !== actName) {
      reasons.push(`File was renamed (${expName} → ${actName}), but content matches.`);
      return { status: 'probable', reasons, expectedName: expName, actualName: actName };
    }
    return { status: 'exact', reasons: [], expectedName: expName, actualName: actName };
  }

  if (expSize != null && actSize != null && expSize !== actSize) {
    reasons.push(`File size changed (${expSize.toLocaleString()} bytes saved vs ${actSize.toLocaleString()} bytes loaded).`);
    return { status: 'changed', reasons, expectedName: expName, actualName: actName };
  }

  if (expEtag && actEtag && expEtag !== actEtag) {
    reasons.push(`Remote version tag (ETag) changed since the project was saved.`);
    return { status: 'changed', reasons, expectedName: expName, actualName: actName };
  }

  if (expName && actName && expName !== actName) {
    reasons.push(`Filename differs (${expName} saved vs ${actName} loaded).`);
    return { status: 'changed', reasons, expectedName: expName, actualName: actName };
  }

  if (expName && actName && expName === actName && expSize != null && actSize === expSize) {
    return { status: 'probable', reasons: [], expectedName: expName, actualName: actName };
  }

  return { status: 'unknown', reasons: ['Not enough file identity metadata to verify exact match.'], expectedName: expName, actualName: actName };
}
