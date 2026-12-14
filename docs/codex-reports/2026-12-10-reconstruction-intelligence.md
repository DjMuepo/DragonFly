# Phase 3 — Reconstruction Intelligence (execution report)

Branch: `feature/reconstruction-intelligence`
Baseline: frontend `ae32b2a`; backend `2614580` (ancestor of `ae32b2a`).
Implementation commits: backend `e9348aa`, frontend `ffa041a`.
Deployment: none. No merge to main. No paid/Replicate calls. No model weights downloaded.

## Scope
Photo quality checks, heuristic isolation, capture guidance, geometry analysis, selective cleanup with immutable revisions, orientation, quality report, viewer/cutout UI. Details: `DRAGONFLY_RECONSTRUCTION_INTELLIGENCE_REPORT.md`, `DRAGONFLY_GEOMETRY_CLEANUP_REPORT.md`, `DRAGONFLY_RECONSTRUCTION_QUALITY_MATRIX.md`, `DRAGONFLY_PHASE3_STAGING_GUIDE.md`.

## Changed files
Backend: `app/intelligence_routes.py`, `app/geometry_analysis.py`, `app/image_intelligence.py`, `app/orientation.py` (new); `app/main.py`, `app/physical_units.py`, `app/providers.py`, `app/request_limits.py`, `requirements.txt`; tests `reconstruction_intelligence_test.py`, `geometry_analysis_test.py`, `geometry_fixtures.py`.
Frontend (eye-expo): `src/lib/intelligenceApi.ts`, `intelligenceUtils.ts`, `captureGuidance.ts`, `src/components/GeometryPanel.tsx`, `PhotoCheckPanel.tsx`, `tests/captureGuidance.test.ts`; modified `app/snap/viewer.tsx`, `app/snap/cutout.tsx`, `src/lib/geometryApi.ts`, `geometryErrors.ts`, `useSnapStore.ts`.

## Test commands and results
- Backend: `PYTHONPATH=. /tmp/dfvenv/bin/python tests/<name>_test.py` for 14 scripts — all PASS. Peak RSS ~171 MB (integration), ~153 MB for 82k-face analysis (0.6–1.0 s).
- `npm run typecheck` — PASS (after fixing an `isolationMode` typing error).
- `npm run build:web` — PASS.
- `node --experimental-strip-types tests/<name>.test.ts` — PASS: apiRecovery, betaRecovery, captureGuidance, geometryErrors, modelHistory, projectMapping, reconstructionPlan, renderHttp, serveWeb, webRefresh.
- `tests/stagingLive.test.ts` — FAIL/BLOCKED: requires the live deployed staging site; pre-existing, not a regression.
- Browser automation — NOT PERFORMED: no Chromium/Playwright available; refresh covered only by HTTP-level serveWeb/webRefresh tests.
- Not performed: paid inference, large weights, native device, 512 MB container measurement.

## Remaining issues
Z-vs-Y height in legacy mesh_editing; no confirmed-crop/mask-preview UI; no measured thickness/fidelity/confidence; no browser E2E; live staging verification pending.
