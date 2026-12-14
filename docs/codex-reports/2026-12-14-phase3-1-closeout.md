# Phase 3.1 — Reconstruction Intelligence Closeout (execution report)

Branch: `feature/reconstruction-intelligence` · Baseline: `b25eb44` · Implementation commit: `440aacd`
Deployment: none. No merge to main. No paid/Replicate calls. No model weights downloaded. No live data touched.

## Scope
1. Unified the mesh axis frame (`app/axes.py`): glTF Y-up for all new models, legacy Z-up preserved for pre-3.1 calibrated sidecars with an explicit "Standardize axes" migration; frame-aware calibration, editing, validation labels, orientation, analysis; STL Z-up mm / GLB Y-up m exports.
2. Manual object isolation UI (`IsolationPanel`, `cropBox.ts`, `POST /v1/geometry/isolation-preview`, `mask_background`).
3. Cleanup UX: live viewer highlighting, `components/plan` dry run with size before/after warning, `preview.glb?mode=result`, undo, stored dimension warnings.
4. WebKit browser regression suite through the real `serve:web` server (`tests/phase3Browser.test.ts`).
5. Resource/security validation (`tests/intelligence_limits_test.py`); analysis memory optimisation and `MAX_ANALYSIS_FACES` 400k.
6. Reports updated; `DRAGONFLY_PHASE3_CLOSEOUT_REPORT.md` created.

## Changed files
See `DRAGONFLY_PHASE3_CLOSEOUT_REPORT.md` §2 (backend `app/axes.py` new + 10 modules; frontend `IsolationPanel.tsx`, `cropBox.ts` new, `GeometryPanel.tsx` rewritten + 8 files; 5 new test files).

## Test commands and results
- Backend: `EYE_DATA_DIR=$(mktemp -d) PYTHONPATH=. /tmp/dfvenv/bin/python tests/<name>_test.py` — 16/16 PASS (axis_frame, backup_restore, core_integration, cors_security, editing, geometry_analysis, intelligence_limits, paid_test_gate, preprocessing, reconstruction_fidelity, reconstruction_intelligence, replicate_timeout_cancel, security_stabilization, smoke, staging_mock, viewer_recovery). `reconstruction_fidelity_test` fails only against the shared dev DB (`daily_quota`), passes isolated — pre-existing.
- Frontend: `npm run typecheck` PASS; `npm run build:web` PASS; unit tests (captureGuidance, cropBox, geometryErrors, modelHistory, projectMapping, reconstructionPlan, apiRecovery, betaRecovery) PASS; `npm run test:serve`, `npm run test:http` PASS; `npm run test:web` 9/9 PASS; `npm run test:browser` 14/14 PASS (WebKit, iPhone 13 profile, real `scripts/serve-web.mjs`, mocked backend, 0 paid calls).
- Skipped/blocked: `tests/stagingLive.test.ts` (requires live staging); Chromium/Firefox (not installed); real devices; 512 MB container measurement (no deployment).
- Memory: clean-room worker 359 MB peak for a 327,680-face mesh (1.2 s); Phase 3 suite 158 MB; limits suite 422 MB in-process.

## Environment notes
- The previous `/tmp/dfvenv` did not survive; recreated with Python 3.13.8 (`/usr/local/python/3.13.8`), because pinned `pydantic==2.10.4` has no wheel for the default Python 3.14 and `python3.12-venv` is not installed. `rembg` was not installed (only needed with `EYE_LOCAL_SEGMENTATION=1`).
- WebKit 2388 for `playwright-core` 1.65.2 was already cached; no browser download was needed.

## Deployment status / remaining issues
Not deployed. Exact staging steps and rollback are in the closeout report §5–6. Remaining: heuristic isolation/debris detection, no drag crop handles, no thickness/fidelity metrics, WebKit-only browser coverage, legacy calibrated projects stay Z-up until standardized by the user.
