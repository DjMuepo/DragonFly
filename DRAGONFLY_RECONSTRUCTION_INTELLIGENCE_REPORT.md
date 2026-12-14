# DragonFly Phase 3 — Reconstruction Intelligence Report

## Baseline
- Frontend staging commit `ae32b2a` (HEAD of `feature/real-ai-viewer-recovery`).
- Backend staging commit `2614580` is an **ancestor** of `ae32b2a`; no reconciliation was needed.
- Branch `feature/reconstruction-intelligence` was created from `ae32b2a`.
- Implementation commits: backend `e9348aa`, frontend `ffa041a`; Phase 3.1 closeout `440aacd` (see `DRAGONFLY_PHASE3_CLOSEOUT_REPORT.md`).

## Implemented
| Area | Behavior |
|---|---|
| Photo checks | `POST /v1/geometry/photo-check`: blur, exposure, clipping, border occlusion, multiple objects. Labelled `image_heuristic`, never a reconstruction confidence. |
| Isolation | `isolation=off\|auto\|confirmed` (+ `crop_box`) on generate-from-image. Lightweight numpy/scipy segmentation (no model weights, ~171 MB peak RSS in tests). Uncertain result → HTTP 422 `isolation_uncertain`; no silent fallback. Original image is always preserved as the source. |
| Capture guidance | `captureGuidance.ts` suggests front/rear/left/right/top only when appropriate; simple objects need none. |
| Geometry analysis | Components (stable ids `c_<sha256[:10]>` scoped to model revision), vertex/face counts, bbox, area, relative size, separation, watertightness, non-manifold edges, degenerate faces, probable debris flags with reasons. |
| Cleanup | Highlight/retain/remove preview GLB, recommended cleanup (confirmation required), stale (409) and invalid (422) ids rejected, empty-mesh and large-removal guards, immutable "edit" revisions with existing undo/redo/reset. |
| Orientation | Conservative suggestion, centering, ground alignment; rotate/translate only (never scales); always requires confirmation. |
| Quality report | Plain-language: source image, geometry, components, calibration, next actions. Watertight ≠ printable; thickness/fidelity/manufacturing readiness reported "not measured". |
| Frontend | `GeometryPanel` (collapsed, progressive disclosure, retry/cancel/confirm) in the viewer; `PhotoCheckPanel` + isolation toggle in the cutout screen. |
| **3.1 Axis frame** | `app/axes.py`: one `AxisFrame` for AI output, orientation, calibration, editing, analysis and exports. New models are recorded `y_up` (glTF: X width, Y height, Z depth). Pre-3.1 *calibrated* sidecars without `up_axis` keep `legacy_z_up` (never reinterpreted) and can be standardized via orient `+z`. STL exports are Z-up mm for slicers; GLB stays Y-up. |
| **3.1 Manual isolation** | `IsolationPanel`: original photo shown and preserved; tap two corners / nudge buttons / detected outline; `POST /v1/geometry/isolation-preview` shows the exact provider input; confirm → `isolation=confirmed` + `crop_box` (+ optional `mask_background`); adjust or continue without isolation. |
| **3.1 Cleanup UX** | Selection and flagged debris painted in the real 3D viewer (overlay GLB); `components/plan` dry run with size before/after and a warning when removal changes the measured size (e.g. debris inflated a calibrated width); result-mode preview; confirm; "Undo this change"; dimension warning stored on the revision. |

## API changes
- `GET /v1/geometry/capabilities`
- `POST /v1/geometry/photo-check`
- `GET /v1/projects/{pid}/models/{name}/analysis`
- `GET /v1/projects/{pid}/models/{name}/components/preview.glb?highlight=&remove=&flagged=`
- `GET /v1/projects/{pid}/models/{name}/quality-report`
- `POST /v1/geometry/cleanup` (job), `POST /v1/geometry/orient` (job)
- generate-from-image: new `isolation`, `crop_box`, (3.1) `mask_background`.
- 3.1: `POST /v1/geometry/isolation-preview`; `GET .../components/plan?remove=|keep=|recommended=`; `components/preview.glb?mode=result`; analysis/validation/results carry `axis_frame` / `axis_convention` / `up_axis`, `labelled_extents`, `labelled_dimensions_mm`; cleanup results carry `validation.dimension_change`.
- Error codes: `isolation_uncertain`, `crop_invalid`, `image_invalid`, `confirmation_required`, `components_stale`, `components_invalid`, `would_empty_model`, `large_removal_requires_confirmation`, `nothing_to_remove`, `revision_stale`, `busy`, `image_too_large`, `geometry_unreadable`, (3.1) `legacy_axes_require_standardization`, `mode_invalid`.
- Heavy endpoints share a concurrency-1 semaphore (429 `busy`) to protect the 512 MB instance. 3.1: `MAX_ANALYSIS_FACES` lowered from 2,000,000 to 400,000 after measuring ~0.7 MB peak RSS per 1k faces.

## Provider capabilities
Replicate, TripoSR and DPT each consume exactly **one** image (`multi_view_inference=False`). Extra photos are therefore **not** claimed to influence reconstruction; the UI says so. `reconstruction_confidence` is `not_measured`.

## Changed files
Backend: `app/{intelligence_routes,geometry_analysis,image_intelligence,orientation}.py` (new); `app/{main,physical_units,providers,request_limits}.py`, `requirements.txt` (+`scipy`); tests `reconstruction_intelligence_test.py`, `geometry_analysis_test.py`, `geometry_fixtures.py`.
Frontend: `src/lib/{intelligenceApi,intelligenceUtils,captureGuidance}.ts`, `src/components/{GeometryPanel,PhotoCheckPanel}.tsx`, `tests/captureGuidance.test.ts`; modified `app/snap/{viewer,cutout}.tsx`, `src/lib/{geometryApi,geometryErrors,useSnapStore}.ts`.

## Test results
- Backend: 14/14 test scripts pass (backup_restore, core_integration, cors_security, editing, geometry_analysis, paid_test_gate, preprocessing, reconstruction_fidelity, reconstruction_intelligence, replicate_timeout_cancel, security_stabilization, smoke, staging_mock, viewer_recovery).
- Frontend: `npm run typecheck` pass; `npm run build:web` pass (50 routes, 101 SPA fallbacks); TS tests pass: apiRecovery, betaRecovery, captureGuidance, geometryErrors, modelHistory, projectMapping, reconstructionPlan, renderHttp, serveWeb, webRefresh.
- Resources: 82k-face mesh analysed in ~0.6–1.0 s at ~153 MB peak RSS; integration test peak ~171 MB RSS (`resource.getrusage`).

## Not performed
- Browser automation (no Chromium/Playwright in environment; download not attempted). Refresh behavior covered only by `serveWeb`/`webRefresh` HTTP-level tests.
- `tests/stagingLive.test.ts` (requires the live deployed staging site; pre-existing).
- Any Replicate/paid inference; large model weights; native mobile device; live-data tests; production-like memory test on a real 512 MB container.

## Limitations / remaining beta blockers (updated for 3.1)
1. ~~Legacy `mesh_editing` treats Z as height~~ — **resolved in 3.1** (`app/axes.py`). Legacy calibrated models stay `legacy_z_up` until the user standardizes them; this is deliberate.
2. ~~No confirmed-crop/mask-preview UI~~ — **resolved in 3.1** (`IsolationPanel`). Isolation itself remains a lightweight heuristic (border-colour model); it fails explicitly instead of guessing.
3. No measured wall thickness, dimensional fidelity, or reconstruction confidence (unchanged).
4. Debris detection is heuristic; recommendations carry reasons, not scores (unchanged).
5. ~~No browser E2E~~ — **WebKit (iPhone profile) suite added** (`tests/phase3Browser.test.ts`, 14 checks through the real `serve:web` server). Chromium/Firefox and real devices were not run.
6. ~~Calibrating width scales extents including debris~~ — still true physically, but 3.1 now **measures and warns** before and after cleanup (`dimension_change`) and asks to re-check/re-calibrate.

## Proposed (not implemented)
Multi-view inference when a provider supports it; wall-thickness measurement; fidelity metrics; drag handles for the crop box (tap/nudge implemented); Chromium browser run.
