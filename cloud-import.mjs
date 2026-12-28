// Extensible cloud-share import engine for ScanFlow (browser + Node ES module).
// Never bypasses provider access controls or sends private links to third-party proxies.

export const CLOUD_ERROR_CODES = Object.freeze({
  INVALID_URL: 'INVALID_URL',
  UNSUPPORTED_PROTOCOL: 'UNSUPPORTED_PROTOCOL',
  UNSUPPORTED_PROVIDER: 'UNSUPPORTED_PROVIDER',
  AUTODESK_VIEWER_ONLY: 'AUTODESK_VIEWER_ONLY',
  CORS_BLOCKED: 'CORS_BLOCKED',
  AUTH_REQUIRED: 'AUTH_REQUIRED',
  PASSWORD_PROTECTED: 'PASSWORD_PROTECTED',
  DOWNLOAD_DISABLED: 'DOWNLOAD_DISABLED',
  NOT_FOUND_OR_EXPIRED: 'NOT_FOUND_OR_EXPIRED',
  HTML_VIEWER_PAGE: 'HTML_VIEWER_PAGE',
  INVALID_CONTENT: 'INVALID_CONTENT',
  UNSUPPORTED_FORMAT: 'UNSUPPORTED_FORMAT',
  SIZE_LIMIT: 'SIZE_LIMIT',
  ABORTED: 'ABORTED',
  NETWORK_ERROR: 'NETWORK_ERROR',
  CONNECTOR_ERROR: 'CONNECTOR_ERROR'
});

export class CloudImportError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'CloudImportError';
    this.code = code;
    this.provider = extra.provider || null;
    this.status = extra.status ?? null;
    this.manualUrl = extra.manualUrl || null;
    this.retryable = Boolean(extra.retryable);
    this.details = extra.details || null;
  }
}

export const MODEL_EXTENSIONS = new Set(['ifc', 'glb', 'gltf', 'obj', 'stl']);
export const SCAN_EXTENSIONS = new Set(['e57', 'las', 'laz', 'ply', 'pts', 'xyz', 'txt', 'csv', 'asc']);
export const PROJECT_EXTENSIONS = new Set(['json']);

const FORMAT_HELP = [
  [/\.(rcp|rcs)$/i, 'scan', 'Browsers cannot read ReCap RCP or RCS files. Export the scan as E57 in ReCap.'],
  [/\.(dwg|dxf)$/i, 'model', 'Browsers cannot read DWG or DXF geometry directly. Export the model as IFC2x3.'],
  [/\.(ifczip|zip)$/i, 'model', 'Compressed archives are not opened directly. Unzip the file and open the model or scan inside.'],
  [/\.(rvt|nwd|nwc|smlx|stp|step|kss|sdnf|sdn)$/i, 'model', 'This CAD format is not supported in the browser. Export the model as IFC2x3.'],
  [/\.ptx$/i, 'scan', 'PTX is not supported. Export the scan as E57 or PTS.']
];

const DEFAULT_OPFS_THRESHOLD = 64 * 1024 * 1024; // 64 MB
const LAZ_MAX_BYTES = 1.5e9;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024 * 1024; // 4 GB

/* ---------- URL, filename and format helpers ---------- */

export function parseHttpUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) throw new CloudImportError(CLOUD_ERROR_CODES.INVALID_URL, 'Enter a cloud share link or direct HTTPS file URL.');
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new CloudImportError(CLOUD_ERROR_CODES.INVALID_URL, 'That does not look like a valid URL. Include https:// at the start.');
  }
  const proto = url.protocol.toLowerCase();
  const isLoopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (proto !== 'https:' && !(proto === 'http:' && isLoopback)) {
    throw new CloudImportError(
      CLOUD_ERROR_CODES.UNSUPPORTED_PROTOCOL,
      proto === 'http:'
        ? 'Insecure http:// links are blocked. Use an https:// URL.'
        : `Unsupported link protocol "${proto}". Only https:// URLs are allowed.`
    );
  }
  return url;
}

export function sanitizeFilename(name, fallback = 'cloud-file') {
  if (!name || typeof name !== 'string') return fallback;
  const base = name.split(/[\\/]/).pop() || '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, '_').trim();
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : fallback;
}

export function parseContentDisposition(header) {
  if (!header || typeof header !== 'string') return null;
  // RFC 5987 filename*=UTF-8''...
  const star = header.match(/filename\*\s*=\s*(?:UTF-8''|utf-8''|[^']*''?)([^;\r\n]+)/i);
  if (star && star[1]) {
    const raw = star[1].trim().replace(/^"(.*)"$/, '$1');
    try {
      return sanitizeFilename(decodeURIComponent(raw), null);
    } catch {
      return sanitizeFilename(raw, null);
    }
  }
  const quoted = header.match(/filename\s*=\s*"([^"]+)"/i);
  if (quoted && quoted[1]) return sanitizeFilename(quoted[1], null);
  const plain = header.match(/filename\s*=\s*([^;\r\n]+)/i);
  if (plain && plain[1]) return sanitizeFilename(plain[1].trim(), null);
  return null;
}

export function filenameFromUrl(url) {
  try {
    const u = url instanceof URL ? url : new URL(url);
    const segs = u.pathname.split('/').filter(Boolean);
    if (!segs.length) return null;
    const last = decodeURIComponent(segs[segs.length - 1]);
    if (!last || !last.includes('.')) return null;
    // Ignore generic web endpoints like view, download, index.html
    if (/^(view|download|edit|preview|share|open|uc|index\.html?)$/i.test(last)) return null;
    return sanitizeFilename(last, null);
  } catch {
    return null;
  }
}

export function detectFormatFromName(name) {
  if (!name || typeof name !== 'string') return { kind: 'unknown', ext: '', format: null };
  const lower = name.toLowerCase();
  if (/\.scanflow\.json$/i.test(lower)) return { kind: 'project', ext: 'json', format: 'scanflow-project' };
  for (const [re, target, msg] of FORMAT_HELP) {
    if (re.test(lower)) {
      const ext = lower.split('.').pop();
      return { kind: 'unsupported', ext, format: ext, target, helpMessage: msg };
    }
  }
  const m = lower.match(/\.([a-z0-9]{1,8})$/);
  const ext = m ? m[1] : '';
  if (MODEL_EXTENSIONS.has(ext)) return { kind: 'model', ext, format: ext };
  if (SCAN_EXTENSIONS.has(ext)) return { kind: 'scan', ext, format: ext };
  if (PROJECT_EXTENSIONS.has(ext)) return { kind: 'project', ext: 'json', format: 'json' };
  return { kind: 'unknown', ext, format: null };
}

/* ---------- Provider adapters ---------- */

function matchAutodesk(url) {
  const h = url.hostname.toLowerCase();
  return (
    h === 'autode.sk' ||
    h === 'drive.autodesk.com' ||
    h === 'ard.autodesk.com' ||
    h.endsWith('.autodesk360.com') ||
    h === 'autodesk360.com' ||
    h === 'acc.autodesk.com' ||
    h === 'docs.b360.autodesk.com' ||
    h === 'bim360.autodesk.com'
  );
}

function resolveAutodesk(url) {
  const h = url.hostname.toLowerCase();
  const isShort = h === 'autode.sk';
  const shareMatch = url.pathname.match(/\/([^/]+)\/shares\/([A-Za-z0-9_-]+)/i) || url.pathname.match(/\/shares\/(?:public\/)?([A-Za-z0-9_-]+)/i);
  const shareId = shareMatch ? shareMatch[shareMatch.length - 1] : null;
  const label = isShort ? 'Autodesk Drive (short link)' : h.includes('acc.') || h.includes('b360') ? 'Autodesk Construction Cloud' : 'Autodesk Drive';
  return {
    provider: 'autodesk-drive',
    providerLabel: label,
    originalUrl: url.toString(),
    downloadUrl: null,
    manualDownloadUrl: url.toString(),
    sharePageUrl: url.toString(),
    fileId: shareId,
    filenameHint: null,
    directFetchSupported: false,
    connectorFetchSupported: false,
    viewerOnly: true,
    canProbeRedirectOnly: isShort,
    limitations:
      'Autodesk Drive public share links open an interactive web viewer rather than a public direct-download endpoint, and Autodesk blocks cross-origin browser requests (CORS). Open the share page to download the original file (if the owner enabled downloads), then import it locally — or paste an authorized APS pre-signed S3 download URL.'
  };
}

function matchGoogleDrive(url) {
  const h = url.hostname.toLowerCase();
  return h === 'drive.google.com' || h === 'drive.usercontent.google.com' || (h === 'docs.google.com' && /^\/uc\b/i.test(url.pathname));
}

function extractGoogleDriveId(url) {
  const path = url.pathname;
  if (/\/folders\//i.test(path)) return { folder: true, id: null };
  const m = path.match(/\/file\/d\/([a-zA-Z0-9_-]{10,})/) || path.match(/\/d\/([a-zA-Z0-9_-]{10,})/);
  if (m) return { folder: false, id: m[1] };
  const qId = url.searchParams.get('id');
  if (qId && /^[a-zA-Z0-9_-]{10,}$/.test(qId)) return { folder: false, id: qId };
  return { folder: false, id: null };
}

function resolveGoogleDrive(url, opts = {}) {
  const parsed = extractGoogleDriveId(url);
  if (parsed.folder) {
    throw new CloudImportError(
      CLOUD_ERROR_CODES.UNSUPPORTED_FORMAT,
      'That Google Drive link points to a folder. Share an individual model or point-cloud file link instead.',
      { provider: 'google-drive', manualUrl: url.toString() }
    );
  }
  if (!parsed.id) {
    throw new CloudImportError(
      CLOUD_ERROR_CODES.INVALID_URL,
      'Could not find a Google Drive file ID in that link. Copy a direct file share link from Google Drive.',
      { provider: 'google-drive', manualUrl: url.toString() }
    );
  }
  const id = parsed.id;
  const resourceKey = url.searchParams.get('resourcekey');
  const dlParams = new URLSearchParams({ id, export: 'download', confirm: 't' });
  if (resourceKey) dlParams.set('resourcekey', resourceKey);
  const directUserDownload = `https://drive.usercontent.google.com/download?${dlParams.toString()}`;
  const sharePageUrl = `https://drive.google.com/file/d/${encodeURIComponent(id)}/view${resourceKey ? `?resourcekey=${encodeURIComponent(resourceKey)}` : ''}`;
  const apiKey = typeof opts.googleApiKey === 'string' && opts.googleApiKey.trim() ? opts.googleApiKey.trim() : null;
  let apiMetaUrl = null;
  let apiDownloadUrl = null;
  if (apiKey) {
    const metaParams = new URLSearchParams({
      fields: 'id,name,size,mimeType,md5Checksum,modifiedTime,capabilities/canDownload',
      supportsAllDrives: 'true',
      key: apiKey
    });
    const mediaParams = new URLSearchParams({ alt: 'media', supportsAllDrives: 'true', key: apiKey });
    apiMetaUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?${metaParams.toString()}`;
    apiDownloadUrl = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?${mediaParams.toString()}`;
  }
  return {
    provider: 'google-drive',
    providerLabel: 'Google Drive',
    originalUrl: url.toString(),
    downloadUrl: apiDownloadUrl || directUserDownload,
    apiMetaUrl,
    apiDownloadUrl,
    resourceKey: resourceKey || null,
    manualDownloadUrl: directUserDownload,
    sharePageUrl,
    fileId: id,
    filenameHint: null,
    directFetchSupported: Boolean(apiKey),
    connectorFetchSupported: true,
    viewerOnly: false,
    limitations: apiKey
      ? 'Using the session-only Google Drive API key (never saved or exported) for CORS-enabled public file retrieval.'
      : 'Google Drive blocks cross-origin browser fetch() requests (CORS) and shows a virus-scan confirmation page for large files. Use the optional local connector for direct streaming, provide a session-only Google Drive API key, or click Download in Browser and import the file.'
  };
}

function matchDropbox(url) {
  const h = url.hostname.toLowerCase();
  return h === 'www.dropbox.com' || h === 'dropbox.com' || h === 'dl.dropboxusercontent.com' || h === 'dl.dropbox.com';
}

function resolveDropbox(url) {
  const out = new URL(url.toString());
  const h = out.hostname.toLowerCase();
  if (/\/scl\/fo\//i.test(out.pathname) || /\/sh\//i.test(out.pathname)) {
    throw new CloudImportError(
      CLOUD_ERROR_CODES.UNSUPPORTED_FORMAT,
      'That Dropbox link points to a folder. Share an individual model or point-cloud file link instead.',
      { provider: 'dropbox', manualUrl: url.toString() }
    );
  }
  if (h === 'www.dropbox.com' || h === 'dropbox.com') {
    out.searchParams.delete('raw');
    out.searchParams.set('dl', '1');
  }
  const filenameHint = filenameFromUrl(out);
  return {
    provider: 'dropbox',
    providerLabel: 'Dropbox',
    originalUrl: url.toString(),
    downloadUrl: out.toString(),
    manualDownloadUrl: out.toString(),
    sharePageUrl: url.toString(),
    fileId: null,
    filenameHint,
    directFetchSupported: h === 'dl.dropboxusercontent.com',
    connectorFetchSupported: true,
    viewerOnly: false,
    limitations:
      'Dropbox share links redirect to content hosts that typically block cross-origin browser fetch() (CORS). Use the optional local connector for direct streaming, or download via the browser and import locally.'
  };
}

function matchOneDrive(url) {
  const h = url.hostname.toLowerCase();
  return h === '1drv.ms' || h === 'onedrive.live.com' || h.endsWith('.sharepoint.com');
}

function resolveOneDrive(url) {
  const out = new URL(url.toString());
  const h = out.hostname.toLowerCase();
  let downloadUrl = out.toString();
  if (h === 'onedrive.live.com') {
    if (out.pathname === '/embed' || out.pathname === '/redir' || out.pathname === '/view.aspx') {
      out.pathname = '/download';
    } else {
      out.searchParams.set('download', '1');
    }
    downloadUrl = out.toString();
  } else if (h.endsWith('.sharepoint.com')) {
    out.searchParams.set('download', '1');
    downloadUrl = out.toString();
  }
  return {
    provider: 'onedrive',
    providerLabel: h.endsWith('.sharepoint.com') ? 'OneDrive / SharePoint' : 'Microsoft OneDrive',
    originalUrl: url.toString(),
    downloadUrl,
    manualDownloadUrl: downloadUrl,
    sharePageUrl: url.toString(),
    fileId: null,
    filenameHint: filenameFromUrl(out),
    directFetchSupported: false,
    connectorFetchSupported: true,
    viewerOnly: false,
    limitations:
      'OneDrive and SharePoint share links block cross-origin browser fetch() (CORS) and may require Microsoft sign-in. Anonymous public download links can stream via the optional local connector; authenticated or restricted links should be downloaded in your browser and imported locally.'
  };
}

function resolveDirectHttps(url) {
  const h = url.hostname.toLowerCase();
  let label = 'Direct HTTPS';
  if (/\.s3[.-].*\.amazonaws\.com$/i.test(h) || h === 's3.amazonaws.com') {
    label = url.searchParams.has('X-Amz-Signature') || url.searchParams.has('Signature')
      ? 'Direct HTTPS (Signed S3 / APS)'
      : 'Direct HTTPS (Amazon S3)';
  } else if (h.endsWith('.r2.cloudflarestorage.com')) label = 'Direct HTTPS (Cloudflare R2)';
  else if (h === 'storage.googleapis.com' || h.endsWith('.storage.googleapis.com')) label = 'Direct HTTPS (Google Cloud Storage)';
  else if (h.endsWith('.blob.core.windows.net')) label = 'Direct HTTPS (Azure Blob)';
  else if (h === 'raw.githubusercontent.com' || h === 'objects.githubusercontent.com') label = 'Direct HTTPS (GitHub)';
  return {
    provider: 'direct-https',
    providerLabel: label,
    originalUrl: url.toString(),
    downloadUrl: url.toString(),
    manualDownloadUrl: url.toString(),
    sharePageUrl: url.toString(),
    fileId: null,
    filenameHint: filenameFromUrl(url),
    directFetchSupported: true,
    connectorFetchSupported: true,
    viewerOnly: false,
    limitations: 'Requires the host to allow cross-origin browser reads (CORS) unless using the optional local connector.'
  };
}

export const PROVIDERS = [
  { id: 'autodesk-drive', label: 'Autodesk Drive', match: matchAutodesk, resolve: resolveAutodesk },
  { id: 'google-drive', label: 'Google Drive', match: matchGoogleDrive, resolve: resolveGoogleDrive },
  { id: 'dropbox', label: 'Dropbox', match: matchDropbox, resolve: resolveDropbox },
  { id: 'onedrive', label: 'Microsoft OneDrive', match: matchOneDrive, resolve: resolveOneDrive },
  { id: 'direct-https', label: 'Direct HTTPS', match: () => true, resolve: resolveDirectHttps }
];

export function registerProvider(adapter) {
  if (!adapter || !adapter.id || typeof adapter.match !== 'function' || typeof adapter.resolve !== 'function') {
    throw new Error('Provider adapter must define id, match(url), and resolve(url, opts).');
  }
  const idx = PROVIDERS.findIndex(p => p.id === adapter.id);
  if (idx >= 0) PROVIDERS[idx] = adapter;
  else PROVIDERS.splice(Math.max(0, PROVIDERS.length - 1), 0, adapter);
}

export function detectProvider(rawUrl) {
  const url = parseHttpUrl(rawUrl);
  for (const adapter of PROVIDERS) {
    if (adapter.match(url)) return adapter;
  }
  throw new CloudImportError(CLOUD_ERROR_CODES.UNSUPPORTED_PROVIDER, 'No cloud provider adapter matched this URL.');
}

export function resolveShareUrl(rawUrl, opts = {}) {
  const url = parseHttpUrl(rawUrl);
  const adapter = detectProvider(url);
  return adapter.resolve(url, opts);
}

/* ---------- Binary & text content validation ---------- */

function decodeAsciiPrefix(bytes, maxLen = 4096) {
  const slice = bytes.subarray(0, Math.min(bytes.length, maxLen));
  let s = '';
  for (let i = 0; i < slice.length; i++) s += String.fromCharCode(slice[i]);
  return s;
}

function stripBom(str) {
  return str.replace(/^\uFEFF/, '').replace(/^\xEF\xBB\xBF/, '');
}

export function looksLikeHtml(bytes) {
  if (!bytes || !bytes.length) return false;
  const text = stripBom(decodeAsciiPrefix(bytes, 2048)).trimStart().toLowerCase();
  if (!text) return false;
  if (
    text.startsWith('<!doctype html') ||
    text.startsWith('<html') ||
    text.startsWith('<head') ||
    text.startsWith('<body') ||
    text.startsWith('<script') ||
    text.startsWith('<meta') ||
    (text.startsWith('<!--') && /<html|<head|<body|<script|<title/i.test(text))
  ) {
    return true;
  }
  return /^<\?xml[\s\S]{0,120}<html/i.test(text);
}

function inspectHtmlClue(bytes) {
  const text = decodeAsciiPrefix(bytes, 4096).toLowerCase();
  if (/password|passcode|enter password|incorrect password/.test(text)) {
    return { code: CLOUD_ERROR_CODES.PASSWORD_PROTECTED, message: 'This share link is password-protected. Open it in your browser, enter the password, download the file, and import it locally.' };
  }
  if (/sign in|log in|accounts\.google|accounts\.autodesk|login\.microsoftonline|access denied|request access|you need access/.test(text)) {
    return { code: CLOUD_ERROR_CODES.AUTH_REQUIRED, message: 'This cloud link requires sign-in or permission from the owner. Open it in your browser to verify access and download the file.' };
  }
  if (/expired|no longer available|deleted|not found|404|item might not exist/.test(text)) {
    return { code: CLOUD_ERROR_CODES.NOT_FOUND_OR_EXPIRED, message: 'This cloud link appears to be expired, removed, or unavailable.' };
  }
  if (/virus scan warning|can't scan this file for viruses|too large for google to scan/.test(text)) {
    return { code: CLOUD_ERROR_CODES.HTML_VIEWER_PAGE, message: 'Google Drive returned a large-file virus-scan confirmation page instead of the file bytes. Use the optional local connector or click Download in Browser.' };
  }
  return {
    code: CLOUD_ERROR_CODES.HTML_VIEWER_PAGE,
    message: 'The link returned an HTML web viewer or landing page instead of the original file. Use a direct download URL or download the file in your browser and import it locally.'
  };
}

export function validateFileHeaderBytes(bytes, hint = {}, totalSize = null) {
  if (!bytes || !bytes.length) {
    return { ok: false, code: CLOUD_ERROR_CODES.INVALID_CONTENT, reason: 'The downloaded file is empty (0 bytes).' };
  }

  if (looksLikeHtml(bytes)) {
    const clue = inspectHtmlClue(bytes);
    return { ok: false, isHtml: true, code: clue.code, reason: clue.message };
  }

  const head = stripBom(decodeAsciiPrefix(bytes, 4096));
  const trimmed = head.trimStart();

  // Check magic bytes regardless of filename extension so extensionless URLs still work
  if (bytes.length >= 8 && head.slice(0, 8) === 'ASTM-E57') {
    return { ok: true, kind: 'scan', ext: 'e57', format: 'e57' };
  }
  if (bytes.length >= 4 && head.slice(0, 4) === 'LASF') {
    let ext = hint.ext === 'laz' ? 'laz' : 'las';
    if (bytes.length >= 105) {
      const pointFormat = bytes[104];
      // Bit 7 (0x80) set in LAS point data format indicates LAZ compression (laszip)
      if ((pointFormat & 0x80) !== 0) ext = 'laz';
      else if (hint.ext !== 'laz') ext = 'las';
    }
    return { ok: true, kind: 'scan', ext, format: ext };
  }
  if (bytes.length >= 4 && bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46) {
    return { ok: true, kind: 'model', ext: 'glb', format: 'glb' };
  }
  if (/^ISO-10303-21\s*;/i.test(trimmed)) {
    return { ok: true, kind: 'model', ext: 'ifc', format: 'ifc' };
  }
  if (/^ply\r?\n/i.test(trimmed)) {
    return { ok: true, kind: 'scan', ext: 'ply', format: 'ply' };
  }

  // ZIP / archive detection (PK\x03\x04) — reject with clear guidance
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05)) {
    return {
      ok: false,
      code: CLOUD_ERROR_CODES.UNSUPPORTED_FORMAT,
      reason: 'The downloaded file is a ZIP archive. Unzip it first and open the model or scan file inside.'
    };
  }

  // JSON check (glTF vs ScanFlow project/alignment vs API error payload)
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(decodeAsciiPrefix(bytes, Math.min(bytes.length, 65536)));
      if (parsed && typeof parsed === 'object') {
        if (parsed.app === 'ScanFlow') {
          const fmt = parsed.schema === 'scanflow.project.v1' ? 'scanflow-project' : 'scanflow-alignment';
          return { ok: true, kind: 'project', ext: 'json', format: fmt };
        }
        if (parsed.asset && typeof parsed.asset === 'object' && parsed.asset.version) {
          return { ok: true, kind: 'model', ext: 'gltf', format: 'gltf' };
        }
        if (parsed.error || parsed.developerMessage || parsed.error_summary) {
          const detail = parsed.error?.message || parsed.developerMessage || parsed.error_summary || 'Cloud provider returned an error response.';
          return { ok: false, code: CLOUD_ERROR_CODES.INVALID_CONTENT, reason: `Provider returned an API error instead of the file: ${detail}` };
        }
      }
    } catch {
      // Partial JSON (e.g. large glTF or project manifest truncated at 4KB peek)
      if (/"asset"\s*:\s*\{/.test(trimmed)) return { ok: true, kind: 'model', ext: 'gltf', format: 'gltf' };
      if (/"app"\s*:\s*"ScanFlow"/.test(trimmed)) return { ok: true, kind: 'project', ext: 'json', format: 'scanflow-project' };
      if (/"error"\s*:\s*\{|"developerMessage"\s*:/.test(trimmed)) {
        return { ok: false, code: CLOUD_ERROR_CODES.INVALID_CONTENT, reason: 'Provider returned a JSON error payload instead of the file.' };
      }
    }
  }

  // Hint-guided validation for formats without unique fixed magic bytes
  const expected = hint.ext ? hint.ext.toLowerCase() : '';
  if (expected === 'stl') {
    if (/^solid\b/i.test(trimmed)) return { ok: true, kind: 'model', ext: 'stl', format: 'stl' };
    if (bytes.length >= 84) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const triCount = dv.getUint32(80, true);
      if (totalSize == null || 84 + triCount * 50 === totalSize) {
        return { ok: true, kind: 'model', ext: 'stl', format: 'stl' };
      }
    }
    return { ok: false, code: CLOUD_ERROR_CODES.INVALID_CONTENT, reason: 'File does not look like a valid ASCII or binary STL file.' };
  }

  if (expected === 'obj') {
    if (/^(#|v\s|vn\s|vt\s|f\s|o\s|g\s|mtllib\s|usemtl\s)/m.test(head)) {
      return { ok: true, kind: 'model', ext: 'obj', format: 'obj' };
    }
    return { ok: false, code: CLOUD_ERROR_CODES.INVALID_CONTENT, reason: 'File does not contain valid OBJ mesh geometry.' };
  }

  if (['pts', 'xyz', 'txt', 'csv', 'asc'].includes(expected)) {
    // Reject obvious binary blobs containing NUL bytes
    const sampleLen = Math.min(bytes.length, 2048);
    let nulCount = 0;
    for (let i = 0; i < sampleLen; i++) if (bytes[i] === 0) nulCount++;
    if (nulCount > 4) {
      return { ok: false, code: CLOUD_ERROR_CODES.INVALID_CONTENT, reason: `File ends in .${expected} but contains binary data rather than text coordinates.` };
    }
    const lines = head.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const hasCoords = lines.some(l => {
      const parts = l.split(/[\s,;]+/);
      return parts.length >= 3 && parts.slice(0, 3).every(p => p !== '' && Number.isFinite(+p));
    });
    if (hasCoords) return { ok: true, kind: 'scan', ext: expected, format: expected };
    return { ok: false, code: CLOUD_ERROR_CODES.INVALID_CONTENT, reason: `No X Y Z coordinate rows were found in the .${expected} file.` };
  }

  // If the user/URL explicitly claimed a binary format with magic bytes (ifc, e57, las, laz, glb, ply) and it did NOT match above:
  if (['ifc', 'e57', 'las', 'laz', 'glb', 'ply'].includes(expected)) {
    return {
      ok: false,
      code: CLOUD_ERROR_CODES.INVALID_CONTENT,
      reason: `Downloaded file does not have a valid ${expected.toUpperCase()} header. It may be corrupted, truncated, or a provider error page.`
    };
  }

  // Fallback sniff for extensionless text point clouds or OBJ
  if (/^(v\s+-?\d|o\s+\S)/m.test(head) && /^f\s+\d/m.test(head)) {
    return { ok: true, kind: 'model', ext: 'obj', format: 'obj' };
  }
  const lines = head.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 30);
  const numericRows = lines.filter(l => {
    const parts = l.split(/[\s,;]+/);
    return parts.length >= 3 && parts.slice(0, 3).every(p => p !== '' && Number.isFinite(+p));
  });
  if (numericRows.length >= 3) {
    return { ok: true, kind: 'scan', ext: 'xyz', format: 'xyz' };
  }

  return {
    ok: false,
    code: CLOUD_ERROR_CODES.UNSUPPORTED_FORMAT,
    reason: 'Could not recognize a supported model (IFC, GLB, GLTF, OBJ, STL), scan (E57, LAS, LAZ, PLY, PTS, XYZ) or ScanFlow project format from the downloaded file.'
  };
}

export async function validateFileContent(file, hint = {}) {
  const headLen = Math.min(file.size, 65536);
  const bytes = new Uint8Array(await file.slice(0, headLen).arrayBuffer());
  return validateFileHeaderBytes(bytes, hint, file.size);
}

/* ---------- Fast file identity fingerprinting (works for multi-GB files) ---------- */

async function sha256Hex(bytes) {
  if (globalThis.crypto?.subtle) {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  }
  // Node.js fallback if globalThis.crypto.subtle is absent
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(bytes).digest('hex');
}

export async function computeFileIdentity(file, remoteMeta = null) {
  const size = Number(file?.size ?? 0);
  const sampleSize = 65536;
  const parts = [];
  const sizeBuf = new Uint8Array(8);
  new DataView(sizeBuf.buffer).setBigUint64(0, BigInt(Math.max(0, size)), true);
  parts.push(sizeBuf);

  if (file && typeof file.slice === 'function' && size > 0) {
    const headEnd = Math.min(size, sampleSize);
    parts.push(new Uint8Array(await file.slice(0, headEnd).arrayBuffer()));
    if (size > sampleSize * 2) {
      const midStart = Math.floor(size / 2 - sampleSize / 2);
      parts.push(new Uint8Array(await file.slice(midStart, midStart + sampleSize).arrayBuffer()));
    }
    if (size > sampleSize) {
      const tailStart = Math.max(headEnd, size - sampleSize);
      parts.push(new Uint8Array(await file.slice(tailStart, size).arrayBuffer()));
    }
  }

  const totalLen = parts.reduce((s, p) => s + p.byteLength, 0);
  const combined = new Uint8Array(totalLen);
  let off = 0;
  for (const p of parts) {
    combined.set(p, off);
    off += p.byteLength;
  }
  const contentHash = 'sha256-sample:' + (await sha256Hex(combined)).slice(0, 32);
  return {
    name: file?.name || remoteMeta?.filename || null,
    size,
    lastModified: Number.isFinite(file?.lastModified) ? file.lastModified : null,
    etag: remoteMeta?.etag || null,
    remoteLastModified: remoteMeta?.lastModified || null,
    contentHash
  };
}

/* ---------- IndexedDB metadata cache (browser-only, URL-hashed keys) ---------- */

const IDB_NAME = 'scanflow-cloud-meta';
const IDB_STORE = 'entries';

export class CloudMetaCache {
  constructor(ttlMs = 30 * 60 * 1000) {
    this.ttlMs = ttlMs;
    this._dbPromise = null;
  }

  get available() {
    return typeof indexedDB !== 'undefined';
  }

  _open() {
    if (!this.available) return Promise.resolve(null);
    if (!this._dbPromise) {
      this._dbPromise = new Promise(resolve => {
        try {
          const req = indexedDB.open(IDB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE, { keyPath: 'key' });
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return this._dbPromise;
  }

  async _key(url) {
    const enc = new TextEncoder().encode(String(url));
    return await sha256Hex(enc);
  }

  async get(url) {
    const db = await this._open();
    if (!db) return null;
    const key = await this._key(url);
    return new Promise(resolve => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => {
          const rec = req.result;
          if (!rec || Date.now() - rec.checkedAt > this.ttlMs) return resolve(null);
          resolve(rec.meta);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async set(url, meta) {
    const db = await this._open();
    if (!db) return;
    const key = await this._key(url);
    return new Promise(resolve => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put({ key, checkedAt: Date.now(), meta });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async clear() {
    const db = await this._open();
    if (!db) return;
    return new Promise(resolve => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

/* ---------- Opt-in recent cloud links store ---------- */

const RECENT_OPTIN_KEY = 'scanflow:recent-cloud-links:optin';
const RECENT_ITEMS_KEY = 'scanflow:recent-cloud-links:items';

export function isRecentLinksEnabled(storage = globalThis.localStorage) {
  try {
    return storage?.getItem(RECENT_OPTIN_KEY) === '1';
  } catch {
    return false;
  }
}

export function setRecentLinksEnabled(enabled, storage = globalThis.localStorage) {
  try {
    if (!storage) return;
    if (enabled) storage.setItem(RECENT_OPTIN_KEY, '1');
    else {
      storage.removeItem(RECENT_OPTIN_KEY);
      storage.removeItem(RECENT_ITEMS_KEY);
    }
  } catch {}
}

export function getRecentLinks(storage = globalThis.localStorage) {
  if (!isRecentLinksEnabled(storage)) return [];
  try {
    const arr = JSON.parse(storage.getItem(RECENT_ITEMS_KEY) || '[]');
    return Array.isArray(arr) ? arr.filter(x => x && typeof x.url === 'string') : [];
  } catch {
    return [];
  }
}

export function addRecentLink(entry, storage = globalThis.localStorage, maxItems = 8) {
  if (!isRecentLinksEnabled(storage) || !entry?.url) return;
  try {
    const list = getRecentLinks(storage).filter(x => x.url !== entry.url);
    list.unshift({
      url: entry.url,
      provider: entry.provider || 'direct-https',
      providerLabel: entry.providerLabel || 'Direct HTTPS',
      filename: entry.filename || null,
      kind: entry.kind || 'unknown',
      savedAt: new Date().toISOString()
    });
    storage.setItem(RECENT_ITEMS_KEY, JSON.stringify(list.slice(0, maxItems)));
  } catch {}
}

export function clearRecentLinks(storage = globalThis.localStorage) {
  try {
    storage?.removeItem(RECENT_ITEMS_KEY);
  } catch {}
}

/* ---------- OPFS disk-backed streaming sink for large files ---------- */

async function createOpfsWriter(filename) {
  if (!globalThis.navigator?.storage?.getDirectory) return null;
  try {
    const root = await globalThis.navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('scanflow-cloud-tmp', { create: true });
    const safe = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${sanitizeFilename(filename, 'download.bin')}`;
    const handle = await dir.getFileHandle(safe, { create: true });
    if (typeof handle.createWritable !== 'function') return null;
    const writable = await handle.createWritable();
    return {
      async write(chunk) {
        await writable.write(chunk);
      },
      async close() {
        await writable.close();
        const file = await handle.getFile();
        return {
          file,
          cleanup: async () => {
            try { await dir.removeEntry(safe); } catch {}
          }
        };
      },
      async abort() {
        try { await writable.abort(); } catch {}
        try { await dir.removeEntry(safe); } catch {}
      }
    };
  } catch {
    return null;
  }
}

/* ---------- HTTP error classification ---------- */

function mapHttpStatusError(status, provider, manualUrl, bodySnippet = '') {
  const lower = String(bodySnippet || '').toLowerCase();
  if (status === 401) {
    return new CloudImportError(
      CLOUD_ERROR_CODES.AUTH_REQUIRED,
      'This file requires authorization (HTTP 401). Sign in on the cloud provider and verify sharing permissions.',
      { provider, status, manualUrl }
    );
  }
  if (status === 403) {
    const disabled = /download.*disabled|cannot.*download|permission|forbidden/i.test(lower);
    return new CloudImportError(
      disabled ? CLOUD_ERROR_CODES.DOWNLOAD_DISABLED : CLOUD_ERROR_CODES.AUTH_REQUIRED,
      disabled
        ? 'Downloads appear to be restricted or disabled on this shared file (HTTP 403). Ask the owner to enable downloading or share a direct copy.'
        : 'Access denied (HTTP 403). Check that the link is shared with you and downloading is permitted.',
      { provider, status, manualUrl }
    );
  }
  if (status === 404 || status === 410) {
    return new CloudImportError(
      CLOUD_ERROR_CODES.NOT_FOUND_OR_EXPIRED,
      `The shared file was not found or the link has expired (HTTP ${status}).`,
      { provider, status, manualUrl }
    );
  }
  if (status === 429 || status >= 500) {
    return new CloudImportError(
      CLOUD_ERROR_CODES.NETWORK_ERROR,
      `The cloud host returned HTTP ${status}. Please retry in a moment.`,
      { provider, status, manualUrl, retryable: true }
    );
  }
  return new CloudImportError(
    CLOUD_ERROR_CODES.NETWORK_ERROR,
    `Download failed with HTTP ${status}.`,
    { provider, status, manualUrl, retryable: status >= 500 }
  );
}

function isAbortError(err) {
  return err && (err.name === 'AbortError' || err.code === CLOUD_ERROR_CODES.ABORTED);
}

/* ---------- Connector discovery ---------- */

export async function checkLocalConnector(connectorUrl = 'http://127.0.0.1:8091', opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  if (!fetchImpl || !connectorUrl) return { available: false };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 1200);
  try {
    const base = connectorUrl.replace(/\/+$/, '');
    const res = await fetchImpl(`${base}/health`, { signal: ctrl.signal, mode: 'cors' });
    if (!res.ok) return { available: false };
    const data = await res.json();
    if (data?.ok && data.service === 'scanflow-cloud-connector') {
      return { available: true, url: base, version: data.version || '1', maxBytes: data.maxBytes || DEFAULT_MAX_BYTES };
    }
    return { available: false };
  } catch {
    return { available: false };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- Probe remote file metadata ---------- */

export async function probeRemoteFile(rawUrl, opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const resolved = resolveShareUrl(rawUrl, opts);
  const connectorUrl = opts.connectorUrl ? opts.connectorUrl.replace(/\/+$/, '') : null;

  // Autodesk Drive viewer-only links: never attempt unauthorized download; optionally resolve autode.sk redirect via connector
  if (resolved.viewerOnly) {
    let resolvedTarget = null;
    if (connectorUrl && resolved.canProbeRedirectOnly) {
      try {
        const res = await fetchImpl(`${connectorUrl}/probe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: resolved.originalUrl }),
          signal: opts.signal
        });
        if (res.ok) {
          const info = await res.json();
          if (info?.finalUrl) resolvedTarget = info.finalUrl;
        }
      } catch {}
    }
    return {
      ...resolved,
      resolvedTargetUrl: resolvedTarget,
      filename: null,
      size: null,
      format: null,
      kind: 'unknown',
      acceptRanges: false,
      etag: null,
      lastModified: null,
      canDownloadDirectly: false,
      statusMessage: resolved.limitations
    };
  }

  // Google Drive official API metadata probe (when user supplies session-only API key)
  if (resolved.provider === 'google-drive' && resolved.apiMetaUrl) {
    try {
      const headers = resolved.resourceKey ? { 'X-Goog-Drive-Resource-Keys': `${resolved.fileId}/${resolved.resourceKey}` } : {};
      const res = await fetchImpl(resolved.apiMetaUrl, { headers, signal: opts.signal });
      if (!res.ok) throw mapHttpStatusError(res.status, resolved.provider, resolved.manualDownloadUrl, await res.text().catch(() => ''));
      const meta = await res.json();
      if (meta.capabilities && meta.capabilities.canDownload === false) {
        throw new CloudImportError(
          CLOUD_ERROR_CODES.DOWNLOAD_DISABLED,
          'The owner disabled downloads on this Google Drive file.',
          { provider: 'google-drive', status: 403, manualUrl: resolved.sharePageUrl }
        );
      }
      const filename = sanitizeFilename(meta.name, `gdrive-${resolved.fileId}`);
      const fmt = detectFormatFromName(filename);
      return {
        ...resolved,
        filename,
        size: meta.size != null ? Number(meta.size) : null,
        format: fmt.format,
        kind: fmt.kind,
        formatHelp: fmt.helpMessage || null,
        acceptRanges: true,
        etag: meta.md5Checksum || null,
        lastModified: meta.modifiedTime || null,
        contentType: meta.mimeType || null,
        canDownloadDirectly: true,
        transport: 'google-api'
      };
    } catch (e) {
      if (e instanceof CloudImportError) throw e;
      if (isAbortError(e)) throw new CloudImportError(CLOUD_ERROR_CODES.ABORTED, 'Probe canceled.', { provider: resolved.provider });
      throw new CloudImportError(CLOUD_ERROR_CODES.NETWORK_ERROR, `Could not query Google Drive metadata: ${e.message}`, {
        provider: resolved.provider,
        manualUrl: resolved.manualDownloadUrl,
        retryable: true
      });
    }
  }

  // Local connector probe (for Google Drive, Dropbox, OneDrive, or CORS-blocked HTTPS)
  if (connectorUrl && (!resolved.directFetchSupported || opts.preferConnector)) {
    const res = await fetchImpl(`${connectorUrl}/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: resolved.downloadUrl || resolved.originalUrl }),
      signal: opts.signal
    });
    const info = await res.json().catch(() => ({}));
    if (!res.ok || !info.ok) {
      const code = info.code || CLOUD_ERROR_CODES.CONNECTOR_ERROR;
      throw new CloudImportError(code, info.error || `Local connector probe failed (HTTP ${res.status}).`, {
        provider: resolved.provider,
        status: info.httpStatus ?? res.status,
        manualUrl: resolved.manualDownloadUrl,
        retryable: res.status >= 500
      });
    }
    const filename = sanitizeFilename(info.filename || resolved.filenameHint, null);
    const fmt = detectFormatFromName(filename || '');
    return {
      ...resolved,
      resolvedTargetUrl: info.finalUrl || resolved.downloadUrl,
      filename,
      size: Number.isFinite(info.size) ? info.size : null,
      format: fmt.format,
      kind: fmt.kind,
      formatHelp: fmt.helpMessage || null,
      acceptRanges: Boolean(info.acceptRanges),
      etag: info.etag || null,
      lastModified: info.lastModified || null,
      contentType: info.contentType || null,
      isHtml: Boolean(info.isHtml),
      canDownloadDirectly: !info.isHtml,
      transport: 'connector'
    };
  }

  // Direct browser HEAD probe (CORS-enabled Direct HTTPS)
  if (!resolved.directFetchSupported) {
    const fmt = detectFormatFromName(resolved.filenameHint || '');
    return {
      ...resolved,
      filename: resolved.filenameHint,
      size: null,
      format: fmt.format,
      kind: fmt.kind,
      formatHelp: fmt.helpMessage || null,
      acceptRanges: false,
      etag: null,
      lastModified: null,
      canDownloadDirectly: false,
      transport: 'manual',
      statusMessage: resolved.limitations
    };
  }

  try {
    const res = await fetchImpl(resolved.downloadUrl, { method: 'HEAD', mode: 'cors', redirect: 'follow', signal: opts.signal });
    if (!res.ok) {
      // Some hosts disallow HEAD (405/501) even though GET works; degrade gracefully
      if (res.status === 405 || res.status === 501) {
        const fmt = detectFormatFromName(resolved.filenameHint || '');
        return {
          ...resolved,
          filename: resolved.filenameHint,
          size: null,
          format: fmt.format,
          kind: fmt.kind,
          formatHelp: fmt.helpMessage || null,
          acceptRanges: false,
          etag: null,
          lastModified: null,
          canDownloadDirectly: true,
          transport: 'browser'
        };
      }
      throw mapHttpStatusError(res.status, resolved.provider, resolved.manualDownloadUrl);
    }
    const cdName = parseContentDisposition(res.headers.get('content-disposition'));
    const filename = sanitizeFilename(cdName || filenameFromUrl(res.url || resolved.downloadUrl) || resolved.filenameHint, null);
    const cl = res.headers.get('content-length');
    const size = cl != null && /^\d+$/.test(cl.trim()) ? Number(cl) : null;
    const ct = res.headers.get('content-type') || '';
    const isHtml = /^text\/html\b/i.test(ct);
    const fmt = detectFormatFromName(filename || '');
    return {
      ...resolved,
      resolvedTargetUrl: res.url || resolved.downloadUrl,
      filename,
      size,
      format: fmt.format,
      kind: fmt.kind,
      formatHelp: fmt.helpMessage || null,
      acceptRanges: /bytes/i.test(res.headers.get('accept-ranges') || ''),
      etag: res.headers.get('etag') || null,
      lastModified: res.headers.get('last-modified') || null,
      contentType: ct,
      isHtml,
      canDownloadDirectly: !isHtml,
      transport: 'browser'
    };
  } catch (e) {
    if (e instanceof CloudImportError) throw e;
    if (isAbortError(e)) throw new CloudImportError(CLOUD_ERROR_CODES.ABORTED, 'Check canceled.', { provider: resolved.provider });
    // In browsers, CORS failure throws TypeError('Failed to fetch')
    if (connectorUrl) {
      return probeRemoteFile(rawUrl, { ...opts, preferConnector: true });
    }
    throw new CloudImportError(
      CLOUD_ERROR_CODES.CORS_BLOCKED,
      'The browser could not read this link directly (CORS or network restriction). Start the optional local connector or download the file in your browser and import it locally.',
      { provider: resolved.provider, manualUrl: resolved.manualDownloadUrl, retryable: true }
    );
  }
}

/* ---------- Streaming cloud download with validation, OPFS, progress & Range resume ---------- */

export async function downloadCloudFile(rawUrl, opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const signal = opts.signal;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const opfsThreshold = opts.opfsThresholdBytes ?? DEFAULT_OPFS_THRESHOLD;
  const maxRetries = opts.maxRetries ?? 2;
  const connectorUrl = opts.connectorUrl ? opts.connectorUrl.replace(/\/+$/, '') : null;

  const resolved = resolveShareUrl(rawUrl, opts);

  if (resolved.viewerOnly) {
    throw new CloudImportError(
      CLOUD_ERROR_CODES.AUTODESK_VIEWER_ONLY,
      resolved.limitations,
      { provider: resolved.provider, manualUrl: resolved.manualDownloadUrl }
    );
  }

  let transport = 'browser';
  let requestUrl = resolved.downloadUrl;
  const baseHeaders = {};

  if (resolved.provider === 'google-drive' && resolved.apiDownloadUrl) {
    transport = 'google-api';
    requestUrl = resolved.apiDownloadUrl;
    if (resolved.resourceKey) baseHeaders['X-Goog-Drive-Resource-Keys'] = `${resolved.fileId}/${resolved.resourceKey}`;
  } else if (connectorUrl && (!resolved.directFetchSupported || opts.preferConnector)) {
    transport = 'connector';
    requestUrl = `${connectorUrl}/stream?url=${encodeURIComponent(resolved.downloadUrl || resolved.originalUrl)}`;
  } else if (!resolved.directFetchSupported) {
    throw new CloudImportError(
      CLOUD_ERROR_CODES.CORS_BLOCKED,
      resolved.limitations,
      { provider: resolved.provider, manualUrl: resolved.manualDownloadUrl }
    );
  }

  // Optional Google Drive API metadata check first so we get filename & download-disabled status cleanly
  let preFilename = resolved.filenameHint || null;
  let preEtag = null;
  let preLastModified = null;
  if (transport === 'google-api' && resolved.apiMetaUrl) {
    const meta = await probeRemoteFile(rawUrl, opts);
    preFilename = meta.filename || preFilename;
    preEtag = meta.etag || null;
    preLastModified = meta.lastModified || null;
    if (meta.formatHelp) {
      throw new CloudImportError(CLOUD_ERROR_CODES.UNSUPPORTED_FORMAT, meta.formatHelp, {
        provider: resolved.provider,
        manualUrl: resolved.manualDownloadUrl
      });
    }
  }

  const doRequest = async (urlToFetch, headers, useTransport) => {
    try {
      return await fetchImpl(urlToFetch, { method: 'GET', mode: 'cors', redirect: 'follow', headers, signal });
    } catch (err) {
      if (isAbortError(err)) throw new CloudImportError(CLOUD_ERROR_CODES.ABORTED, 'Download canceled.', { provider: resolved.provider });
      if (useTransport === 'browser' && connectorUrl) {
        return null; // Signal fallback to local connector
      }
      throw new CloudImportError(
        useTransport === 'browser' ? CLOUD_ERROR_CODES.CORS_BLOCKED : CLOUD_ERROR_CODES.NETWORK_ERROR,
        useTransport === 'browser'
          ? 'The browser blocked direct reading of this URL (CORS or network error). Use the optional local connector or download the file in your browser and import it locally.'
          : `Download interrupted: ${err?.message || 'network error'}.`,
        { provider: resolved.provider, manualUrl: resolved.manualDownloadUrl, retryable: true }
      );
    }
  };

  let res = await doRequest(requestUrl, baseHeaders, transport);
  if (res === null && connectorUrl) {
    transport = 'connector';
    requestUrl = `${connectorUrl}/stream?url=${encodeURIComponent(resolved.downloadUrl || resolved.originalUrl)}`;
    res = await doRequest(requestUrl, {}, transport);
  }

  if (!res.ok) {
    let snippet = '';
    try { snippet = (await res.text()).slice(0, 1024); } catch {}
    if (transport === 'connector') {
      try {
        const j = JSON.parse(snippet);
        if (j?.code && j?.error) {
          throw new CloudImportError(j.code, j.error, {
            provider: resolved.provider,
            status: j.httpStatus ?? res.status,
            manualUrl: resolved.manualDownloadUrl,
            retryable: res.status >= 500
          });
        }
      } catch (e) {
        if (e instanceof CloudImportError) throw e;
      }
    }
    throw mapHttpStatusError(res.status, resolved.provider, resolved.manualDownloadUrl, snippet);
  }

  const cdName = parseContentDisposition(res.headers.get('content-disposition'));
  const urlName = transport === 'connector' ? null : filenameFromUrl(res.url || requestUrl);
  let filename = sanitizeFilename(cdName || preFilename || urlName, null);
  const nameHint = detectFormatFromName(filename || '');
  if (nameHint.kind === 'unsupported') {
    res.body?.cancel?.().catch(() => {});
    throw new CloudImportError(CLOUD_ERROR_CODES.UNSUPPORTED_FORMAT, nameHint.helpMessage, {
      provider: resolved.provider,
      manualUrl: resolved.manualDownloadUrl
    });
  }

  const clHeader = res.headers.get('content-length');
  let total = clHeader != null && /^\d+$/.test(clHeader.trim()) ? Number(clHeader) : null;
  const acceptRanges = /bytes/i.test(res.headers.get('accept-ranges') || '');
  const etag = res.headers.get('etag') || preEtag;
  const lastModified = res.headers.get('last-modified') || preLastModified;

  if (total != null && total > maxBytes) {
    res.body?.cancel?.().catch(() => {});
    throw new CloudImportError(
      CLOUD_ERROR_CODES.SIZE_LIMIT,
      `This file is ${(total / 1e9).toFixed(2)} GB, which exceeds the ${(maxBytes / 1e9).toFixed(2)} GB download limit.`,
      { provider: resolved.provider, manualUrl: resolved.manualDownloadUrl }
    );
  }
  if (total != null && nameHint.ext === 'laz' && total > LAZ_MAX_BYTES) {
    res.body?.cancel?.().catch(() => {});
    throw new CloudImportError(
      CLOUD_ERROR_CODES.SIZE_LIMIT,
      'LAZ files over 1.5 GB do not fit in browser WebAssembly memory. Export the scan as LAS or E57, or split it.',
      { provider: resolved.provider, manualUrl: resolved.manualDownloadUrl }
    );
  }

  // Decide storage sink: OPFS disk streaming for large files in browsers, memory chunks otherwise
  let opfsWriter = null;
  if (opts.useOpfs !== false && total != null && total >= opfsThreshold) {
    opfsWriter = await createOpfsWriter(filename || 'cloud-file.bin');
  }
  const chunks = [];
  let loaded = 0;
  let peekBuf = new Uint8Array(0);
  let headerChecked = false;
  let detected = null;
  const t0 = Date.now();
  let lastReport = 0;

  const emitProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastReport < 80) return;
    lastReport = now;
    const elapsedSec = Math.max(0.001, (now - t0) / 1000);
    const bytesPerSec = loaded / elapsedSec;
    const fraction = total && total > 0 ? Math.min(1, loaded / total) : null;
    const etaSec = total && bytesPerSec > 0 ? Math.max(0, (total - loaded) / bytesPerSec) : null;
    onProgress({ loaded, total, fraction, bytesPerSec, etaSec, storage: opfsWriter ? 'opfs' : 'memory' });
  };

  const ingestChunk = async chunk => {
    loaded += chunk.byteLength;
    if (loaded > maxBytes) {
      throw new CloudImportError(
        CLOUD_ERROR_CODES.SIZE_LIMIT,
        `Download exceeded the ${(maxBytes / 1e9).toFixed(2)} GB limit and was stopped.`,
        { provider: resolved.provider, manualUrl: resolved.manualDownloadUrl }
      );
    }

    // Validate the initial bytes early so HTML viewer/error pages fail fast without downloading gigabytes
    if (!headerChecked) {
      const merged = new Uint8Array(Math.min(65536, peekBuf.byteLength + chunk.byteLength));
      merged.set(peekBuf, 0);
      merged.set(chunk.subarray(0, merged.byteLength - peekBuf.byteLength), peekBuf.byteLength);
      peekBuf = merged;
      if (peekBuf.byteLength >= 512 || (total != null && loaded >= total)) {
        headerChecked = true;
        if (looksLikeHtml(peekBuf)) {
          const clue = inspectHtmlClue(peekBuf);
          throw new CloudImportError(clue.code, clue.message, {
            provider: resolved.provider,
            manualUrl: resolved.manualDownloadUrl
          });
        }
        const earlyCheck = validateFileHeaderBytes(peekBuf, nameHint, total);
        if (!earlyCheck.ok && earlyCheck.code !== CLOUD_ERROR_CODES.UNSUPPORTED_FORMAT) {
          throw new CloudImportError(earlyCheck.code, earlyCheck.reason, {
            provider: resolved.provider,
            manualUrl: resolved.manualDownloadUrl
          });
        }
        if (earlyCheck.ok) {
          detected = earlyCheck;
          if (detected.ext === 'laz' && total != null && total > LAZ_MAX_BYTES) {
            throw new CloudImportError(
              CLOUD_ERROR_CODES.SIZE_LIMIT,
              'LAZ files over 1.5 GB do not fit in browser WebAssembly memory. Export as LAS or E57, or split it.',
              { provider: resolved.provider, manualUrl: resolved.manualDownloadUrl }
            );
          }
        }
      }
    }

    // Upgrade to OPFS mid-stream if total was unknown and download grows past opfsThreshold
    if (!opfsWriter && opts.useOpfs !== false && loaded >= opfsThreshold && chunks.length > 0) {
      const writer = await createOpfsWriter(filename || 'cloud-file.bin');
      if (writer) {
        opfsWriter = writer;
        for (const prev of chunks) await opfsWriter.write(prev);
        chunks.length = 0;
      }
    }

    if (opfsWriter) await opfsWriter.write(chunk);
    else chunks.push(chunk);
    emitProgress(false);
  };

  let activeRes = res;
  let retries = 0;

  try {
    while (true) {
      if (activeRes.body && typeof activeRes.body.getReader === 'function') {
        const reader = activeRes.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value && value.byteLength) await ingestChunk(value);
          }
          break; // stream completed cleanly
        } catch (err) {
          try { await reader.cancel(); } catch {}
          if (err instanceof CloudImportError) throw err;
          if (isAbortError(err) || signal?.aborted) {
            throw new CloudImportError(CLOUD_ERROR_CODES.ABORTED, 'Download canceled.', { provider: resolved.provider });
          }
          // Try Range resume if server supports byte ranges and we made progress
          if (acceptRanges && loaded > 0 && retries < maxRetries) {
            retries++;
            const resumeHeaders = { ...baseHeaders, Range: `bytes=${loaded}-` };
            if (etag) resumeHeaders['If-Range'] = etag;
            const resumed = await doRequest(requestUrl, resumeHeaders, transport);
            if (resumed && resumed.status === 206) {
              activeRes = resumed;
              continue;
            }
          }
          throw new CloudImportError(
            CLOUD_ERROR_CODES.NETWORK_ERROR,
            `Download interrupted at ${(loaded / 1e6).toFixed(1)} MB: ${err?.message || 'connection lost'}.`,
            { provider: resolved.provider, manualUrl: resolved.manualDownloadUrl, retryable: true }
          );
        }
      } else {
        const buf = new Uint8Array(await activeRes.arrayBuffer());
        await ingestChunk(buf);
        break;
      }
    }

    if (total != null && loaded < total) {
      throw new CloudImportError(
        CLOUD_ERROR_CODES.NETWORK_ERROR,
        `Download ended early (${loaded.toLocaleString()} of ${total.toLocaleString()} bytes received). Retry the transfer.`,
        { provider: resolved.provider, manualUrl: resolved.manualDownloadUrl, retryable: true }
      );
    }

    // Final validation on peek bytes (handles small files < 512 bytes)
    const finalCheck = validateFileHeaderBytes(peekBuf, nameHint, loaded);
    if (!finalCheck.ok) {
      throw new CloudImportError(finalCheck.code, finalCheck.reason, {
        provider: resolved.provider,
        manualUrl: resolved.manualDownloadUrl
      });
    }
    detected = finalCheck;

    // Ensure filename has the verified extension so ScanFlow's existing parsers route it cleanly
    if (!filename) filename = `cloud-import.${detected.ext}`;
    else if (!new RegExp(`\\.${detected.ext}$`, 'i').test(filename) && detectFormatFromName(filename).kind === 'unknown') {
      filename = `${filename}.${detected.ext}`;
    }

    let file;
    let cleanup = null;
    if (opfsWriter) {
      const closed = await opfsWriter.close();
      // Preserve verified filename on a File wrapper or properties if OPFS handle uses a temp name
      const rawFile = closed.file;
      file = rawFile.name === filename ? rawFile : new File([rawFile], filename, { type: rawFile.type || 'application/octet-stream', lastModified: rawFile.lastModified });
      cleanup = closed.cleanup;
    } else {
      file = new File(chunks, filename, { type: activeRes.headers.get('content-type') || 'application/octet-stream' });
      chunks.length = 0; // release chunk array references promptly
    }

    emitProgress(true);

    const remoteMeta = {
      url: resolved.originalUrl,
      provider: resolved.provider,
      providerLabel: resolved.providerLabel,
      filename,
      size: loaded,
      etag,
      lastModified,
      acceptRanges,
      transport
    };
    const identity = await computeFileIdentity(file, remoteMeta);

    if (opts.cache && typeof opts.cache.set === 'function') {
      opts.cache.set(resolved.originalUrl, {
        provider: resolved.provider,
        filename,
        size: loaded,
        etag,
        lastModified,
        acceptRanges,
        format: detected.format,
        kind: detected.kind
      }).catch(() => {});
    }

    return {
      file,
      filename,
      size: loaded,
      kind: detected.kind,
      ext: detected.ext,
      format: detected.format,
      provider: resolved.provider,
      providerLabel: resolved.providerLabel,
      transport,
      remoteMeta,
      identity,
      cleanup
    };
  } catch (err) {
    if (opfsWriter) await opfsWriter.abort();
    chunks.length = 0;
    throw err;
  }
}

/* ---------- Human-readable formatting helpers ---------- */

export function formatBytes(n) {
  if (!Number.isFinite(n) || n < 0) return 'Unknown size';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function formatSpeed(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '';
  if (bps < 1024 ** 2) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${(bps / 1024 ** 2).toFixed(1)} MB/s`;
}
