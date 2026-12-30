# Structural Inspection Engine & Interface (v1.7.0)

Reference: [ScanFlow Issue #13](https://github.com/meistro57/ScanFlow/issues/13)

## 1. Purpose & Workflow

ScanFlow v1.7.0 extends the viewer's scan-to-steel distance check into a deterministic, per-member structural inspection workstation. The **Structural inspection** panel measures every model member against the laser scan using the already-accepted alignment transform and produces signed surface deviations, beam elevation, column plumbness, independent scan coverage and an explicit classification for each member.

The workflow is:

1. Open the steel model and point cloud and commit the alignment (faces, pairs, fine fit, manual placement, foundation alignment or a loaded project/alignment).
2. Set a **Tolerance** in fractional inches, decimal feet or millimetres and the minimum **coverage** and **support** requirements.
3. Click **Run inspection**. Processing runs in a module Web Worker (`inspection-worker.mjs`) with progress and **Cancel**.
4. Review project totals, search or sort member results, click a member to focus the camera, isolate it, or toggle signed-deviation colourisation between steel geometry and the point cloud.
5. Export CSV or versioned JSON findings, or save settings and summary in a `.scanflow.json` project.

The scan is **never realigned, scaled, warped or modified** during inspection. Geometry and unit edits, committed alignment changes, visibility changes and relevant inspection settings invalidate results instead of silently reusing stale numbers.

## 2. Architecture

| File | Role |
| --- | --- |
| `inspection-engine.mjs` | Pure ES module (no DOM/Three.js) implementing member identity, deterministic sampling, surface association, signed deviations, beam elevation, column plumbness, coverage, classification, density normalisation, summaries and CSV/JSON exports. Runs in workers and Node tests. |
| `inspection-worker.mjs` | Thin module Web Worker wrapping `runInspection(input, options)` with progress, cancellation-by-termination and buffer transfers. |
| `index.html` | Structural inspection panel, worker orchestration, stale-result invalidation, colourisation (steel vertex colours and `insp` point shader attribute), focus/isolation, exports, project persistence and debug API (`window.scanflow`). |
| `project-manifest.mjs` | Backwards-compatible optional `structuralInspection` settings/summary extension to `scanflow.project.v1`. |
| `tests/synthetic-inspection.mjs` | Deterministic synthetic steel/scan fixture generator (units, rotated members, defects, clutter, parallel ambiguity, large survey offsets, nonuniform density). |
| `tests/inspection-engine.test.mjs` | Node regression suite covering all deterministic fixtures, accuracy, exports, manifests, cancellation and sampling. |
| `tests/browser-inspection.mjs` | Dependency-free headless Chromium/CDP end-to-end workflow test (drives the UI, writes screenshots, checks invalidation and exports). |

### Input contract

`runInspection(input, options)` receives:

- `model`: `name`, `units`, `origin`, `unitScale`, `fingerprint`, `classes[]` (`pos`, optional `nor`, `idx`, `ranges: [[elementId, firstVertex], ...]`) and `elems` metadata (`type`, `name`, `kind/tag`, `guid`, `about`).
- `cloud`: `name`, `units`, `origin`, `unitScale`, `pointCount`, `totalPoints`, `fingerprint`, `positions` (scan file units relative to `C.origin`), optional `sourceIndices` and `transform` (16-element column-major matrix mapping scan-local metres to steel-local metres; the canonical `C.T`).
- `excludedIds` (hidden or excluded elements).

Internal calculations use **steel-local metres with double-precision (`Float64`) point transforms and geometry math**, preserving the canonical CAD placement transform and avoiding float32 coordinate loss for large survey offsets.

## 3. Algorithms

### 3.1 Member identification and geometry

- Members are derived per element vertex range from model classes. Stable IDs prefer the IFC `GlobalId` (GUID), then `${type}:${mark}`, then `${type}:${name}`, then `${type}:#${elementId}`; collisions are disambiguated deterministically with a `#n` suffix. Each result also carries `elementId`, `guid`, `mark`, `name`, `section`, `type`, `className` and a geometry identifier.
- Triangle geometry is copied once into steel-local metres. Triangle normals are oriented using supplied vertex normals when available (or winding otherwise), so outward signed deviations remain reliable.
- Oriented member axes come from an exact surface-area-weighted covariance (including each triangle's analytic second moment) with deterministic sign conventions. This yields the member long/mid/short axes, oriented extents, category (`beam`, `column`, `plate`, `fastener`, `other`) and band limits.

### 3.2 Deterministic spatially balanced sampling

- Main-thread sampling for the browser is tile-balanced: cached cloud tiles share an equal budget with leftover distributed to large tiles; selected points retain original indices for mapping per-point colours back to the cloud.
- The engine's fallback `selectSpatialSampleIndices` uses deterministic hash priorities per voxel and counting-sort, so dense scan regions cannot crowd out sparse regions. It is seeded and reproducible.
- Visual LOD (draw-range thinning while moving) is independent of inspection sampling.

### 3.3 Scan-to-model surface association and ambiguity

- A spatial grid returns candidate members within the association radius (default 6 in).
- Each candidate member has a median-split BVH over its triangles and is queried with a robust closest-point-to-triangle search.
- Cross-member ambiguity: if a second member is within the ambiguity margin (default 1/8 in) of the nearest distance, the point is ambiguous and no confident sign is assigned to it.
- Same-member crease ambiguity: if the closest point lies within the margin of a triangle edge and a conflicting-normal triangle is also within that radius, the point is ambiguous.
- Ambiguous points are excluded from signed statistics and displacement estimates, and increment ambiguity evidence on the affected members. If ambiguity dominates a member's evidence, it is classified **Ambiguous correspondence**.

### 3.4 Signed deviations, displacement, elevation and plumbness

- Signed deviation per confident point is `dot(P - Q, N)` along the oriented model face normal at the closest point `Q`. Positive values are outward from the model face; negative values are inward.
- Per-member statistics use **density-cell-normalised samples**: confident points are averaged into 3-inch spatial cells (default) and mean, median, RMS, 5th/95th percentiles, 95th percentile absolute deviation, min/max, max absolute and standard deviation are computed over cell means. Duplicating/over-sampling a region therefore does not change per-member statistics or project totals.
- Per-member X/Y/Z displacement is estimated by solving the normal equations `Σ n nᵀ t = Σ n · signed` (least squares over all confident surface normals), with eigen-analysis to report only axes with independent evidence. Rotated members and tall/short shapes are handled without assuming global axes; unavailable axes are explicitly `null`.
- **Beam elevation** (`elevation`) compares scan-observed vertical extents with model top/bottom and chooses an extent-based estimate when top/bottom surface coverage supports it and agrees with surface-normal evidence; otherwise it reports the surface-normal vertical estimate. Both `axisDeltaZMeters`, `extentDeltaZMeters`, top/bottom deltas and source are exported.
- **Column plumbness** (`plumbness`) solves horizontal band translations from the upper and lower quarter bands, computes lean between band centroids, extrapolates the top offset over the member height and reports tilt in degrees plus evidence counts.

### 3.5 Independent coverage analysis

- For each member, deterministic area-weighted surface samples are drawn from its triangles (seeded by member ID and sample seed, count scaled by area and clamped 32–512).
- Coverage is the fraction of model surface samples with at least one analysed scan point inside the coverage radius (default 2 in), checked via a spatial scan-point grid. This is model-to-scan evidence and does not depend on scan-to-model association or signed deviation sign.
- Coverage is also broken down by face orientation (top/bottom/side) for elevation sanity checks.
- Nearby scan presence for missing-vs-unobserved classification is computed with a coarser observation grid over the member bounds expanded by the observation radius (default 24 in).

### 3.6 Classification

Classification precedence:

1. **Not inspected** — hidden/excluded element or no inspectable triangles.
2. **Ambiguous correspondence** — ambiguity count ≥ minimum support and ambiguity ratio ≥ threshold (default 50%).
3. Coverage/support gating:
   - If coverage < 5% (no meaningful surface support): **Potentially missing** when nearby scan points exist (≥ minimum support), otherwise **Unobserved**. An unobserved member is never reported as compliant or definitively missing.
   - Otherwise, if confident support points or spatial cells are below minimum, or coverage is below the configured minimum: **Insufficient coverage**.
4. **Outside tolerance** when the 95th percentile absolute deviation or absolute median exceeds the configured tolerance; otherwise **Within tolerance**.

Tolerances are user-configurable; no universal industry acceptance standard is invented or certified.

### 3.7 Project totals

Project totals count members per classification and compute member-weighted summaries (mean/median/max of `|median deviation|`, mean coverage, members with ambiguous evidence). Each member counts once regardless of how many scan points it contains, so dense regions cannot dominate project-wide statistics.

## 4. Interface & Colourisation

- **Tolerance units:** fractional inches (`1/2`, `1 1/2`), decimal feet and millimetres, with parsing/formatting helpers in `inspection-engine.mjs`.
- **Legend / colours:** positive deviation `#3b82f6`, negative deviation `#f97316`, acceptable `#2fb58a`, insufficient coverage `#6f787a`, ambiguous `#9b6bff`, potentially missing `#ef4a35` (unobserved/not inspected use muted grey).
- **Steel colourisation:** writes per-element vertex colours from member classifications and restores original model colours when switched off or invalidated.
- **Point-cloud colourisation:** the engine returns per-point signed-deviation states (acceptable/positive/negative/ambiguous/insufficient) for analysed points; the viewer maps them into the cloud shader's `insp` attribute and mode “Inspection signed deviation”. Unsampled or unsupported points render grey.
- **Member navigation:** result rows are searchable and sortable (classification, member, |median deviation|, coverage, confidence), click-to-focus moves the orbit target/camera to the member bounds, and **Isolate** hides all other steel elements until cleared.
- **Stale-result invalidation:** model/scan load or removal, alignment moves/previews, scan unit changes, hidden parts/classes, and inspection settings changes cancel any running worker and clear results with an explicit stale message. Worker results are tagged with a run token and ignored if stale.

## 5. Exports, Projects & Privacy

- **JSON (`scanflow.inspection.v1`)**: engine report with schema, algorithm version, status, model/scan metadata and fingerprints, accepted alignment matrix, full configuration, sampling configuration, member identifiers, classification/reason, confidence, ambiguity, statistics, displacement/elevation/plumbness, coverage, totals, limitations, warnings and timing.
- **CSV**: one row per member with the same identifiers, statistics, classification, confidence, ambiguity, displacement/elevation/plumbness, plus repeated metadata columns (fingerprints, alignment matrix, tolerance/settings, algorithm version, sampling config and joined limitations). Values are full-precision metres; tolerance inches are also included.
- **Project extension**: `.scanflow.json` keeps schema `scanflow.project.v1` / `manifestVersion: 1` and adds optional `structuralInspection: { settings, summary }` with whitelisted numeric settings and the report summary. Older manifests without the field parse unchanged. Cloud URLs are still omitted by default and credentials are never exported.

## 6. Verification Results

### Node regression suite

Baseline on `main` (commit `6a11684`): 58 tests passing. Final: **79 tests passing** (`tests/inspection-engine.test.mjs` adds 21 tests). Full command:

```bash
node --test tests/foundation.test.mjs tests/auto-foundation.test.mjs tests/cloud-import.test.mjs tests/cloud-connector.test.mjs tests/project-manifest.test.mjs tests/cad-placement.test.mjs tests/inspection-engine.test.mjs
```

Deterministic measured fixture accuracy (tolerance 0.5 in unless stated; values are engine measurements, not hardcoded expected answers):

| Fixture | Measured | Expected / check |
| --- | --- | --- |
| Sample-like beam B1 1.5 in low | Elevation `-1.4998 in`, p95 `|dev| 1.5005 in`, coverage 100% | `-1.5 in`, Outside tolerance |
| Sample-like column C6 1 in lean | Plumbness `1.0020 in`, p95 `|dev| 0.7338 in` | `1 in`, Outside tolerance |
| Positive surface deviation | Median `+0.7500 in` | `+0.75 in` |
| Negative surface deviation | Median `-0.7497 in` | `-0.75 in` |
| Rotated beam normal offset | Median `+0.7500 in`, long axis matches 30° | `+0.75 in` |
| Rotated column lean | Plumbness `0.9236 in` | `1 in` (thin/thresholded surface evidence; within 8% error) |
| Large survey offsets (4.3M ft, 37° cloud rotation, ft scan) | Median diff `< 1e-10 m`, elevation diff `< 1e-12 m` vs small fixture | Double-precision preservation |
| Nonuniform density (12× duplicated half) | Median identical, RMS diff `~5e-5 in`, coverage within 2% | Density normalisation |
| Parallel members 13 cm from mid-plane scan | Both Ambiguous, 1,920 ambiguous points, zero confident statistics | No confident sign |

Other deterministic checks: unobserved vs potentially missing vs insufficient coverage, not-inspected hiding, clutter/adjacent concrete, units ft/in/mm equivalence, large offsets, cancellation (zero classes), alignment-change handling without input mutation, deterministic rerun equality, spatial sampling balance, CSV/JSON export consistency, project manifest preservation, configurable tolerance/coverage, and progress monotonicity.

### Chromium workflow test

`node tests/browser-inspection.mjs` (headless Chromium via CDP, built-in sample, 1440×1000) verified:

- Inspection panel runs the worker on the sample (`56` members, “within tolerance” and “outside tolerance” totals); B1 measured elevation **`-1.5000 in`**; C6 measured plumbness **`~0.85–0.87 in`** across randomized sample runs (the built-in sample uses thin W-section surfaces, where large leans beyond web thickness slightly understate surface-normal displacement — see limitations) and still classified Outside tolerance.
- Search/sort, click-to-focus camera move, isolation/clear, steel/cloud/off colourisation toggle with restoration, unit conversion ft/mm/in, tolerance-change invalidation, alignment-change invalidation, cancellation, mid-processing alignment cancellation, CSV/JSON exports, project manifest round-trip of settings/summary, and no uncaught page exceptions.
- Performance (sample): `750,000` analysed points, inspection worker **~0.44–0.50 s**, page `JSHeapUsedSize` ~90 MB at test end (includes the sample scene and renderer), no page errors. Node benchmark on one synthetic 348,160-point member: **166 ms**, heap delta **~30 MB** including cloned fixture/report arrays.

Screenshots: `docs/screenshots/inspection-steel.png` (steel geometry colourisation and panel) and `docs/screenshots/inspection-cloud.png` (point-cloud signed-deviation colourisation).

## 7. Known Limitations & Roadmap Hooks

- No regulatory, code-compliance or engineering certification is claimed. Results are scanned-surface evidence against the aligned model; verify critical dimensions independently.
- Ambiguous surface matches are deliberately excluded rather than guessed; members dominated by ambiguous evidence are classified accordingly.
- Thin open sections (webs/flanges) can associate points beyond the wall thickness with the opposite face; big leans on thin members may understate surface-normal displacement/plumbness. Member-local centroid/plane methods are a natural Phase 5 enhancement.
- Adjacent concrete, decking or fireproofing within the association radius can bias nearby members (notably base plates); the association radius/tolerance are configurable and review is recommended.
- Covered geometry is estimated from deterministic surface sampling and analysed scan points; sparse scans or occlusion can understate coverage.
- Anchor-bolt recognition, semantic segmentation, scan-to-CAD extraction and WebGPU are intentionally out of scope for this mission; the engine API, member metadata, per-point states and report schema are structured to accept those later.
