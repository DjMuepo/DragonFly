# DragonFly — Staging Update Guide (Real AI Viewer Recovery)

Date: 2026-12-01
Branch to deploy: `feature/real-ai-viewer-recovery`
Services: `dragonfly-staging-geometry-backend` (Docker web service) and `dragonfly-staging-frontend` (static site), both `autoDeploy: false` per `deployment/render.staging.yaml`.

**This guide is instructions only. Nothing was deployed from the workspace. Do not merge to `main`. Do not change the paid prediction limit. Deploying this branch does not initiate any paid prediction.**

## 0. What this update changes on staging

- Frontend: the generation screen can no longer start a paid reconstruction on navigation/refresh/back; completed models stay viewable; errors are human-readable with recovery actions; the viewer can reload the saved model.
- Backend: reconstruction quality reports distinguish geometry objects from connected components and include capture guidance. No API routes, auth, storage, or paid-gate behavior changed.
- The existing database, artifacts, projects, and the consumed paid-prediction ledger row are fully compatible and untouched by this update.

## 1. Pre-deploy checks (read-only, no spend)

1. Confirm the paid test is already deactivated (it should be, per the 2026-11-25 runbook):
   - `EYE_PAID_TEST_MODE=0` (or unset), `EYE_RECONSTRUCTION_PROVIDER=mock-test`, `EYE_ENABLE_MOCK_PROVIDER=1`.
   - `curl -s https://dragonfly-staging-geometry-backend.onrender.com/health | jq '.inference'` must show `"provider":"mock-test"`, `"mock_enabled":true`, `"paid_test":{"enabled":false,...}`.
   - If the paid gate is still active, deactivate it first; this update does not require it and must not be tested against the paid provider.
2. Optionally verify the existing real-AI artifact from the backend service **Shell** tab (read-only):
   ```bash
   ls -l /var/data/dragonfly/models/bottle-6274142.glb
   find /var/data/dragonfly -name '*.db'
   sqlite3 "file:<db-path>?mode=ro" "SELECT filename, size_bytes, project_id IS NOT NULL AS linked FROM artifacts WHERE filename LIKE 'bottle-%';"
   ```

## 2. Deploy the backend (`dragonfly-staging-geometry-backend`)

1. Render dashboard → `dragonfly-staging-geometry-backend` → **Settings**: confirm the service tracks branch `feature/real-ai-viewer-recovery` (or change the branch setting; `autoDeploy` stays off).
2. **Manual Deploy → Deploy latest commit** (select commit from this branch).
3. Wait for health: `curl -s .../health | jq '.ok, .storage.ready, .inference.provider'` → `true, true, "mock-test"`.
4. Environment variables: **no changes required**. Keep `PUBLIC_BASE_URL=https://dragonfly-staging-geometry-backend.onrender.com`, `EYE_ALLOWED_ORIGINS=https://dragonfly-staging-frontend.onrender.com`, `EYE_DATA_DIR=/var/data/dragonfly`, signing secret, and the four quota vars exactly as they are.

## 3. Deploy the frontend (`dragonfly-staging-frontend`)

1. Render dashboard → `dragonfly-staging-frontend` → confirm branch `feature/real-ai-viewer-recovery`; `EXPO_PUBLIC_GEOMETRY_API_BASE=https://dragonfly-staging-geometry-backend.onrender.com` unchanged.
2. **Manual Deploy → Deploy latest commit** (build: `npm ci && npm run build:web`, publish `./dist`).
3. Hard-refresh the browser (the app is a cached SPA): on iPhone Safari use private tab or Settings → Safari → Clear History for the site.

## 4. Post-deploy smoke test (no paid predictions; provider is mock-test)

With the authorized account signed in:

1. **Recover the real AI model (the actual incident):** My Projects → open the "Bottle" project → the viewer must load and render `bottle-6274142.glb` with camera controls, and GLB/STL download buttons must work. *This uses only the saved artifact — no reconstruction runs.*
2. **Navigation safety:** From the viewer tap Back/Return to Generation. The generation screen must show either the ready card ("3D Model Ready for Review") or the idle card ("Ready to Generate") — it must **not** start generating on its own, and `/health` reconstruction counters/jobs must show no new job (also visible in service logs: no `reconstruction_event` lines).
3. **Refresh safety:** Refresh the browser on the generation screen and on the viewer — same expectation: no auto-started job.
4. **Mock generation end-to-end:** Start Scan → photo → Generate 3D (explicit button) → mock model completes → View 3D renders → Back → refresh → the model is still shown. (Daily quota is 1/user on staging; if exhausted, wait 24 h or use a second non-authorized test account — mock-test has no paid gate.)
5. **Error clarity:** With a signed-out/guest session, attempt a generation; the error card must show a readable message (not raw JSON).
6. On-device: repeat steps 1–3 on an iPhone browser. This is the step automated tests cannot cover.

## 5. Rollback

`DRAGONFLY_STAGING_ROLLBACK.md` applies unchanged: redeploy the previous commit of `feature/staging-deployment` on both services from the Render dashboard (Manual Deploy → pick previous deploy). No database migration was added by this update, so rollback is safe in both directions.

## 6. Explicit prohibitions

- Do **not** merge this branch to `main` or deploy to `eye-geometry-backend` / `dragonfly-frontend` (production blueprint) — staging only, pending owner review.
- Do **not** re-enable `EYE_PAID_TEST_MODE`, change `EYE_PAID_TEST_GLOBAL_LIMIT` (stays 1), or switch `EYE_RECONSTRUCTION_PROVIDER` to `replicate` as part of this update.
- Do **not** edit or delete rows in `paid_predictions`, `artifacts`, `revisions`, or `projects`; the recovery procedure in `DRAGONFLY_REAL_AI_VIEWER_RECOVERY_REPORT.md` §5 is additive and owner-verified only.
