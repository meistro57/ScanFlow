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
    assert.equal(await evaluate('window.scanflow.version'), '1.7.1');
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
    assert.equal(res.algorithmVersion, '1.1.0');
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

    // --- Measurement-specific criteria are exposed in results and UI ---
    const criteriaCheck = JSON.parse(await evaluate(`JSON.stringify((() => {
      const r = window.scanflow.inspection.result;
      const b1 = r.members.find(m => m.mark === 'B1');
      const c6 = r.members.find(m => m.mark === 'C6');
      const ins = r.members.find(m => m.classification === 'insufficient-coverage');
      const texts = [...document.querySelectorAll('#inspList .criteria')].map(d => d.textContent);
      return {
        config: {
          tolerance: r.config.toleranceMeters,
          surface: r.config.surfaceToleranceMeters,
          elevation: r.config.elevationToleranceMeters,
          plumbness: r.config.plumbnessToleranceMeters,
          displacement: r.config.displacementToleranceMeters
        },
        b1: b1 ? { elevVerdict: b1.criteria.beamElevation.verdict, elevMeasured: b1.criteria.beamElevation.measuredMeters, elevTol: b1.criteria.beamElevation.toleranceMeters, surface: b1.criteria.surfaceDeviation.verdict } : null,
        c6: c6 ? { plumbVerdict: c6.criteria.columnPlumbness.verdict, plumbMeasured: c6.criteria.columnPlumbness.measuredMeters, plumbTol: c6.criteria.columnPlumbness.toleranceMeters, plumbConf: c6.criteria.columnPlumbness.confidence?.level || null } : null,
        insufficient: ins ? { verdict: ins.criteria.surfaceDeviation.verdict, evaluated: ins.criteria.surfaceDeviation.evaluated } : null,
        criteriaLineCount: texts.length,
        hasSurfaceText: texts.some(t => t.includes('Surface')),
        hasUnevaluatedText: texts.some(t => t.includes('unevaluated')),
        alignmentState: r.alignment.state,
        alignmentMethod: r.alignment.method,
        alignmentCommitted: r.alignment.committed,
        hasSnapshot: typeof r.alignment.snapshotAt === 'string' && r.alignment.snapshotAt.length > 0,
        samplingAlg: r.sampling.algorithmVersion,
        samplingSeed: r.sampling.seed,
        inspectionBudget: r.sampling.inspectionPointBudget,
        importAlg: r.sampling.importAlgorithmVersion,
        importSeed: r.sampling.importSeed,
        importBudget: r.sampling.importPointBudget,
        retained: r.sampling.retainedPointCount
      };
    })())`));
    assert.ok(Math.abs(criteriaCheck.config.surface - 0.5 * 0.0254) < 1e-12);
    assert.ok(Math.abs(criteriaCheck.config.elevation - 0.5 * 0.0254) < 1e-12);
    assert.ok(Math.abs(criteriaCheck.config.plumbness - 0.5 * 0.0254) < 1e-12);
    assert.ok(Math.abs(criteriaCheck.config.displacement - 0.5 * 0.0254) < 1e-12);
    assert.equal(criteriaCheck.b1.elevVerdict, 'fail');
    assert.ok(Math.abs(criteriaCheck.b1.elevMeasured - 1.5 * 0.0254) < 0.004);
    assert.ok(Math.abs(criteriaCheck.b1.elevTol - 0.5 * 0.0254) < 1e-12);
    assert.ok(criteriaCheck.c6 && criteriaCheck.c6.plumbVerdict === 'fail', `C6 criteria ${JSON.stringify(criteriaCheck.c6)}`);
    assert.ok(Math.abs(criteriaCheck.c6.plumbTol - 0.5 * 0.0254) < 1e-12);
    assert.ok(criteriaCheck.insufficient && criteriaCheck.insufficient.verdict === 'unevaluated');
    assert.equal(criteriaCheck.insufficient.evaluated, false);
    assert.equal(criteriaCheck.criteriaLineCount, res.memberCount);
    assert.equal(criteriaCheck.hasSurfaceText, true);
    assert.equal(criteriaCheck.hasUnevaluatedText, true);
    assert.equal(criteriaCheck.alignmentState, 'accepted');
    assert.equal(criteriaCheck.alignmentCommitted, true);
    assert.equal(criteriaCheck.hasSnapshot, true);
    assert.equal(criteriaCheck.samplingAlg, '1.0.0');
    assert.equal(criteriaCheck.samplingSeed, 1337);
    assert.ok(criteriaCheck.inspectionBudget > 0);
    assert.equal(criteriaCheck.importAlg, '1.0.0');
    assert.equal(criteriaCheck.importSeed, 1337);
    assert.equal(typeof criteriaCheck.retained, 'number');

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
        jsonSurfaceTolerance: parsed.config.surfaceToleranceMeters,
        jsonCriteria: !!parsed.members[0]?.criteria?.surfaceDeviation && parsed.members[0].criteria.surfaceDeviation.verdict,
        jsonAlignmentMethod: parsed.alignment.method,
        jsonAlignmentCommitted: parsed.alignment.committed,
        jsonSamplingAlg: parsed.sampling.algorithmVersion,
        jsonImportBudget: parsed.sampling.importPointBudget,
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
    assert.ok(Math.abs(exports.jsonSurfaceTolerance - 0.0127) < 1e-9);
    assert.ok(typeof exports.jsonCriteria === 'string' || typeof exports.jsonCriteria === 'number' || exports.jsonCriteria);
    assert.equal(exports.jsonAlignmentMethod, 'sample');
    assert.equal(exports.jsonAlignmentCommitted, true);
    assert.equal(exports.jsonSamplingAlg, '1.0.0');
    assert.equal(exports.csvLines, exports.resultMembers + 1);
    for (const col of ['member_id', 'classification', 'coverage_fraction', 'median_m', 'tolerance_m', 'surface_tolerance_m', 'elevation_tolerance_m', 'plumbness_tolerance_m', 'displacement_tolerance_m', 'surface_criterion_verdict', 'elevation_criterion_verdict', 'plumbness_criterion_verdict', 'displacement_criterion_verdict', 'criteria_json', 'algorithm_version', 'limitations']) {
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
    assert.equal(project.appVersion, '1.7.1');
    assert.ok(Math.abs(project.tolerance - 0.0127) < 1e-9);
    assert.equal(project.unit, 'in');
    assert.equal(project.summaryVersion, '1.1.0');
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
        restoreText: document.getElementById('inspSummaryBadge').textContent,
        alignState: window.scanflow.getAlignmentState().state,
        alignCommitted: window.scanflow.getAlignmentState().committed,
        runDisabled: document.getElementById('inspRun').disabled
      });
    })()`));
    assert.equal(restored.unit, 'in');
    assert.equal(restored.tol, '1/2');
    assert.equal(restored.minCov, '30');
    assert.equal(restored.minSup, '20');
    assert.equal(restored.savedSummary, true);
    assert.deepEqual(restored.savedCounts, res.counts);
    assert.match(restored.restoreText, /Saved project summary/);
    assert.equal(restored.alignState, 'accepted');
    assert.equal(restored.alignCommitted, true);
    assert.equal(restored.runDisabled, false);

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

    // A worker result must be rejected if alignment/geometry changes without invalidation.
    const tamper = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow;
      window.__tamperT = sf.C.T.elements.slice();
      document.getElementById('inspRun').click();
      const runningAtStart = sf.inspection.running;
      sf.C.T.elements[12] += 0.001;
      return { runningAtStart };
    })())`));
    assert.equal(tamper.runningAtStart, true);
    await waitFor('window.scanflow.inspection.running === false', 90000, 'tamper run finish');
    const tamperResult = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow;
      const out = { result: !!sf.inspection.result, stale: document.getElementById('inspStale').textContent, status: document.getElementById('inspStatus').textContent };
      const T = new sf.THREE.Matrix4().fromArray(window.__tamperT);
      sf.move(T);
      return out;
    })())`));
    assert.equal(tamperResult.result, false);
    assert.match(tamperResult.stale, /rejected|alignment|geometry/i);
    assert.equal(await evaluate('window.scanflow.getAlignmentState().state'), 'accepted');

    // --- Measurement tolerance UI overrides and validation ---
    const tolUI = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow;
      const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input')); };
      set('inspTolSurface', '2');
      set('inspTolPlumbness', '1/4');
      const eff = sf.effectiveInspectionSettings;
      const good = { surface: eff.surfaceToleranceMeters, plumb: eff.plumbnessToleranceMeters, elev: eff.elevationToleranceMeters, valid: sf.inspection.settingsValid };
      set('inspTolPlumbness', 'bogus');
      const bad = { valid: sf.inspection.settingsValid, err: sf.inspection.settingsError, runDisabled: document.getElementById('inspRun').disabled, csvDisabled: document.getElementById('inspExportCsv').disabled, jsonDisabled: document.getElementById('inspExportJson').disabled, result: !!sf.inspection.result };
      set('inspTolSurface', ''); set('inspTolPlumbness', '');
      const after = { valid: sf.inspection.settingsValid, surf: sf.effectiveInspectionSettings.surfaceToleranceMeters, plumb: sf.effectiveInspectionSettings.plumbnessToleranceMeters };
      return { good, bad, after };
    })())`));
    assert.ok(Math.abs(tolUI.good.surface - 2 * 0.0254) < 1e-12);
    assert.ok(Math.abs(tolUI.good.plumb - 0.25 * 0.0254) < 1e-12);
    assert.ok(Math.abs(tolUI.good.elev - 0.5 * 0.0254) < 1e-12);
    assert.equal(tolUI.good.valid, true);
    assert.equal(tolUI.bad.valid, false);
    assert.match(tolUI.bad.err || '', /tolerance|invalid/i);
    assert.equal(tolUI.bad.runDisabled, true);
    assert.equal(tolUI.bad.csvDisabled, true);
    assert.equal(tolUI.bad.jsonDisabled, true);
    assert.equal(tolUI.after.valid, true);
    assert.ok(Math.abs(tolUI.after.surf - 0.5 * 0.0254) < 1e-12);
    assert.ok(Math.abs(tolUI.after.plumb - 0.5 * 0.0254) < 1e-12);

    // Overridden criteria are reflected by a real run and export.
    await evaluate(`(() => { const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input')); }; set('inspTolSurface', '2'); set('inspTolPlumbness', '1/4'); })()`);
    const overrideRun = JSON.parse(await runInspection());
    assert.equal(overrideRun.ok, true);
    const overrideCheck = JSON.parse(await evaluate(`JSON.stringify((() => {
      const r = window.scanflow.inspection.result;
      const c6 = r.members.find(m => m.mark === 'C6');
      const b1 = r.members.find(m => m.mark === 'B1');
      return {
        cfg: { surface: r.config.surfaceToleranceMeters, plumb: r.config.plumbnessToleranceMeters, elev: r.config.elevationToleranceMeters, disp: r.config.displacementToleranceMeters },
        c6: c6 ? { verdict: c6.criteria.columnPlumbness.verdict, tol: c6.criteria.columnPlumbness.toleranceMeters, cls: c6.classification } : null,
        b1: b1 ? { surface: b1.criteria.surfaceDeviation.verdict, surfaceTol: b1.criteria.surfaceDeviation.toleranceMeters, elev: b1.criteria.beamElevation.verdict } : null
      };
    })())`));
    assert.ok(Math.abs(overrideCheck.cfg.surface - 2 * 0.0254) < 1e-12);
    assert.ok(Math.abs(overrideCheck.cfg.plumb - 0.25 * 0.0254) < 1e-12);
    assert.ok(Math.abs(overrideCheck.cfg.elev - 0.5 * 0.0254) < 1e-12);
    assert.ok(Math.abs(overrideCheck.cfg.disp - 0.5 * 0.0254) < 1e-12);
    assert.ok(overrideCheck.c6 && overrideCheck.c6.verdict === 'fail');
    assert.ok(Math.abs(overrideCheck.c6.tol - 0.25 * 0.0254) < 1e-12);
    assert.equal(overrideCheck.c6.cls, 'outside-tolerance');
    assert.equal(overrideCheck.b1.surface, 'pass');
    assert.ok(Math.abs(overrideCheck.b1.surfaceTol - 2 * 0.0254) < 1e-12);
    assert.equal(overrideCheck.b1.elev, 'fail');
    await evaluate(`(() => { const set = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('input')); }; set('inspTolSurface', ''); set('inspTolPlumbness', ''); })()`);

    // --- Alignment preview gating, acceptance, cancellation and undo ---
    await runInspection();
    await evaluate(`(() => {
      window.__fakeFoundPicks = () => {
        const sf = window.scanflow, T = sf.THREE, V = (x, y, z) => new T.Vector3(x, y, z);
        const ext = { u: V(1, 0, 0), v: V(0, 0, 1), width: 1, height: 1, major: 1 };
        sf.found.picks = [
          { axis: 'X', kind: 'wall', target: 'scan', p: V(0, 0, 0), n: V(1, 0, 0), extent: ext, count: 100, rms: 0.001, quality: { rms: 0.001, points: 100 } },
          { axis: 'X', kind: 'wall', target: 'model', p: V(0, 0, 0), n: V(1, 0, 0), tri: [V(0, 0, 0), V(0, 1, 0), V(0, 0, 1)], elem: { type: 'IFCWALL', name: 'W' } },
          { axis: 'Y', kind: 'wall', target: 'scan', p: V(0, 0, 0), n: V(0, 1, 0), extent: ext, count: 100, rms: 0.001, quality: { rms: 0.001, points: 100 } },
          { axis: 'Y', kind: 'wall', target: 'model', p: V(0, 0, 0), n: V(0, 1, 0), tri: [V(0, 0, 0), V(1, 0, 0), V(0, 0, 1)], elem: { type: 'IFCWALL', name: 'W' } },
          { axis: 'Z', kind: 'elev', target: 'scan', p: V(0, 0, 0) },
          { axis: 'Z', kind: 'elev', target: 'model', p: V(0, 0, 0) }
        ];
      };
    })()`);
    const preview = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow;
      const beforeT = sf.C.T.elements.slice();
      window.__fakeFoundPicks();
      sf.previewFound();
      const s = sf.getAlignmentState();
      const p = { preview: !!sf.found.preview, state: s.state, method: s.method, committed: s.committed, result: !!sf.inspection.result, runDisabled: document.getElementById('inspRun').disabled, csvDisabled: document.getElementById('inspExportCsv').disabled, jsonDisabled: document.getElementById('inspExportJson').disabled, canRun: sf.canRunInspection(), tUnchanged: sf.C.T.elements.every((v, i) => v === beforeT[i]) };
      document.getElementById('inspRun').click();
      p.afterClickRunning = sf.inspection.running;
      p.afterClickResult = !!sf.inspection.result;
      p.status = document.getElementById('inspStatus').textContent;
      return p;
    })())`));
    assert.equal(preview.preview, true);
    assert.equal(preview.state, 'preview');
    assert.equal(preview.result, false);
    assert.equal(preview.runDisabled, true);
    assert.equal(preview.csvDisabled, true);
    assert.equal(preview.jsonDisabled, true);
    assert.equal(preview.canRun.ok, false);
    assert.match(preview.canRun.reason, /preview/i);
    assert.equal(preview.tUnchanged, true);
    assert.equal(preview.afterClickRunning, false);
    assert.equal(preview.afterClickResult, false);
    assert.match(preview.status, /preview|accept|cancel/i);
    await wait(200);
    const afterCancelPreview = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow;
      const beforeT = sf.C.T.elements.slice();
      sf.cancelFound();
      const s = sf.getAlignmentState();
      return { preview: !!sf.found.preview, state: s.state, committed: s.committed, result: !!sf.inspection.result, runDisabled: document.getElementById('inspRun').disabled, tUnchanged: sf.C.T.elements.every((v, i) => v === beforeT[i]) };
    })())`));
    assert.equal(afterCancelPreview.preview, false);
    assert.equal(afterCancelPreview.state, 'accepted');
    assert.equal(afterCancelPreview.committed, true);
    assert.equal(afterCancelPreview.runDisabled, false);

    // Accept preview commits and records history; undo restores the previous transform.
    const acceptUndo = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow;
      const beforeT = sf.C.T.elements.slice();
      window.__fakeFoundPicks();
      sf.previewFound();
      sf.acceptFound();
      const accepted = { preview: !!sf.found.preview, state: sf.getAlignmentState().state, method: sf.getAlignmentState().method, committed: sf.getAlignmentState().committed, changed: !sf.C.T.elements.every((v, i) => v === beforeT[i]), runDisabled: document.getElementById('inspRun').disabled };
      document.getElementById('undo').click();
      const undone = { state: sf.getAlignmentState().state, committed: sf.getAlignmentState().committed, restored: sf.C.T.elements.every((v, i) => v === beforeT[i]), runDisabled: document.getElementById('inspRun').disabled };
      return { accepted, undone };
    })())`));
    assert.equal(acceptUndo.accepted.preview, false);
    assert.equal(acceptUndo.accepted.state, 'accepted');
    assert.equal(acceptUndo.accepted.method, 'guided-foundation');
    assert.equal(acceptUndo.accepted.committed, true);
    assert.equal(acceptUndo.accepted.changed, true);
    assert.equal(acceptUndo.accepted.runDisabled, false);
    assert.equal(acceptUndo.undone.state, 'accepted');
    assert.equal(acceptUndo.undone.committed, true);
    assert.equal(acceptUndo.undone.restored, true);
    assert.equal(acceptUndo.undone.runDisabled, false);

    // Interactive rotation preview blocks inspection/exports; cancel restores, release commits and undo reverts.
    await runInspection();
    const rotBefore = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow;
      window.__rotBefore = sf.C.T.elements.slice();
      document.getElementById('inspRun');
      return { state: sf.getAlignmentState().state, result: !!sf.inspection.result, T: window.__rotBefore };
    })())`));
    assert.equal(rotBefore.state, 'accepted');
    assert.equal(rotBefore.result, true);
    const rotPreview = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow, cv = document.querySelector('#stage canvas');
      const r = cv.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      sf.setTool('rotate');
      cv.dispatchEvent(new PointerEvent('pointerdown', { clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 7, bubbles: true }));
      cv.dispatchEvent(new PointerEvent('pointermove', { clientX: x + 60, clientY: y, button: 0, buttons: 1, pointerId: 7, bubbles: true }));
      const s = sf.getAlignmentState();
      const p = { state: s.state, previewType: s.preview?.type, result: !!sf.inspection.result, runDisabled: document.getElementById('inspRun').disabled, csvDisabled: document.getElementById('inspExportCsv').disabled, changed: !sf.C.T.elements.every((v, i) => v === window.__rotBefore[i]) };
      sf.setTool('orbit');
      const after = { state: sf.getAlignmentState().state, restored: sf.C.T.elements.every((v, i) => v === window.__rotBefore[i]), result: !!sf.inspection.result };
      return { p, after };
    })())`));
    assert.equal(rotPreview.p.state, 'preview');
    assert.equal(rotPreview.p.previewType, 'rotate');
    assert.equal(rotPreview.p.result, false);
    assert.equal(rotPreview.p.runDisabled, true);
    assert.equal(rotPreview.p.csvDisabled, true);
    assert.equal(rotPreview.p.changed, true);
    assert.equal(rotPreview.after.state, 'accepted');
    assert.equal(rotPreview.after.restored, true);
    assert.equal(rotPreview.after.result, false);

    await runInspection();
    const rotCommit = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow, cv = document.querySelector('#stage canvas');
      const r = cv.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      sf.setTool('rotate');
      cv.dispatchEvent(new PointerEvent('pointerdown', { clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 8, bubbles: true }));
      cv.dispatchEvent(new PointerEvent('pointermove', { clientX: x + 50, clientY: y, button: 0, buttons: 1, pointerId: 8, bubbles: true }));
      cv.dispatchEvent(new PointerEvent('pointerup', { clientX: x + 50, clientY: y, button: 0, buttons: 1, pointerId: 8, bubbles: true }));
      const s = sf.getAlignmentState();
      const committed = { state: s.state, method: s.method, committed: s.committed, changed: !sf.C.T.elements.every((v, i) => v === window.__rotBefore[i]), result: !!sf.inspection.result, runDisabled: document.getElementById('inspRun').disabled };
      document.getElementById('undo').click();
      const undone = { state: sf.getAlignmentState().state, committed: sf.getAlignmentState().committed, restored: sf.C.T.elements.every((v, i) => v === window.__rotBefore[i]), runDisabled: document.getElementById('inspRun').disabled };
      return { committed, undone };
    })())`));
    assert.equal(rotCommit.committed.state, 'accepted');
    assert.equal(rotCommit.committed.method, 'rotate');
    assert.equal(rotCommit.committed.committed, true);
    assert.equal(rotCommit.committed.changed, true);
    assert.equal(rotCommit.committed.result, false);
    assert.equal(rotCommit.committed.runDisabled, false);
    assert.equal(rotCommit.undone.state, 'accepted');
    assert.equal(rotCommit.undone.committed, true);
    assert.equal(rotCommit.undone.restored, true);
    assert.equal(rotCommit.undone.runDisabled, false);

    // --- Visibility changes and inspection isolation preserve intended scope ---
    const baseScope = JSON.parse(await runInspection());
    assert.equal(baseScope.ok, true);
    const isoStart = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow, r = sf.inspection.result;
      const target = r.members.find(m => m.mark === 'B1') || r.members[0];
      sf.isolateInspectionMember(target.id);
      const before = { total: r.members.length, baselineCounts: r.totals.counts, isolated: sf.inspection.isolatedId, hidden: sf.hidden.size };
      document.getElementById('inspRun').click();
      return before;
    })())`));
    await waitFor('window.scanflow.inspection.running === false && (!!window.scanflow.inspection.result || /failed|rejected/i.test(document.getElementById("inspStatus").textContent))', 90000, 'inspection after isolation');
    const isoResult = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow, r = sf.inspection.result;
      return r ? { members: r.members.length, counts: r.totals.counts, isolated: sf.inspection.isolatedId, hidden: sf.hidden.size } : { none: true, status: document.getElementById('inspStatus').textContent };
    })())`));
    assert.equal(isoStart.isolated !== null, true);
    assert.ok(isoStart.hidden >= 10);
    assert.equal(isoResult.none, undefined);
    assert.equal(isoResult.members, isoStart.total);
    assert.deepEqual(isoResult.counts, isoStart.baselineCounts);
    assert.equal(isoResult.isolated, null);
    assert.equal(isoResult.hidden, 0);

    const hiddenStart = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow;
      const b1elem = Object.entries(sf.M.elems).find(([, e]) => e.tag === 'B1')[0];
      let mesh = null, v0 = null;
      for (const m of sf.M.classes) { const r = m.userData.ranges.find(r => String(r[0]) === b1elem); if (r) { mesh = m; v0 = r[1]; break; } }
      sf.hideElement({ object: mesh, face: { a: v0 } });
      const before = { hidden: sf.hidden.size, result: !!sf.inspection.result };
      document.getElementById('inspRun').click();
      return before;
    })())`));
    assert.ok(hiddenStart.hidden > 0);
    assert.equal(hiddenStart.result, false);
    await waitFor('window.scanflow.inspection.running === false && (!!window.scanflow.inspection.result || /failed|rejected/i.test(document.getElementById("inspStatus").textContent))', 90000, 'inspection after hiding part');
    const hiddenResult = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow, r = sf.inspection.result;
      const b1 = r.members.find(m => m.mark === 'B1');
      const out = { members: r.members.length, notInspected: r.totals.counts['not-inspected'], b1Class: b1?.classification, b1Criteria: b1?.criteria?.surfaceDeviation?.verdict, reason: b1?.reason };
      sf.showAll();
      out.hiddenAfter = sf.hidden.size;
      return out;
    })())`));
    assert.equal(hiddenResult.members, isoStart.total);
    assert.equal(hiddenResult.notInspected, 1);
    assert.equal(hiddenResult.b1Class, 'not-inspected');
    assert.equal(hiddenResult.b1Criteria, 'unevaluated');
    assert.equal(hiddenResult.hiddenAfter, 0);

    const typeStart = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow;
      const sorted = sf.M.classes.slice().sort((a, b) => b.userData.ranges.length - a.userData.ranges.length);
      const target = sorted[0], cb = document.querySelector('#types label input');
      cb.checked = false; cb.dispatchEvent(new Event('change'));
      const before = { ranges: target.userData.ranges.length, result: !!sf.inspection.result };
      document.getElementById('inspRun').click();
      return before;
    })())`));
    assert.equal(typeStart.result, false);
    await waitFor('window.scanflow.inspection.running === false && (!!window.scanflow.inspection.result || /failed|rejected/i.test(document.getElementById("inspStatus").textContent))', 90000, 'inspection after type visibility change');
    const typeResult = JSON.parse(await evaluate(`JSON.stringify((() => {
      const sf = window.scanflow, r = sf.inspection.result;
      const out = { members: r.members.length, notInspected: r.totals.counts['not-inspected'] };
      const cb = document.querySelector('#types label input'); cb.checked = true; cb.dispatchEvent(new Event('change'));
      return out;
    })())`));
    assert.equal(typeResult.members, isoStart.total);
    assert.equal(typeResult.notInspected, typeStart.ranges);

    // --- Repeated fresh imports of the same synthetic file are deterministic end to end ---
    const synthPayload = `
      const W = 24 * 0.0254, D = 12 * 0.0254, H = 12 * 0.0254, off = 0.75 * 0.0254;
      const obj = [
        'v 0 0 0', 'v 24 0 0', 'v 24 12 0', 'v 0 12 0',
        'v 0 0 12', 'v 24 0 12', 'v 24 12 12', 'v 0 12 12',
        'f 1 4 3', 'f 1 3 2',
        'f 5 6 7', 'f 5 7 8',
        'f 1 2 6', 'f 1 6 5',
        'f 4 8 7', 'f 4 7 3',
        'f 1 5 8', 'f 1 8 4',
        'f 2 3 7', 'f 2 7 6'
      ].join('\\n') + '\\n';
      const faces = [
        { n: [0, 0, -1], f: (u, v) => [u, v, 0] },
        { n: [0, 0, 1], f: (u, v) => [u, v, H] },
        { n: [0, -1, 0], f: (u, v) => [u, 0, v] },
        { n: [0, 1, 0], f: (u, v) => [u, D, v] },
        { n: [-1, 0, 0], f: (u, v) => [0, u, v] },
        { n: [1, 0, 0], f: (u, v) => [W, u, v] }
      ];
      const lines = ['2400'];
      for (let fi = 0; fi < faces.length; fi++) {
        const face = faces[fi];
        const extentA = fi < 2 ? W : fi < 4 ? W : D;
        const extentB = fi < 2 ? D : H;
        const rows = 20, cols = 20;
        for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) {
          const u = extentA * (i + 0.5) / rows, v = extentB * (j + 0.5) / cols;
          const base = face.f(u, v), x = base[0] + face.n[0] * off, y = base[1] + face.n[1] * off, z = base[2] + face.n[2] * off;
          lines.push(x.toFixed(8) + ' ' + y.toFixed(8) + ' ' + z.toFixed(8));
        }
      }
      const pts = lines.join('\\n') + '\\n';
    `;
    const importSynthetic = async () => {
      await evaluate(`(async () => {
        ${synthPayload}
        const modelFile = new File([obj], 'synthetic-box.obj', { type: 'text/plain' });
        const scanFile = new File([pts], 'synthetic-box.pts', { type: 'text/plain' });
        await window.scanflow.openFiles([modelFile, scanFile], { budget: 600, seed: 1337 });
        return true;
      })()`);
      const beforeConfirm = JSON.parse(await evaluate(`JSON.stringify((() => {
        const sf = window.scanflow;
        return { state: sf.getAlignmentState().state, committed: sf.getAlignmentState().committed, runDisabled: document.getElementById('inspRun').disabled, canRun: sf.canRunInspection(), result: !!sf.inspection.result };
      })())`));
      assert.equal(beforeConfirm.state, 'initial');
      assert.equal(beforeConfirm.committed, false);
      assert.equal(beforeConfirm.runDisabled, true);
      assert.equal(beforeConfirm.canRun.ok, false);
      assert.match(beforeConfirm.canRun.reason, /commit|confirm/i);
      const aligned = await evaluate('window.scanflow.confirmAlignment()');
      assert.equal(aligned, true);
      const sample = JSON.parse(await evaluate(`JSON.stringify((() => {
        const sf = window.scanflow, c = sf.C;
        const bytes = new Uint8Array(c.pos.buffer, c.pos.byteOffset, c.pos.byteLength);
        let h = 2166136261 >>> 0;
        for (let i = 0; i < bytes.length; i++) { h ^= bytes[i]; h = Math.imul(h, 16777619) >>> 0; }
        return { n: c.n, hash: h, total: c.total, sampling: c.sampling, alignState: sf.getAlignmentState().state, runDisabled: document.getElementById('inspRun').disabled };
      })())`));
      const runInfo = JSON.parse(await runInspection());
      assert.equal(runInfo.ok, true);
      const report = JSON.parse(await evaluate(`JSON.stringify((() => {
        const r = window.scanflow.inspection.result;
        return { members: r.members, counts: r.totals.counts, sampling: r.sampling, alignment: { matrix: r.alignment.matrix, method: r.alignment.method, committed: r.alignment.committed, state: r.alignment.state }, config: r.config, limitations: r.limitations, modelOrigin: r.model.origin, cloudOrigin: r.cloud.origin, cloudPointCount: r.cloud.pointCount };
      })())`));
      return { sample, runInfo, report };
    };
    const firstImport = await importSynthetic();
    const secondImport = await importSynthetic();
    assert.equal(firstImport.sample.alignState, 'accepted');
    assert.equal(firstImport.sample.runDisabled, false);
    assert.equal(firstImport.sample.n, secondImport.sample.n);
    assert.equal(firstImport.sample.hash, secondImport.sample.hash);
    assert.deepEqual(firstImport.sample.sampling, secondImport.sample.sampling);
    assert.equal(firstImport.sample.sampling.seed, 1337);
    assert.equal(firstImport.sample.sampling.algorithmVersion, '1.0.0');
    assert.equal(firstImport.sample.sampling.importPointBudget, 600);
    assert.ok(firstImport.sample.sampling.retainedPointCount > 0 && firstImport.sample.sampling.retainedPointCount <= 660, 'sampling ' + JSON.stringify(firstImport.sample.sampling));
    assert.ok(firstImport.sample.n <= 660 && firstImport.sample.n > 0);
    assert.deepEqual(firstImport.report.members, secondImport.report.members);
    assert.deepEqual(firstImport.report.counts, secondImport.report.counts);
    assert.deepEqual(firstImport.report.sampling, secondImport.report.sampling);
    assert.deepEqual(firstImport.report.alignment, secondImport.report.alignment);
    assert.deepEqual(firstImport.report.config, secondImport.report.config);
    assert.equal(firstImport.report.members.length, 1);
    assert.equal(firstImport.report.members[0].classification, 'outside-tolerance', JSON.stringify({ m: firstImport.report.members[0], mo: firstImport.report.modelOrigin, co: firstImport.report.cloudOrigin, cp: firstImport.report.cloudPointCount }));
    assert.equal(firstImport.report.members[0].criteria.surfaceDeviation.verdict, 'fail');
    assert.equal(firstImport.report.sampling.importSeed, 1337);
    assert.equal(firstImport.report.sampling.importPointBudget, 600);
    assert.equal(firstImport.report.sampling.importAlgorithmVersion, '1.0.0');
    assert.equal(firstImport.report.sampling.inspectionPointBudget, 750000);
    assert.equal(firstImport.report.sampling.seed, 1337);

    // --- Performance/memory metrics ---
    const perf = await send('Performance.getMetrics');
    const metric = name => perf.metrics.find(m => m.name === name)?.value ?? null;
    drainErrors();
    assert.deepEqual(errors, [], `Page errors: ${errors.join('\n')}`);

    const report = {
      workflow: 'Chromium headless E2E inspection',
      appVersion: '1.7.1',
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
