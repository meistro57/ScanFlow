# AGENTS.md

ScanFlow is a static, single-page, browser-only 3D viewer that overlays a structural steel model (IFC, GLB/GLTF, OBJ, STL) with a laser-scan point cloud (E57, LAS, LAZ, PLY, PTS, XYZ, TXT, CSV, ASC) for alignment, inspection, measurement, sectioning and distance checking. There is no backend; all files are parsed locally in the browser.

## Repository layout

- `index.html` — the application: page markup/controls, CSS, an inline web-worker script, and the inline ES module for the viewer. Edit this directly for UI/viewer changes.
- `cloud-import.mjs` — pure ES module for extensible cloud provider adapters (Autodesk Drive, Google Drive, Dropbox, OneDrive, Direct HTTPS), share URL resolution, binary/text header validation, streaming downloads with progress/cancellation/Range-resume/OPFS disk buffering, fast SHA-256 sample fingerprinting, IndexedDB metadata cache and opt-in recent links.
- `cloud-connector.mjs` — optional zero-dependency loopback-only Node.js local connector (`127.0.0.1:8091`) with SSRF/DNS-rebinding, unsafe-redirect, origin-allowlist and bounded-download protections for CORS-restricted cloud hosts.
- `project-manifest.mjs` — pure ES module for versioned `scanflow.project.v1` portable project manifests (`.scanflow.json`), privacy sanitization (zero credentials, opt-in cloud URLs), legacy `scan-alignment.json` compatibility and source-file identity change detection.
- `cad-placement.mjs` — pure ES module and single canonical source of truth for local↔world transforms, Advance Steel / CAD insertion X/Y/Z + CCW Z-rotation decomposition, pitch/roll tilt detection, RCP/RCS↔E57 origin correspondence and known-point verification, plus full-precision CSV/JSON export.
- `foundation-solver.mjs` — pure ES module for deterministic robust plane fitting and six-click X/Y/Z foundation registration; imported by `index.html` and tested directly with Node.
- `foundation-auto.mjs` — pure ES module for automatic concrete IFC isolation, deterministic voxelization, planar patch and structural feature extraction, 4-PlCS/corner candidate generation, defect-preserving Tukey-biweight control refinement, deviation reporting and symmetry/ambiguity detection.
- `foundation-auto-worker.mjs` — thin ES module Web Worker wrapping `foundation-auto.mjs` for non-blocking execution and instant cancellation.
- `inspection-engine.mjs` — pure ES module for deterministic per-member structural inspection: stable member IDs, spatially balanced sampling, BVH scan-to-model association with ambiguity exclusion, signed surface deviations, density-cell-normalised statistics, least-squares X/Y/Z displacement, beam elevation, column plumbness, independent model-to-scan coverage, classifications, member-weighted totals, summaries and CSV/JSON exports (`scanflow.inspection.v1`).
- `inspection-worker.mjs` — thin ES module Web Worker wrapping `inspection-engine.mjs` with progress, cancellation-by-termination and buffer transfers.
- `tests/cloud-import.test.mjs`, `tests/cloud-connector.test.mjs`, `tests/project-manifest.test.mjs`, `tests/cad-placement.test.mjs` — `node:test` suites covering cloud provider adapters, header validation, streaming/Range/cancellation/memory, connector security, portable projects and Advance Steel CAD placement round-trips/correspondence/tilt/exports.
- `tests/inspection-engine.test.mjs` & `tests/synthetic-inspection.mjs` — deterministic synthetic inspection fixtures and `node:test` suite covering defects, coverage/classification, ambiguity, clutter/concrete, rotated members, units, large survey offsets, cancellation, exports and project summaries.
- `tests/browser-inspection.mjs` — dependency-free headless Chromium/CDP workflow test for the inspection panel, colourisation, invalidation, exports and project persistence (writes `docs/screenshots/`).
- `tests/foundation.test.mjs` — `node:test` suite for plane fits, known rigid transforms, units, sign/non-orthogonal cases and pick undo/reset.
- `tests/auto-foundation.test.mjs` & `tests/synthetic-foundations.mjs` — `node:test` suite and synthetic foundation dataset generator covering arbitrary poses, intentional defects, partial scans, uneven density, noise/clutter, symmetry, stepped elevations, non-orthogonal walls, units, State Plane offsets, tilt, reference locking and benchmarks.
- `docs/cloud-import-and-projects.md` — Phase 1 provider investigation, connector security model, portable project schema, verified vs. experimental status and Phase 5 large-file roadmap.
- `docs/auto-foundation-alignment.md` — technical notes, benchmarks, honest limitations and Phase 5 architecture hooks.
- `docs/cad-placement-advance-steel.md` — coordinate-frame conventions, Advance Steel CAD placement equations, RCP/E57 origin correspondence workflow and validation status.
- `docs/inspection-engine.md` — structural inspection architecture, algorithms, classifications, interface, exports, measured fixture accuracy, performance and limitations.
- `assets/scanflow.svg` — approved ScanFlow icon and wordmark used in the header and README.
- `ifc-engine.js`, `laz-engine.js` — generated, base64-encoded WebAssembly for web-ifc 0.0.81 and laz-perf 0.0.7. They set `window.ENGINES.ifc` / `window.ENGINES.laz`. **Do not edit or regenerate**; they are loaded at runtime by relative `<script>` URL and must stay next to `index.html`.
- `serve.sh` — local development server.
- `README.md`, `LICENSE`.

No `package.json`, build step, bundler, linter, CI or formatter exists. Do not introduce one unless asked; edit `index.html` directly.

## Commands

- Run locally: `bash serve.sh` (defaults to port 8090, auto-increments if busy, binds `127.0.0.1`, opens Windows `explorer.exe` if present). Optional port: `bash serve.sh 9000`. Optional local cloud connector: `bash serve.sh --connector` (or `node cloud-connector.mjs`). Stop with Ctrl+C.
- Deploy: GitHub Pages serves the repo root from `main`; `index.html`, `ifc-engine.js`, `laz-engine.js` and the root `.mjs` modules must remain together at the root.
- Automated tests: `node --test tests/foundation.test.mjs tests/auto-foundation.test.mjs tests/cloud-import.test.mjs tests/cloud-connector.test.mjs tests/project-manifest.test.mjs tests/cad-placement.test.mjs tests/inspection-engine.test.mjs` (no dependencies).
- Browser workflow test (optional, needs Chromium/Chrome or `CHROME_PATH`): `node tests/browser-inspection.mjs`.
- Viewer changes: verify by serving the page in a browser (the app exposes a `window.scanflow` inspection API for console automation; see below). Runtime requires internet access for CDN dependencies even when served locally.

## Runtime dependencies (network)

Loaded from CDNs at runtime; versions are pinned:

- three.js `0.187.0` via import map (`three`, `three/addons/`), three-mesh-bvh `0.10.0` (`three-mesh-bvh`), Google Fonts Barlow.
- In the worker via `importScripts`: `web-ifc@0.0.81/web-ifc-api-iife.js`, `laz-perf@0.0.7/lib/worker/laz-perf.js`.
- WASM binaries come from the local `*-engine.js` files, decoded from base64 to `Uint8Array`, passed to the worker and served through a stubbed `self.fetch`.

## Architecture inside `index.html`

Three major blocks, in order:

1. **Panel markup and `#stage`** — left control panel (`#panel`) with the `ScanFlow` header (version badge filled from `VERSION`, Issues link to `https://github.com/meistro57/ScanFlow/issues`) and sections (Steel model, Point cloud, Project, Line up, Foundation alignment, CAD Placement / Advance Steel, Structural inspection, Appearance, Section box, Steel by type, Selected part), and the 3D stage (`#stage`) containing canvas prepended by JS, `#tags` label overlay, `#bar` tool buttons and `#drop` overlay. Styles are split across two `<style>` blocks near their markup. The custom `<claude-header>` tag is just a styled element; don't "fix" it. The single version source is `const VERSION` in the module; it drives the header badge/button, changelog modal (`CHANGELOG`, newest first; add a dated entry when bumping `VERSION`), alignment export (`version` field) and `window.scanflow.version`. Bump it for releases.
2. **Worker source** — a `<script type="text/x-worker" id="workerSource">` block that is never executed inline. Its text is turned into a `Blob` URL and instantiated as a `Worker` by `run()`. It handles:
   - IFC parsing (`loadIfc`, web-ifc) → grouped by IFC type with per-element vertex ranges (`ranges: [[expressID, firstVertex], ...]`), `elems` metadata, origin.
   - On-demand IFC property sets for selected elements (`ifcProps`).
   - Point-cloud readers: E57 (paged, bit-packed, scanner pose), LAS, LAZ, PLY, and text formats (PTS/XYZ/CSV/etc.).
   - `Sink` performs random thinning to the point budget (default 5M, selectable 2M–30M) and stores positions relative to a rounded double-precision origin.
   - `pack()` shuffles then sorts points into spatial tiles; each tile becomes its own `THREE.Points` geometry so rendering can thin by draw range and distance checks can skip tiles outside the steel bounds by testing tile bounding boxes.
   - Special `pack` message is used by the built-in sample generator on the main thread to reuse tile packaging.
3. **Main ES module** — Three.js scene, UI state and wiring, alignment solvers, distance checking, section box, file opening, sample generation, and debug API.

### Worker protocol

- Main → worker: `{ t: 'ifc', file, wasm }`, `{ t: 'props', id }`, `{ t: 'cloud', items, budget, wasm }`, `{ t: 'pack', p, c, i, o }`.
- Worker → main: `{ t: 'progress', f, msg }`, `{ t: 'error', msg }`, `{ t: 'props', id, rows }`, `{ t: 'model', classes, elems, origin, schema }`, `{ t: 'cloud', pos, col, tiles, lo, hi, origin, rgb, int, n, total }`.
- `run(which, msg, onDone)` keeps one worker per slot (`M` for model, `C` for cloud) and terminates the previous worker in that slot before starting a new job. Typed-array buffers are transferred on `model`/`cloud` responses.
- Meshes for GLB/GLTF/OBJ/STL are parsed on the main thread with Three.js addon loaders (`meshFile`) rather than in the worker.

### Coordinate system and units

- World/scene coordinates are **Z-up, meters**. `IN = 0.0254`.
- IFC (web-ifc returns Y-up) is converted to Z-up in the worker, with the first vertex used as a rounded origin subtracted from all positions. `M.origin` restores file world offsets where needed (e.g. bottom/top elevations, alignment file export).
- Cloud points are stored in float32 in **scan-file units relative to `C.origin`** (double-precision origin). The unit scale `k = unit($('unitC').value)` is applied at render time via `cloud.matrix = C.T * scale(k)`. `C.T` is the rigid/affine transform mapping scan-local meters (post-unit-scale) into steel-local meters (steel origin subtracted). `applyT()` is the single place that applies `C.T` and updates derived state (height color range, clears distance results, sections).
- `UNITS` supports `m`, `ft`, `usft`, `in`, `mm`. Loaded clouds default to meters (`'m'`); IFC models are meters; GLB/GLTF are treated as meters (`'m'`), OBJ/STL as inches (`'in'`). Model unit can be changed from the UI (`setModel(M.base, ...)` with a new unit).
- `worldT()` / `fromWorld()` convert between the internal steel-local representation and the alignment file's world convention: `steel file coordinates = matrix × scan file coordinates`, matrix column-major in meters. Alignment JSON has `{ app: 'ScanFlow', model, scan, scanUnits, note, matrix }`; `loadAlign` validates these fields.
- Alignments are auto-saved to `localStorage` under `scanflow:${M.name}:${M.size}|${C.name}:${C.size}` (skipped for the built-in sample via `M.sample`/`C.sample`). Loading files with the same names/sizes restores the saved placement automatically.

### Key behaviors and non-obvious details

- **Rendering is on-demand** via a `dirty` flag (`redraw()`) checked in the `requestAnimationFrame` loop. While the camera is moving, cloud draw ranges are trimmed to roughly 3M points; the full cloud renders when motion stops ("thin while moving").
- **Point cloud custom shader** `ptMat` uses attributes `tint` (RGBA), `dev` (per-point distance bin, `Uint8Array`; `255` means not near/far) and `insp` (per-point inspection state: 255/none, 0 insufficient, 1 acceptable, 2 positive, 3 negative, 4 ambiguous; `C.inspArr`). `mode`: 0 photo color, 1 intensity (`tint.a`), 2 height ramp, 3 distance-from-steel colors, 4 inspection signed-deviation colors. `dev` bins map `0..254` to `0..DEV_MAX` where `DEV_MAX = 6 inches`. `devSummary()` reports the percentage of points within 6" of steel that are inside the selected tolerance; points farther than 6" are excluded.
- **Distance check** (`runDev`) queries the nearest point on visible steel meshes using `MeshBVH.closestPointToPoint`. Results are cleared (`clearDev`) whenever the scan transform/units or steel changes; changing tolerance only recomputes the summary, not the bins.
- **Steel geometry**: each IFC type becomes one `THREE.Mesh` with vertex colors and a `MeshBVH` bounds tree; its `userData` holds `{ name, parts, v, i, ranges }`. IFC beam and plate types (`/beam|plate/i`) are colored oxide red (`[156, 58, 38]`) in the worker regardless of file colors; other types use the file color or plain gray (and the sample's beams/plates use the same oxide red). `elementAt()` binary-searches vertex ranges to identify the element under a raycast hit. Edges (`EdgesGeometry`) are only added when total triangles `< 6e5`. Selection duplicates the element's triangles with `pickMat`.
- **Alignment modes**:
  - Point pairs (`tool === 'align'`): pairs compare steel scene points to scan-local meters points (`metersLocal`). `solvePairs` computes a quaternion via `turnOnto`/`jacobi`; when "Keep scan level" (`#plumb`) is checked it constrains rotation to Z and requires only 2 pairs, otherwise 3. Button text reflects remaining pairs needed.
  - Faces (`tool === 'faces'`): pick a steel face (normal oriented toward viewer), then a scan face. `scanFace` finds a flat local patch around the clicked scan point via random plane voting and least-squares refinement; results store steel plane `(mp, mn)` and scan plane `(sp, sn)` in scan meters. `lockedDirs()` counts independent normal directions (up to 3). `solveFaces` solves rotation + translation (with tiny `hold` regularization for unconstrained directions); "plumb" restricts to yaw only. Warns if worst face angle > 2°.
  - `fineFit`: iteratively reweighted least squares pulling scan points toward nearest steel using the BVH, with `#reach` and plumb options; only commits if cost improves.
  - Moves go through `move(T, keep)` which pushes onto `history` for undo, applies, persists. Nudge pad, "Center on steel" (`centerT`), Clear/Undo all use it. Numeric **Rotate scan** controls call `rotateScan(axis, deg)` around the cloud centre; the interactive `rotate` tool previews live via `C.T` and commits one history entry on pointer-up (restores and clears `rotDrag` on cancel/Esc).
  - **Manual alignment** (`#manX/#manY/#manZ/#manRot`, `applyManual`, `readManual`): places the scan file's `0,0,0` origin in steel file coordinates using decimal feet (converted with `0.3048`) and a Z rotation, then converts through `fromWorld()` into `C.T`. `readManual()` extracts the current translation and horizontal rotation from `worldT()`; `afterLoad()` calls it when both files are present. Enter/Apply commits via `move()`, so undo and saved alignments work normally.
  - Picking is two-step with one of the two layers hidden while picking (`alignPrompt`); `#plumb`/`#reach`/`#step` are shared UI controls.
  - Camera `orbit`, `walk` (WASD/QE/Shift, pointer-drag look, wheel speed), `measure` (click two points), `hide` (click a steel part to remove its triangles, edges and BVH/collision surface from the scene; the `Show all` bar button restores hidden parts) and `rotate` (drag left/right around the vertical axis; Shift slows; Esc cancels/leaves) tools: tools switch via `setTool()` which syncs `aria-pressed`, button labels and tips. Escape resets tool/selection or clears measurements. Element hiding maintains a global `hidden` Set of element IDs and a `touched` Set of affected meshes; `applyHidden()` rebuilds each affected mesh's filtered index, `MeshBVH` and edge lines, and hidden parts are excluded from picking, fine fit and distance checks. Hidden state is cleared when a model is dropped/loaded.
  - Orthographic "Parallel" camera (`setFlat`) shares the orbit target and syncs zoom based on perspective distance.
- **Foundation alignment** (`tool === 'found'`, section `#dFound`): six picks ordered scan/model for X, Y walls then scan/model for Z elevation points. Scan walls use `fitPlane` in `foundation-solver.mjs` via `foundScanPlane` over an 18" local neighborhood; model walls use mesh face triangles. `solveFoundation` computes a rigid transform from two wall normals/offsets and the elevation pair, reports residuals/warnings, and optionally solves pitch/roll only when scan plane quality supports it (`#fndTilt`); otherwise it keeps yaw-only. Preview uses `found.preview.T` in `applyT()` without changing `C.T`; `move(T, keep)` and the existing undo history commit/undo accepted moves. `Back`, `Redo from here`, and `Reset` edit `found.picks`.
- **Structural inspection** (`inspection` state, `runInspectionNow`, `inspection-worker.mjs`): builds input from `M.base.classes` (model unit scale) and tile-balanced scan points (`C.pos` or deterministic per-tile shares capped at `INSPECTION_MAX_POINTS = 750000`), sends `{ t: 'inspect', input, options }` to the module worker (falls back to main-thread `runInspection` on worker error), maps `pointResults` states into `C.inspArr` and applies steel vertex colors or cloud mode 4 per `#inspColorMode`. Results carry run tokens; `invalidateInspection(reason)` terminates the worker, clears results/colours/isolation and shows a stale notice on model/scan load/remove, `applyT()`, hide/show, type visibility and inspection settings changes. `restoreInspectionFromProject` restores settings and saved summary from `manifest.structuralInspection`; `buildInspectionProjectPayload()` writes them. Member rows support search, sort, focus (`focusInspectionMemberById`) and isolation (`isolateInspectionMemberById`, direct `hidden` manipulation so it does not invalidate results); `clearInspectionIsolation(true)` restores prior hidden state.
- **Section box** (`sectionUI`) builds `sectBox` and `renderer.clippingPlanes` from 6 normalized 0..1 sliders over `fullBox()`. All picking tests respect `inside(p)` (sectBox) and raycasts set `ray.firstHitOnly = !sectBox` because clipping planes require checking multiple hits.
- **Built-in sample** (`sample()`) runs automatically on page load: a simulated steel frame plus a made-up point cloud, generated synchronously/procedurally and sent through the worker `pack` message. It deliberately builds beam **B1** 1½" low and column **C6** leaning 1" as a tutorial. If a real file is opened while the sample is still loading, the sample bails out. Keep sample behavior and wording consistent with README.
- **Unsupported format hints** live in the `HELP` regex table (`openFiles`); `.json` files are treated as alignment files. `openFiles` supports multiple scan files merged together, and drag-and-drop on the page.
- **Important limits/messages** are user-facing and documented in README: LAZ files over 1.5 GB are rejected (export LAS/E57); IFC types matching `/space|opening|grid|annotation/i` are skipped; unsupported formats get targeted export hints (RCP/RCS → E57, DWG/DXF/RVT/etc. → IFC2x3, PTX → E57/PTS, zip → unzip first).
- **Downloads**: `save()` uses `window.claude?.use?.('downloads')` when hosted in a Claude environment, otherwise falls back to a Blob anchor; preserve both paths. Snapshot downloads `scanflow-view.png`; alignment downloads `scan-alignment.json`.
- **Debug/test hook**: at the end of the module, `window.scanflow` exports `{ version, look(c, d, r), scanFace, fitPlane, solveFoundation, faces, M, C, found, autoFound, cadState, inspection, runInspection (runs inspection), cancelInspection, getInspectionReport, buildInspectionInput, invalidateInspection, focusInspectionMember, isolateInspectionMember, setInspectionSettings, renderInspectionUI, exportInspectionCsv, exportInspectionJson, openFiles, move, THREE, solvePairs, fineFit, runDev, view, setTool, draw, pairs, cam, bins, hidden, hideElement, showAll, previewFound, acceptFound, cancelFound, foundBack, foundReset, foundRedo, foundClick, rotateScan, applyManual, readManual }` (see the full object for cloud/project/CAD helpers). Useful for driving the app from browser devtools/automation (e.g. set camera view, inspect alignment state, trigger distance checks).

## Editing conventions

- `index.html` is hand-written but densely formatted: many logical statements are on one long line, especially inside the worker and wiring sections; CSS is minified. Match the surrounding style with surgical edits rather than reformatting the file. The main module is a single `<script type="module">` and worker is a single `<script type="text/x-worker">`.
- No semicolon-free / lint rules are enforced, but existing code is compact ES2020+ (top-level await, optional chaining, nullish coalescing, BigInt, private-ish patterns are avoided). Browser-only APIs (Workers, Blob URLs, WebGL, DOMParser, ResizeObserver, localStorage). Do not introduce Node-only code or a build pipeline.
- DOM creation uses the `el(tag, text, props)` helper and `$(id)` lookup; IDs referenced by JS must stay in sync with markup. UI state is mostly derived by `buttons()`, `look()`, `sectionUI()` and `alignPrompt()` rather than per-control handlers.
- Avoid logging sensitive client data; README explicitly says to keep client models, scans, alignment files and identifying screenshots out of the public repository. Files are never uploaded; everything stays in the browser.

## Known caveats

- `window.claude` is an optional host-integration hook (and `<claude-header>` is a host-injected/custom tag); `$('openM')`/`$('openC')` etc. still drive standard file inputs when it is absent.
- Some state resets are subtle: changing scan units recenters the scan on the steel and clears picks; changing the model calls `dropModel` + `place`; `applyT` invalidates distance-check bins; `C.sample`/`M.sample` disable persistence and coordinate-mismatch auto-centering.
- There are no browser automation tests; verify viewer changes by running the app (`bash serve.sh`) and exercising the UI or `window.scanflow`. The deterministic solver suite is `node --test tests/foundation.test.mjs`. The README's "Try the sample" flow (Distance from steel, tolerance 1/2", Check distances → B1 low, C6 lean) is the canonical smoke test.
