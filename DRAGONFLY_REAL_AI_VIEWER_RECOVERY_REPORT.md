# DragonFly — Real AI Reconstruction & 3D Viewer Recovery Report

Date: 2026-12-01
Branch: `feature/real-ai-viewer-recovery` (created from the deployed staging source, `feature/staging-deployment`)
Scope: root-cause analysis and fix for the staging incident in which a successfully generated, paid AI model ("bottle-6274142.glb", 783 KB, replicate-remote-gpu, watertight, 20 000 vertices / 40 000 faces) could not be viewed in the 3D preview, and returning to the generation screen produced HTTP 429 `paid_test_allowance_exhausted`.

No paid prediction was created during this work. The controlled paid prediction limit (1) is unchanged. No deploy, no merge, no production or staging modification was performed.

---

## 1. Root cause

The backend was verified healthy. A full local reproduction of the staging flow (mocked provider, authorized user, generate → poll → project fetch → artifact download) showed that after a completed reconstruction:

- the job result carries a signed project model URL (`/v1/projects/{id}/models/{file}`),
- the project revision is reported `available: true` with a working URL,
- the owner-authenticated artifact download returns HTTP 200 `model/gltf-binary`,
- idempotency replay and job-status polling never re-invoke the provider.

The failure chain was entirely in the frontend generation screen (`eye-expo/app/snap/reconstruct.tsx`):

1. **Auto-submission by design.** The generation `useEffect` treated "no saved job id / idempotency key" as permission to submit a **new** reconstruction, with no explicit user action required.
2. **Safe identifiers discarded on success.** Immediately after a successful generation, the code deleted `geometryJobId`, `geometryIdempotencyKey`, and the persisted pending-reconstruction record — exactly the identifiers that would have made any later effect re-run a safe, idempotent *resume* instead of a new submission.
3. **Completed state cleared on every run.** Each effect run began by clearing the stored (and localStorage-persisted) completed-model state (`setGeneratedModel(undefined)` etc.), erasing a valid model from the store.
4. **Re-entrant effect triggered by another screen.** The effect's dependency array included shared state (`targetLabel`, `hasHydrated`, `authToken`). Tapping **View 3D** mounted the viewer, whose `ProjectPanel` (default `refresh=true`) fetched the project and called `loadProject`, which rewrites `targetLabel` to the server-side label. This is visible in the staging symptoms: the generation screen showed "Saved: **Object**" (client label) while the viewer showed "**Bottle** model unavailable" (server label). The label change re-ran the still-mounted reconstruct effect, which:
   - cleared the generated-model state → the viewer reactively showed **"No generated model is available." / "Bottle model unavailable."**, and
   - found no job id/key (deleted in step 2) → **auto-submitted a brand-new paid reconstruction** → the paid-test gate correctly rejected it with HTTP 429 `paid_test_allowance_exhausted`, which the user saw on returning to the generation screen.

Independently of the exact trigger, *any* re-run of that effect after success (back navigation, page refresh, remount) auto-started a new paid prediction. The 429 proves a resubmission occurred; the paid-test gate was the only thing that prevented a second charge.

**Quality warnings did not block the preview.** The "multiple large disconnected surfaces" warning is display-only; it never prevented a readable model from reaching the preview screen. (Warning wording and semantics were still improved — see §4.)

**The generated model and its data are intact.** The job row, project, revision, GLB/STL artifacts, and ledger entry are unaffected on the staging disk; the model is recoverable without any new prediction (§5).

## 2. Fix summary

### Frontend (eye-expo)

| File | Change |
| --- | --- |
| `src/lib/reconstructionPlan.ts` (new) | Pure planner deciding what the generation screen does on every (re)run. Cost-safety invariant: a **new** paid submission is reachable only through an explicit user action (`intent === 'new'`), or by re-sending the *same* idempotency key for an explicitly started submission that the backend never accepted (deduplicated server-side). Navigation, refresh, back-navigation, and rehydration can only show the existing model, resume an existing job, or wait for the user. |
| `src/lib/geometryErrors.ts` (new) | Maps backend error payloads (`error_code`, status) to clear, actionable messages with a recovery action (`open-saved-model`, `sign-in`, `retry`, `retake-photo`). Replaces raw JSON error dumps. Distinguishes: authentication required, paid allowance exhausted, model generated but preview unavailable (`artifact_missing`), provider outcome uncertain, reconstruction quality/provider failure, network interruption, quotas. |
| `app/snap/reconstruct.tsx` | Rewritten around the planner. Effect depends only on `[attempt, storeReady]` and reads all state via `getState()` at run time, so other screens can no longer re-trigger it. Completed model state is **never** cleared except at the moment an explicit new submission starts. On success the completed `job_id` is **kept** so refresh/back-navigation resume the finished job (idempotent GET). New `idle` stage with an explicit **Generate 3D Model** button; errors render the friendly description plus recovery actions (Open Saved Model / Sign In / Try Again / Retake Photo). The paid-retry confirmation for uncertain outcomes is retained. |
| `src/lib/geometryApi.ts` | `GeometryRequestError` with HTTP status + backend `error_code`; structured error parsing everywhere; the pending-reconstruction record is removed when the backend **definitively rejects** a submission (HTTP error), so a rejected request can never authorize a later automatic same-key re-send; `reconstruction_quality` type extended (`geometry_object_count`, `connected_component_count`, `capture_guidance`). |
| `src/lib/useSnapStore.ts` | New non-persisted `reconstructionIntent` flag set only by explicit buttons; `setHeroUri` (new photo) clears it with the other generation state; `clear()`/`reset()` now preserve `hasHydrated`/`sessionChecked` (previously reset, which would have deadlocked any hydration-gated screen). |
| `app/snap/process.tsx`, `app/snap/result.tsx`, `app/snap/more-angles.tsx` | The buttons that are supposed to start a (re)generation now set `reconstructionIntent='new'` explicitly; paid re-runs are labeled "(new AI run)". |
| `app/snap/viewer.tsx` | When no model is loaded: explains that the saved model needs no new generation, and offers **Reload Saved Model** (owner-verified project fetch), **My Projects**, **Sign In**, and **Return to Generation** (now safe). The old "Retry Generation" button that re-entered the auto-submitting screen is gone. |
| `app/index.tsx` | "Resume Reconstruction" is hidden once a completed model exists (the kept job id would otherwise show it forever). |

### Backend (eye-platform-alpha-geometry-backend/geometry-backend)

| File | Change |
| --- | --- |
| `app/reconstruction_debug.py` | `assess_reconstruction(mesh, geometry_object_count=None)` now distinguishes **geometry objects** (GLB scene nodes) from **connected mesh components** (`connected_component_count`, with the legacy `connected_surface_count` key preserved). The disconnected-surfaces warning no longer says "retake the photo"; it states the component count, says the model is still viewable, and explains the common causes. A `capture_guidance` list (transparent objects, reflective surfaces, poor lighting, capture angle) accompanies any warning. The mesh is never modified; no geometry is removed; printability is never asserted (`fidelity_verified` stays `false`). |
| `app/providers.py` | The Replicate provider loads the returned GLB as a scene first, counts geometry objects, then flattens for export — the original geometry is fully preserved. |
| `tests/viewer_recovery_test.py` (new) | Regression suite, see §6. |
| `tests/editing_test.py` | Pre-existing harness defect fixed: the suite now runs against an isolated temporary `EYE_DATA_DIR` (it previously failed against the developer-local database due to accumulated guest quota — documented as a remaining issue in the 2026-11-25 report). |

### What did NOT change

- The paid-test gate, the global limit of 1, the reservation ledger, the idempotency machinery, quotas, CORS, ownership checks, and signed-URL verification are all untouched.
- No procedural or mock geometry is ever substituted for an AI result (`EYE_ALLOW_PROCEDURAL_FALLBACK` remains honored as-is).
- Private artifacts remain owner-only: project model routes still require the owner's bearer token; the direct model route still requires a valid signature or owner auth whenever an artifact record exists.

## 3. Prevention of unintended paid predictions (requirement check)

| Scenario | Behavior after fix |
| --- | --- |
| Returning from 3D Preview | Planner → `show-existing`; zero network calls. |
| Reopening a saved project | `loadProject` only; reconstruct effect no longer reacts to shared-state changes. |
| Refreshing the page | Persisted model → `show-existing`; mid-generation → `resume-job` (GET). |
| Navigating between screens | No effect re-entry (deps narrowed to `[attempt, storeReady]`). |
| Refreshing an expired artifact URL | Project URLs are auth-based (non-expiring); the direct route accepts a re-issued signature or owner auth (regression-tested). |
| Recovering an existing completed job | `resume-job`/idempotency lookup return the stored result; backend never re-invokes the provider (regression-tested). |
| Backend rejects a submission (429/4xx) | Pending record is deleted; no automatic same-key re-send remains possible. |

Completed job and project identifiers are now preserved after success. Every path that can create a new paid prediction is behind an explicitly labeled button press, and the uncertain-outcome confirmation dialog is retained.

## 4. Reconstruction quality reporting

- The staging artifact has **1 geometry object** but multiple **connected components**; the previous warning conflated the two. The report now carries both `geometry_object_count` and `connected_component_count`.
- The original generated model is always preserved byte-for-byte through assessment (asserted in tests); nothing is deleted or "repaired" silently.
- Warnings never certify printability: `fidelity_verified` remains `false`, `watertight`/validation values are reported as measured.
- `capture_guidance` gives users understandable guidance for transparent objects, reflective surfaces, poor lighting, and unsuitable capture angles; the frontend shows it with the warnings.

## 5. Recovering the existing staging model (no new prediction)

The paid model is already associated with the authorized user's project on the staging disk. To view it:

1. Sign in with the authorized account in the staging frontend.
2. Open **My Projects** (account screen) → the "Bottle" project → **Open**. The viewer loads the GLB through the owner-authenticated project route.
3. Alternatively, from the (fixed) generation screen or viewer, use **Open Saved Model / Reload Saved Model**.

Read-only verification from the Render staging shell (no writes, no spend):

```bash
# Artifact file
ls -l /var/data/dragonfly/models/bottle-6274142.glb

# Database associations (read-only)
sqlite3 "file:/var/data/dragonfly/db/dragonfly.db?mode=ro" \
  "SELECT a.id, a.kind, a.filename, a.size_bytes, a.project_id, a.owner_id FROM artifacts a WHERE a.filename LIKE 'bottle-%';"
sqlite3 "file:/var/data/dragonfly/db/dragonfly.db?mode=ro" \
  "SELECT r.id, r.project_id, r.seq, r.kind, r.job_id, r.model_artifact_id, r.superseded_at FROM revisions r JOIN artifacts a ON a.id = r.model_artifact_id WHERE a.filename LIKE 'bottle-%';"
sqlite3 "file:/var/data/dragonfly/db/dragonfly.db?mode=ro" \
  "SELECT id, status, prediction_id, model_reference FROM paid_predictions;"

# Size consistency check (availability requires size_bytes to match the file)
stat -c '%s' /var/data/dragonfly/models/bottle-6274142.glb
```

(The exact database filename under `/var/data/dragonfly` is `EYE_DATA_DIR`-relative; `find /var/data/dragonfly -name '*.db'` locates it. All commands above are read-only.)

### Owner-verified recovery procedure if an artifact lacks a project association

Only needed if the read-only queries show an artifact row with `project_id IS NULL` (not expected here). Do **not** delete, overwrite, or reassign anything; follow this additive procedure:

1. Verify ownership: confirm the artifact's `owner_id` matches the authorized user (`SELECT id, email FROM users WHERE id = '<owner_id>';`).
2. Verify the file: `stat` the file and compare `size_bytes`; compare `sha256sum` with the recorded `sha256`.
3. Locate the producing job: `SELECT id, kind, status, project_id FROM jobs WHERE result_json LIKE '%<filename>%';`
4. If the job has a `project_id`, re-link the artifact to it (single additive UPDATE of `artifacts.project_id` from NULL, inside a transaction, after a database backup copy). If no project exists, create a new project row for the same owner and link the artifact and a new revision to it — never attach data to another user's project.
5. Re-run the read-only queries and `POST /v1/projects/{id}/verify` (owner token) to confirm `ok: true`.

## 6. Changed files

Backend:
- `eye-platform-alpha-geometry-backend/geometry-backend/app/reconstruction_debug.py`
- `eye-platform-alpha-geometry-backend/geometry-backend/app/providers.py`
- `eye-platform-alpha-geometry-backend/geometry-backend/tests/viewer_recovery_test.py` (new)
- `eye-platform-alpha-geometry-backend/geometry-backend/tests/editing_test.py` (harness isolation fix)

Frontend:
- `eye-expo/src/lib/reconstructionPlan.ts` (new)
- `eye-expo/src/lib/geometryErrors.ts` (new)
- `eye-expo/src/lib/geometryApi.ts`
- `eye-expo/src/lib/useSnapStore.ts`
- `eye-expo/app/snap/reconstruct.tsx`
- `eye-expo/app/snap/viewer.tsx`
- `eye-expo/app/snap/process.tsx`
- `eye-expo/app/snap/result.tsx`
- `eye-expo/app/snap/more-angles.tsx`
- `eye-expo/app/index.tsx`
- `eye-expo/tests/reconstructionPlan.test.ts` (new)
- `eye-expo/tests/geometryErrors.test.ts` (new)
- `eye-expo/package.json` (test scripts)

Documentation: this report, `DRAGONFLY_REAL_AI_REGRESSION_RESULTS.md`, `DRAGONFLY_STAGING_UPDATE_GUIDE.md`, and `docs/codex-reports/2026-12-01-real-ai-viewer-recovery.md`.

## 7. Test results

See `DRAGONFLY_REAL_AI_REGRESSION_RESULTS.md` for the full matrix. Summary: all 12 backend suites pass (including the previously failing `editing_test`), all 6 frontend suites pass, `tsc --noEmit` is clean, and the production web export builds successfully. All results are from automated tests with mocked providers — no staging-device testing was performed from this workspace, and zero paid predictions were made.

## 8. Remaining limitations

- The on-device staging verification (iPhone browser) of the recovered model remains an owner-side step; this workspace cannot reach the Render disk or the staging frontend session.
- The viewer's `ProjectPanel` refresh still overwrites in-memory revision state with server truth by design; with the reconstruct effect decoupled this is now harmless, but a stale-while-revalidate merge would be a nicer UX.
- `reconstructionRecovery()` in `betaRecovery.ts` is retained for its test coverage and potential callers, but the generation screen now uses the stricter `planReconstruction()`.
- The disconnected-component heuristic is still skipped for meshes above 200 000 faces (`checks_limited: true`).
- A hard USD spend cap on Replicate remains impossible; the submission ledger (limit 1) plus the 600 s timeout-with-cancel remain the cost bounds (unchanged).
