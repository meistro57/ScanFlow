# CAD Placement / Advance Steel Point-Cloud Readout & Export

Reference: [ScanFlow Issue #11](https://github.com/meistro57/ScanFlow/issues/11)

## 1. Purpose & Owner Workflow

After aligning an E57 (or LAS/LAZ/PLY/PTS) point cloud to an IFC steel model in ScanFlow, the **CAD Placement / Advance Steel** panel provides the exact absolute insertion coordinates (`X`, `Y`, `Z`) and vertical rotation (`Rotation Z`) needed to place the corresponding point cloud in Advance Steel's Properties palette without manually re-aligning it in CAD.

The panel and **Manual alignment** share a single canonical transform implementation in [cad-placement.mjs](../cad-placement.mjs).

## 2. Coordinate Frames & Transform Direction

All ScanFlow world transforms operate in a **right-handed, Z-up** coordinate system (`+X` East/Right, `+Y` North/Back, `+Z` Up), matching IFC and AutoCAD / Advance Steel World Coordinate System (WCS):

1. **Model WCS (`modelWorldMeters`, meters, Z-up):**
   - `web-ifc` returns IFC geometry in meters (Y-up) with `COORDINATE_TO_ORIGIN: false`, evaluating `IfcLocalPlacement` into IFC world coordinates. ScanFlow converts Y-up to Z-up via `(X, Y, Z)_Zup = (X, -Z, Y)_Yup` (standard right-handed +90° about X).
   - For GPU float32 stability, ScanFlow subtracts a rounded double-precision rendering origin `M.origin` (in meters):
     $$\mathbf{p}_{\text{model,local}} = \mathbf{p}_{\text{model,world,m}} - \mathbf{o}_M$$
2. **Original Scan File Frame (`scanFileUnits` → `scanWorldMeters`):**
   - Point clouds (E57 with internal scanner station poses applied, LAS/LAZ with header scale & offset, PLY, PTS/XYZ) are read in their native file coordinates.
   - For GPU float32 stability, `Sink` subtracts a rounded double-precision rendering origin `C.origin` (in scan file units):
     $$\mathbf{p}_{\text{scan,stored}} = \mathbf{p}_{\text{scan,file}} - \mathbf{o}_C$$
   - Applying the scan unit scale $k$ (`m`, `ft`, `usft`, `in`, `mm` → meters):
     $$\mathbf{p}_{\text{scan,world,m}} = k \cdot \mathbf{p}_{\text{scan,file}}, \qquad \mathbf{p}_{\text{scan,local,m}} = \mathbf{p}_{\text{scan,world,m}} - k \cdot \mathbf{o}_C$$
3. **Canonical Rigid World Transform $W_{\text{E57}}$ (`scan_to_model_wcs`, meters):**
   - ScanFlow's internal local rigid matrix `C.T` maps $\mathbf{p}_{\text{scan,local,m}} \to \mathbf{p}_{\text{model,local}}$.
   - Converting to the canonical 4×4 column-major world matrix $W_{\text{E57}}$ (in float64 meters):
     $$W_{\text{E57}} = \begin{pmatrix} R & \mathbf{t}_W \\ 0 & 1 \end{pmatrix}, \qquad \mathbf{t}_W = (\mathbf{o}_M - R \cdot (k \mathbf{o}_C)) + \mathbf{t}_{\text{local}}$$
   - For any raw scan point:
     $$\mathbf{p}_{\text{model,world,m}} = R \cdot \mathbf{p}_{\text{scan,world,m}} + \mathbf{t}_W$$
   - Evaluating at the **original scan file insertion origin** $\mathbf{p}_{\text{scan,file}} = (0, 0, 0)$ gives $\mathbf{p}_{\text{model,world,m}} = \mathbf{t}_W$.
   - Crucially, $\mathbf{t}_W$ is completely invariant to `C.origin` (renderer rebasing), random downsampling, and the point-cloud centroid.
4. **Advance Steel / AutoCAD Properties Convention (Level Cloud):**
   - **Position X, Y, Z:** $\mathbf{t}_W$ converted from meters to the selected CAD display units (`ft` default, `in`, or `mm`).
   - **Rotation Z:** counter-clockwise (CCW) positive angle in degrees about `+Z` when viewed from `+Z` looking down toward the XY plane (`+X` rotates toward `+Y`), computed via $\operatorname{atan2}(R_{10}, R_{00})$. Displayed in `(-180°, +180°]` with its `[0°, 360°)` equivalent shown alongside.
   - For a level cloud, Advance Steel evaluates:
     $$\mathbf{p}_{\text{WCS}} = R_z(\text{Rotation}) \cdot \mathbf{p}_{\text{cloud}} + (\text{Position X}, \text{Position Y}, \text{Position Z})$$

## 3. RCP/RCS vs. E57 Insertion-Origin Correspondence

ReCap exports (`RCP`/`RCS` ↔ `E57`) do **not** always preserve the same coordinate origin, UCS orientation, or unit convention across formats (for example, changing UCS/origin in ReCap, exporting unified vs. structured E57, or coordinate-system transforms).

- By default, ScanFlow marks correspondence as **Unverified (assumes attached CAD cloud shares E57 origin & units)**.
- If the attached RCP/RCS has its `(0, 0, 0)` origin at $\mathbf{o}_{\text{RCP in E57}}$ (meters) in the E57 frame (and optional relative yaw $\Delta\psi$ about `+Z`):
  $$\mathbf{p}_{\text{E57,m}} = R_z(\Delta\psi) \cdot \mathbf{p}_{\text{RCP,m}} + \mathbf{o}_{\text{RCP in E57}} = T_{\text{corr}} \cdot \mathbf{p}_{\text{RCP,m}}$$
  $$W_{\text{CAD}} = W_{\text{E57}} \cdot T_{\text{corr}} \quad\Longrightarrow\quad R_{\text{CAD}} = R_{\text{E57}} R_z(\Delta\psi), \quad \mathbf{t}_{\text{CAD}} = \mathbf{t}_{\text{E57}} + R_{\text{E57}} \cdot \mathbf{o}_{\text{RCP in E57}}$$
- Notice that the origin offset is rotated by $R_{\text{E57}}$ into model WCS and stored in the scan frame, so subsequent re-alignments in ScanFlow continue to apply it accurately.

### Known-Point Verification Workflow

1. In **CAD Placement / Advance Steel → RCP/RCS origin correspondence & check**, click **Pick check point on scan** and select a recognizable physical feature (such as a column base corner or wall intersection). ScanFlow displays both its **Raw E57** coordinate and its **Expected Advance Steel WCS** coordinate.
2. Either:
   - **Observed in Advance Steel WCS (after entry):** Enter ScanFlow's X/Y/Z/Rotation into Advance Steel, snap/ID the same feature in WCS, and enter those coordinates. ScanFlow verifies whether the error is within `1/8"` (`3.175 mm`) or computes the exact origin offset compensation.
   - **Raw RCP/RCS point (attached at 0,0,0, 0°):** Attach the RCP/RCS at `(0,0,0), 0°` in Advance Steel (or read the point in ReCap), enter its raw coordinates, and let ScanFlow solve $\mathbf{o}_{\text{RCP in E57}} = \mathbf{p}_{\text{E57}} - \mathbf{p}_{\text{RCP}}$.
3. When verifying a non-zero offset, always check a **second independent physical point** far from the first to confirm there is no unit scale mismatch or relative rotation between the RCP/RCS and E57 files (`deriveCorrespondenceFromRawPoint` and `verifyKnownPointInCad` both support two-point scale and relative-yaw diagnostics).

## 4. Tilted Scans (Pitch / Roll)

Advance Steel's Properties palette (`Position X/Y/Z` + `Rotation` about `+Z`) is a 4-DoF level placement and **cannot** reproduce non-zero pitch or roll.

- ScanFlow decomposes the full 3D rotation using intrinsic Z-Y-X Tait-Bryan angles ($R = R_z(\text{yaw}) R_y(\text{pitch}) R_x(\text{roll})$) and measures the axis-independent total tilt $\arccos(R_{22})$.
- Whenever pitch, roll, or total tilt exceeds `0.005°` (or the matrix is non-rigid), ScanFlow **never silently flattens the scan**. It displays a prominent warning (including the worst-case positional error across the scan's bounding box if flattened to yaw-only) and automatically expands the **Full 3D rigid matrix & quaternion** section.
- Full-precision CSV and JSON (`scanflow.cad-placement.v1`) exports always include the exact unrounded IEEE-754 4×4 column-major and row-major matrices (meters) and canonical unit quaternion `(x, y, z, w)`.

## 5. Preview vs. Committed Separation

- Active previews (Auto-align Foundation candidates, Guided six-click foundation preview, and interactive Rotate drag) are displayed in a separate amber **Preview (uncommitted)** box with their delta from the committed pose.
- The primary CAD Placement readout, individual **Copy** buttons, **Copy all**, **Export CSV**, and **Export JSON** always use the **committed** pose so uncommitted preview numbers cannot be accidentally copied into Advance Steel.

## 6. Validation Status & Remaining Limitations

- **Deterministic verification completed:** Automated Node tests ([tests/cad-placement.test.mjs](../tests/cad-placement.test.mjs)) validate round-trip placement against independent 3D points across nonzero model/scan origins, off-center clouds, positive/negative and near-`±180°` rotations, `m`/`ft`/`usft`/`in`/`mm` unit conversions, large State Plane coordinates (`> 4,300 km`), automatic foundation alignment, synthetic RCP/E57 origin/rotation/unit differences, tilted transforms, undo, portable project save/load, and CSV/JSON exports. Live Chromium E2E tests verified the viewer UI, unit/precision switching, preview vs. committed separation, tilt warnings, and distance-check smoke test.
- **Live CAD/ReCap field validation pending:** Exact real-world placement compatibility has **not yet been verified on owner-provided Advance Steel DWG/IFC + ReCap RCP/RCS/E57 project files**. Factors that can differ in real Advance Steel/ReCap projects include:
  - IFC export project base point / `IfcSite` or `IfcMapConversion` offsets vs. Advance Steel WCS,
  - ReCap project coordinate systems, clipping/origin edits, or imperial-vs-metric display unit scaling on `POINTCLOUDATTACH`,
  - Active CAD UCS vs. WCS, or AutoCAD `INSUNITS` / `POINTCLOUDPOINTMAX` / attachment scale settings.
  Always confirm at least two independent physical check points in Advance Steel before relying on a placement for fabrication or erection checks.
