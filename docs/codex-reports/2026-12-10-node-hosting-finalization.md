# 2026-12-10 — Node.js Frontend Hosting Finalization (query-param/GLB-STL coverage + deployment deliverables)

- **Branch:** `feature/real-ai-viewer-recovery`
- **Implementation commit:** `f58ebd769e1e8d6a7f975545065d26e26f0874bf`
  (builds on the Node server from `6511901`)
- **Live staging frontend:** https://dragonfly-staging-frontend.onrender.com
- **Deployment status:** NOT deployed/merged. The Render service migration remains an
  owner action (exact steps in `DRAGONFLY_RENDER_NODE_DEPLOYMENT_GUIDE.md`). No production
  service, database, saved project or paid infrastructure was touched; no paid AI
  reconstruction was invoked. Live success is NOT claimed.

## Task scope

Final frontend hosting and routing correction: proceed with the Node.js hosting solution
for the staging frontend, which still fails browser refresh on `/account` (blank screen +
`account.txt` download) and `/snap/viewer` (`viewer.txt`) on a real iPhone despite prior
static-site routing fixes. Inspect/reuse the existing implementation, diagnose the live
service, finalize the server, cover all required test scenarios against the real server,
and deliver `DRAGONFLY_NODE_HOSTING_REPORT.md` plus
`DRAGONFLY_RENDER_NODE_DEPLOYMENT_GUIDE.md` with exact deployment and rollback
instructions.

## Live diagnosis (2026-12-10 ~21:45 UTC, `curl` + `npm run verify:staging`)

- `/`, `/account/`, `/snap/viewer/`, `/account.html`, `/snap/viewer.html`, `/404.html`:
  `200 text/html`, 1179-byte app shell, last-modified **2026-12-10 21:21:41 UTC** — the
  artifact is now **fresh** and contains the spa-fallback files (the 2026-12-10 morning
  stale-artifact mode is resolved; a manual deploy happened).
- `/account`, `/account/index`, `/snap/viewer`, `/home`, `/onboarding`,
  `/onboarding/profile`, `/healthz` (all extensionless): **200, empty body, no
  Content-Type** — the misconfigured dashboard Redirects/Rewrites rule is still live and
  fully explains the iPhone symptom. No `Content-Disposition` anywhere.
- Entry bundle `entry-f86dd9c3….js`: `200 application/javascript`, byte-identical hash to
  a fresh local export of this branch.

**Conclusion:** the only remaining defect is the dashboard rule, which is outside
repository control; the already-implemented Node web service
(`eye-expo/scripts/serve-web.mjs` + `deployment/render.staging.yaml`) eliminates it.

## Changes in this commit

1. **`eye-expo/tests/serveWeb.test.ts`** — two new check groups against the real server +
   real artifact:
   - Query-string preservation: `/account?tab=profile`,
     `/snap/viewer?projectId=p1&revision=2` serve the app shell; the hashed bundle with
     `?v=1` still resolves as JavaScript.
   - GLB/STL: fixture files served as `model/gltf-binary` / `model/stl` with no
     `Content-Disposition`; missing `.glb`/`.stl` paths return plain 404, never HTML
     fallback (frontend routing can never corrupt a model artifact).
2. **`eye-expo/tests/webRefresh.test.ts`** — the WebKit (iPhone 13 / CriOS profile)
   serve-web section now asserts `location.search` survives direct navigation **and**
   browser refresh on `/snap/viewer?projectId=p1&revision=2`.
3. **`DRAGONFLY_NODE_HOSTING_REPORT.md`** (new deliverable) — live diagnosis table, server
   design, requirement→test matrix, results, preservation statement, limitations.
4. **`DRAGONFLY_RENDER_NODE_DEPLOYMENT_GUIDE.md`** (new deliverable) — exact Render web
   service configuration (type Web Service, name `dragonfly-staging-frontend`, runtime
   Node, plan Free, root `eye-expo`, build `npm ci && npm run build:web`, start
   `npm run serve:web`, health check `/healthz`,
   `EXPO_PUBLIC_GEOMETRY_API_BASE=https://dragonfly-staging-geometry-backend.onrender.com`,
   `NODE_VERSION=24`), step-by-step migration, two-tier rollback instructions, acceptance
   criteria.
5. **`DRAGONFLY_RENDER_STAGING_GUIDE.md`** — cross-reference to the new guide + the
   2026-12-10 21:45 live status.

No server or application code changed in this commit; the server, blueprint, and the rest
of the test suites were implemented in `6511901` and re-validated here.

## Test commands and results (this session, Node v24.20.0)

| Command | Result |
| --- | --- |
| `npm run build:web` (staging API base) | PASS — 50 routes, 101 fallback files + `404.html`; entry hash `f86dd9c3…` identical to live |
| `npm run test:serve` | PASS — 10/10 check groups (incl. new query-string + GLB/STL groups) |
| `npm run test:http` | PASS — artifact shape + rewrite/no-rules/broken-rule hosting models |
| `npm run test:web` (Playwright WebKit, iPhone profile) | PASS — 10/10 scenarios: graceful no-env boot, deep-link nav, serve-web refresh on `/account` & `/snap/viewer` with query params preserved, auth restore, saved-project reopen with 2 revisions + calibration intact, refresh persistence |
| `npm run test:history` / `test:projects` / `test:api` / `test:stabilization` / `test:plan` / `test:errors` | PASS (all 6) |
| `npm run typecheck` | PASS |
| `npm run verify:staging` (LIVE, pre-migration) | **FAIL as designed** — 6/13 checks fail, all broken-rule mode (empty 200 / no Content-Type on extensionless routes); artifact-freshness and fallback-file probes PASS. This is the post-migration acceptance gate. |

No checks were skipped or blocked other than `verify:staging`, which is expected to fail
until the owner performs the service migration.

## Deployment status and remaining issues

- **Owner action required:** migrate the staging frontend per
  `DRAGONFLY_RENDER_NODE_DEPLOYMENT_GUIDE.md` (delete the static site, create the
  same-name free-plan Node web service), then run `cd eye-expo && npm run verify:staging`
  (13/13 must pass) and re-confirm refresh on `/account` and `/snap/viewer` on the iPhone.
- Free-plan cold start (~1 min after ~15 min idle) is a known, accepted staging
  limitation.
- Production `dragonfly-frontend` static site is unchanged and working; migrating it is
  optional future hardening requiring separate authorization.
- Restrictions honored: no merge into main, no production changes, no staging service
  deleted, no paid infrastructure, no paid AI reconstruction, no project data touched, no
  live-deployment success claimed.
