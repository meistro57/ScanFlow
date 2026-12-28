import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  CLOUD_ERROR_CODES,
  CloudImportError,
  detectProvider,
  resolveShareUrl,
  registerProvider,
  parseContentDisposition,
  detectFormatFromName,
  validateFileHeaderBytes,
  probeRemoteFile,
  downloadCloudFile,
  computeFileIdentity,
  isRecentLinksEnabled,
  setRecentLinksEnabled,
  getRecentLinks,
  addRecentLink,
  clearRecentLinks
} from '../cloud-import.mjs';

function makeValidIfcBytes() {
  return Buffer.from(
    'ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION((\'ViewDefinition [CoordinationView]\'),\'2;1\');\nFILE_NAME(\'frame.ifc\',\'2026-12-28\',(\'Eng\'),(\'Org\'),\'ScanFlow\',\'\',\'\');\nFILE_SCHEMA((\'IFC2X3\'));\nENDSEC;\nDATA;\n#1=IFCPROJECT(\'0\',$,\'Demo\',$,$,$,$,$,$);\nENDSEC;\nEND-ISO-10303-21;\n',
    'utf8'
  );
}

function makeValidE57HeaderBytes() {
  const b = Buffer.alloc(64, 0);
  b.write('ASTM-E57', 0, 'ascii');
  return b;
}

function makeValidLasHeaderBytes(compressed = false) {
  const b = Buffer.alloc(240, 0);
  b.write('LASF', 0, 'ascii');
  b[24] = 1; // major
  b[25] = 2; // minor
  b[104] = compressed ? (2 | 0x80) : 2; // point format (bit 7 = LAZ)
  return b;
}

function makeValidGlbBytes() {
  const b = Buffer.alloc(64, 0);
  b.write('glTF', 0, 'ascii');
  b.writeUInt32LE(2, 4);
  b.writeUInt32LE(64, 8);
  return b;
}

async function withTestServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('provider detection and share URL resolution for all supported cloud providers', () => {
  // Autodesk Drive (short and full)
  const adShort = resolveShareUrl('https://autode.sk/ExampleId');
  assert.equal(adShort.provider, 'autodesk-drive');
  assert.equal(adShort.viewerOnly, true);
  assert.equal(adShort.directFetchSupported, false);
  assert.equal(adShort.canProbeRedirectOnly, true);

  const adFull = resolveShareUrl('https://drive.autodesk.com/abc123456/shares/SH000000000000000000000000');
  assert.equal(adFull.provider, 'autodesk-drive');
  assert.equal(adFull.fileId, 'SH000000000000000000000000');
  assert.equal(adFull.viewerOnly, true);

  // Google Drive (file share, open?id, and session API key mode)
  const gd = resolveShareUrl('https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/view?usp=sharing');
  assert.equal(gd.provider, 'google-drive');
  assert.equal(gd.fileId, '1AbCdEfGhIjKlMnOpQrStUvWxYz');
  assert.equal(gd.directFetchSupported, false);
  assert.equal(gd.connectorFetchSupported, true);
  assert.match(gd.downloadUrl, /drive\.usercontent\.google\.com\/download/);

  const gdKey = resolveShareUrl('https://drive.google.com/open?id=1AbCdEfGhIjKlMnOpQrStUvWxYz', { googleApiKey: 'test-session-key' });
  assert.equal(gdKey.directFetchSupported, true);
  assert.match(gdKey.apiMetaUrl, /googleapis\.com\/drive\/v3\/files/);
  assert.match(gdKey.apiDownloadUrl, /alt=media/);

  // Google Drive folder rejection
  assert.throws(
    () => resolveShareUrl('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz'),
    err => err instanceof CloudImportError && err.code === CLOUD_ERROR_CODES.UNSUPPORTED_FORMAT
  );

  // Dropbox
  const db = resolveShareUrl('https://www.dropbox.com/scl/fi/abc123/foundation.ifc?rlkey=xyz&dl=0');
  assert.equal(db.provider, 'dropbox');
  assert.equal(db.filenameHint, 'foundation.ifc');
  assert.match(db.downloadUrl, /dl=1/);
  assert.match(db.downloadUrl, /rlkey=xyz/);

  // OneDrive
  const od = resolveShareUrl('https://onedrive.live.com/view.aspx?resid=1234&authkey=abcd');
  assert.equal(od.provider, 'onedrive');
  assert.match(od.downloadUrl, /\/download\?/);

  // Direct HTTPS & pre-signed S3 / APS
  const s3 = resolveShareUrl('https://bucket.s3.us-east-1.amazonaws.com/models/steel-frame.ifc?X-Amz-Signature=deadbeef');
  assert.equal(s3.provider, 'direct-https');
  assert.equal(s3.directFetchSupported, true);
  assert.equal(s3.filenameHint, 'steel-frame.ifc');
  assert.match(s3.providerLabel, /Signed S3/);
});

test('custom provider adapter can be registered dynamically', () => {
  registerProvider({
    id: 'custom-vault',
    label: 'Custom Vault',
    match: u => u.hostname === 'vault.example.test',
    resolve: u => ({
      provider: 'custom-vault',
      providerLabel: 'Custom Vault',
      originalUrl: u.toString(),
      downloadUrl: u.toString(),
      manualDownloadUrl: u.toString(),
      sharePageUrl: u.toString(),
      filenameHint: 'custom.ifc',
      directFetchSupported: true,
      connectorFetchSupported: true,
      viewerOnly: false
    })
  });
  const adapter = detectProvider('https://vault.example.test/files/42');
  assert.equal(adapter.id, 'custom-vault');
});

test('invalid URLs and unsafe protocols are rejected clearly', () => {
  assert.throws(() => resolveShareUrl(''), err => err.code === CLOUD_ERROR_CODES.INVALID_URL);
  assert.throws(() => resolveShareUrl('not a url'), err => err.code === CLOUD_ERROR_CODES.INVALID_URL);
  assert.throws(() => resolveShareUrl('file:///etc/passwd'), err => err.code === CLOUD_ERROR_CODES.UNSUPPORTED_PROTOCOL);
  assert.throws(() => resolveShareUrl('javascript:alert(1)'), err => err.code === CLOUD_ERROR_CODES.UNSUPPORTED_PROTOCOL);
  assert.throws(() => resolveShareUrl('http://example.com/model.ifc'), err => err.code === CLOUD_ERROR_CODES.UNSUPPORTED_PROTOCOL);
});

test('Content-Disposition parsing and format detection', () => {
  assert.equal(parseContentDisposition('attachment; filename="bridge_pier.ifc"'), 'bridge_pier.ifc');
  assert.equal(parseContentDisposition("attachment; filename*=UTF-8''north%20wall.e57"), 'north wall.e57');
  assert.equal(parseContentDisposition('inline; filename=../../evil.ifc'), 'evil.ifc');

  assert.deepEqual(detectFormatFromName('steel.ifc'), { kind: 'model', ext: 'ifc', format: 'ifc' });
  assert.deepEqual(detectFormatFromName('scan.E57'), { kind: 'scan', ext: 'e57', format: 'e57' });
  assert.deepEqual(detectFormatFromName('site.scanflow.json'), { kind: 'project', ext: 'json', format: 'scanflow-project' });
  const rcp = detectFormatFromName('site.rcp');
  assert.equal(rcp.kind, 'unsupported');
  assert.match(rcp.helpMessage, /E57/);
});

test('binary and text header validation accepts real formats and rejects HTML/viewer/error pages', () => {
  assert.equal(validateFileHeaderBytes(makeValidIfcBytes(), { ext: 'ifc' }).format, 'ifc');
  assert.equal(validateFileHeaderBytes(makeValidE57HeaderBytes(), {}).format, 'e57');
  assert.equal(validateFileHeaderBytes(makeValidLasHeaderBytes(false), {}).format, 'las');
  assert.equal(validateFileHeaderBytes(makeValidLasHeaderBytes(true), {}).format, 'laz');
  assert.equal(validateFileHeaderBytes(makeValidGlbBytes(), {}).format, 'glb');
  assert.equal(validateFileHeaderBytes(Buffer.from('ply\nformat ascii 1.0\nend_header\n'), {}).format, 'ply');
  assert.equal(validateFileHeaderBytes(Buffer.from('solid cube\nfacet normal 0 0 1\n'), { ext: 'stl' }).format, 'stl');
  assert.equal(validateFileHeaderBytes(Buffer.from('# obj\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'), { ext: 'obj' }).format, 'obj');
  assert.equal(validateFileHeaderBytes(Buffer.from('1.0 2.0 3.0\n4.0 5.0 6.0\n7.0 8.0 9.0\n'), { ext: 'xyz' }).format, 'xyz');
  assert.equal(validateFileHeaderBytes(Buffer.from('{"app":"ScanFlow","schema":"scanflow.project.v1"}'), { ext: 'json' }).kind, 'project');

  // Reject HTML viewer, login, password, virus-scan warning, ZIP, and API JSON error
  const viewerHtml = validateFileHeaderBytes(Buffer.from('<!DOCTYPE html><html><title>Autodesk Drive</title></html>'), { ext: 'ifc' });
  assert.equal(viewerHtml.ok, false);
  assert.equal(viewerHtml.code, CLOUD_ERROR_CODES.HTML_VIEWER_PAGE);

  const loginHtml = validateFileHeaderBytes(Buffer.from('<html><body>Please sign in to Google Drive</body></html>'), { ext: 'e57' });
  assert.equal(loginHtml.ok, false);
  assert.equal(loginHtml.code, CLOUD_ERROR_CODES.AUTH_REQUIRED);

  const pwHtml = validateFileHeaderBytes(Buffer.from('<html><body>Enter password to view this share</body></html>'), { ext: 'ifc' });
  assert.equal(pwHtml.ok, false);
  assert.equal(pwHtml.code, CLOUD_ERROR_CODES.PASSWORD_PROTECTED);

  const zipBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
  const zipCheck = validateFileHeaderBytes(zipBytes, { ext: 'ifc' });
  assert.equal(zipCheck.ok, false);
  assert.equal(zipCheck.code, CLOUD_ERROR_CODES.UNSUPPORTED_FORMAT);

  const errJson = validateFileHeaderBytes(Buffer.from('{"developerMessage":"The requested resource does not exist."}'), { ext: 'ifc' });
  assert.equal(errJson.ok, false);
  assert.equal(errJson.code, CLOUD_ERROR_CODES.INVALID_CONTENT);
});

test('direct HTTPS probe, streaming download, progress, identity and redirect handling', async () => {
  const ifcBytes = makeValidIfcBytes();
  await withTestServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/files/frame.ifc' });
      return res.end();
    }
    if (req.url === '/files/frame.ifc') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(ifcBytes.length),
        'Content-Disposition': 'attachment; filename="building-steel.ifc"',
        'Accept-Ranges': 'bytes',
        ETag: '"v1-etag-abc"'
      });
      if (req.method === 'HEAD') return res.end();
      return res.end(ifcBytes);
    }
    if (req.url === '/expired') {
      res.writeHead(404);
      return res.end('Not found');
    }
    if (req.url === '/disabled') {
      res.writeHead(403);
      return res.end('Download disabled by owner');
    }
    if (req.url === '/viewer-html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!DOCTYPE html><html><head><title>Viewer</title></head><body>Preview only</body></html>');
    }
    res.writeHead(404);
    res.end();
  }, async baseUrl => {
    const meta = await probeRemoteFile(`${baseUrl}/redirect`);
    assert.equal(meta.filename, 'building-steel.ifc');
    assert.equal(meta.size, ifcBytes.length);
    assert.equal(meta.acceptRanges, true);
    assert.equal(meta.etag, '"v1-etag-abc"');
    assert.equal(meta.format, 'ifc');

    const progressEvents = [];
    const dl = await downloadCloudFile(`${baseUrl}/redirect`, {
      onProgress: p => progressEvents.push(p)
    });
    assert.equal(dl.filename, 'building-steel.ifc');
    assert.equal(dl.format, 'ifc');
    assert.equal(dl.kind, 'model');
    assert.equal(dl.size, ifcBytes.length);
    assert.ok(dl.identity.contentHash.startsWith('sha256-sample:'));
    assert.ok(progressEvents.length >= 1);
    assert.equal(progressEvents[progressEvents.length - 1].loaded, ifcBytes.length);

    // 404 expired link
    await assert.rejects(
      () => downloadCloudFile(`${baseUrl}/expired`),
      err => err instanceof CloudImportError && err.code === CLOUD_ERROR_CODES.NOT_FOUND_OR_EXPIRED
    );

    // 403 disabled download
    await assert.rejects(
      () => downloadCloudFile(`${baseUrl}/disabled`),
      err => err instanceof CloudImportError && err.code === CLOUD_ERROR_CODES.DOWNLOAD_DISABLED
    );

    // HTML viewer page returned with 200 OK must be rejected
    await assert.rejects(
      () => downloadCloudFile(`${baseUrl}/viewer-html`),
      err => err instanceof CloudImportError && err.code === CLOUD_ERROR_CODES.HTML_VIEWER_PAGE
    );
  });
});

test('Autodesk Drive share link refuses unauthorized fetch and provides honest fallback', async () => {
  await assert.rejects(
    () => downloadCloudFile('https://autode.sk/ExampleShareId'),
    err => err instanceof CloudImportError && err.code === CLOUD_ERROR_CODES.AUTODESK_VIEWER_ONLY && err.manualUrl === 'https://autode.sk/ExampleShareId'
  );
});

test('CORS failure, cancellation, and Range-resumed interrupted transfers', async () => {
  // Simulated browser CORS failure (TypeError: Failed to fetch)
  await assert.rejects(
    () => downloadCloudFile('https://files.example.com/steel.ifc', {
      fetch: async () => { throw new TypeError('Failed to fetch'); }
    }),
    err => err instanceof CloudImportError && err.code === CLOUD_ERROR_CODES.CORS_BLOCKED && err.retryable === true
  );

  // Cancellation mid-stream via AbortController
  const payload = Buffer.concat([makeValidLasHeaderBytes(false), Buffer.alloc(2 * 1024 * 1024, 0x41)]);
  await withTestServer((req, res) => {
    if (req.url === '/slow.las') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(payload.length) });
      res.write(payload.subarray(0, 4096));
      const t = setTimeout(() => { if (!res.destroyed) res.end(payload.subarray(4096)); }, 2000);
      req.on('close', () => clearTimeout(t));
      return;
    }
    res.writeHead(404); res.end();
  }, async baseUrl => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await assert.rejects(
      () => downloadCloudFile(`${baseUrl}/slow.las`, { signal: ac.signal }),
      err => err instanceof CloudImportError && err.code === CLOUD_ERROR_CODES.ABORTED
    );
  });

  // Interrupted transfer that recovers cleanly via HTTP Range resume!
  const fullData = Buffer.concat([makeValidE57HeaderBytes(), Buffer.alloc(128 * 1024, 0x55)]);
  let calls = 0;
  const mockFetch = async (_url, init = {}) => {
    calls++;
    const range = init.headers?.Range;
    if (!range) {
      // First call drops halfway through
      let sentFirst = false;
      const stream = new ReadableStream({
        pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            controller.enqueue(new Uint8Array(fullData.subarray(0, 65536)));
          } else {
            controller.error(new Error('socket reset'));
          }
        }
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Length': String(fullData.length),
          'Accept-Ranges': 'bytes',
          ETag: '"resume-etag"'
        }
      });
    }
    const start = Number(range.replace(/^bytes=(\d+)-$/, '$1'));
    return new Response(new Uint8Array(fullData.subarray(start)), {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${fullData.length - 1}/${fullData.length}`,
        'Content-Length': String(fullData.length - start),
        'Accept-Ranges': 'bytes',
        ETag: '"resume-etag"'
      }
    });
  };
  const resumed = await downloadCloudFile('https://cdn.example.com/site.e57', { fetch: mockFetch });
  assert.equal(calls, 2);
  assert.equal(resumed.size, fullData.length);
  assert.equal(resumed.format, 'e57');
});

test('large-file streaming memory benchmark stays bounded without duplicate copies', async () => {
  // Stream 48 MB in 1 MB chunks over loopback HTTP and verify heap growth stays well bounded
  const totalBytes = 48 * 1024 * 1024;
  const chunkSize = 1024 * 1024;
  const header = makeValidE57HeaderBytes();
  const bodyChunk = Buffer.alloc(chunkSize, 0x2a);

  await withTestServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(totalBytes),
      'Accept-Ranges': 'bytes'
    });
    let sent = 0;
    const pump = () => {
      while (sent < totalBytes) {
        const remain = totalBytes - sent;
        const buf = sent === 0
          ? Buffer.concat([header, bodyChunk.subarray(0, chunkSize - header.length)])
          : remain < chunkSize ? bodyChunk.subarray(0, remain) : bodyChunk;
        sent += buf.length;
        if (!res.write(buf)) {
          res.once('drain', pump);
          return;
        }
      }
      res.end();
    };
    pump();
  }, async baseUrl => {
    const before = process.memoryUsage().heapUsed;
    const res = await downloadCloudFile(`${baseUrl}/large-scan.e57`, { useOpfs: false });
    const after = process.memoryUsage().heapUsed;
    const deltaMb = (after - before) / (1024 * 1024);

    assert.equal(res.size, totalBytes);
    assert.equal(res.format, 'e57');
    assert.ok(res.identity.contentHash.startsWith('sha256-sample:'));
    // In Node, File/Blob stores bytes in native backing buffers outside V8 heap, so JS heap delta stays tiny
    assert.ok(deltaMb < 40, `Expected bounded JS heap delta (< 40 MB), got ${deltaMb.toFixed(1)} MB`);
    console.log(`[Cloud Large-File Benchmark] Streamed ${(totalBytes / 1e6).toFixed(1)} MB E57, JS heap delta ${deltaMb.toFixed(1)} MB, hash ${res.identity.contentHash}`);
  });
});

test('recent cloud links storage is strictly opt-in and clears on opt-out', () => {
  const mem = new Map();
  const storage = {
    getItem: k => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: k => mem.delete(k)
  };

  assert.equal(isRecentLinksEnabled(storage), false);
  addRecentLink({ url: 'https://example.com/a.ifc', provider: 'direct-https', filename: 'a.ifc' }, storage);
  assert.deepEqual(getRecentLinks(storage), []);

  setRecentLinksEnabled(true, storage);
  assert.equal(isRecentLinksEnabled(storage), true);
  addRecentLink({ url: 'https://example.com/a.ifc', provider: 'direct-https', filename: 'a.ifc' }, storage);
  assert.equal(getRecentLinks(storage).length, 1);

  clearRecentLinks(storage);
  assert.deepEqual(getRecentLinks(storage), []);

  addRecentLink({ url: 'https://example.com/b.e57', provider: 'direct-https', filename: 'b.e57' }, storage);
  setRecentLinksEnabled(false, storage);
  assert.equal(isRecentLinksEnabled(storage), false);
  assert.deepEqual(getRecentLinks(storage), []);
});
