# DragonFly Phase 3.1 — Reconstruction Intelligence Closeout Report

Branch: `feature/reconstruction-intelligence` · Baseline: `b25eb44` · Implementation commit: **`440aacd`**
Deployment status: **nothing deployed, nothing merged**. No live user data touched. No paid inference invoked. No infrastructure provisioned.

## 1. Root causes corrected

| # | Problem (as left by Phase 3) | Root cause | Correction (`440aacd`) |
|---|---|---|---|
| 1 | "Make it 100 mm tall" scaled the viewer's **depth**; calibrating "height" measured the wrong edge; "add a 5 mm base" attached the base to the side of oriented models. | Two coordinate conventions coexisted: providers/viewer/orientation are glTF **Y-up**, while `mesh_editing`, `physical_units` and `validate_for_print` hard-coded CAD **Z-up** (`height → axis 2`). Phase 3 patched only calibration with an `up_axis == 'y'` swap. | New `app/axes.py` (`AxisFrame`, `resolve_frame`) is the single source of truth. Every path takes the frame: interpreter (`set/increase/scale` height/width/depth, `taller/wider/deeper`, default rotation axis, `move up/down/back/forward`), feature editor (`base`, `cut bottom`, default `hole` axis, `handle`), `validate_for_print` labels, calibration, orientation `current_up`, analysis labels, quality report. Generation writes `up_axis="y"` for every provider and the procedural generator (cylinders rotated to Y-up). |
| 2 | Old calibrated projects would have been silently relabelled if "height" simply became Y. | Legacy sidecars carry no `up_axis`. | `resolve_frame(None, "calibrated") → legacy_z_up` (kept exactly as calibrated, reported as `axis_convention="legacy_z_up"`, UI shows "Legacy axes"), `resolve_frame(None, "unknown") → y_up` (no physical data to reinterpret). Explicit migration: orient `source_up="+z"` rotates Z→Y, keeps the millimetre value, records `up_axis="y"`. Centre/ground on a legacy model without rotation is refused (`legacy_axes_require_standardization`). `restore_sidecars` now preserves `up_axis` from the stored result. |
| 3 | STL opened lying on its side in slicers; GLB/STL axis equality was asserted as "correctness". | STL was a raw copy of the Y-up mesh. | `write_stl` / `manufacturing_copy`: STL is **Z-up millimetres** (pure rotation, extents preserved), GLB stays **glTF Y-up metres**. All export paths (generation, provider output, edit, calibration, cleanup, orientation) go through it. |
| 4 | Backend supported `isolation=confirmed` + `crop_box` but the app only sent `auto`; users could not see, choose or confirm what was reconstructed. | Missing frontend. | `IsolationPanel` (original photo always shown and preserved; tap two corners, nudge/grow/shrink/move, "Use detected outline", "Whole photo"; `POST /v1/geometry/isolation-preview` shows the exact provider input; confirm / adjust / continue without). Optional `mask_background` re-runs the lightweight segmentation **inside the crop** and only neutralises the background when that succeeds. No model weights, no paid service. |
| 5 | Cleanup: highlight only on button press, no view of the result before committing, no size feedback although debris inflates the bbox used by calibration. | Preview was overlay-only and no dry-run existed. | `GET components/plan` (dry run: removed ids/faces/share, size before/after, warning > 0.5 %, large-removal flag, `original_recoverable`), `preview.glb?mode=result`, live overlay on selection change (yellow) and flagged debris (orange) in the actual viewer, warning before confirm, warning stored on the revision, "Undo this change". |
| 6 | `MAX_ANALYSIS_FACES = 2,000,000` could not run on a 512 MB instance; `np.unique(axis=0)` dominated time/memory. | Unmeasured limits. | Exact lexsort-based row unique for welding and edge stats (327k faces: 2.7 s → 0.7–0.9 s, lower peak). Cap set to **400,000 faces** from measurement (~0.7 MB/1k faces + ~125 MB baseline). |
| 7 | Browser automation reported as unavailable. | WebKit was in fact installed for `playwright-core`; it was not used for Phase 3 flows. | `tests/phase3Browser.test.ts`: 14 checks in WebKit with the iPhone 13 profile through the real `scripts/serve-web.mjs`. |

## 2. Changed files (`440aacd`)

Backend (`eye-platform-alpha-geometry-backend/geometry-backend`):
`app/axes.py` (new), `app/physical_units.py`, `app/mesh_editing.py`, `app/mesh_factory.py`, `app/main.py`, `app/projects.py`, `app/providers.py`, `app/orientation.py`, `app/intelligence_routes.py`, `app/image_intelligence.py`, `app/geometry_analysis.py`;
tests `axis_frame_test.py` (new), `intelligence_limits_test.py` (new), `reconstruction_intelligence_test.py`, `editing_test.py`, `core_integration_test.py`, `smoke_test.py`.

Frontend (`eye-expo`):
`src/components/IsolationPanel.tsx` (new), `src/lib/cropBox.ts` (new), `src/components/GeometryPanel.tsx` (rewritten), `src/components/AiMeshEditor.tsx`, `src/components/PhotoCheckPanel.tsx`, `app/snap/cutout.tsx`, `app/snap/viewer.tsx`, `src/lib/useSnapStore.ts`, `src/lib/geometryApi.ts`, `src/lib/intelligenceApi.ts`, `src/lib/intelligenceUtils.ts`, `package.json` (scripts `test:crop`, `test:browser`);
tests `cropBox.test.ts` (new), `e2eSupport.ts` (new), `phase3Browser.test.ts` (new).

Reports: this file, `DRAGONFLY_RECONSTRUCTION_INTELLIGENCE_REPORT.md`, `DRAGONFLY_GEOMETRY_CLEANUP_REPORT.md`, `DRAGONFLY_RECONSTRUCTION_QUALITY_MATRIX.md`, `DRAGONFLY_PHASE3_STAGING_GUIDE.md`, `docs/codex-reports/2026-12-14-phase3-1-closeout.md`.

## 3. Test results

Environment: Python 3.13.8 venv (`/tmp/dfvenv`, pinned `requirements.txt` minus `rembg`, which is only needed when `EYE_LOCAL_SEGMENTATION=1`), Node 24.20, `playwright-core` 1.65.2 with WebKit 2388 (already present in the Codespace cache; no download). Mock providers and local fixtures only.

### Backend — `EYE_DATA_DIR=$(mktemp -d) PYTHONPATH=. /tmp/dfvenv/bin/python tests/<name>_test.py`
All **16/16 PASS**: axis_frame (new), backup_restore, core_integration, cors_security, editing, geometry_analysis, intelligence_limits (new), paid_test_gate, preprocessing, reconstruction_fidelity, reconstruction_intelligence, replicate_timeout_cancel, security_stabilization, smoke, staging_mock, viewer_recovery.
Note: `reconstruction_fidelity_test.py` uses the default data dir and fails with `daily_quota` when run against this Codespace's accumulated dev database; with an isolated `EYE_DATA_DIR` it passes (pre-existing test-isolation gap, not a regression).

`axis_frame_test` covers, through the API with a mock provider: generation records `y_up` → orientation (lying bottle → stands on Y, size unchanged) → **set height 100 mm** → **set height 120 / width 60 / depth 50 mm** (each changes only its own labelled dimension) → **scale 20 %** → **add 5 mm base** (grows height only, downward) → move up / rotate about up axis → **undo, redo, reset** via the cursor → **save and reopen** (all revisions, labels and calibration intact) → **GLB (Y-up m) and STL (Z-up mm) export** describe the same object → sidecar loss restore keeps the frame → legacy calibrated model: Z stays height, `legacy_axes_require_standardization`, standardization keeps the 100 mm height on Y while the earlier revision stays legacy.

`intelligence_limits_test` (Task 5): 401/404 on every new endpoint for guests/intruders incl. cross-project model names and `..%2F`; `revision_stale`; branching from an older revision supersedes the redo tail and superseded revisions are frozen (409) while their files are kept; Idempotency-Key replay returns the same job and payload mismatch is 409; 413 for > `EYE_UPLOAD_MAX_BYTES` and empty uploads, 400 for non-images and an 81 MP decompression bomb; a 36 MP photo through photo-check + isolation-preview adds ~101 MB peak; 6 concurrent analyses → `[429×5, 200]`, semaphore released after success and after a 422; 327,680-face mesh analysed in 0.9 s; the face cap returns 422 for analysis, plan and cleanup; no provider call from any intelligence endpoint.

### Frontend — `eye-expo`
- `npm run typecheck` — PASS. `npm run build:web` — PASS (`dist`, 50 routes, 101 SPA fallbacks). Production server smoke (`node scripts/serve-web.mjs dist`): `/healthz` 200, `/account`, `/snap/viewer`, `/snap/cutout`, `/snap/viewer?projectId=p1` 200 `text/html`, `/missing.js` 404 `text/plain`.
- Unit (`node --experimental-strip-types tests/<name>.test.ts`): captureGuidance, cropBox (new), geometryErrors, modelHistory, projectMapping, reconstructionPlan, apiRecovery, betaRecovery — PASS.
- `npm run test:serve`, `npm run test:http` — PASS. `npm run test:web` (existing WebKit refresh suite) — 9/9 PASS.
- **`npm run test:browser`** (new, WebKit iPhone 13 profile, real `serve:web`, in-process mock backend) — **14/14 PASS**: account refresh + session + project list; saved project recovery into the viewer; viewer refresh; analysis 429 busy → Retry → labelled W×D×H + axis line; selected component swaps the viewer to the overlay GLB (and flagged parts to orange); removal plan card with size before/after + warning → result preview → confirm (`confirm=true`, `base_revision_id`, ids verified) → stored warning → Undo → Redo; orientation confirm → calibrate 100 mm tall → "60 mm wide" changes W only → undo/redo; ambiguous edit → clarification, history unchanged; GLB and STL named downloads from authenticated blobs; Reset persists cursor 0; no horizontal overflow on `/account`, `/snap/viewer`, `/snap/cutout`, 44 px touch targets; manual isolation (photo check → select → two taps + shrink → preview → adjust → confirm → continue without); **0 calls to `generate-from-image`**, 0 page errors.
- Not run: `tests/stagingLive.test.ts` (needs the live staging site), Chromium/Firefox (not installed; WebKit is the engine of the reported mobile incident), real devices, native builds.

## 4. Memory measurements (`resource.getrusage`, this Codespace)

| Measurement | Value |
|---|---|
| Process baseline after `import app.main` | ~123 MB |
| Phase 3 integration suite peak | 158 MB |
| Limits suite peak (in-process, incl. 36 MP photo and 327k-face mesh) | 422 MB |
| Clean-room worker: load + analyse + overlay preview, 327,680 faces | **359 MB peak, 1.2 s** (was 2.7 s analysis before the lexsort change) |
| 36 MP photo: photo-check + isolation-preview | +101 MB |
| 81 MP photo | refused (`image_invalid`, `MAX_PIXELS` 40 MP) |
| `MAX_ANALYSIS_FACES` | 400,000 (≈ 0.7 MB/1k faces + baseline keeps < ~410 MB with one task at a time) |

The HEAVY semaphore (concurrency 1, 429 `busy`) is unchanged and verified under a 6-way burst.

## 5. Exact staging deployment instructions (not executed — requires explicit authorization)

Only the isolated `dragonfly-staging-*` services; production and `main` are untouched.

1. Record current staging commits: backend `2614580`, frontend `ae32b2a` (from the Render dashboard, both services).
2. Backend (`dragonfly-staging-geometry-backend`, Docker, root `eye-platform-alpha-geometry-backend/geometry-backend`): manual deploy of branch `feature/reconstruction-intelligence` at `440aacd` (or the report commit on top). Image rebuild required (`scipy>=1.13,<2` already in `requirements.txt` since Phase 3; no new dependency in 3.1). Env unchanged: `EYE_ALLOW_PROCEDURAL_FALLBACK=0`, `EYE_LOCAL_SEGMENTATION=0`, `EYE_STORAGE_DURABLE=1`, `EYE_DATA_DIR` on the persistent disk, `EYE_SIGNING_SECRET`, `EYE_ALLOWED_ORIGINS=https://dragonfly-staging-frontend.onrender.com`, `EYE_RECONSTRUCTION_PROVIDER` as currently configured; paid-test gate variables unchanged. No new env vars.
3. Frontend (`dragonfly-staging-frontend`, Node web service per `DRAGONFLY_RENDER_NODE_DEPLOYMENT_GUIDE.md`): build `npm ci && npm run build:web`, start `npm run serve:web`, env `EXPO_PUBLIC_GEOMETRY_API_BASE=https://dragonfly-staging-geometry-backend.onrender.com`. Manual deploy of the same commit.
4. Verify (see `DRAGONFLY_PHASE3_STAGING_GUIDE.md`): `GET /v1/geometry/capabilities` → `features` includes `confirmed_crop`, `cleanup_plan`, `axis_frame`; `/account` and `/snap/viewer` refresh; viewer → Geometry check → axes line "standard Y-up"; select a part → yellow in viewer; "Preview removal" → size before/after; "Standardize axes" offered only on pre-3.1 calibrated projects; STL opens upright in a slicer. Use the mock provider / existing saved projects only — do **not** trigger a paid reconstruction unless separately authorized under the paid-test gate.
5. Keep `autoDeploy=false` on staging until reviewed. Watch backend RSS on the 512 MB instance during a Geometry check of the largest saved model.

## 6. Rollback instructions

Phase 3.1 is additive and backward compatible: no database migration; sidecar schema gains an optional `up_axis` that older code ignores; revisions created by 3.1 are standard `edit`/`calibration` revisions.

1. Render → each staging service → "Manual Deploy" → previous commit (frontend `ae32b2a`, backend `2614580`, or Phase 3 `b25eb44` if only 3.1 is being reverted). Do not touch production service names.
2. Nothing to restore on disk. Models/STLs written by 3.1 remain readable; STL files written by 3.1 are Z-up (older code would re-export Y-up on the next edit, which is the pre-3.1 behaviour).
3. If a legacy project was standardized (orient `+z`) and the user wants the old frame back: Undo/Reset restores the earlier revision (never deleted).
4. Re-run `DRAGONFLY_STAGING_SMOKE_TESTS.md` with mock inference.

## 7. Remaining limitations

- Isolation and debris detection are lightweight heuristics (border-colour model; area/gap thresholds). They fail explicitly (`isolation_uncertain`, flags with reasons) rather than guess. No segmentation model weights were added.
- Crop editing is tap-two-corners plus nudge buttons; there are no drag handles.
- No measured wall thickness, dimensional fidelity or reconstruction confidence (unchanged; reported as `not_measured`).
- Legacy (pre-3.1) *calibrated* projects stay in the Z-up frame until the user presses "Standardize axes"; legacy *uncalibrated* projects are treated as Y-up (documented decision; they carry no calibration data).
- STL Z-up conversion applies to files written from 3.1 on; STLs written earlier are not rewritten (the next edit/calibration regenerates them).
- Browser coverage is WebKit (iPhone profile) only; Chromium/Firefox and physical devices were not run. `stagingLive.test.ts` needs the deployed site.
- Memory numbers are from this Codespace; the real 512 MB container was not measured (no deployment).
- `reconstruction_fidelity_test.py` should get an isolated `EYE_DATA_DIR` like the other suites (left unchanged to keep the diff focused).

## 8. Final acceptance checklist

| Item | Status |
|---|---|
| Height/width/depth commands change the correct physical dimension after orientation (set height 100 mm, set width, set depth, scale 20 %, 5 mm base) | ✅ `axis_frame_test`, browser suite |
| Undo / redo / reset, save and reopen keep labels, calibration and axis frame | ✅ |
| GLB (Y-up m) and STL (Z-up mm) exports describe the same object | ✅ |
| Existing models and revision history preserved; legacy calibration not silently reinterpreted; explicit standardization path | ✅ |
| Manual isolation: view original, select/crop, preview mask/crop, adjust, confirm, retry, continue without; original photo preserved | ✅ browser suite + backend tests |
| Lightweight segmentation only; no model weights; no paid segmentation | ✅ |
| Selected components highlighted in the actual 3D viewer | ✅ (overlay GLB swapped into `model-viewer`) |
| Removal preview before commit; original recoverable; dimension warning when cleanup changes measured size (debris in bbox) | ✅ |
| Browser regression through real `serve:web` (refresh, auth, recovery, analysis, highlight, removal, orientation+edit, undo/redo, downloads, mobile layout, error recovery) | ✅ 14/14 WebKit iPhone |
| Concurrency, large-mesh cap, ownership, revision consistency, upload limits, no paid prediction from new endpoints | ✅ `intelligence_limits_test` |
| CORS, persistent storage, auth, real-AI activation safeguards unchanged | ✅ `cors_security`, `backup_restore`, `security_stabilization`, `paid_test_gate` pass |
| All backend suites (16) and frontend typecheck/build/tests pass | ✅ |
| Nothing merged, deployed, or charged | ✅ |
