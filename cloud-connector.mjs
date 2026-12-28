#!/usr/bin/env node
// Optional, loopback-only local cloud connector for ScanFlow.
// Enables streaming downloads from cloud providers that block cross-origin browser fetch() (CORS),
// such as Google Drive, Dropbox, OneDrive and non-CORS HTTPS hosts, without exposing private links
// to any third-party server or bypassing provider access controls.
//
// Usage: node cloud-connector.mjs [--port 8091] [--max-bytes 4294967296]

import http from 'node:http';
import dns from 'node:dns/promises';
import net from 'node:net';
import { pathToFileURL } from 'node:url';
import {
  CLOUD_ERROR_CODES,
  parseContentDisposition,
  filenameFromUrl,
  looksLikeHtml
} from './cloud-import.mjs';

export const CONNECTOR_VERSION = '1.0.0';
export const DEFAULT_CONNECTOR_PORT = 8091;
export const DEFAULT_MAX_BYTES = 4 * 1024 * 1024 * 1024; // 4 GB
const MAX_REDIRECTS = 8;
const CONNECT_TIMEOUT_MS = 20000;

/* ---------- SSRF & IP validation ---------- */

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

function inCidr4(ipInt, baseStr, prefix) {
  const base = ipv4ToInt(baseStr);
  if (base === null) return false;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (base & mask);
}

export function isBlockedIp(ip) {
  if (!ip || typeof ip !== 'string') return true;
  const trimmed = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const fam = net.isIP(trimmed);
  if (fam === 4) {
    const n = ipv4ToInt(trimmed);
    if (n === null) return true;
    return (
      inCidr4(n, '0.0.0.0', 8) ||       // "This" network
      inCidr4(n, '10.0.0.0', 8) ||      // RFC 1918 private
      inCidr4(n, '100.64.0.0', 10) ||   // CGNAT
      inCidr4(n, '127.0.0.0', 8) ||     // Loopback
      inCidr4(n, '169.254.0.0', 16) ||  // Link-local / cloud metadata (169.254.169.254)
      inCidr4(n, '172.16.0.0', 12) ||   // RFC 1918 private
      inCidr4(n, '192.0.0.0', 24) ||    // IETF protocol assignments
      inCidr4(n, '192.0.2.0', 24) ||    // TEST-NET-1
      inCidr4(n, '192.168.0.0', 16) ||  // RFC 1918 private
      inCidr4(n, '198.18.0.0', 15) ||   // Benchmarking
      inCidr4(n, '198.51.100.0', 24) || // TEST-NET-2
      inCidr4(n, '203.0.113.0', 24) ||  // TEST-NET-3
      inCidr4(n, '224.0.0.0', 4) ||     // Multicast
      inCidr4(n, '240.0.0.0', 4)        // Reserved / broadcast
    );
  }
  if (fam === 6) {
    // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
    if (trimmed.startsWith('::ffff:')) {
      const rest = trimmed.slice(7);
      if (net.isIP(rest) === 4) return isBlockedIp(rest);
      const hex = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
      if (hex) {
        const hi = parseInt(hex[1], 16);
        const lo = parseInt(hex[2], 16);
        return isBlockedIp(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
      }
      return true;
    }
    if (trimmed === '::' || trimmed === '::1') return true;
    // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast, fec0::/10 site-local
    if (/^(fc|fd|fe[89ab]|fec|fed|fee|fef|ff)/i.test(trimmed)) return true;
    // 64:ff9b::/96 NAT64 well-known prefix
    if (trimmed.startsWith('64:ff9b:')) return true;
    // 100::/64 discard-only
    if (trimmed.startsWith('100:')) return true;
    return false;
  }
  return true;
}

export async function validateSafeRemoteUrl(rawUrl, opts = {}) {
  const lookup = opts.dnsLookup || ((host) => dns.lookup(host, { all: true }));
  const allowLoopback = Boolean(opts.allowLoopbackForTests);

  let url;
  try {
    url = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, status: 400, code: CLOUD_ERROR_CODES.INVALID_URL, error: 'Invalid URL.' };
  }

  const proto = url.protocol.toLowerCase();
  if (proto !== 'https:' && !(allowLoopback && proto === 'http:')) {
    return {
      ok: false,
      status: 400,
      code: CLOUD_ERROR_CODES.UNSUPPORTED_PROTOCOL,
      error: `Blocked unsafe protocol "${proto}". Only https:// URLs are permitted.`
    };
  }

  if (url.username || url.password) {
    return {
      ok: false,
      status: 400,
      code: CLOUD_ERROR_CODES.INVALID_URL,
      error: 'URLs containing embedded credentials are not allowed.'
    };
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    return { ok: false, status: 400, code: CLOUD_ERROR_CODES.INVALID_URL, error: 'Missing hostname.' };
  }

  if (!allowLoopback) {
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host.endsWith('.home.arpa') ||
      host === 'metadata.google.internal'
    ) {
      return {
        ok: false,
        status: 403,
        code: CLOUD_ERROR_CODES.CONNECTOR_ERROR,
        error: `Blocked private or local hostname "${host}".`
      };
    }
  }

  // If hostname is a literal IP, validate directly
  if (net.isIP(host)) {
    if (!allowLoopback && isBlockedIp(host)) {
      return {
        ok: false,
        status: 403,
        code: CLOUD_ERROR_CODES.CONNECTOR_ERROR,
        error: `Blocked private, loopback, or reserved IP address (${host}).`
      };
    }
    return { ok: true, url };
  }

  // Resolve DNS and block if ANY returned address is private/loopback/reserved
  let records;
  try {
    records = await lookup(host);
  } catch {
    return {
      ok: false,
      status: 502,
      code: CLOUD_ERROR_CODES.NETWORK_ERROR,
      error: `Could not resolve hostname "${host}".`
    };
  }
  if (!Array.isArray(records) || !records.length) {
    return { ok: false, status: 502, code: CLOUD_ERROR_CODES.NETWORK_ERROR, error: `No DNS records for "${host}".` };
  }
  if (!allowLoopback) {
    for (const rec of records) {
      if (isBlockedIp(rec.address)) {
        return {
          ok: false,
          status: 403,
          code: CLOUD_ERROR_CODES.CONNECTOR_ERROR,
          error: `Blocked host "${host}" because it resolves to a private or reserved IP address.`
        };
      }
    }
  }
  return { ok: true, url };
}

/* ---------- Google Drive documented virus-scan confirmation form parser ---------- */

function extractGoogleConfirmUrl(html, baseUrl) {
  // Only handles Google's public large-file virus-scan warning page (never login or access-denied pages)
  const lower = html.toLowerCase();
  if (/accounts\.google\.com|sign in|request access|you need access/.test(lower)) return null;
  if (!/download-form|virus scan warning|can't scan this file for viruses|uc-download-link/.test(lower)) return null;

  const formMatch = html.match(/<form[^>]*id=["']download-form["'][^>]*action=["']([^"']+)["'][^>]*>([\s\S]*?)<\/form>/i);
  if (!formMatch) return null;
  const action = formMatch[1].replace(/&amp;/g, '&');
  const formBody = formMatch[2];
  const target = new URL(action, baseUrl);
  const inputRe = /<input[^>]*name=["']([^"']+)["'][^>]*value=["']([^"']*)["'][^>]*>/gi;
  let m;
  while ((m = inputRe.exec(formBody))) {
    target.searchParams.set(m[1], m[2].replace(/&amp;/g, '&'));
  }
  if (!target.searchParams.has('confirm')) target.searchParams.set('confirm', 't');
  return target.toString();
}

/* ---------- Safe redirect-following fetch ---------- */

export async function safeFetchWithRedirects(rawUrl, opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch;
  const method = opts.method || 'GET';
  const extraHeaders = opts.headers || {};
  const signal = opts.signal;

  let current = rawUrl;
  const visited = [];

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const check = await validateSafeRemoteUrl(current, opts);
    if (!check.ok) return check;
    visited.push(check.url.toString());

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? CONNECT_TIMEOUT_MS);
    const onParentAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        return { ok: false, status: 499, code: CLOUD_ERROR_CODES.ABORTED, error: 'Request canceled.' };
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    let res;
    try {
      res = await fetchImpl(check.url.toString(), {
        method,
        headers: {
          'User-Agent': 'ScanFlow-Local-Connector/1.0',
          ...extraHeaders
        },
        redirect: 'manual',
        signal: controller.signal
      });
    } catch (err) {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onParentAbort);
      if (signal?.aborted) return { ok: false, status: 499, code: CLOUD_ERROR_CODES.ABORTED, error: 'Request canceled.' };
      return {
        ok: false,
        status: 502,
        code: CLOUD_ERROR_CODES.NETWORK_ERROR,
        error: `Upstream request failed: ${err?.message || 'network error'}`
      };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onParentAbort);
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      res.body?.cancel?.().catch(() => {});
      if (!loc) {
        return { ok: false, status: 502, code: CLOUD_ERROR_CODES.NETWORK_ERROR, error: `Redirect HTTP ${res.status} missing Location header.` };
      }
      try {
        current = new URL(loc, check.url).toString();
      } catch {
        return { ok: false, status: 502, code: CLOUD_ERROR_CODES.INVALID_URL, error: 'Upstream returned an invalid redirect URL.' };
      }
      continue;
    }

    return { ok: true, response: res, finalUrl: check.url.toString(), hops: visited };
  }

  return {
    ok: false,
    status: 502,
    code: CLOUD_ERROR_CODES.NETWORK_ERROR,
    error: `Too many redirects (more than ${MAX_REDIRECTS} hops).`
  };
}

/* ---------- CORS origin allowlist ---------- */

export function isAllowedOrigin(origin, extraOrigins = []) {
  if (!origin) return true; // non-browser CLI/local health check
  try {
    const u = new URL(origin);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return true;
    }
    if (origin === 'https://meistro57.github.io') return true;
    return extraOrigins.includes(origin);
  } catch {
    return false;
  }
}

function setCorsHeaders(req, res, extraOrigins = []) {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin, extraOrigins)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range, If-Range');
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Type, Content-Disposition, ETag, Last-Modified, Accept-Ranges, Content-Range, X-ScanFlow-Final-Url'
  );
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readJsonBody(req, limit = 16384) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk.toString('utf8');
    if (raw.length > limit) throw new Error('Request body too large.');
  }
  return JSON.parse(raw || '{}');
}

/* ---------- HTTP Server Factory ---------- */

export function createConnectorServer(opts = {}) {
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const extraOrigins = opts.allowedOrigins || [];
  const fetchOpts = {
    fetch: opts.fetch,
    dnsLookup: opts.dnsLookup,
    allowLoopbackForTests: Boolean(opts.allowLoopbackForTests),
    timeoutMs: opts.timeoutMs ?? CONNECT_TIMEOUT_MS
  };

  return http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin, extraOrigins)) {
      return sendJson(res, 403, { ok: false, code: CLOUD_ERROR_CODES.CONNECTOR_ERROR, error: 'Origin not permitted by local connector.' });
    }
    setCorsHeaders(req, res, extraOrigins);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'scanflow-cloud-connector',
        version: CONNECTOR_VERSION,
        maxBytes
      });
    }

    if (req.method === 'POST' && reqUrl.pathname === '/probe') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        return sendJson(res, 400, { ok: false, code: CLOUD_ERROR_CODES.INVALID_URL, error: e.message });
      }
      const targetUrl = body?.url;
      const ac = new AbortController();
      req.on('close', () => ac.abort());

      // Try HEAD first; fall back to a tiny GET (Range: bytes=0-2047) if host rejects HEAD
      let fetched = await safeFetchWithRedirects(targetUrl, { ...fetchOpts, method: 'HEAD', signal: ac.signal });
      if (!fetched.ok) return sendJson(res, fetched.status || 400, fetched);

      let up = fetched.response;
      let finalUrl = fetched.finalUrl;

      if (up.status === 405 || up.status === 501) {
        up.body?.cancel?.().catch(() => {});
        fetched = await safeFetchWithRedirects(targetUrl, {
          ...fetchOpts,
          method: 'GET',
          headers: { Range: 'bytes=0-2047' },
          signal: ac.signal
        });
        if (!fetched.ok) return sendJson(res, fetched.status || 400, fetched);
        up = fetched.response;
        finalUrl = fetched.finalUrl;
      }

      const ct = up.headers.get('content-type') || '';
      let isHtml = /^text\/html\b/i.test(ct);

      // Handle Google Drive virus-scan confirmation page during probe so metadata reflects the actual file
      if (isHtml && up.ok && /google\.com/i.test(new URL(finalUrl).hostname)) {
        up.body?.cancel?.().catch(() => {});
        const pageRes = await safeFetchWithRedirects(finalUrl, { ...fetchOpts, method: 'GET', signal: ac.signal });
        if (pageRes.ok && pageRes.response.ok) {
          const html = (await pageRes.response.text()).slice(0, 131072);
          const confirmedUrl = extractGoogleConfirmUrl(html, pageRes.finalUrl);
          if (confirmedUrl) {
            const conf = await safeFetchWithRedirects(confirmedUrl, { ...fetchOpts, method: 'HEAD', signal: ac.signal });
            if (conf.ok) {
              up = conf.response;
              finalUrl = conf.finalUrl;
              isHtml = /^text\/html\b/i.test(up.headers.get('content-type') || '');
            }
          }
        }
      } else {
        up.body?.cancel?.().catch(() => {});
      }

      if (!up.ok) {
        const code =
          up.status === 401 ? CLOUD_ERROR_CODES.AUTH_REQUIRED :
          up.status === 403 ? CLOUD_ERROR_CODES.DOWNLOAD_DISABLED :
          up.status === 404 || up.status === 410 ? CLOUD_ERROR_CODES.NOT_FOUND_OR_EXPIRED :
          CLOUD_ERROR_CODES.NETWORK_ERROR;
        return sendJson(res, up.status >= 400 && up.status < 600 ? up.status : 502, {
          ok: false,
          code,
          httpStatus: up.status,
          finalUrl,
          error: `Remote host returned HTTP ${up.status}.`
        });
      }

      const cdName = parseContentDisposition(up.headers.get('content-disposition'));
      const filename = cdName || filenameFromUrl(finalUrl);
      const cl = up.headers.get('content-length');
      const cr = up.headers.get('content-range');
      let size = cl != null && /^\d+$/.test(cl.trim()) ? Number(cl) : null;
      if (cr) {
        const m = cr.match(/\/(\d+)$/);
        if (m) size = Number(m[1]);
      }

      return sendJson(res, 200, {
        ok: true,
        httpStatus: up.status,
        finalUrl,
        filename,
        size,
        contentType: up.headers.get('content-type') || null,
        etag: up.headers.get('etag') || null,
        lastModified: up.headers.get('last-modified') || null,
        acceptRanges: /bytes/i.test(up.headers.get('accept-ranges') || ''),
        isHtml
      });
    }

    if (req.method === 'GET' && reqUrl.pathname === '/stream') {
      const targetUrl = reqUrl.searchParams.get('url');
      if (!targetUrl) {
        return sendJson(res, 400, { ok: false, code: CLOUD_ERROR_CODES.INVALID_URL, error: 'Missing ?url= query parameter.' });
      }

      const fwdHeaders = {};
      if (typeof req.headers.range === 'string' && /^bytes=\d*-\d*$/i.test(req.headers.range.trim())) {
        fwdHeaders.Range = req.headers.range.trim();
      }
      if (typeof req.headers['if-range'] === 'string' && req.headers['if-range'].length < 256) {
        fwdHeaders['If-Range'] = req.headers['if-range'];
      }

      const ac = new AbortController();
      req.on('close', () => ac.abort());

      let fetched = await safeFetchWithRedirects(targetUrl, { ...fetchOpts, method: 'GET', headers: fwdHeaders, signal: ac.signal });
      if (!fetched.ok) return sendJson(res, fetched.status || 400, fetched);

      let up = fetched.response;
      let finalUrl = fetched.finalUrl;

      // If Google Drive returned a documented large-file virus-scan confirmation form, follow the public confirmation action once
      const ct = up.headers.get('content-type') || '';
      if (up.ok && /^text\/html\b/i.test(ct) && /google\.com/i.test(new URL(finalUrl).hostname)) {
        const html = (await up.text()).slice(0, 131072);
        const confirmedUrl = extractGoogleConfirmUrl(html, finalUrl);
        if (confirmedUrl) {
          const conf = await safeFetchWithRedirects(confirmedUrl, { ...fetchOpts, method: 'GET', headers: fwdHeaders, signal: ac.signal });
          if (!conf.ok) return sendJson(res, conf.status || 502, conf);
          up = conf.response;
          finalUrl = conf.finalUrl;
        } else {
          return sendJson(res, 422, {
            ok: false,
            code: CLOUD_ERROR_CODES.HTML_VIEWER_PAGE,
            finalUrl,
            error: 'Google Drive returned an HTML page (sign-in required, restricted, or viewer page) instead of the file.'
          });
        }
      }

      if (!up.ok) {
        up.body?.cancel?.().catch(() => {});
        const code =
          up.status === 401 ? CLOUD_ERROR_CODES.AUTH_REQUIRED :
          up.status === 403 ? CLOUD_ERROR_CODES.DOWNLOAD_DISABLED :
          up.status === 404 || up.status === 410 ? CLOUD_ERROR_CODES.NOT_FOUND_OR_EXPIRED :
          CLOUD_ERROR_CODES.NETWORK_ERROR;
        return sendJson(res, up.status >= 400 && up.status < 600 ? up.status : 502, {
          ok: false,
          code,
          httpStatus: up.status,
          error: `Remote host returned HTTP ${up.status}.`
        });
      }

      const cl = up.headers.get('content-length');
      const announcedSize = cl != null && /^\d+$/.test(cl.trim()) ? Number(cl) : null;
      if (announcedSize != null && announcedSize > maxBytes) {
        up.body?.cancel?.().catch(() => {});
        return sendJson(res, 413, {
          ok: false,
          code: CLOUD_ERROR_CODES.SIZE_LIMIT,
          error: `Remote file size (${announcedSize} bytes) exceeds connector limit (${maxBytes} bytes).`
        });
      }

      const outHeaders = {
        'Content-Type': up.headers.get('content-type') || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-ScanFlow-Final-Url': finalUrl
      };
      for (const h of ['content-length', 'content-disposition', 'etag', 'last-modified', 'accept-ranges', 'content-range']) {
        const val = up.headers.get(h);
        if (val) outHeaders[h] = val;
      }

      if (!up.body || typeof up.body.getReader !== 'function') {
        const buf = new Uint8Array(await up.arrayBuffer());
        if (buf.byteLength > maxBytes) {
          return sendJson(res, 413, { ok: false, code: CLOUD_ERROR_CODES.SIZE_LIMIT, error: 'Download exceeded connector size limit.' });
        }
        res.writeHead(up.status, outHeaders);
        return res.end(Buffer.from(buf));
      }

      const reader = up.body.getReader();
      let sent = 0;
      let headersSent = false;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || !value.byteLength) continue;

          // Inspect first chunk before writing headers so HTML viewer pages return clean JSON errors
          if (!headersSent) {
            if (looksLikeHtml(value)) {
              await reader.cancel().catch(() => {});
              return sendJson(res, 422, {
                ok: false,
                code: CLOUD_ERROR_CODES.HTML_VIEWER_PAGE,
                finalUrl,
                error: 'The remote link returned an HTML web page instead of a downloadable file.'
              });
            }
            res.writeHead(up.status, outHeaders);
            headersSent = true;
          }

          sent += value.byteLength;
          if (sent > maxBytes) {
            await reader.cancel().catch(() => {});
            res.destroy(new Error('Connector max download size exceeded'));
            return;
          }

          if (!res.write(Buffer.from(value.buffer, value.byteOffset, value.byteLength))) {
            await new Promise(resolve => res.once('drain', resolve));
          }
        }
        if (!headersSent) res.writeHead(up.status, outHeaders);
        res.end();
      } catch {
        try { await reader.cancel(); } catch {}
        if (!res.writableEnded) res.destroy();
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Unknown connector route.' });
  });
}

/* ---------- CLI Entrypoint ---------- */

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  const args = process.argv.slice(2);
  let port = DEFAULT_CONNECTOR_PORT;
  let maxBytes = DEFAULT_MAX_BYTES;
  const allowedOrigins = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) port = Number(args[++i]) || DEFAULT_CONNECTOR_PORT;
    else if (args[i] === '--max-bytes' && args[i + 1]) maxBytes = Number(args[++i]) || DEFAULT_MAX_BYTES;
    else if (args[i] === '--allow-origin' && args[i + 1]) allowedOrigins.push(args[++i]);
  }
  const server = createConnectorServer({ maxBytes, allowedOrigins });
  server.listen(port, '127.0.0.1', () => {
    console.log(`ScanFlow optional local cloud connector listening on http://127.0.0.1:${port}`);
    console.log(`Loopback-only | SSRF-protected | Max download ${(maxBytes / 1024 ** 3).toFixed(1)} GB | Ctrl+C to stop`);
  });
}
