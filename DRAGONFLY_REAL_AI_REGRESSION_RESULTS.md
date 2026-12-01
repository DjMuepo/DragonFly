# DragonFly — Real AI Viewer Recovery: Regression Results

Date: 2026-12-01
Branch: `feature/real-ai-viewer-recovery`
Environment: Codespaces (Linux), backend Python 3.12 (`.venv312`), frontend Node 22 / TypeScript 6.0.3 / Expo 56.

**All results below are automated tests with local fixtures and mocked provider transports. Zero paid Replicate predictions were initiated. No actual-device (iPhone/Android browser) testing was performed from this workspace — on-device verification remains an owner-side step on staging.**

## 1. Backend suites

Run from `eye-platform-alpha-geometry-backend/geometry-backend` with `PYTHONPATH=. .venv312/bin/python tests/<name>.py`:

| Suite | Result | Covers |
| --- | --- | --- |
| `viewer_recovery_test.py` (new) | PASS | Completed reconstruction → interactive preview data (signed project URL, revision `available: true`, GLB 200 `model/gltf-binary`, STL 200 `model/stl`); multiple disconnected components (geometry objects vs connected components, warning wording, capture guidance, mesh preserved unmodified); GLB scene with 2 geometry objects flattened without loss through the mocked Replicate provider; saved-project reopening; page-refresh recovery via idempotency replay and `/v1/geometry/idempotency`; **no duplicate provider invocations** across replay/status/recovery polling; failed jobs stay failed under polling; authentication and ownership enforcement (anonymous 401, intruder 404 on artifact and project); expired/forged signed URL rejected, re-issued signature and owner auth recover access |
| `paid_test_gate_test.py` | PASS | Controlled paid-test gate: fail-closed startup validation, guest/unauthorized 403, allowance 429, atomic reservation, restart persistence, no retry/restore, exactly one prediction POST |
| `core_integration_test.py` | PASS | Auth, projects, durable jobs, artifacts, **editing, calibration, undo/redo cursor, GLB and STL export**, restart recovery |
| `replicate_timeout_cancel_test.py` | PASS | Remote cancellation on polling timeout (cost bound) |
| `reconstruction_fidelity_test.py` | PASS | EXIF orientation, byte-exact submission, debug records, quality heuristics (`connected_surface_count` legacy key still asserted) |
| `staging_mock_test.py` | PASS | Mock-provider environment fencing + staging blueprint validation |
| `cors_security_test.py` | PASS | Origin guard + CORS headers (Authorization allowed for artifact fetches) |
| `security_stabilization_test.py` | PASS | Security/stabilization invariants |
| `preprocessing_test.py` | PASS | Memory-bounded image preprocessing |
| `smoke_test.py` | PASS | Procedural generation smoke |
| `backup_restore_test.py` | PASS | Backup/restore |
| `editing_test.py` | PASS (fixed) | Deterministic editor + editing API. Previously failed against the developer-local database (stale guest quota — pre-existing, documented 2026-11-25); the suite now isolates itself in a temporary `EYE_DATA_DIR`. |

## 2. Frontend suites

Run from `eye-expo` with `npm run -s <script>`:

| Script | Result | Covers |
| --- | --- | --- |
| `test:plan` (new) | PASS | Reconstruction planner: back-navigation/refresh after success → show existing model with zero network; mid-generation refresh → resume job; interrupted explicitly-started upload → same-key completion only; stale key without pending record → never auto-submits; plain navigation → waits for user; explicit intent is the only new-submission path; intent without photo cannot submit |
| `test:errors` (new) | PASS | Raw JSON error payloads parsed; paid-allowance exhaustion, auth-required, artifact-missing ("model generated but preview unavailable"), uncertain-outcome, provider-failure (capture guidance), network-interruption, and quota messages each mapped to distinct actionable text and recovery actions |
| `test:api` | PASS | API failure recovery (401/503/network) |
| `test:history` | PASS | Undo/redo/reset revision history |
| `test:projects` | PASS | Server project → revision mapping incl. unavailable revisions |
| `test:stabilization` | PASS | Interrupted-request retry + recovery decision table + private artifact fetch |

## 3. Type check and production build

| Check | Command | Result |
| --- | --- | --- |
| TypeScript | `npm run typecheck` (`tsc --noEmit`) | PASS (no errors) |
| Production web export | `npm run build:web` (`expo export --platform web`) | PASS — `dist/` generated (entry bundle ~1.5 MB) |

## 4. Requirement-to-test mapping

| Required scenario | Where verified |
| --- | --- |
| Completed reconstruction → interactive preview | `viewer_recovery_test.py` (backend data path); `test:plan` case 1 (frontend state path) |
| Models containing multiple disconnected components | `viewer_recovery_test.py` quality-report block; `reconstruction_fidelity_test.py` |
| Saved project reopening | `viewer_recovery_test.py` project fetch block; `test:projects` |
| Page refresh / browser back navigation | `test:plan` cases 1–2 (no resubmission); `viewer_recovery_test.py` idempotency replay |
| Expired signed URL recovery | `viewer_recovery_test.py` signed-URL block |
| Authentication and ownership enforcement | `viewer_recovery_test.py`; `core_integration_test.py`; `cors_security_test.py` |
| No duplicate paid predictions | `viewer_recovery_test.py` provider-call counting; `paid_test_gate_test.py`; `test:plan` |
| GLB and STL export | `viewer_recovery_test.py` content-type/body assertions; `core_integration_test.py` |
| Mobile browser viewport/viewer compatibility | **Not automatable here** — code review only (auth-header blob fetch + `model-viewer` with `touch-action: pan-y` unchanged; CORS allows `Authorization`). Requires owner-side device testing on staging. |
| Existing editing, calibration, undo and redo | `editing_test.py`; `core_integration_test.py`; `test:history` |

## 5. Explicitly skipped / blocked

- **On-device (iPhone Safari / Android Chrome) verification** — not possible from Codespaces; see the staging update guide for the owner-side smoke script.
- **Live staging artifact verification** — the Render disk is unreachable from this workspace; read-only verification commands are provided in `DRAGONFLY_REAL_AI_VIEWER_RECOVERY_REPORT.md` §5.
- **pytest** — not installed by project convention; suites are module-level assertion scripts, as in all prior reports.
- **Paid Replicate calls** — deliberately never made; all provider interaction is mocked.
