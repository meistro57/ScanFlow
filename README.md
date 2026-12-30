<h1 align="center"><img src="assets/scanflow.svg" alt="ScanFlow" width="550"></h1>

**Compare structural steel with a laser scan in your browser.** Walk through the model and point cloud together, cut a section through a connection, and see where the scanned surfaces differ from the design.

[Try the sample](#try-the-sample) · [Run locally](#run-locally) · [Open from Cloud](#open-from-cloud) · [Portable projects](#portable-projects) · [File formats](#file-formats) · [Align a scan](#align-a-scan) · [CAD placement](#cad-placement--advance-steel) · [Structural inspection](#inspect-structural-members) · [GitHub Pages](#publish-with-github-pages)

## Try the sample

ScanFlow opens with a simulated steel frame and scan. Can you spot the low beam and the leaning column?

1. [Start ScanFlow locally](#run-locally). Leave the sample files in place.
2. Under **Appearance**, change **Scan color** to **Distance from steel**.
3. Set **Tolerance** to **1/2"** and click **Check distances**.
4. Drag to orbit, right-drag to pan and scroll to zoom. Click a steel member to inspect its mark and section.
5. Expand **Structural inspection** and click **Run inspection** to classify each member and measure beam elevation and column plumbness.


<img width="2324" height="1718" alt="image" src="https://github.com/user-attachments/assets/115bcd8f-06b3-4118-88d9-e4119e0069f5" />



<details>
<summary>Check your findings</summary>

Beam **B1** sits **1½ inches low**. Column **C6** leans **1 inch**. Try changing the tolerance and watch how the percentage changes. In **Structural inspection**, B1 and C6 are classified **Outside tolerance**; B1 measures about **1½ inches low** in elevation. The built-in sample uses thin W-section geometry, so the sample C6 lean reads somewhat under 1 inch; the deterministic test fixture measures 1 inch.

</details>

## Run locally

On Linux or WSL with Git and Python 3 installed, run the following commands.

```bash
git clone https://github.com/meistro57/ScanFlow.git
cd ScanFlow
bash serve.sh
```

Open [localhost:8090](http://localhost:8090/) or the URL printed in the terminal if that port is busy. Use `bash serve.sh 9000` to request another port. Pass `--connector` (`bash serve.sh --connector`) to also start the optional loopback-only local cloud connector (`127.0.0.1:8091`) for providers that block browser CORS. Press **Ctrl+C** to stop the server.

ScanFlow reads model and scan files in your browser. It loads 3D libraries and fonts from the internet, even when you run it locally. No build step is required.

## Open from Cloud

Click **From cloud** under **Steel model** or **Point cloud** to open files from authorized cloud-storage links without manual transfers where providers permit direct retrieval:

- **Direct HTTPS (including APS/S3 pre-signed URLs, Cloudflare R2, GCS, Azure Blob, GitHub Raw):** streams directly in the browser with progress, transfer speed, cancellation, HTTP Range resume and OPFS disk buffering for large files (> 64 MB).
- **Google Drive:** paste a shared file link. Because Google Drive blocks cross-origin browser `fetch()` (CORS), stream directly using the optional local connector (`bash serve.sh --connector` or `node cloud-connector.mjs`), supply an optional session-only read-only Google Drive API key (held in memory only, never saved or exported), or use the one-click **Download in browser** + **Import downloaded file** fallback.
- **Autodesk Drive (`autode.sk` / `drive.autodesk.com`):** Autodesk Drive public share links open an interactive web viewer rather than a public direct-download endpoint and block cross-origin browser requests. ScanFlow recognizes Autodesk Drive links automatically, opens the share page for authorized download (respecting owner permissions and passwords), and lets you import the downloaded file immediately. Pre-signed APS OSS / S3 URLs stream directly via Direct HTTPS.
- **Dropbox & Microsoft OneDrive:** detected automatically; stream public download links via the optional local connector or use the one-click browser download + import fallback.

ScanFlow validates file headers before parsing (rejecting HTML viewer, sign-in or error pages immediately), never sends private links to third-party CORS proxies, and keeps recent cloud links **off by default** (strictly opt-in). See [docs/cloud-import-and-projects.md](docs/cloud-import-and-projects.md) for provider details, connector security protections and large-file architecture.

## Portable projects

Expand **Project** in the side panel to save or reopen a versioned **`.scanflow.json`** project manifest containing:

- Model and point-cloud references, units, origins and fast SHA-256 sample fingerprints.
- Accepted rigid alignment transform and alignment method.
- Visibility toggles, hidden steel parts, hidden IFC classes and appearance settings.
- Perspective or orthographic camera position and target, section box, measurements, inspection notes, distance-check tolerance and automatic foundation alignment summaries.
- Structural inspection settings (units, default and optional per-measurement tolerances, minimum coverage/support, sampling configuration) and the latest inspection summary (classification counts, totals, fingerprints, alignment matrix/method/committed snapshot, sampling metadata and algorithm version).

Private cloud share URLs are **excluded by default** on export; check **Include cloud share URLs in export** only when sharing a project with an authorized teammate. API keys and credentials are never exported. When reopening a project, ScanFlow checks file identities and warns before applying a saved alignment to changed geometry. Existing `scan-alignment.json` files continue to work seamlessly.

## File formats

| Input | Open directly | Export first |
| --- | --- | --- |
| Steel model | IFC2x3, IFC4, GLB, OBJ, STL | In Advance Steel, export a DWG as IFC2x3. |
| Point cloud | E57, LAS, LAZ, PLY, PTS, XYZ | In ReCap, export RCP or RCS as E57. |

## Align a scan

1. Choose **Open model** and **Open scan**. Confirm **File units** before picking references. If the scan is centered on the steel, it may still need alignment.
2. Select **Match faces**. Pick a flat face on the steel, then the same face on the scan from the same side. Repeat for three different directions, such as a top, a side and an end.
3. Select **Line up from faces**. Check how many directions are locked and the worst face error. Inspect a fourth face away from your picks to check the fit.
4. Select **Save alignment** to download `scan-alignment.json`. Use **Load** with the same model and scan to restore the placement.

If flat faces are hard to identify, start with **Pick matching points**. Spread the pairs across the structure. **Fine fit to steel** averages across the steel and can move the scan away from your chosen control faces. Skip it when those faces govern the alignment.

### Concrete foundation alignment

#### Automatic foundation alignment

Use **Auto-align Foundation** inside **Foundation alignment** to register an as-built concrete foundation scan against concrete geometry in the loaded model without manual picks:

1. Open the model and scan and confirm **File units**.
2. Expand **Foundation alignment** and optionally inspect **Concrete isolation & options** to verify or override which model classes are treated as concrete (structural steel beams, plates, fasteners and steel columns are excluded automatically).
3. Click **Auto-align Foundation**. Processing runs in a background Web Worker with live progress and a **Cancel** button.
4. Review the previewed alignment, matched green/blue/red planes, gold corners, confidence badge, placement in decimal feet, rotation in degrees, control RMS, coverage, and any warnings.
5. Cycle ranked candidates if alternatives exist (for example, on a symmetric foundation), lock a known reference wall under **Matched surfaces & locks** to break symmetry and re-solve, or click **Accept alignment** to commit (**Cancel preview** restores the scan; **Undo move** reverses accepted moves; **Save alignment** exports `scan-alignment.json`).

The solver keeps scale fixed (rigid transform only), defaults to level (yaw + X/Y/Z) unless reliable pitch/roll evidence is enabled and verified, and holds shifted or out-of-square surfaces out of control refinement so real construction defects remain visible. See [docs/auto-foundation-alignment.md](docs/auto-foundation-alignment.md) for algorithm details, synthetic benchmarks, limitations and future architecture notes.

**Field validation note.** Automatic registration has been validated on synthetic foundation fixtures (arbitrary transforms, defects, partial scans, clutter, symmetry, stepped levels, units and large State Plane offsets) and has not yet been field-validated on real owner-provided E57/IFC project pairs. Always inspect the preview and verify critical dimensions against independent field checks.

#### Guided six-click fallback

Use the six-click **Start foundation picks** workflow below **Auto-align Foundation** whenever you want explicit operator-chosen references (two wall faces and an elevation point). Pick the scan first, then the matching model face, for each axis in order:

1. **X scan** and **X model** — a vertical concrete wall face on each, usually facing the same way.
2. **Y scan** and **Y model** — a second wall facing a different way, roughly at right angles to X.
3. **Z scan** and **Z model** — a known elevation point, such as the top of a wall or pad.

The detected scan plane is fitted from nearby points and highlighted with its extent and normal. **Back**, **Reset** and **Redo from here** fix a bad pick without restarting. After the sixth pick, ScanFlow previews the rigid move and reports fit quality, wall angles, offsets and elevation error. **Accept alignment** commits it and **Undo move** reverses it; **Cancel preview** returns the scan while keeping the picks. The scan is never stretched or rewarped, so walls you did not use stay visibly out of square or shifted.

**Limitations.** Very sparse scans may not have enough points within 18 inches of a click to fit a plane. Two wall planes plus one elevation point cannot distinguish a 180-degree flip on a near-symmetric foundation, or when both picked face normals point the opposite way; inspect the preview and re-pick the opposite side if the rest of the foundation appears rotated. Pitch and roll are only solved when the wall faces are flat and large enough to support them; otherwise the scan is kept level and a warning is shown.

### Rotate the scan

For a manual turn, use **Rotate scan** in **Line up**: enter an angle in degrees, choose **Vertical (Z)**, **X** or **Y**, then click **Rotate −** or **Rotate +**. The scan turns around its current centre. You can also select **Rotate** in the toolbar and drag left or right to turn the scan around the vertical axis interactively; hold **Shift** for finer turns and press **Esc** to leave the mode. Accepted turns behave like other moves: use **Undo move** to reverse them and **Save alignment** to keep them.

### Manual placement in decimal feet

Use **Manual alignment** in **Line up** when you have exact placement values from the model, such as the point-cloud insertion point and rotation shown in CAD properties. Enter **X**, **Y** and **Z** in decimal feet for where the scan file's `0,0,0` origin belongs in model coordinates, plus rotation about vertical in degrees, then click **Apply placement**. **Read current** fills the fields from the current placement so you can inspect or adjust it. Applied placements behave like other moves and can be reversed with **Undo move** or saved with **Save alignment**.

### CAD Placement / Advance Steel

After aligning a scan in ScanFlow (by manual placement, faces, pairs, fine fit, rotation, guided or automatic foundation alignment, or a loaded alignment/project), expand **CAD Placement / Advance Steel** to read and export the exact absolute placement for Advance Steel's Properties palette:

- **Continuous committed readout:** displays absolute **Position X, Y, Z** (for the original scan file's `0,0,0` insertion origin, not the viewer's recentering pivot or cloud centroid) and **Rotation Z** (CCW positive about CAD `+Z`, with its `0–360°` equivalent). Uncommitted previews (auto-align, guided foundation, or rotate drag) are shown in a separate preview banner so uncommitted numbers are never mixed with accepted values.
- **Units, precision & export:** defaults to **Decimal feet (`ft`)** with **Decimal inches (`in`)** and **Millimetres (`mm`)** options and configurable display precision without rounding the stored transform. Use individual **Copy** buttons to paste straight into Advance Steel Properties, **Copy all** for a formatted summary, or export full-precision **CSV** and **JSON** (`scanflow.cad-placement.v1`).
- **Pitch / roll warning:** detects and flags any non-zero pitch or roll instead of silently flattening a tilted scan, reporting the worst-case flattening error across the scan extent and exposing the full 3D rigid 4×4 matrix and quaternion.
- **RCP/RCS origin correspondence & verification:** because ReCap exports (`RCP`/`RCS` ↔ `E57`) do not always preserve the same origin or units, correspondence is clearly labeled **Unverified** until checked. Use **RCP/RCS origin correspondence & check** to enter an explicit origin offset or verify against a known physical point picked on the scan.

See [docs/cad-placement-advance-steel.md](docs/cad-placement-advance-steel.md) for coordinate-frame conventions, transform equations, correspondence math and current limitations. **Field validation note:** round-trip math and exports have been verified on deterministic synthetic and independent-point test suites; verify on live owner-provided Advance Steel / ReCap files with known physical check points before relying on real-world placement compatibility.

## Read the distance check

Use **Distance from steel** and **Check distances** after alignment. The percentage shows how many sampled points **within 6 inches of steel** fall inside your tolerance. Points farther away are excluded. A high percentage can still hide a missing member or an area with sparse scan coverage.

- Use **Section box** to isolate a connection and **Measure** to check distances in feet and inches.
- Nearby walls, slabs and fireproofing can contribute points outside tolerance.
- Large scans are randomly sampled to 5 million points by default, adjustable up to 30 million. For LAZ files over 1.5 GB, use LAS or E57 instead.

**Field verification matters.** Testing to date uses simulated models and scans. Check critical dimensions against independent field measurements before relying on a result.

## Inspect structural members

Expand **Structural inspection** after committing or confirming the alignment to inspect every steel member against the scan. Previews and unconfirmed real-file initial placements block inspection and export; the built-in sample is accepted as a synthetic demonstration.

1. Choose **Units** (**Fractional inches**, **Decimal feet** or **Millimetres**) and set a **Tolerance**. Tolerances are configurable; no universal industry acceptance standard is implied.
2. Adjust **Min coverage %** and **Min support pts** if needed, then click **Run inspection**. Processing runs in a background Web Worker with progress and **Cancel**.
3. Review the project totals and the searchable/sortable member list. Each member shows its classification, median and 95th-percentile absolute deviation, coverage percentage, confidence, ambiguity and, where observable, elevation or plumbness.
4. Click a member row to focus the camera on it or **Isolate** it. Use **Colourise** to switch signed-deviation colourisation between **Steel geometry** and **Point cloud**; colours distinguish positive deviations (blue), negative deviations (orange), within tolerance (green), insufficient coverage (grey), ambiguous (purple) and potentially missing (red).
5. Export findings with **Export CSV** or **Export JSON** (`scanflow.inspection.v1`). Both include model/scan fingerprints, the snapped accepted alignment matrix/method/committed state, member identifiers, statistics, coverage, confidence/ambiguity, per-criterion measured values/tolerances/availability/verdicts, classification, default and per-measurement tolerances, import/inspection sampling metadata (seeds, algorithm versions, budgets, retained counts), algorithm version and documented limitations. Exports are refused for invalid settings or stale/incomplete results. Tolerances for surface deviation, beam elevation, column plumbness and directional displacement can be overridden independently; blank overrides inherit the default tolerance.

Members are classified as **Within tolerance**, **Outside tolerance**, **Insufficient coverage**, **Unobserved**, **Potentially missing**, **Ambiguous correspondence** or **Not inspected**. Any evaluated applicable measurement exceeding its own tolerance forces **Outside tolerance**; unavailable measurements stay explicitly unevaluated. Coverage is measured independently from model surface samples against scan presence, not only from scan-to-model proximity; unobserved members are never reported as compliant or definitively missing. Per-member statistics are spatially density-normalised, absolute-deviation statistics do not cancel opposing signs, and project totals weight each member equally, so dense scan regions cannot dominate results. Signed deviations are measured along reliable model surface normals, and ambiguous matches are excluded rather than given a confident sign.

Changing the model, scan, units, committed alignment, hidden parts or inspection settings cancels any running run and invalidates stale results; stale worker results are also rejected against a snapshotted alignment/geometry scope. Scan import and inspection sampling are deterministic and seeded, so repeated fresh imports of the same file under the same point budget retain equivalent samples and findings. Isolation is a view-only state and cannot alter the inspection scope. The scan is never realigned, stretched or modified during inspection. The existing **Distance from steel** mode remains available.

**Limitations.** Results are scanned-surface evidence against the aligned model and are not a fabrication or erection certification. Tangential slip along a face is not observable from surface normals, unavailable axes remain unevaluated, and partial/one-sided scans can understate or omit measurements. Adjacent concrete, slabs, decking or fireproofing within the association radius (6 in default) can influence nearby members such as base plates. Very large leans on thin open sections can be slightly understated because nearest-face association may switch to the opposite face of a web or flange. Columns with cross-sections rotated relative to world axes can understate lean by up to about 10% on short columns and are flagged with reduced confidence. Verify critical dimensions against independent field measurements. See [docs/inspection-engine.md](docs/inspection-engine.md) for the algorithms, deterministic fixture accuracy, performance measurements and limitations.

## Publish with GitHub Pages

In the repository, open **Settings → Pages**. Under **Build and deployment**, choose **Deploy from a branch**, select `main` and `/ (root)`, then **Save**. After deployment, use **Visit site** to open the viewer.

Keep [index.html](index.html), `ifc-engine.js` and `laz-engine.js` together at the repository root. The viewer includes its own sample. Keep client models, scans, alignment files and identifying screenshots out of the public repository.

## Project files

| File | Purpose |
| --- | --- |
| [index.html](index.html) | Viewer, controls and file-reading worker |
| [cloud-import.mjs](cloud-import.mjs) | Extensible cloud provider adapters, streaming downloader, OPFS buffering, content validation and file fingerprinting |
| [cloud-connector.mjs](cloud-connector.mjs) | Optional loopback-only, SSRF-hardened local connector for CORS-restricted cloud hosts |
| [project-manifest.mjs](project-manifest.mjs) | Versioned `.scanflow.json` portable project serializer, privacy sanitizer and file-change detector |
| [cad-placement.mjs](cad-placement.mjs) | Canonical Advance Steel / CAD placement transform math, tilt diagnostics, RCP/E57 correspondence and CSV/JSON export |
| [foundation-auto.mjs](foundation-auto.mjs) | Automatic concrete isolation, feature extraction and rigid foundation registration |
| [foundation-auto-worker.mjs](foundation-auto-worker.mjs) | Background ES module Web Worker for automatic foundation registration |
| [foundation-solver.mjs](foundation-solver.mjs) | Deterministic plane fitting and six-click foundation registration |
| [inspection-engine.mjs](inspection-engine.mjs) | Deterministic per-member structural inspection engine, coverage/classification, summaries and CSV/JSON exports |
| [inspection-worker.mjs](inspection-worker.mjs) | Background ES module Web Worker for structural inspection |
| [assets/scanflow.svg](assets/scanflow.svg) | ScanFlow wordmark and logo |
| [docs/cloud-import-and-projects.md](docs/cloud-import-and-projects.md) | Cloud provider research, connector security model, portable project format and large-file architecture |
| [docs/inspection-engine.md](docs/inspection-engine.md) | Structural inspection algorithms, classifications, interface, exports, measured accuracy, performance and limitations |
| [docs/auto-foundation-alignment.md](docs/auto-foundation-alignment.md) | Automatic foundation recognition algorithms, benchmarks, limitations and roadmap hooks |
| [docs/cad-placement-advance-steel.md](docs/cad-placement-advance-steel.md) | Coordinate-frame conventions, Advance Steel CAD placement math, RCP/E57 correspondence and limitations |
| [tests/cloud-import.test.mjs](tests/cloud-import.test.mjs) | Node tests for cloud providers, header validation, streaming, cancellation, Range resume and memory |
| [tests/cloud-connector.test.mjs](tests/cloud-connector.test.mjs) | Node tests for connector SSRF/redirect/origin/size protections and Range streaming |
| [tests/project-manifest.test.mjs](tests/project-manifest.test.mjs) | Node tests for portable project manifests, privacy scrubbing and file-change detection |
| [tests/cad-placement.test.mjs](tests/cad-placement.test.mjs) | Node tests for CAD placement round-trips, independent points, large survey offsets, RCP/E57 offsets, tilt and exports |
| [tests/inspection-engine.test.mjs](tests/inspection-engine.test.mjs) | Node tests for structural inspection fixtures, coverage, classification, exports, manifests and cancellation |
| [tests/browser-inspection.mjs](tests/browser-inspection.mjs) | Headless Chromium end-to-end inspection workflow test (no npm dependencies; writes screenshots) |
| [tests/synthetic-inspection.mjs](tests/synthetic-inspection.mjs) | Deterministic synthetic steel and scan fixtures for inspection tests |
| [tests/foundation.test.mjs](tests/foundation.test.mjs) | Node tests for plane fits, rigid transforms, units and undo/reset |
| [tests/auto-foundation.test.mjs](tests/auto-foundation.test.mjs) | Node tests and benchmarks for automatic foundation registration |
| [tests/synthetic-foundations.mjs](tests/synthetic-foundations.mjs) | Synthetic concrete foundation and laser-scan dataset generator |
| `ifc-engine.js` and `laz-engine.js` | Base64-encoded WebAssembly for web-ifc 0.0.81 and laz-perf 0.0.7 |
| [serve.sh](serve.sh) | Local Python server bound to the loopback interface (optional `--connector` flag) |

Run all deterministic Node tests (Node 20 or newer):

```bash
node --test tests/foundation.test.mjs tests/auto-foundation.test.mjs tests/cloud-import.test.mjs tests/cloud-connector.test.mjs tests/project-manifest.test.mjs tests/cad-placement.test.mjs tests/inspection-engine.test.mjs
```

Run the Chromium inspection workflow test (requires a local Chromium/Chrome binary, or set `CHROME_PATH`):

```bash
node tests/browser-inspection.mjs
```


Built with [three.js](https://github.com/mrdoob/three.js), [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh), [web-ifc](https://github.com/ThatOpen/engine_web-ifc) and [laz-perf](https://github.com/hobuinc/laz-perf), each under its own license.
