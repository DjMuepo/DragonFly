# Real-AI Reconstruction and 3D Viewer Recovery Sprint

Date: 2026-12-01
Repository: DjMuepo/DragonFly
Branch: `feature/real-ai-viewer-recovery` (created from the deployed staging source `feature/staging-deployment`, base `2614580`)
Implementation commit: `390b208` ("Fix real-AI model preview loss and unintended paid resubmission")
Companion documents (same commit): `DRAGONFLY_REAL_AI_VIEWER_RECOVERY_REPORT.md`, `DRAGONFLY_REAL_AI_REGRESSION_RESULTS.md`, `DRAGONFLY_STAGING_UPDATE_GUIDE.md`.

## 1. Task scope

Investigate why the verified paid staging reconstruction (`/var/data/dragonfly/models/bottle-6274142.glb`, 783 KB, replicate-remote-gpu, watertight, 20k vertices / 40k faces) showed "No generated model is available." in the 3D preview and why returning to the generation screen produced HTTP 429 `paid_test_allowance_exhausted`; fix model preview, prevent any unintended paid predictions, enable recovery of existing models, improve quality reporting and frontend error handling, and regression-test everything with mocks only. The controlled paid prediction limit (1) is unchanged; no paid prediction, deploy, merge, or production change was performed.

## 2. Root cause (established by local end-to-end reproduction)

The backend was verified healthy: a full mocked reproduction of the staging flow showed the completed job returns a signed project model URL, the fresh revision is `available: true`, the owner-authenticated GLB download returns 200 `model/gltf-binary`, and replay/status polling never re-invokes the provider.

The failure was a frontend design defect chain in `eye-expo/app/snap/reconstruct.tsx`:

1. The generation `useEffect` auto-submitted a **new** reconstruction whenever it ran without a saved job id/idempotency key.
2. On success it deleted exactly those identifiers (and the persisted pending record), making any later re-run unsafe.
3. Every run began by clearing the persisted completed-model state.
4. The effect depended on shared state (`targetLabel`, `hasHydrated`, `authToken`). Tapping View 3D mounted the viewer, whose `ProjectPanel` refresh called `loadProject`, rewriting `targetLabel` to the server label (visible in the incident: "Saved: Object" vs "Bottle model unavailable"). That re-ran the still-mounted effect, which cleared the model state (viewer: "No generated model is available.") and auto-submitted a new paid generation, which the paid-test gate correctly rejected with 429.

Quality warnings never blocked the preview; the paid gate was the only safeguard that prevented a second charge. The model, project, revision, and ledger data on staging are intact and recoverable without a new prediction.

## 3. Changed files (commit `390b208`)

Backend (`eye-platform-alpha-geometry-backend/geometry-backend`):
- `app/reconstruction_debug.py` — `assess_reconstruction(mesh, geometry_object_count=None)`: distinguishes geometry objects (GLB scene nodes) from connected mesh components (`connected_component_count`; legacy `connected_surface_count` preserved); the disconnected-surfaces warning no longer says "retake the photo" and states the model is still viewable; `capture_guidance` (transparent / reflective / lighting / angle) accompanies warnings; mesh never modified; printability never certified.
- `app/providers.py` — Replicate provider loads the returned GLB as a scene, counts geometry objects, then flattens losslessly for export.
- `tests/viewer_recovery_test.py` (new) — regression suite (see §4).
- `tests/editing_test.py` — pre-existing harness defect fixed: now isolates itself in a temporary `EYE_DATA_DIR` (previously failed against the developer-local DB's stale guest quota; documented in the 2026-11-25 report).

Frontend (`eye-expo`):
- `src/lib/reconstructionPlan.ts` (new) — pure planner; invariant: a new paid submission is reachable only via explicit `intent: 'new'`, or via same-idempotency-key completion of an explicitly started submission the backend never accepted (server-deduplicated). Navigation/refresh/back/rehydration can only show existing results, resume jobs, or wait.
- `src/lib/geometryErrors.ts` (new) — maps backend `error_code`/status to actionable messages + recovery actions; replaces raw JSON errors; distinguishes auth-required, paid-allowance-exhausted, model-generated-but-preview-unavailable, artifact-retrieval failure, quality concerns, network interruption, quotas.
- `src/lib/geometryApi.ts` — `GeometryRequestError` (status + code); structured error parsing; pending record removed on definitive HTTP rejection so a rejected submission can never authorize an automatic re-send; quality-report types extended.
- `src/lib/useSnapStore.ts` — non-persisted `reconstructionIntent`; `setHeroUri` clears it; `clear()`/`reset()` preserve `hasHydrated`/`sessionChecked`.
- `app/snap/reconstruct.tsx` — rewritten around the planner; effect deps narrowed to `[attempt, storeReady]` with all state read via `getState()`; completed state cleared only when an explicit new submission starts; completed `job_id` kept so refresh/back resume the finished job; new idle stage with explicit "Generate 3D Model" button; friendly error cards with Open Saved Model / Sign In / Try Again / Retake Photo; uncertain-outcome paid-retry confirmation retained.
- `app/snap/viewer.tsx` — no-model state now explains the saved model needs no regeneration and offers Reload Saved Model (owner-verified), My Projects, Sign In, Return to Generation.
- `app/snap/process.tsx`, `app/snap/result.tsx`, `app/snap/more-angles.tsx` — generation buttons set the explicit intent; paid re-runs labeled "(new AI run)".
- `app/index.tsx` — Resume Reconstruction hidden once a completed model exists.
- `tests/reconstructionPlan.test.ts`, `tests/geometryErrors.test.ts` (new); `package.json` — `test:plan`, `test:errors`.

Docs (same commit): the three root-level deliverables listed above, including read-only staging verification commands and an additive, owner-verified recovery procedure for an artifact missing its project association.

## 4. Test commands and results

Backend — `PYTHONPATH=. .venv312/bin/python tests/<name>.py` (all mocked, zero paid calls):

| Suite | Result |
| --- | --- |
| `viewer_recovery_test.py` (new) | PASS — completed reconstruction → preview data; disconnected-component quality report (objects vs components, wording, guidance, mesh untouched); scene flattening; saved-project reopen; refresh recovery via idempotency replay; no duplicate provider invocations; failed jobs stay failed; anonymous 401 / intruder 404 ownership enforcement; expired/forged signatures rejected and re-issued signature or owner auth recovers; GLB/STL content types |
| `paid_test_gate_test.py` | PASS |
| `core_integration_test.py` | PASS (auth, projects, jobs, artifacts, editing, calibration, undo/redo, exports) |
| `replicate_timeout_cancel_test.py` | PASS |
| `reconstruction_fidelity_test.py` | PASS |
| `staging_mock_test.py` | PASS |
| `cors_security_test.py` | PASS |
| `security_stabilization_test.py` | PASS |
| `preprocessing_test.py` | PASS |
| `smoke_test.py` | PASS |
| `backup_restore_test.py` | PASS |
| `editing_test.py` | PASS (previously failing; verified it failed identically on base `2614580` via `git stash` before fixing the harness) |

Frontend — `eye-expo`, `npm run -s <script>`: `test:plan` (new), `test:errors` (new), `test:api`, `test:history`, `test:projects`, `test:stabilization` — all PASS.
Type check: `npm run typecheck` (`tsc --noEmit`) — PASS.
Production build: `npm run build:web` (`expo export --platform web`) — PASS, `dist/` generated.

Skipped/blocked: on-device iPhone/Android browser verification and live staging artifact inspection are not possible from Codespaces (owner-side steps and read-only commands documented); `pytest` not installed by project convention.

## 5. Deployment status

**Not deployed.** Committed and pushed to `feature/real-ai-viewer-recovery` only. Render staging still runs the previous `feature/staging-deployment` build. Exact Render deployment, smoke-test, and rollback instructions are in `DRAGONFLY_STAGING_UPDATE_GUIDE.md`. No merge to `main`, no production change, no Render setting touched, no paid prediction created, paid limit unchanged (1).

## 6. Remaining issues

- Owner-side device verification on staging (viewer rendering of `bottle-6274142.glb`, navigation/refresh safety) remains outstanding — automated results cover the logic, not the device.
- `ProjectPanel` refresh still overwrites in-memory state with server truth (now harmless, but stale-while-revalidate would be nicer UX).
- Disconnected-component analysis remains skipped above 200k faces (`checks_limited`).
- `reconstructionRecovery()` in `betaRecovery.ts` is retained (tested, but superseded in the generation screen by `planReconstruction()`); candidate for consolidation.
- Pre-existing platform limits unchanged: no hard USD cap on Replicate (submission ledger + 600 s cancel remain the bounds); `/health` does not expose the deployed commit SHA; external backup attestation for staging outstanding.
