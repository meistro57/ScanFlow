import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  isBlockedIp,
  validateSafeRemoteUrl,
  isAllowedOrigin,
  createConnectorServer
} from '../cloud-connector.mjs';
import { CLOUD_ERROR_CODES } from '../cloud-import.mjs';

async function withServer(server, fn) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('SSRF IP blocklist rejects loopback, private, link-local, metadata and IPv6 local addresses', () => {
  for (const ip of [
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '10.255.0.12',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1'
  ]) {
    assert.equal(isBlockedIp(ip), true, `Expected ${ip} to be blocked`);
  }

  for (const ip of ['93.184.216.34', '8.8.8.8', '1.1.1.1', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isBlockedIp(ip), false, `Expected public IP ${ip} to be allowed`);
  }
});

test('validateSafeRemoteUrl blocks non-HTTPS, local hostnames, credentials, and DNS rebinding to private IPs', async () => {
  assert.equal((await validateSafeRemoteUrl('file:///etc/passwd')).ok, false);
  assert.equal((await validateSafeRemoteUrl('http://example.com/a.ifc')).ok, false);
  assert.equal((await validateSafeRemoteUrl('ftp://example.com/a.ifc')).ok, false);
  assert.equal((await validateSafeRemoteUrl('https://user:pass@example.com/a.ifc')).ok, false);
  assert.equal((await validateSafeRemoteUrl('https://localhost/secret')).ok, false);
  assert.equal((await validateSafeRemoteUrl('https://metadata.google.internal/computeMetadata/v1/')).ok, false);
  assert.equal((await validateSafeRemoteUrl('https://169.254.169.254/latest/meta-data/')).ok, false);
  assert.equal((await validateSafeRemoteUrl('https://127.0.0.1/admin')).ok, false);

  // DNS resolving to a private IP must be blocked
  const rebind = await validateSafeRemoteUrl('https://rebind.example.test/file.ifc', {
    dnsLookup: async () => [{ address: '192.168.1.50', family: 4 }]
  });
  assert.equal(rebind.ok, false);
  assert.equal(rebind.status, 403);

  // DNS resolving to a public IP passes
  const pub = await validateSafeRemoteUrl('https://cdn.example.test/file.ifc', {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }]
  });
  assert.equal(pub.ok, true);
});

test('Origin allowlist permits localhost/127.0.0.1 and rejects arbitrary third-party websites', () => {
  assert.equal(isAllowedOrigin('http://127.0.0.1:8090'), true);
  assert.equal(isAllowedOrigin('http://localhost:8090'), true);
  assert.equal(isAllowedOrigin('https://meistro57.github.io'), true);
  assert.equal(isAllowedOrigin('https://evil.example.com'), false);
  assert.equal(isAllowedOrigin('http://192.168.1.10:8090'), false);
});

test('connector enforces Origin, blocks SSRF redirects, bounds download size, and streams valid Range downloads', async () => {
  const ifcPayload = Buffer.from('ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n', 'utf8');
  const bigPayload = Buffer.concat([Buffer.from('ASTM-E57', 'ascii'), Buffer.alloc(8192, 0x33)]);

  // Upstream mock target server
  const upstream = http.createServer((req, res) => {
    if (req.url === '/ok.ifc') {
      const range = req.headers.range;
      if (range === 'bytes=0-12') {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '13',
          'Content-Range': `bytes 0-12/${ifcPayload.length}`,
          'Accept-Ranges': 'bytes',
          'Content-Disposition': 'attachment; filename="ok.ifc"'
        });
        return res.end(ifcPayload.subarray(0, 13));
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(ifcPayload.length),
        'Accept-Ranges': 'bytes',
        'Content-Disposition': 'attachment; filename="ok.ifc"',
        ETag: '"ifc-1"'
      });
      if (req.method === 'HEAD') return res.end();
      return res.end(ifcPayload);
    }
    if (req.url === '/oversized.e57') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bigPayload.length) });
      return res.end(bigPayload);
    }
    if (req.url === '/html-page') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!DOCTYPE html><html><body>Viewer page</body></html>');
    }
    res.writeHead(404); res.end();
  });

  await withServer(upstream, async upstreamUrl => {
    // 1. Strict production-mode connector (allowLoopbackForTests = false) blocks loopback & evil origins
    const strictConnector = createConnectorServer({ maxBytes: 4096 });
    await withServer(strictConnector, async connUrl => {
      const health = await (await fetch(`${connUrl}/health`)).json();
      assert.equal(health.ok, true);
      assert.equal(health.service, 'scanflow-cloud-connector');

      // Evil origin rejected with 403
      const badOrigin = await fetch(`${connUrl}/health`, { headers: { Origin: 'https://evil.example.com' } });
      assert.equal(badOrigin.status, 403);

      // SSRF to local upstream rejected
      const ssrf = await fetch(`${connUrl}/stream?url=${encodeURIComponent(`${upstreamUrl}/ok.ifc`)}`);
      assert.equal(ssrf.status, 400); // http:// rejected
      const ssrfHttps = await fetch(`${connUrl}/stream?url=${encodeURIComponent('https://127.0.0.1/secret')}`);
      assert.equal(ssrfHttps.status, 403);

      // Redirect from public host to private IP blocked on hop 2
      const hopConnector = createConnectorServer({
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
        fetch: async () => new Response(null, { status: 302, headers: { Location: 'https://169.254.169.254/latest/meta-data/' } })
      });
      await withServer(hopConnector, async hopUrl => {
        const blockedRedirect = await fetch(`${hopUrl}/stream?url=${encodeURIComponent('https://public.example.test/start')}`);
        assert.equal(blockedRedirect.status, 403);
      });
    });

    // 2. Test-mode connector (allowLoopbackForTests = true, maxBytes = 4096) verifies streaming, Range, probe, HTML rejection & size limit
    const testConnector = createConnectorServer({ maxBytes: 4096, allowLoopbackForTests: true });
    await withServer(testConnector, async connUrl => {
      // Probe
      const probeRes = await fetch(`${connUrl}/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:8090' },
        body: JSON.stringify({ url: `${upstreamUrl}/ok.ifc` })
      });
      assert.equal(probeRes.status, 200);
      assert.equal(probeRes.headers.get('access-control-allow-origin'), 'http://127.0.0.1:8090');
      const probe = await probeRes.json();
      assert.equal(probe.ok, true);
      assert.equal(probe.filename, 'ok.ifc');
      assert.equal(probe.size, ifcPayload.length);
      assert.equal(probe.acceptRanges, true);

      // Full stream
      const fullRes = await fetch(`${connUrl}/stream?url=${encodeURIComponent(`${upstreamUrl}/ok.ifc`)}`);
      assert.equal(fullRes.status, 200);
      assert.equal(await fullRes.text(), ifcPayload.toString('utf8'));

      // Range pass-through
      const rangeRes = await fetch(`${connUrl}/stream?url=${encodeURIComponent(`${upstreamUrl}/ok.ifc`)}`, {
        headers: { Range: 'bytes=0-12' }
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(await rangeRes.text(), 'ISO-10303-21;');

      // Oversized download blocked with 413
      const tooBig = await fetch(`${connUrl}/stream?url=${encodeURIComponent(`${upstreamUrl}/oversized.e57`)}`);
      assert.equal(tooBig.status, 413);
      const tooBigJson = await tooBig.json();
      assert.equal(tooBigJson.code, CLOUD_ERROR_CODES.SIZE_LIMIT);

      // HTML viewer page rejected with 422
      const htmlRes = await fetch(`${connUrl}/stream?url=${encodeURIComponent(`${upstreamUrl}/html-page`)}`);
      assert.equal(htmlRes.status, 422);
      const htmlJson = await htmlRes.json();
      assert.equal(htmlJson.code, CLOUD_ERROR_CODES.HTML_VIEWER_PAGE);
    });
  });
});
