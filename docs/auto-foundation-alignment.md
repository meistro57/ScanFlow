# Automatic Concrete Foundation Recognition and Registration

Reference: [ScanFlow Issue #8](https://github.com/meistro57/ScanFlow/issues/8)

## 1. Algorithm Selection & Rationale

Concrete foundations consist primarily of large, low-texture planar surfaces (stem walls, footing ledges, slabs, piers, pilasters, and bearing tops). Evaluating modern registration methods against this geometry and ScanFlow's browser-only, zero-build architecture leads to a clear engineering choice:

| Approach | Suitability for Concrete Foundations | Browser Feasibility | Verdict |
| --- | --- | --- | --- |
| **FPFH + RANSAC** | Poor on smooth flat concrete walls (local curvature is near zero, causing descriptor aliasing across walls and sensitivity to uneven scan density). | Slow in JS for dense kNN + histograms; high false-match rates. | Rejected as primary coarse matcher. |
| **TEASER++ (with point descriptors)** | Certifiable outlier rejection once valid sparse correspondences exist, but depends on a front-end descriptor that struggles on featureless walls. | Requires C++/WASM + SDP solver bundle. | Borrowed the **geometric invariant consistency** concept at the plane/corner level instead of shipping heavy WASM. |
| **Plane-based Registration + 4-Plane Congruent Sets (4-PlCS / 4.5-PlCS) + Corner Topology + Constrained IRLS** | Exploits the exact geometric primitives concrete foundations actually have: vertical walls, horizontal bearing levels, wall corners, wall thicknesses, steps, and piers. Naturally immune to point-density variation and high clutter. | Pure Float32/Float64 ES module in a Web Worker; ~0.2–1.0 s for 30k–2M points with ~20–40 MB heap and zero external dependencies. | **Selected and implemented.** |

## 2. Pipeline Architecture (`foundation-auto.mjs` + `foundation-auto-worker.mjs`)

1. **Concrete IFC Isolation (`classifyConcreteElements`)**
   - Automatically isolates concrete classes (`IFCFOOTING`, `IFCWALL`, `IFCWALLSTANDARDCASE`, `IFCSLAB`, `IFCPILE`, `IFCCAISSON`) and concrete-tagged elements inside mixed classes (`IFCCOLUMN` pilasters/piers, `IFCBEAM` grade beams, `IFCBUILDINGELEMENTPROXY`).
   - Excludes structural steel sections (`W`, `HSS`, `WT`, `PL`, etc.), base plates, fasteners, rebar, railings, and architectural clutter.
   - Respects hidden parts and provides per-class manual override checkboxes in the UI.
2. **Exact Model Planar Patch Extraction (`extractModelPlanes`)**
   - Extracts flat coplanar triangle groups from isolated concrete meshes (in model-local meters relative to double-precision `M.origin`), splits into spatially connected components, classifies vertical walls, pier faces, bearing tops, slabs, and undersides, and builds compact 2D occupancy grids (`occ`) so notched walls and L-shaped wall tops are represented accurately.
3. **Deterministic Voxelization & Scan Plane Detection (`voxelizeCloud`, `extractScanPlanes`)**
   - Never mutates raw scan coordinates.
   - Subsamples the scan (normalized to local meters relative to double-precision `C.origin`) onto a deterministic spatially-balanced voxel grid (`voxelSize` 3.5–8 cm, adaptive fallback up to 11 cm for ultra-sparse scans) so dense areas near scanner stations cannot drown out sparse distant walls.
   - Computes 5×5×5 local PCA normals, scatter, and planarity per voxel; grows planar regions from flattest interior seeds; refines every cluster via deterministic RANSAC + trimmed least squares; merges nearby coplanar fragments across brief occlusions; and builds 2D occupancy grids + bounded sample points.
4. **Structural Feature Graph (`extractFoundationFeatures`)**
   - Runs identically on scan and model patches to extract:
     - **Vertical concrete wall surfaces** (azimuth, length, height, Z interval, RMS flatness).
     - **Horizontal bearing surfaces & Elevation levels** (clustered bearing tiers and **foundation steps**).
     - **Wall thicknesses** (parallel opposing wall faces separated by 0.12–1.20 m with lateral/vertical overlap — also resolves outward normal orientation on double-sided scan walls!).
     - **Parallel wall spacings** (bay widths and overall widths).
     - **Inside & outside corners** (2D vertical plane intersections within corner gap tolerance, with angle and convex/concave classification).
     - **Piers & pilasters** (clusters of 3–4 compact vertical faces with optional horizontal bearing cap).
5. **Global Rigid Hypothesis Generation (No Initial Guess Needed)**
   - Extracts dominant candidate yaw angles from area-weighted circular histograms of scan-to-model vertical wall normal differences (explicitly testing both normal signs for single-sided walls).
   - For each yaw, solves exact 2D translations `(tx, ty)` from non-parallel compatible wall pairs with immediate longitudinal span-overlap pruning, supplements with corner-to-corner matches, scores 4-PlCS multi-wall congruence, and solves vertical elevation `tz` by matching overlapping horizontal bearing surfaces (with a vertical Z-extent fallback that flags weak Z constraint).
6. **Defect-Preserving Constrained Refinement (`refineRigidControl`)**
   - Evaluates top coarse poses across the full scan using truncated Tukey biweight residuals and refines the top distinct poses (preserving alternative orientations such as 180° flips).
   - **Never distorts, stretches, or warps**: enforces exact rigid `R ∈ SO(3)` (`det(R) = +1`, `R^T R = I`, scale strictly fixed after unit normalization).
   - **Defaults to level (4-DoF: yaw + X/Y/Z)** for terrestrial laser scans; optionally solves pitch/roll (6-DoF) only when requested AND supported by well-conditioned planes spanning 3 independent directions with tilt exceeding 2× angular uncertainty.
   - **Preserves construction defects**: uses adaptive MAD-scaled Tukey-biweight IRLS (cutoff 16–28 mm) and tight normal gating (`1.6°`) on consensus or operator-locked control surfaces. Shifted walls, out-of-square walls, and misplaced piers receive **zero weight** during refinement, leaving their true deviations measurable on independent check surfaces.
7. **Honest Confidence, Deviation Reporting & Symmetry Detection (`measureSurfaceDeviations`)**
   - Classifies every matched surface as `locked`, `control`, `check`, or `discrepant` (uncertainty-aware angular and offset thresholds).
   - Compares top distinct candidates; if Candidate #2 scores within 8% of Candidate #1 (e.g., 180° rectangular symmetry or 90° square symmetry), marks the result **Ambiguous (`low` confidence)** and emits an explicit warning instead of silently committing.
   - Supports operator-locked reference pairs (`lockedPairs`) to deterministically break symmetry or pin a primary control wall.

## 3. Synthetic Benchmarks (Node 26, Deterministic Seeded Fixtures)

All tests run via `node --test tests/foundation.test.mjs tests/auto-foundation.test.mjs`.

| Scenario | Raw Points | Voxels | Runtime | Heap Δ | Rotation Err | Translation Err | Confidence |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Asymmetric commercial (standard + steel isolation) | 73,501 | 45,639 | 804 ms | 36.7 MB | 0.0004° | 0.22 mm | high |
| With 3 intentional defects (1.5" wall, 2.5° skew, 3" pier) | 73,501 | 47,662 | 733 ms | — | 0.0006° | 0.21 mm | high |
| Partial / 45% occluded foundation | 45,141 | 32,255 | 477 ms | 11.7 MB | 0.0008° | 0.18 mm | high |
| 10× uneven density + 6 mm noise + 25% clutter | 84,853 | 54,221 | 735 ms | — | 0.0025° | 0.51 mm | high |
| Stepped 3-elevation foundation | 68,877 | 54,212 | 554 ms | — | 0.0008° | 0.24 mm | high |
| 45° non-orthogonal chamfered wing | 33,267 | 25,950 | 225 ms | — | 0.0019° | 0.42 mm | high |
| Feet scan units + 4,800 km State Plane offset | 73,501 | 45,690 | 665 ms | 19.9 MB | 0.0000° | 0.26 mm | high |
| Tilted scan (1.8° pitch, −1.2° roll, `allowTilt: true`) | 73,501 | 45,789 | 1,045 ms | 29.9 MB | 0.0023° | 0.37 mm | high |
| Symmetric rectangle (180° rotational symmetry) | 33,108 | 23,828 | 193 ms | 16.2 MB | 0.0004° | 0.12 mm | **AMBIG** |
| Dense scan (~680k points) | 678,541 | 88,747 | 971 ms | 29.3 MB | 0.0009° | 0.24 mm | high |
| Ultra-dense scan (~2.04M points) | 2,035,608 | 96,797 | 1,008 ms | 35.2 MB | 0.0001° | 0.92 mm | high |

Live Chromium E2E testing verified the Web Worker execution, concrete isolation, 3D matched plane/corner and defect overlays (`-1.50"` East wall), preview/cancel/accept/undo lifecycle, Manual alignment decimal-feet synchronization, and regression of the built-in steel sample distance check.

## 4. Known Limitations & Field Validation Status

- **Synthetic validation only**: All accuracy figures above come from synthetic foundation models and simulated scans. Do not claim field accuracy until validated against real owner-provided E57 and IFC project pairs.
- **Exact geometric symmetry**: A symmetric rectangular or square foundation with no asymmetric jogs, piers, or elevation steps genuinely has 2 or 4 indistinguishable rigid solutions. ScanFlow flags these as ambiguous; inspect the ranked candidates, lock a known wall reference, or fall back to the six-click guided workflow.
- **Very large initial tilt (> 8°–10°)**: Upright coarse generation assumes terrestrial scans are roughly leveled (within ~8°). Heavily tilted handheld/drone scans should be roughly leveled or registered via six-click/point-pair alignment first.
- **Wrong scan file units**: Automatic registration preserves scale strictly (never stretches the cloud). Confirm **File units** (`m`, `ft`, `usft`, `in`, `mm`) before running Auto-align Foundation.
- **Curved concrete walls**: Planar patch extraction targets straight walls, corners, piers, and flat bearing surfaces; curved/cylindrical foundations require six-click or manual alignment.

## 5. Phase 5 Future Architecture Hooks

`foundation-auto.mjs` separates geometry extraction, feature topology, rigid registration, and deviation measurement into clean pure-function stages with serializable data models so future ScanFlow capabilities plug in directly without rewriting registration:

- **Signed surface deviation maps & concrete dimensional inspection reports**: `measureSurfaceDeviations()` already outputs per-surface signed offsets, angular errors, flatness RMS, and overlap coverage; `extractFoundationFeatures()` exposes measured wall thicknesses, bay spacings, elevation levels, and plumbness ready for CSV/PDF export and per-vertex shader colorization.
- **Automatic anchor bolt & base plate inspection**: Using the registered foundation coordinate frame plus detected horizontal `bearing_top` / `pier` surfaces (`piers[].capId`, `topZ`), residual points protruding above each bearing pad can be isolated into bolt-cluster centroids and compared directly against IFC `IFCMECHANICALFASTENER` / `IFCPLATE` coordinates.
- **Steel member verification & construction progress monitoring**: Concrete isolation (`classifyConcreteElements`) cleanly partitions IFC elements by discipline/status, enabling per-element coverage and signed deviation tracking across staged scan dates.
- **Progressive point-cloud streaming (COPC/octree)**: `voxelizeCloud()` operates on bounded chunks/LOD levels and only needs spatially uniform 4 cm voxels; a future octree/COPC streamer can feed coarse LOD tiles straight into the same worker API without loading full multi-gigabyte scans into RAM.
- **Scan-to-CAD geometry extraction & Advance Steel integration**: Extracted `PlanarPatch`, `CornerFeature`, `WallThicknessFeature`, `ElevationLevel`, and `PierFeature` objects form a ready-made vector/parametric concrete representation exportable to DXF/IFC/SMLX or Advance Steel reference geometry.
