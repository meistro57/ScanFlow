# Cloud Share Import, Portable Projects & Large-File Architecture

This document summarizes the Phase 1 provider investigation, the Phase 2–4 implementation (`cloud-import.mjs`, `cloud-connector.mjs`, `project-manifest.mjs`, and `index.html`), verified vs. experimental capabilities, security boundaries, and the Phase 5 large-file roadmap.

---

## 1. Provider Research & Verified Capabilities

ScanFlow is browser-first and never routes private links through third-party CORS proxies or bypasses provider access controls. Direct browser retrieval depends on each provider exposing an authorized raw-file endpoint with cross-origin (`Access-Control-Allow-Origin`) headers.

| Provider | URL Patterns | Browser-Only `fetch()` | Optional Local Connector (`127.0.0.1`) | Redirect / Auth / CORS Findings | Supported Workflow |
| --- | --- | --- | --- | --- | --- |
| **Direct HTTPS** (S3, R2, GCS, Azure Blob, GitHub Raw, APS signed S3 URLs) | `https://...` | **Verified** (when host sets CORS) | **Verified** (works even without CORS) | Supports `HEAD`, `Content-Length`, `Content-Disposition`, `ETag`, `Accept-Ranges: bytes` and streaming `GET`. | Direct streaming in browser, or via local connector if host omits CORS headers. |
| **Google Drive** | `drive.google.com/file/d/<id>/view`, `drive.google.com/open?id=<id>`, `drive.usercontent.google.com/download?id=<id>` | **CORS-blocked** by default; **Verified** via official Drive API v3 when user provides a session-only read-only API key | **Verified** for public / link-shared files (handles Google's large-file virus-scan confirmation form without bypassing access controls) | `drive.google.com` and `drive.usercontent.google.com` omit `Access-Control-Allow-Origin`. Files over ~25–100 MB return an HTML virus-scan warning page unless confirmed or fetched via Drive API v3 (`alt=media`). Restricted or download-disabled files return 401/403 or login HTML and are never bypassed. | Local connector streaming, optional session-only Google Drive API key, or one-click **Download in browser** + **Import downloaded file**. |
| **Autodesk Drive** | `autode.sk/<slug>`, `drive.autodesk.com/<collection>/shares/<shareId>`, `*.autodesk360.com/shares/...` | **Not supported directly** (viewer SPA + CORS + private first-party token) | **Not supported directly** (connector can resolve `autode.sk` short-link redirect target only) | `autode.sk` redirects (`301`) with no CORS headers to `drive.autodesk.com/.../shares/...`, which serves a single-page HTML viewer (`text/html`, `X-Frame-Options: SAMEORIGIN`, no CORS). Downloading originals uses Autodesk's first-party Drive API session (`developer.api.autodesk.com/driveapi/v2/.../download:signed`), which returns HTTP `401` to unauthenticated third-party callers. No documented anonymous public raw-download URL exists. | **Honest fallback:** ScanFlow detects Autodesk Drive links, explains the restriction, opens the share page in a new tab for authorized download (respecting owner permissions/passwords), and imports the downloaded file directly. Pre-signed **APS OSS / S3** HTTPS URLs work directly via the Direct HTTPS adapter. |
| **Dropbox** | `dropbox.com/scl/fi/...`, `dropbox.com/s/...`, `dl.dropboxusercontent.com/...` | Usually **CORS-blocked** (`dl.dropboxusercontent.com` attempted) | **Verified** for public / link-shared files (`?dl=1`, preserving `rlkey`/`st` params) | Viewer links (`dl=0`) return HTML; rewriting to `dl=1` redirects to content hosts that omit CORS headers. Password-protected or expired links return HTML/404 and are surfaced cleanly. | Local connector streaming or one-click **Download in browser** + **Import downloaded file**. |
| **Microsoft OneDrive / SharePoint** | `1drv.ms/...`, `onedrive.live.com/...`, `*.sharepoint.com/...` | **CORS-blocked** | **Experimental** for anonymous public download links (`?download=1` / `/download`) | Share links traverse multi-hop redirects and often require Microsoft sign-in (`login.microsoftonline.com`) or single-session redemption tokens. Authenticated SharePoint links return login HTML which ScanFlow rejects with an auth-required error. | Local connector for anonymous public links, or **Download in browser** + **Import downloaded file**. |

### Distinguishing Original Files from HTML Viewer Pages

Before handing any downloaded file to ScanFlow's existing IFC, E57, LAS, LAZ, GLB, GLTF, OBJ, STL, PLY, PTS or XYZ parsers, `cloud-import.mjs` inspects the initial bytes during streaming (`validateFileHeaderBytes`):

- **Fast-fail HTML detection:** Detects `<!DOCTYPE html>`, `<html>`, `<head>`, `<script>`, password prompts, sign-in pages, expired-link pages and virus-scan warning pages on the very first chunk and aborts immediately without wasting bandwidth.
- **Magic-byte & structural checks:** Verifies `ISO-10303-21;` (IFC), `ASTM-E57` (E57), `LASF` + point-format compression bit `0x80` (LAS vs. LAZ), `glTF` (GLB), JSON `asset` (glTF), `ply` header (PLY), ASCII/binary STL size consistency, OBJ directives, numeric X/Y/Z coordinate rows (PTS/XYZ/CSV), and ScanFlow manifests (`app === "ScanFlow"`).
- **Archive & API-error rejection:** Detects ZIP archives (`PK\x03\x04`) and JSON error payloads (`developerMessage`, `error`) and surfaces actionable user messages.

---

## 2. Optional Local Connector Security Model (`cloud-connector.mjs`)

ScanFlow works completely in the browser without any backend. For users who frequently import from CORS-restricted hosts (Google Drive, Dropbox, OneDrive, internal HTTPS servers without CORS), `cloud-connector.mjs` is an **optional, zero-dependency, loopback-only** local helper (`node cloud-connector.mjs` or `bash serve.sh --connector`).

Security controls enforced in `cloud-connector.mjs`:

1. **Loopback binding only:** Listens exclusively on `127.0.0.1` (default port `8091`).
2. **Origin allowlist:** Only accepts browser requests from `http://127.0.0.1:*`, `http://localhost:*`, `https://meistro57.github.io`, or explicitly passed `--allow-origin` flags. Arbitrary websites receive HTTP `403`.
3. **SSRF & DNS rebinding protection:** Allows only `https://` URLs, forbids embedded `user:pass@`, blocks `.local` / `.localhost` / `.internal` / `metadata.google.internal` hostnames, resolves DNS before connecting, and rejects any host resolving to loopback (`127.0.0.0/8`, `::1`), RFC 1918 private (`10/8`, `172.16/12`, `192.168/16`), link-local / cloud metadata (`169.254.0.0/16`, `fe80::/10`), CGNAT (`100.64/10`), multicast, ULA (`fc00::/7`), or IPv4-mapped IPv6 (`::ffff:...`) ranges.
4. **Safe manual redirect validation:** Follows at most 8 redirects manually and re-runs full protocol + hostname + DNS + IP validation on every redirect hop.
5. **No arbitrary local-file access:** Performs zero local filesystem reads; `file://` URLs are rejected.
6. **Bounded downloads & instant abort:** Enforces `--max-bytes` (default 4 GB) via both `Content-Length` pre-check and live streamed byte counting, plus 20-second connect timeouts and immediate upstream abort when the browser disconnects or cancels.

---

## 3. Portable ScanFlow Projects (`scanflow.project.v1`)

`project-manifest.mjs` exports and restores versioned `.scanflow.json` manifests containing:

- **Model & point-cloud references:** filename, size, format, units, coordinate origins, point budget/counts, file source metadata (`local` vs. `cloud`), and fast SHA-256 sample fingerprints (`sha256-sample:...`, computed over the first, middle and last 64 KB + byte length so multi-GB files fingerprint in milliseconds).
- **Accepted alignment:** 16-element column-major rigid transform in meters (`steel = matrix × scan`), scan units, alignment method and timestamp.
- **Scene & inspection state:** visibility toggles, hidden steel elements and hidden IFC classes, appearance settings (color mode, point size, steel opacity, primer red), perspective/orthographic camera pose, 6-axis section box, measurements, inspection notes/annotations, distance-check tolerance, and compact automatic foundation alignment summaries (confidence, candidate rank, RMS, yaw/pitch/roll, locked surface pairs, concrete class overrides and discrepant surfaces).

### Privacy & Geometry-Change Safety

- **No credentials ever stored:** API keys, OAuth tokens, passwords and auth query parameters (`key`, `api_key`, `access_token`, `token`, `X-Amz-Security-Token`, etc.) are never persisted and are actively stripped on both export and import.
- **Opt-in cloud URL sharing:** Private cloud share URLs are **excluded by default** (`includeCloudUrls: false`). Users must explicitly check **Include cloud share URLs in export (private links)** to embed links when sharing a project with an authorized teammate.
- **Source-file change detection:** When reopening a project, ScanFlow compares loaded model and point-cloud identities (`contentHash`, `size`, `etag`, `name`) against the manifest. If geometry changed, ScanFlow **blocks automatic alignment application**, displays the exact mismatch reasons, and requires explicit confirmation before applying the old transform to different geometry.
- **Legacy compatibility:** Existing `scan-alignment.json` files continue to open via both **Load** and **Open project** / drag-and-drop.

---

## 4. Phase 5 — Large-File Handling (Gigabyte-Scale E57 & LAZ)

### Implemented Today

1. **Streaming without duplicate buffers:** `downloadCloudFile()` reads `response.body.getReader()` sequentially, peeks only at the initial chunk for early HTML/format rejection, and releases chunk arrays immediately when constructing the final `File` object.
2. **Origin Private File System (OPFS) disk streaming:** When running in a browser that supports OPFS (`navigator.storage.getDirectory` + `createWritable`) and a cloud download exceeds 64 MB (either announced by `Content-Length` or detected mid-stream), ScanFlow streams chunks directly to a temporary OPFS file on disk and returns a disk-backed `File` handle (`handle.getFile()`). Existing E57, LAS, PLY and text worker parsers already slice `File` objects in 8–16 MB windows (`file.slice(...)`), meaning gigabyte-scale E57/LAS clouds do not need to reside wholly in JavaScript RAM. Temporary OPFS files are cleaned up automatically when the model or scan is removed.
3. **HTTP Range probes & resume:** Both `cloud-import.mjs` and `cloud-connector.mjs` detect `Accept-Ranges: bytes` and automatically resume interrupted streams with `Range: bytes=<offset>-` + `If-Range: <etag>` (up to 2 retries).
4. **IndexedDB metadata caching:** `CloudMetaCache` caches lightweight remote metadata (`filename`, `size`, `etag`, `acceptRanges`, `format`) keyed by SHA-256 hash of the URL (no plaintext private URLs or credentials).
5. **Fast partial fingerprinting:** `computeFileIdentity()` reads at most 192 KB (`3 × 64 KB` slices) even for a 5 GB E57 file.

### Current Hard Limits & Future Architecture (COPC / Octree Progressive Loading)

- **LAZ WebAssembly memory limit (1.5 GB):** `laz-perf` decompresses LAZ streams sequentially from a contiguous WASM linear-memory allocation (`L._malloc(file.size)`), so LAZ files larger than 1.5 GB remain rejected with guidance to export LAS or E57.
- **Future progressive cloud architecture (not yet implemented):**
  - **COPC (Cloud Optimized Point Cloud, `.copc.laz`):** Stores a hierarchical octree directly inside a standard LAZ 1.4 file with an EPT-compatible VLR hierarchy. Using HTTP Range requests (already supported by our Direct HTTPS adapter and local connector), a future COPC worker can fetch only the header + root octree node (a few hundred KB), render an immediate coarse preview, and stream deeper octree nodes inside the camera frustum / section box on demand — eliminating full-file downloads for multi-gigabyte scans.
  - **HTTP Range E57 partial thinning:** Because E57 stores its XML index at a known `xmlPhysicalOffset` and organizes points into paged compressed/bit-packed packets, a future range-backed `Paged` reader can fetch only the 48-byte header + XML index + strided page subsets over HTTP `Range` when random thinning (`ratio < 1`) is active, reducing transferred bytes proportionally to the point budget.

---

## 5. Verified vs. Experimental Capabilities

### Verified (Automated Tests + Local Verification)
- Extensible provider detection and URL resolution (Autodesk Drive, Google Drive, Dropbox, OneDrive, Direct HTTPS, custom adapters).
- Direct HTTPS probing, streaming downloads, live progress/speed/ETA, cancellation, Range-resumed interrupted transfers, redirect following, and HTML/error/magic-byte validation (`tests/cloud-import.test.mjs`).
- Bounded streaming memory benchmark (50.3 MB E57 streamed with < 1 MB JS heap delta).
- Autodesk Drive real-world short-link investigation and honest viewer-only fallback (no access-control bypass).
- Local connector SSRF IP/DNS blocklist, unsafe redirect blocking, origin allowlist, bounded download enforcement, HTML rejection, probe and Range streaming (`tests/cloud-connector.test.mjs`).
- Portable `.scanflow.json` project export/import, opt-in cloud URL sharing, credential scrubbing, legacy `scan-alignment.json` compatibility, and source-file change detection (`tests/project-manifest.test.mjs`).
- Full regression suite for guided & automatic foundation registration (`tests/foundation.test.mjs`, `tests/auto-foundation.test.mjs`).

### Experimental / Requires Live Browser + Provider Account Testing
- Browser OPFS disk-backed streaming on multi-gigabyte real-world E57 files (implemented with clean memory fallback; browser quota varies by browser and disk space).
- Live Google Drive API v3 key mode, Dropbox `?dl=1`, and anonymous OneDrive/SharePoint `?download=1` links through the optional local connector (provider HTML/redirect formats may change over time; manual browser download + import fallback is always available).
- COPC / octree progressive loading and range-strided E57 thinning (documented roadmap architecture; not yet implemented).
