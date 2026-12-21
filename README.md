# ScanFlow

Merge a structural steel model and a laser scan into one 3D view you can walk through.

## What it does

- Opens a steel model and a point cloud in the same scene
- Lines the scan up to the steel from matching faces or points, with an optional fine fit to all the steel
- Colors the scan by distance from the steel, at a tolerance you pick
- Measures in feet and inches, cuts with a section box, and shows the section and mark of any part you click

Files are read in the browser. Nothing is uploaded.

## Formats

| | Reads | Convert first |
|---|---|---|
| Steel | IFC2x3, IFC4, GLB, OBJ, STL | DWG: export IFC2x3 from Advance Steel |
| Scan | E57, LAS, LAZ, PLY, PTS, XYZ | ReCap RCP/RCS: export E57 |

## Run it

```bash
./serve.sh          # http://localhost:8090
./serve.sh 9000     # pick a port
```

Works on Linux and WSL. Needs Python 3, plus internet for the 3D libraries. There is no build step, so it also runs on GitHub Pages as is.

## Line up a scan

1. Open the model and the scan, and check the scan's file units.
2. Click **Match faces**. Pick a flat face on the steel, then the same face on the scan, from the same side. Use three faces pointing different ways (a top, a side and an end). Add a fourth as a check.
3. Click **Line up from faces**.
4. Set **Scan color** to **Distance from steel** and click **Check distances**.

**Match points** gives a rough start when faces are hard to find. **Fine fit to steel** averages over all the steel, so skip it when your picked faces are the control.

## Limits

- Large scans are thinned at random to a set number of points (5 million by default, up to 30 million).
- LAZ files over 1.5 GB are refused. Use LAS or E57.
- Slabs, walls and fireproofing touching the steel show as out of tolerance.
- Tested so far on made-up models and scans. Verify against field dimensions before relying on a result.

## Files

- `index.html`: the whole app, including the file-reading worker
- `ifc-engine.js`, `laz-engine.js`: WebAssembly from web-ifc 0.0.81 and laz-perf 0.0.7, stored as base64
- `serve.sh`: local server

## Built with

[three.js](https://github.com/mrdoob/three.js), [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh), [web-ifc](https://github.com/ThatOpen/engine_web-ifc) and [laz-perf](https://github.com/hobuinc/laz-perf), each under its own license.
