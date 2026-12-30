// Chromium end-to-end test for the ScanFlow structural inspection workflow.
//
// Usage: node tests/browser-inspection.mjs
// Starts a temporary local HTTP server, launches headless Chromium over CDP
// (no npm dependencies), drives the inspection panel through the built-in
// sample, checks results/colourisation/exports/project persistence/invalidation,
// writes screenshots to docs/screenshots/, and exits non-zero on failure.
// Skips cleanly (exit 0) when no Chromium binary is available.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = path.join(ROOT, 'docs', 'screenshots');
const wait = ms => new Promise(r => setTimeout(r, ms));

function findChrome() {
  const candidates = [];
  if (process.env.CHROME_PATH) candidates.push(process.env.CHROME_PATH);
  for (const base of [path.join(os.homedir(), '.cache', 'ms-playwright'), '/ms-playwright']) {
    try {
      for (const dir of fs.readdirSync(base)) {
        if (!dir.startsWith('chromium-') && !dir.startsWith('chromium_headless_shell-')) continue;
        for (const sub of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome-headless-shell-linux64/chrome-headless-shell']) {
          candidates.push(path.join(base, dir, sub));
        }
      }
    } catch {}
  }
  candidates.push('/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable');
  return candidates.find(p => { try { return fs.statSync(p).isFile(); } catch { return false; } }) || null;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.css': 'text/css' };

function startServer() {
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let rel = decodeURIComponent(url.pathname);
      if (rel === '/') rel = '/index.html';
      const file = path.join(ROOT, rel);
      if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
      const data = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(data);
    } catch {
      res.writeHead(404); res.end('not found');
    }
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function launchChrome() {
  const chrome = findChrome();
  if (!chrome) return null;
  const port = 9300 + Math.floor(Math.random() * 500);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'scanflow-browser-'));
  const proc = spawn(chrome, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--window-size=1440,1000', '--hide-scrollbars',
    '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
    '--disable-extensions', '--disable-background-networking',
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  proc.stderr.on('data', () => {});
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (r.ok) {
        const list = await r.json();
        const page = list.find(x => x.type === 'page');
        if (page) return { proc, profile, wsUrl: page.webSocketDebuggerUrl };
      }
    } catch {}
    await wait(150);
  }
  proc.kill();
  return null;
}

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
    } else if (m.method) {
      events.push(m);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id;
    pending.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  return { ws, send, events };
}

async function main() {
  const { server, port } = await startServer();
  const browser = await launchChrome();
  if (!browser) {
    console.log('SKIP: Chromium not available (set CHROME_PATH to run the browser workflow test).');
    server.close();
    return;
  }
  const { ws, send, events } = await connect(browser.wsUrl);
  const errors = [];
  const onEvent = m => {
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map(a => a.value ?? a.description).join(' '));
  };
  // Poll events collected by connect wrapper.
  const drainErrors = () => { for (const m of events.splice(0)) onEvent(m); };

  let exitCode = 0;
  try {
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Performance.enable');
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/index.html` });

    const evaluate = async (expression, awaitPromise = true) => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const waitFor = async (expression, timeoutMs = 45000, label = expression) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        try { if (await evaluate(expression)) return true; } catch {}
        drainErrors();
        if (errors.length) throw new Error(`Page exception: ${errors[0]}`);
        await wait(200);
      }
      throw new Error(`Timed out waiting for ${label}`);
    };
    const screenshot = async filename => {
      fs.mkdirSync(SHOTS, { recursive: true });
      const shot = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SHOTS, filename), Buffer.from(shot.data, 'base64'));
    };
    const runInspection = async () => {
      await evaluate('document.getElementById("inspRun").click()');
      await waitFor('window.scanflow.inspection.running === true || !!window.scanflow.inspection.result', 15000, 'inspection start');
      await waitFor('window.scanflow.inspection.running === false', 90000, 'inspection finish');
      return evaluate('JSON.stringify(window.scanflow.inspection.result ? { ok: true, status: window.scanflow.inspection.result.status, members: window.scanflow.inspection.result.members.length, counts: window.scanflow.inspection.result.totals.counts } : { ok: false, status: document.getElementById("inspStatus").textContent })');
    };

    await waitFor('!!(window.scanflow && window.scanflow.M && window.scanflow.C && window.scanflow.C.n > 0)', 60000, 'sample load');

    // --- Preflight UI ---
    assert.equal(await evaluate('window.scanflow.version'), '1.7.0');
    assert.equal(await evaluate('document.getElementById("inspRun").disabled'), false);
    assert.equal(await evaluate('document.getElementById("inspTol").value'), '1/2');
    assert.equal(await evaluate('document.getElementById("inspUnit").value'), 'in');
    assert.equal(await evaluate('document.querySelectorAll("#inspLegend span").length'), 6);
    assert.equal(await evaluate('document.getElementById("inspResults").hidden'), true);

    await evaluate(`(() => {
      const sf = window.scanflow;
      const b1elem = Object.entries(sf.M.elems).find(([, e]) => e.tag === 'B1')[0];
      for (const mesh of sf.M.classes) { const r = mesh.userData.ranges.find(r => String(r[0]) === b1elem); if (r) { window.__origB1 = Array.from(mesh.geometry.attributes.color.array.slice(r[1] * 4, r[1] * 4 + 3)); break; } }
    })()`);

    // --- Run via UI and wait for worker result ---
    const runInfo = JSON.parse(await runInspection());
    assert.equal(runInfo.ok, true);
    assert.equal(runInfo.status, 'complete');
    assert.ok(runInfo.members > 10);

    const resultSummary = await evaluate(`JSON.stringify((() => {
      const r = window.scanflow.inspection.result;
      const b1 = r.members.find(m => m.mark === 'B1');
      const c6 = r.members.find(m => m.mark === 'C6');
      return {
        schema: r.schema, algorithmVersion: r.algorithmVersion,
        counts: r.totals.counts, memberCount: r.members.length,
        b1: b1 ? { cls: b1.classification, elev: b1.elevation?.deltaZMeters, p95: b1.stats?.p95Abs, cov: b1.coverage?.fraction } : null,
        c6: c6 ? { cls: c6.classification, plumb: c6.plumbness?.extrapolatedTopOffsetMeters, plumbAvailable: c6.plumbness?.available, p95: c6.stats?.p95Abs, cov: c6.coverage?.fraction } : null,
        timingMs: r.timing?.totalMs, analyzed: r.sampling?.analyzedPointCount, inputPoints: r.sampling?.inputPointCount,
        stale: document.getElementById('inspStale').hidden,
        rows: document.querySelectorAll('#inspList .inspItem').length,
        batch: document.getElementById('inspSummaryBadge').textContent,
        colorMode: document.getElementById('inspColorMode').value
      };
    })())`);
    const res = JSON.parse(resultSummary);
    assert.equal(res.schema, 'scanflow.inspection.v1');
    assert.equal(res.algorithmVersion, '1.0.0');
    assert.ok(res.counts['within-tolerance'] >= 5);
    assert.ok(res.counts['outside-tolerance'] >= 2);
    assert.ok(res.b1 && res.b1.cls === 'outside-tolerance', `B1 ${JSON.stringify(res.b1)}`);
    assert.ok(Math.abs(res.b1.elev - (-1.5 * 0.0254)) < 0.004, `B1 elevation ${res.b1.elev}`);
    assert.ok(res.c6 && res.c6.cls === 'outside-tolerance', `C6 ${JSON.stringify(res.c6)}`);
    assert.ok(res.c6.plumbAvailable && res.c6.plumb > 0.015, `C6 plumbness ${res.c6.plumb}`);
    assert.ok(res.timingMs > 0);
    assert.ok(res.analyzed > 100000);
    assert.equal(res.stale, true);
    assert.equal(res.rows, res.memberCount);
    assert.ok(res.batch.includes('within tolerance'));

    // --- Searchable and sortable results ---
    const sortCheck = await evaluate(`JSON.stringify((() => {
      const list = document.getElementById('inspList');
      const before = [...list.querySelectorAll('.inspItem b')].map(b => b.textContent);
      const sort = document.getElementById('inspSort');
      sort.value = 'deviation'; sort.dispatchEvent(new Event('change'));
      const desc = [...list.querySelectorAll('.inspItem b')].map(b => b.textContent);
      document.getElementById('inspSortDir').click();
      const asc = [...list.querySelectorAll('.inspItem b')].map(b => b.textContent);
      const search = document.getElementById('inspSearch');
      search.value = 'C6'; search.dispatchEvent(new Event('input'));
      const filtered = [...list.querySelectorAll('.inspItem b')].map(b => b.textContent);
      search.value = ''; search.dispatchEvent(new Event('input'));
      sort.value = 'classification'; sort.dispatchEvent(new Event('change'));
      document.getElementById('inspSortDir').click();
      return { before, desc, asc, filtered, total: before.length };
    })())`);
    const sortInfo = JSON.parse(sortCheck);
    assert.equal(sortInfo.filtered.length, 1);
    assert.ok(sortInfo.filtered[0].includes('C6'));
    assert.notDeepEqual(sortInfo.desc, sortInfo.asc);

    // --- Click-to-focus member ---
    const focus = JSON.parse(await evaluate(`JSON.stringify((() => {
      const rows = [...document.querySelectorAll('#inspList .inspItem')];
      const row = rows.find(r => r.querySelector('b').textContent.startsWith('B1 ')) || rows[0];
      const before = window.scanflow.cam.position.toArray();
      row.click();
      const after = window.scanflow.cam.position.toArray();
      return { before, after, focused: window.scanflow.inspection.focusedId };
    })())`));
    assert.ok(focus.focused);
    assert.ok(Math.hypot(focus.after[0] - focus.before[0], focus.after[1] - focus.before[1], focus.after[2] - focus.before[2]) > 0.5);

    // --- Member isolation ---
    const iso = JSON.parse(await evaluate(`JSON.stringify((() => {
      const rows = [...document.querySelectorAll('#inspList .inspItem')];
      const row = rows.find(r => r.querySelector('b').textContent.startsWith('B1 ')) || rows[0];
      const isoBtn = [...row.querySelectorAll('button')].find(b => b.textContent === 'Isolate');
      isoBtn.click();
      const isolated = { id: window.scanflow.inspection.isolatedId, hidden: window.scanflow.hidden.size, elems: Object.keys(window.scanflow.M.elems).length, btnHidden: document.getElementById('inspClearIso').hidden };
      document.getElementById('inspClearIso').click();
      return { isolated, clearedHidden: window.scanflow.hidden.size, clearedId: window.scanflow.inspection.isolatedId };
    })())`));
    assert.ok(iso.isolated.id);
    assert.ok(iso.isolated.hidden >= iso.isolated.elems - 1);
    assert.equal(iso.isolated.btnHidden, false);
    assert.equal(iso.clearedHidden, 0);
    assert.equal(iso.clearedId, null);

    // --- Colourisation toggle: cloud then steel then off ---
    const colorCheck = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow;
      const sel = document.getElementById('inspColorMode');
      const b1elem = Object.entries(sf.M.elems).find(([, e]) => e.tag === 'B1')[0];
      let b1mesh = null, b1range = null;
      for (const mesh of sf.M.classes) { const r = mesh.userData.ranges.find(r => String(r[0]) === b1elem); if (r) { b1mesh = mesh; b1range = r; break; } }
      const original = window.__origB1 || null;
      sel.value = 'cloud'; sel.dispatchEvent(new Event('change'));
      const cloudMode = document.getElementById('mode').value;
      const states = {};
      for (const v of sf.C.inspArr) if (v !== 255) states[v] = (states[v] || 0) + 1;
      sel.value = 'steel'; sel.dispatchEvent(new Event('change'));
      const steelMode = document.getElementById('mode').value;
      const steelColor = b1mesh ? Array.from(b1mesh.geometry.attributes.color.array.slice(b1range[1] * 4, b1range[1] * 4 + 3)) : null;
      sel.value = 'off'; sel.dispatchEvent(new Event('change'));
      const offColor = b1mesh ? Array.from(b1mesh.geometry.attributes.color.array.slice(b1range[1] * 4, b1range[1] * 4 + 3)) : null;
      sel.value = 'steel'; sel.dispatchEvent(new Event('change'));
      return { cloudMode, steelMode, states, original, steelColor, offColor };
    })())`));
    assert.equal(colorCheck.cloudMode, '4');
    assert.notEqual(colorCheck.steelMode, '4');
    assert.ok((colorCheck.states[1] || 0) > 1000, `point states ${JSON.stringify(colorCheck.states)}`);
    assert.ok((colorCheck.states[2] || 0) > 100, 'positive point states ' + JSON.stringify(colorCheck.states));
    // Negative signed states are verified in the deterministic Node fixtures; the
    // built-in sample's low beam mostly exposes outside (positive) flutter faces.
    assert.ok(colorCheck.steelColor && (colorCheck.steelColor.join(',') !== colorCheck.original.join(',')));
    assert.deepEqual(colorCheck.offColor, colorCheck.original);

    // --- Screenshots (panel scrolled to inspection + colored stage) ---
    await evaluate('document.getElementById("dInspect").scrollIntoView({ block: "start" }); window.scanflow.renderInspectionUI(); true');
    await wait(300);
    await screenshot('inspection-steel.png');
    await evaluate('document.getElementById("inspColorMode").value = "cloud"; document.getElementById("inspColorMode").dispatchEvent(new Event("change")); true');
    await wait(300);
    await screenshot('inspection-cloud.png');
    await evaluate('document.getElementById("inspColorMode").value = "steel"; document.getElementById("inspColorMode").dispatchEvent(new Event("change")); true');

    // --- Units & tolerance parsing ---
    const unitCheck = JSON.parse(await evaluate(`JSON.stringify((() => {
      const u = document.getElementById('inspUnit'), t = document.getElementById('inspTol');
      u.value = 'ft'; u.dispatchEvent(new Event('change'));
      const ftTol = t.value;
      u.value = 'mm'; u.dispatchEvent(new Event('change'));
      const mmTol = t.value;
      u.value = 'in'; u.dispatchEvent(new Event('change'));
      const inTol = t.value;
      return { ftTol, mmTol, inTol, resultStill: !!window.scanflow.inspection.result };
    })())`));
    assert.ok(Math.abs(parseFloat(unitCheck.ftTol) - 0.5 / 12) < 0.0001);
    assert.ok(Math.abs(parseFloat(unitCheck.mmTol) - 12.7) < 0.01);
    assert.equal(unitCheck.inTol, '1/2');
    assert.equal(unitCheck.resultStill, true);

    // --- Setting change invalidates result ---
    const invalidation = JSON.parse(await evaluate(`JSON.stringify((() => {
      const t = document.getElementById('inspTol');
      t.value = '1'; t.dispatchEvent(new Event('input'));
      return { result: !!window.scanflow.inspection.result, staleVisible: !document.getElementById('inspStale').hidden, staleText: document.getElementById('inspStale').textContent };
    })())`));
    assert.equal(invalidation.result, false);
    assert.equal(invalidation.staleVisible, true);
    assert.match(invalidation.staleText, /settings/i);

    // --- Export consistency (after re-run) ---
    await evaluate('(() => { const t = document.getElementById("inspTol"); t.value = "1/2"; t.dispatchEvent(new Event("input")); })()');
    const rerunInfo = JSON.parse(await runInspection());
    assert.equal(rerunInfo.ok, true);
    const exports = JSON.parse(await evaluate(`JSON.stringify((() => {
      const json = window.scanflow.exportInspectionJson();
      const csv = window.scanflow.exportInspectionCsv();
      const parsed = JSON.parse(json);
      const lines = csv.trim().split('\\n');
      const header = lines[0].split(',');
      return {
        jsonSchema: parsed.schema, jsonMembers: parsed.members.length,
        jsonHasFingerprints: !!parsed.model.fingerprint && !!parsed.cloud.fingerprint,
        jsonHasAlignment: Array.isArray(parsed.alignment.matrix) && parsed.alignment.matrix.length === 16,
        jsonHasLimitations: Array.isArray(parsed.limitations) && parsed.limitations.length >= 5,
        jsonTolerance: parsed.config.toleranceMeters,
        csvLines: lines.length, csvHeader: header,
        csvHasClass: csv.includes('outside-tolerance'),
        csvHasGuid: csv.includes('GUID') || csv.includes('C6'),
        resultMembers: window.scanflow.inspection.result.members.length
      };
    })())`));
    assert.equal(exports.jsonSchema, 'scanflow.inspection.v1');
    assert.equal(exports.jsonMembers, exports.resultMembers);
    assert.equal(exports.jsonHasFingerprints, true);
    assert.equal(exports.jsonHasAlignment, true);
    assert.equal(exports.jsonHasLimitations, true);
    assert.ok(Math.abs(exports.jsonTolerance - 0.0127) < 1e-9);
    assert.equal(exports.csvLines, exports.resultMembers + 1);
    for (const col of ['member_id', 'classification', 'coverage_fraction', 'median_m', 'tolerance_m', 'algorithm_version', 'limitations']) {
      assert.ok(exports.csvHeader.includes(col), `CSV missing ${col}`);
    }
    assert.equal(exports.csvHasClass, true);

    // --- Project persistence of settings & summary ---
    const project = JSON.parse(await evaluate(`JSON.stringify((() => {
      const { manifest, warnings } = window.scanflow.exportProject();
      const si = manifest.structuralInspection;
      return {
        warnings,
        appVersion: manifest.appVersion,
        tolerance: si?.settings?.toleranceMeters,
        unit: si?.settings?.unit,
        summaryVersion: si?.summary?.algorithmVersion,
        summaryCounts: si?.summary?.totals?.counts,
        summaryMembers: si?.summary?.totals?.memberCount,
        hasMatrix: Array.isArray(si?.summary?.alignment?.matrix),
        privacyUrls: manifest.privacy.containsCloudUrls,
        privacyCreds: manifest.privacy.containsCredentials
      };
    })())`));
    assert.deepEqual(project.warnings, []);
    assert.equal(project.appVersion, '1.7.0');
    assert.ok(Math.abs(project.tolerance - 0.0127) < 1e-9);
    assert.equal(project.unit, 'in');
    assert.equal(project.summaryVersion, '1.0.0');
    assert.equal(project.summaryMembers, res.memberCount);
    assert.equal(project.hasMatrix, true);
    assert.equal(project.privacyUrls, false);
    assert.equal(project.privacyCreds, false);

    const restored = JSON.parse(await evaluate(`(async () => {
      const before = window.scanflow.exportProject().manifest;
      window.scanflow.setInspectionSettings({ unit: 'mm', toleranceMeters: 0.0254, minCoverage: 0.5, minSupportPoints: 50 });
      await window.scanflow.openProjectManifest(before);
      await new Promise(r => setTimeout(r, 300));
      return JSON.stringify({
        unit: document.getElementById('inspUnit').value,
        tol: document.getElementById('inspTol').value,
        minCov: document.getElementById('inspMinCov').value,
        minSup: document.getElementById('inspMinSup').value,
        savedSummary: !!window.scanflow.inspection.savedSummary,
        savedCounts: window.scanflow.inspection.savedSummary?.totals?.counts,
        resultCleared: window.scanflow.inspection.result === null,
        restoreText: document.getElementById('inspSummaryBadge').textContent
      });
    })()`));
    assert.equal(restored.unit, 'in');
    assert.equal(restored.tol, '1/2');
    assert.equal(restored.minCov, '30');
    assert.equal(restored.minSup, '20');
    assert.equal(restored.savedSummary, true);
    assert.deepEqual(restored.savedCounts, res.counts);
    assert.match(restored.restoreText, /Saved project summary/);

    // --- Alignment change invalidates results ---
    await evaluate('document.getElementById("inspRun").click()');
    await waitFor('window.scanflow.inspection.running === false && !!window.scanflow.inspection.result', 90000, 'rerun before alignment invalidation');
    const alignInv = JSON.parse(await evaluate(`JSON.stringify((() => {
      const T = window.scanflow.C.T.clone();
      T.elements[12] += 0.02;
      window.scanflow.move(T);
      return { result: !!window.scanflow.inspection.result, stale: document.getElementById('inspStale').textContent, colorRestored: document.getElementById('mode').value };
    })())`));
    assert.equal(alignInv.result, false);
    assert.match(alignInv.stale, /alignment|units/i);

    // --- Cancellation and alignment changes during processing ---
    const cancelCheck = JSON.parse(await evaluate(`JSON.stringify((() => {
      document.getElementById('inspRun').click();
      const running = window.scanflow.inspection.running;
      const cancelVisible = !document.getElementById('inspCancel').hidden;
      document.getElementById('inspCancel').click();
      return { running, cancelVisible, after: window.scanflow.inspection.running, result: !!window.scanflow.inspection.result, status: document.getElementById('inspStatus').textContent };
    })())`));
    assert.equal(cancelCheck.running, true);
    assert.equal(cancelCheck.cancelVisible, true);
    assert.equal(cancelCheck.after, false);
    assert.equal(cancelCheck.result, false);
    assert.match(cancelCheck.status, /canceled/i);
    await wait(300);
    assert.equal(await evaluate('!!window.scanflow.inspection.result'), false);

    const midAlignCheck = JSON.parse(await evaluate(`JSON.stringify((() => {
      document.getElementById('inspRun').click();
      const T = window.scanflow.C.T.clone();
      T.elements[13] += 0.01;
      window.scanflow.move(T);
      return { running: window.scanflow.inspection.running, result: !!window.scanflow.inspection.result, stale: document.getElementById('inspStale').textContent };
    })())`));
    assert.equal(midAlignCheck.running, false);
    assert.equal(midAlignCheck.result, false);
    assert.match(midAlignCheck.stale, /alignment|units/i);
    await wait(300);
    assert.equal(await evaluate('!!window.scanflow.inspection.result'), false);

    // --- Performance/memory metrics ---
    const perf = await send('Performance.getMetrics');
    const metric = name => perf.metrics.find(m => m.name === name)?.value ?? null;
    drainErrors();
    assert.deepEqual(errors, [], `Page errors: ${errors.join('\n')}`);

    const report = {
      workflow: 'Chromium headless E2E inspection',
      appVersion: '1.7.0',
      members: res.memberCount,
      counts: res.counts,
      b1MeasuredElevationInches: +(res.b1.elev / 0.0254).toFixed(4),
      c6MeasuredPlumbInches: +(res.c6.plumb / 0.0254).toFixed(4),
      analyzedPoints: res.analyzed,
      inputPoints: res.inputPoints,
      inspectionMs: +res.timingMs.toFixed(1),
      jsHeapUsedMB: metric('JSHeapUsedSize') != null ? +(metric('JSHeapUsedSize') / 1048576).toFixed(1) : null,
      screenshots: ['docs/screenshots/inspection-steel.png', 'docs/screenshots/inspection-cloud.png']
    };
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    drainErrors();
    console.error('Browser inspection test failed:', err.message);
    if (errors.length) console.error('Page errors:', errors.join('\n'));
    exitCode = 1;
  } finally {
    try { ws.close(); } catch {}
    try { browser.proc.kill(); } catch {}
    try { fs.rmSync(browser.profile, { recursive: true, force: true }); } catch {}
    server.close();
  }
  process.exit(exitCode);
}

main();
