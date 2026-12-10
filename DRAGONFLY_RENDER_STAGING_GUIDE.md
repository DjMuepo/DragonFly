# DragonFly Render Staging Guide

This is an owner-run staging procedure. The sprint did not create services, attach a disk, change production credentials, merge, or deploy. The root `render.yaml` contains the production service names and must **not** be applied as a staging blueprint unchanged.

## 1. Create isolated staging services (owner action)

In Render, create a separate staging backend and static frontend from `feature/beta-stabilization` or a reviewed staging branch. Use unique service names, no production DNS, no production data directory, no shared disk, and disable automatic deploys until the initial review is complete. Preserve the existing production services for rollback.

Backend settings should match the repository's Docker service:

- Root: `eye-platform-alpha-geometry-backend/geometry-backend`
- Dockerfile: `./Dockerfile`
- Health check: `/health`
- Start command remains the Dockerfile command.

Frontend settings (staging) — **deploy as a FREE-plan Node web service, not a static site** (see the December 2026 incidents below; `deployment/render.staging.yaml` carries this definition):

- Type: **Web Service**, Runtime: **Node**, Instance type: **Free**
- Root: `eye-expo`
- Build: `npm ci && npm run build:web`
- Start: `npm run serve:web` (runs `scripts/serve-web.mjs`: explicit SPA routing, MIME types and caching in version-controlled code — no Redirects/Rewrites dashboard configuration is used or needed)
- Health check path: `/healthz`
- `EXPO_PUBLIC_GEOMETRY_API_BASE`: staging backend public URL. This is baked into the bundle at build time; it must be set **before** the build runs, and a redeploy with "Clear build cache" is required after changing it.
- `NODE_VERSION`: `24`
- Keep the service name `dragonfly-staging-frontend` so the `*.onrender.com` URL and the backend's `EYE_ALLOWED_ORIGINS` CORS origin stay identical. To migrate the existing static site: delete (or rename) the old `dragonfly-staging-frontend` static site first, then create the web service with the same name and deploy from the branch under review.
- The free instance spins down after ~15 minutes idle; the first request afterwards takes up to ~1 minute. Acceptable for staging; no paid infrastructure is provisioned.

After every deploy, verify the live service from the repo: `cd eye-expo && npm run verify:staging`.

### Required SPA routing configuration for *static-site* hosting (production `dragonfly-frontend`)

The web export is an Expo Router **single-page app**. `npm run build:web` runs `expo export` and then `scripts/spa-fallback.mjs`, so `dist/` contains `index.html`, hashed bundles under `/_expo/`, plus generated per-route fallback copies (`account.html`, `account/index.html`, `snap/viewer.html`, …) and a `404.html`. The fallback files make every concrete route a real resource that Render serves before applying any rule, so refresh/deep links on concrete routes survive even a missing catch-all rule. Dynamic routes (`/challenge/:id`, `/design/:slug`) still require the rewrite rule below.

Add exactly one rewrite rule in the service's **Redirects/Rewrites** tab (dashboard-created service) or keep the `routes` entry in `render.yaml` (blueprint-created service):

| Source | Destination | Action |
| ------ | ----------- | ------ |
| `/*`   | `/index.html` | Rewrite |

This is safe for assets: Render serves files that exist at the requested path directly and only applies the rewrite when no file exists, so `/_expo/*` bundles and `/assets/*` are never rewritten.

> **Important — blueprint `routes` do not apply to dashboard-created services.** `deployment/render.staging.yaml` declares the correct rewrite, but a static site created manually in the dashboard ignores blueprint files entirely. The rule must exist in that service's **Redirects/Rewrites** tab.

#### Troubleshooting: blank screen + `account.txt`/`viewer.txt` download on refresh (December 2026 incident)

**Symptom.** Browser refresh or direct navigation on `/account` or `/snap/viewer` shows a blank white page; iPhone Safari offers an `account.txt`/`viewer.txt` download. `curl -sI https://dragonfly-staging-frontend.onrender.com/account` returns `HTTP 200`, `content-length: 0`, **no `Content-Type` header**, and `last-modified` equal to the request time. Every extensionless path (including `/nonexistent`) behaves the same, while `/`, `/index.html`, and `/_expo/*.js` are served correctly.

**Root cause.** A misconfigured Redirect/Rewrite rule on the dashboard-created `dragonfly-staging-frontend` service. The deployed build itself was current (the live `entry-*.js` hash matched a fresh local export) and the production `dragonfly-frontend` service with the identical build and the correct blueprint rewrite serves `text/html` on every route. A broken rule also defeats Render's clean-URL resolution (`/index` returned the empty response even though `index.html` existed), so it must be corrected — repository changes alone cannot fully compensate.

**Fix (Render dashboard, staging service only).**
1. Open the `dragonfly-staging-frontend` static site → **Redirects/Rewrites**.
2. Delete **all** existing rules.
3. Add exactly one rule — Source: `/*`, Destination: `/index.html`, Action: `Rewrite` — and save.
4. **Manual Deploy → Clear build cache & deploy** from the branch under review.
5. Verify the live service from the repo: `cd eye-expo && npm run verify:staging` (asserts real status codes, `Content-Type`, `Content-Disposition`, HTML delivery, and bundle MIME type for all app routes). Local simulations (`npm run test:http`, `npm run test:web`) are necessary but **not** sufficient — only `verify:staging` proves the live service.

Recommended response header (dashboard **Headers** tab or `headers` in `render.yaml`): path `/_expo/*`, name `Cache-Control`, value `public, max-age=31536000, immutable`. The exported bundles are content-hashed so they can be cached forever; leave `index.html` on Render's default `max-age=0` revalidation so new deploys are picked up immediately.

#### Follow-up incident (2026-12-10): fix never reached the live service — staging moved off static hosting

Live re-verification on 2026-12-10 showed the identical symptom persisting. New evidence: the live `last-modified` of `/index.html` and the entry bundle was `2026-12-09 21:28:32 UTC` — **76 minutes before** commit `5f07a5f` introduced the spa-fallback generator — and `/account.html`, `/snap/viewer.html` and `/404.html` all returned `404`, proving the deployed artifact never contained the fallback files. With `autoDeploy: false` and a dashboard-created service, pushing commits deploys nothing, and the dashboard rule was also still broken. Two consecutive fixes failed to reach the live service because the static-site approach depends on out-of-repo dashboard state (the Redirects/Rewrites rule **and** a manual redeploy).

Staging therefore no longer uses static hosting. `eye-expo/scripts/serve-web.mjs` (start command `npm run serve:web`) serves the `build:web` artifact with explicit SPA routing, correct MIME types, immutable `/_expo/*` caching and a `/healthz` endpoint, deployed as the free-plan Node web service defined in `deployment/render.staging.yaml`. `npm run test:serve` is the server's HTTP regression suite; `npm run verify:staging` now also detects the stale-artifact failure mode (it probes `/account.html` and `/404.html` and prints the deployed `last-modified`).

**Migration, exact service configuration and rollback steps: see [DRAGONFLY_RENDER_NODE_DEPLOYMENT_GUIDE.md](DRAGONFLY_RENDER_NODE_DEPLOYMENT_GUIDE.md).** Live re-verification on 2026-12-10 21:45 UTC confirmed the artifact is now fresh (fallback files deployed) but the broken dashboard rule still answers every extensionless route with an empty `200` and no `Content-Type`; the web-service migration is the remaining fix.

### Keep the deployed build current

With automatic deploys disabled, the static site keeps serving the **last manually deployed build** even after the rewrite rule is added or new commits are pushed. A stale build predating the session/projects work will not restore authentication or saved projects after a refresh, and a stale cached `index.html` that references purged bundles renders as a blank page. After changing frontend code, env vars, or routing rules, trigger **Manual Deploy → Clear build cache & deploy** from the branch under review and verify the `last-modified` header of `/` changes.

Root `render.yaml` currently contains the production origin and service names. Make a reviewed staging-only configuration with staging names/URLs; do not commit staging secrets.

## 2. Configure required backend environment

Required for a durable staging instance:

- `EYE_DATA_DIR`: mount path on the attached persistent disk (for example `/var/data/dragonfly`). Attach and verify the disk in the Render dashboard first.
- `EYE_STORAGE_DURABLE=1`: attests that the configured data directory is actually on persistent storage.
- `EYE_REQUIRE_DURABLE_STORAGE=1`: fail startup if durable storage or stable signing secret is missing.
- `EYE_SIGNING_SECRET`: generate a long random secret in Render's secret manager. Keep it stable across restarts; never place it in source, URLs or logs.
- `EYE_ALLOWED_ORIGINS`: exact comma-separated origin list; for staging use only the staging frontend origin (and explicitly approved local dev origins when needed).
- `PUBLIC_BASE_URL`: exact staging backend URL used in generated result references.
- `EYE_RECONSTRUCTION_PROVIDER=replicate`, `EYE_REPLICATE_MODEL_VERSION`, and `REPLICATE_API_TOKEN`: the code supports these, but setting a real token enables paid inference. Do not configure/use real inference until explicitly approved. Automated tests use a mock provider.

Controlled real-AI test gate (required to select the `replicate` provider on staging; the backend fails startup otherwise):

- `EYE_PAID_TEST_MODE=1`: activates the staging-only controlled-inference gate. Refused outside local tests or the explicitly named `dragonfly-staging-geometry-backend` service.
- `EYE_PAID_TEST_AUTHORIZED_USER_EMAIL`: email of the single existing account allowed to submit paid reconstructions. Guests and all other accounts receive HTTP 403.
- `EYE_PAID_TEST_GLOBAL_LIMIT=1`: global paid prediction allowance (0–10). Each paid submission atomically consumes one unit in the persistent database *before* the remote prediction is created; consumed units survive restarts and are never restored automatically, even after ambiguous network failures.
- Deactivate by setting `EYE_PAID_TEST_MODE=0` (or removing it) together with `EYE_RECONSTRUCTION_PROVIDER=mock-test` and `EYE_ENABLE_MOCK_PROVIDER=1`.
- `GET /health` reports the gate under `inference.paid_test` (enabled, global_limit, consumed, remaining).

Safe defaults/optional controls (defaults shown):

- `EYE_MAX_ACTIVE_RECONSTRUCTION_JOBS_PER_USER=1`
- `EYE_MAX_ACTIVE_GUEST_JOBS=1`
- `EYE_DAILY_RECONSTRUCTION_QUOTA_PER_USER=1`
- `EYE_DAILY_RECONSTRUCTION_QUOTA_PER_GUEST=1`
- `EYE_UPLOAD_MAX_BYTES=15728640` (15 MiB)
- `EYE_REPLICATE_TIMEOUT_SECONDS=600`
- `EYE_REPLICATE_REQUEST_TIMEOUT_SECONDS=60`
- `EYE_SESSION_TTL_SECONDS=2592000` (30 days)
- `EYE_SIGNED_URL_TTL_SECONDS=900` (legacy compatibility only; new private project links use owner-authenticated routes)
- `EYE_TRUST_PROXY_HEADERS=1` only after verifying the Render proxy overwrites `X-Forwarded-For`. Default is off.

Do not set `EYE_BACKUP_EXTERNAL=1` or `EYE_BACKUP_RESTORE_TESTED=1` until a real separate backup destination and restore drill are complete. If backup is mandatory for a service, set `EYE_REQUIRE_BACKUP=1` after those checks.

## 3. Database initialization and health

At startup the service creates directories, checks writability, checks SQLite integrity and applies numbered migrations. Check `/health`:

- `storage.ready` must be true.
- `storage.durable` must be true for staging data expected to survive a restart.
- `storage.database_integrity` must equal `ok`.
- `storage.external_backup_configured` and `storage.restore_tested_attested` are informational attestations, not proof of actual external durability.

An existing legacy geometry DB/models/uploads are copied into an empty configured data directory. Conflicts cause startup to stop and preserve both copies. Snapshot the source before first mount migration.

## 4. Backup and restore

From the backend project root (with its Python environment and `PYTHONPATH=.`):

```sh
python -m app.persistence.migrate
python scripts/backup_storage.py --output /external/dragonfly/dragonfly-YYYYMMDD-HHMMSS.tar.gz
python scripts/restore_storage.py /external/dragonfly/backup.tar.gz --target /var/tmp/dragonfly-restore-test
```

Compare `/health`, project/artifact rows and representative GLB/STL/source-photo hashes in the restored test instance before setting restore-tested attestation. The restore script refuses a non-empty target unless `--replace` is given; with `--replace`, it renames the old target to a `.pre-restore-<timestamp>` rollback copy. Keep backups outside `EYE_DATA_DIR` and on a distinct failure domain. The local automated round-trip does not prove external backup durability.

## 5. Smoke/acceptance and rollback

Before any public traffic: verify CORS preflight only from the staging web origin; signup/login/logout/session expiry; project ownership across two users; generation with mocked inference; save/reopen/edit/calibrate/undo/export; interrupted-job no-rerun; missing-artifact behavior; backup/restore from the real destination; and mobile-browser/device behavior. Do not use production credentials/data for these tests.

Rollback staging by disabling the staging services and restoring their prior build/database snapshot. Keep production untouched. Do not change public DNS, merge to `main`, enable auto-deploy on production, or deploy this branch as part of this guide.
