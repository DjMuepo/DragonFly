# 2026-12-10 — Final Root-Cause: Staging Browser-Refresh Failure (stale artifact + broken rule); Staging Moved to Version-Controlled Web Server

- **Branch:** `feature/real-ai-viewer-recovery`
- **Implementation commit:** `65119011225b94cc9a06b942568eca1d2343fb2e`
- **Live staging frontend:** https://dragonfly-staging-frontend.onrender.com
- **Deployment status:** NOT deployed/merged. An owner-run Render service migration is required (exact steps below). No production service was touched; no database or user data was modified; no Replicate predictions were made.

## Task scope

Browser refresh on `/account` (Account) and `/snap/viewer` (3D Preview) still fails on live staging after "the latest staging update (c07afdd)", despite the previous fix (`5f07a5f`: spa-fallback generator + dashboard rewrite-rule instructions). Perform a final root-cause investigation against the actual deployed service, verify the deployed artifact and build pipeline, implement a fix that does not depend on unreliable Render static-site configuration, add regression tests for the actual failure, and preserve all application functionality.

## 1–2. Live staging verification (actual HTTP responses, 2026-12-10 20:20 UTC)

Probed with `curl` and `npm run verify:staging` against the real service:

| Path | Status | Content-Type | Body | last-modified |
| --- | --- | --- | --- | --- |
| `/` | 200 | `text/html; charset=utf-8` | app shell, 1179 B | **2026-12-09 21:28:32 UTC** |
| `/index.html` | 200 | `text/html; charset=utf-8` | app shell | 2026-12-09 21:28:32 UTC |
| `/_expo/static/js/web/entry-f86dd9c3….js` | 200 | `application/javascript` | bundle | 2026-12-09 21:28:32 UTC |
| `/account`, `/account/`, `/account/index`, `/snap/viewer`, `/snap/viewer/`, `/home`, `/onboarding`, `/onboarding/profile`, `/nonexistent-xyz-12345` | 200 | **missing** | **empty (`content-length: 0`)** | request time |
| `/account.html`, `/account/index.html`, `/snap/viewer.html`, `/snap/viewer/index.html`, `/404.html` | **404** | `text/plain` | `Not Found` | — |

No redirects anywhere; no `Content-Disposition`; empty responses come from origin (`cf-cache-status: MISS/EXPIRED` on first fetch). An HTML navigation receiving an empty `200` without `Content-Type` is exactly the iPhone blank-screen + `account.txt`/`viewer.txt` download symptom.

## 3. Are the fallback HTML files in the deployed artifact? — **No.**

`/account.html`, `/account/index.html`, `/snap/viewer.html`, `/snap/viewer/index.html` and `/404.html` all return **404** on live staging. A build produced by `npm run build:web` at `5f07a5f` or later *must* contain them (fresh local build this session: 50 routes, 101 fallback files + `404.html`; asserted by `npm run test:http`). The deployed artifact therefore was **not** built from the fixed branch state.

## 4. Is Render executing `npm run build:web`? — **The question is moot: no deploy of the fix ever happened.**

Decisive timeline evidence (no Render API access is available in this environment, but the HTTP evidence is conclusive):

- Live `last-modified` of `/index.html` **and** the entry bundle: `2026-12-09 21:28:32 UTC`.
- Commit `5f07a5f` (introduced `scripts/spa-fallback.mjs` and wired it into `build:web`): authored `2026-12-09 22:44:51 UTC` — **76 minutes after** the live artifact was built.
- Commit `c07afdd` ("the latest staging update") is **documentation-only** (it added the previous report); it contains no frontend change and, critically, **no deploy followed it**: the live artifact timestamp did not change.
- The live entry bundle hash (`entry-f86dd9c3af66248859129eea746a089a.js`) is byte-identical to a fresh local export of this branch — consistent, since no app code changed after the deploy; only the post-export fallback step and tests were added.

Why no deploy happened: the staging frontend has `autoDeploy: false` **and** is a dashboard-created service (blueprint files are ignored), so pushing commits deploys nothing — a **Manual Deploy** is required and was evidently not performed. Additionally the previously diagnosed **misconfigured dashboard Redirects/Rewrites rule is still in place** (empty-200 signature unchanged, `/index` still broken despite `index.html` existing).

## Root cause (final)

**Two stacked, owner-side Render static-site failures, both outside repository control:**

1. **Stale deployment:** the live artifact predates the fallback-generator fix; the fixed branch was never built or deployed by Render (`autoDeploy: false` + dashboard-created service + no manual deploy).
2. **Misconfigured dashboard Redirects/Rewrites rule** (diagnosed 2026-12-09, still live): every extensionless path answers `200`, empty body, no `Content-Type`.

The static-site approach has now failed twice because correctness depends on two pieces of out-of-repo dashboard state (the rewrite rule and manual redeploys). That is the structural root cause this change eliminates.

## 5. Browser-specific behavior

Not applicable: the live HTTP tests fail before any browser behavior matters. The iPhone symptom (blank page, `.txt` download offer) is fully explained by the empty `200` without `Content-Type` — Safari cannot render or type the response and falls back to a download named after the last path segment. Browser-level behavior of the *fixed* artifact is covered by the WebKit suite (`npm run test:web`), which now also drives the real new server.

## 6. Implemented fix (commit `6511901`): version-controlled web server, free plan

Per the task directive, the Expo frontend is now served by a lightweight web server with explicit SPA routing and correct MIME types:

- **`eye-expo/scripts/serve-web.mjs`** (new; `npm run serve:web`): dependency-free Node (`node:http`) server for the `build:web` artifact.
  - Resolution: exact file → `<route>.html` → `<route>/index.html` → **SPA fallback to `index.html` (200)** for extensionless paths (including dynamic routes `/challenge/:id`, `/design/:slug`); missing paths **with** an extension are plain `404` (asset errors are never masked as HTML).
  - Explicit MIME map (html, js, css, json, wasm, fonts, images, and the 3D types glb/gltf/stl/obj/bin/hdr), `X-Content-Type-Options: nosniff`.
  - Caching: `public, max-age=31536000, immutable` for content-hashed `/_expo/*`; `no-cache` for HTML so redeploys are picked up immediately.
  - gzip negotiation, HEAD support, 405 for other methods, path-traversal protection, `/healthz` for Render health checks, `PORT`/`HOST` from the environment.
- **`deployment/render.staging.yaml`:** `dragonfly-staging-frontend` is now a **`runtime: node`, `plan: free`** web service (build `npm ci && npm run build:web`, start `npm run serve:web`, health check `/healthz`). **No paid infrastructure**; the free instance spins down after ~15 min idle (first request then takes up to ~1 min — acceptable for staging). No Redirects/Rewrites dashboard state is used or needed. Production `render.yaml` (static site with working rewrite) is unchanged.
- **Docs:** `DRAGONFLY_RENDER_STAGING_GUIDE.md` updated with the 2026-12-10 findings and migration steps.

## 7. Regression tests covering the actual failure

- **`eye-expo/tests/serveWeb.test.ts`** (new; `npm run test:serve`): spawns the **real server binary** against the **real `build:web` artifact** and asserts the exact live failure surface: refresh/direct navigation on `/`, `/account(/)(index)`, `/snap/viewer(/)`, `/home`, `/onboarding(/profile)` must return `200 text/html`, non-empty app shell referencing the hashed bundle, no `Content-Disposition`; dynamic/unknown extensionless routes fall back to the shell; bundle served as JavaScript with immutable caching; missing assets 404 plainly; traversal contained; HEAD/405; gzip; `/healthz`.
- **`eye-expo/tests/webRefresh.test.ts`** (extended): the WebKit iPhone-profile suite now additionally loads **and refreshes** `/account` and `/snap/viewer` through the real `serve-web.mjs` process (end-to-end reproduction of the reported device scenario against the new production entrypoint).
- **`eye-expo/tests/stagingLive.test.ts`** (extended; `npm run verify:staging`): now detects **both** live failure modes against the actual deployed service — (A) stale artifact: probes `/account.html`, `/snap/viewer.html`, `/404.html` and reports "deployed artifact is missing the spa-fallback files" on 404; (B) broken rule: empty-200/no-Content-Type detection — and prints the deployed `last-modified` for freshness comparison plus mode-specific remediation.

## Test commands and results (this session, Node v24.20.0)

| Command | Result |
| --- | --- |
| `npm run build:web` (fresh export, staging API base) | PASS — 50 routes, 101 fallback files + `404.html`; entry hash `f86dd9c3…` identical to live (app code unchanged) |
| `npm run test:serve` (new) | PASS — all 8 check groups |
| `npm run test:http` | PASS — artifact shape + rewrite/no-rules/broken-rule hosting models |
| `npm run test:web` (WebKit iPhone profile, incl. new serve-web section) | PASS — graceful no-env boot, deep-link nav, **refresh on `/account` & `/snap/viewer` via serve-web**, session restore, saved project reopen with 2 revisions + 180 mm calibration intact |
| `npm run test:history` / `test:projects` / `test:api` / `test:stabilization` / `test:plan` / `test:errors` | PASS (all) — auth, saved projects, revisions, calibration, editing, export logic untouched |
| `npm run typecheck` | PASS |
| `npm run verify:staging` (LIVE) | **FAIL (expected pre-migration)** — 11/13 checks fail: 8 × empty-200 route failures + 3 × stale-artifact 404s; `/` and entry bundle PASS. This is the acceptance gate after the owner migration below. |

No skipped or blocked checks other than `verify:staging`, which is *designed* to fail until the owner deploys.

## 8. Functionality preservation

**Zero application-code changes.** The entry bundle hash is byte-identical before and after this commit (`entry-f86dd9c3af66248859129eea746a089a.js`), so authentication, saved projects, revisions, calibration, editing and export behavior are untouched by construction; the functional suites and the WebKit session/project/calibration scenarios all pass.

## Exact deployment instructions (owner action — staging only)

Goal: replace the broken static site with the free-plan web service while keeping the same URL (preserves the backend's `EYE_ALLOWED_ORIGINS=https://dragonfly-staging-frontend.onrender.com` CORS origin).

1. In the Render dashboard, **delete** (or first rename) the existing `dragonfly-staging-frontend` **static site**. This frees the service name and its `onrender.com` URL.
2. Create a **New → Web Service** from this repository, branch `feature/real-ai-viewer-recovery` (or apply `deployment/render.staging.yaml` as a blueprint):
   - Name: `dragonfly-staging-frontend` (exact — keeps the URL)
   - Runtime: **Node**, Instance type: **Free**
   - Root directory: `eye-expo`
   - Build command: `npm ci && npm run build:web`
   - Start command: `npm run serve:web`
   - Health check path: `/healthz`
   - Environment: `EXPO_PUBLIC_GEOMETRY_API_BASE=https://dragonfly-staging-geometry-backend.onrender.com`, `NODE_VERSION=24`
3. Deploy, wait for "Live", then verify from the repo: `cd eye-expo && npm run verify:staging` — **all 13 checks must PASS** (route HTML, artifact files present, bundle MIME).
4. Confirm on the iPhone: open `https://dragonfly-staging-frontend.onrender.com/account`, sign in, refresh; open the 3D Preview (`/snap/viewer`), refresh. Note the free instance may take up to ~1 min to wake after idle.
5. Fallback option (not recommended): keep the static site and instead delete all dashboard Redirects/Rewrites rules, add `/* → /index.html (Rewrite)`, and run Manual Deploy → "Clear build cache & deploy" from this branch. This restores function but re-introduces the dashboard-state dependency that caused both incidents.

## Remaining issues / follow-ups

- Owner must perform the service migration above; `verify:staging` is the acceptance check, followed by on-device confirmation.
- Production `dragonfly-frontend` keeps working static-site hosting (verified 2026-12-09); migrating it to the same server model is optional hardening, to be decided separately.
- Restrictions honored: no production changes, no database reset, no paid AI predictions, no paid infrastructure (free Render plan), no merge/deploy performed.
