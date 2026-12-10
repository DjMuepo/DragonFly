# DragonFly Node.js Frontend Hosting Report

- **Date:** 2026-12-10
- **Branch:** `feature/real-ai-viewer-recovery`
- **Scope:** Final correction of staging frontend hosting and routing. The Expo Router web
  export is now served by a version-controlled Node.js production server
  ([`eye-expo/scripts/serve-web.mjs`](eye-expo/scripts/serve-web.mjs)) instead of a Render
  static site whose SPA behavior depends on dashboard-managed rewrite rules.
- **Deployment status:** NOT live yet. The code, configuration and tests are complete and
  pushed; an owner-run Render service migration is required (see
  [DRAGONFLY_RENDER_NODE_DEPLOYMENT_GUIDE.md](DRAGONFLY_RENDER_NODE_DEPLOYMENT_GUIDE.md)).
  Live success must not be claimed until `npm run verify:staging` passes against the
  migrated service and the iPhone refresh scenario is re-confirmed on device.

## 1. Live diagnosis (actual staging HTTP responses, 2026-12-10 ~21:45 UTC)

Probed `https://dragonfly-staging-frontend.onrender.com` with `curl` and
`npm run verify:staging`:

| Path | Status | Content-Type | Content-Disposition | Body | Last-Modified |
| --- | --- | --- | --- | --- | --- |
| `/` | 200 | `text/html; charset=utf-8` | none | app shell, 1179 B | 2026-12-10 21:21:41 UTC |
| `/account`, `/account/index`, `/snap/viewer`, `/home`, `/onboarding`, `/onboarding/profile` | 200 | **missing** | none | **empty (0 bytes)** | request time |
| `/account/`, `/snap/viewer/` (trailing slash) | 200 | `text/html; charset=utf-8` | none | app shell | 2026-12-10 21:21:41 UTC |
| `/account.html`, `/snap/viewer.html`, `/404.html` | 200 | `text/html; charset=utf-8` | none | app shell | 2026-12-10 21:21:41 UTC |
| `/_expo/static/js/web/entry-f86dd9c3….js` | 200 | `application/javascript` | none | bundle | 2026-12-10 21:21:41 UTC |
| `/healthz` | 200 | **missing** | none | empty | request time |

Findings:

1. **The deployed artifact is now fresh** (built 2026-12-10 21:21 UTC) and contains the
   spa-fallback HTML files from commit `5f07a5f`/`6511901` — the earlier stale-artifact
   failure mode is resolved; a manual deploy of the fixed branch did happen.
2. **The misconfigured dashboard Redirects/Rewrites rule is still live:** every
   *extensionless* path is answered with an empty `200` response carrying **no
   `Content-Type` header**. iPhone Safari/Chrome cannot type or render such a navigation
   response and falls back to a download named after the last path segment — exactly the
   observed blank white screen with an `account.txt` / `viewer.txt` download prompt on
   browser refresh of Account and 3D Preview.
3. There is no `Content-Disposition` header anywhere; the download prompt is purely the
   browser's handling of an untyped empty navigation response.
4. This dashboard rule cannot be fixed, inspected or version-controlled from the
   repository. That is the structural root cause the Node.js hosting solution removes.

## 2. Implemented solution

### 2.1 Production server — [`eye-expo/scripts/serve-web.mjs`](eye-expo/scripts/serve-web.mjs)

Dependency-free Node.js (`node:http`) server for the `npm run build:web` artifact, started
with `npm run serve:web`. All routing behavior is explicit, version-controlled code:

- **Request resolution (GET/HEAD):** exact file → `<path>.html` → `<path>/index.html` →
  SPA fallback to `index.html` (200) for *extensionless* paths only (covers all concrete
  routes plus dynamic routes such as `/challenge/:id` and `/design/:slug`).
- **Asset integrity:** a missing path **with** a file extension returns a plain
  `404 text/plain` — missing JavaScript, CSS, images or model files are never masked as
  HTML fallback responses.
- **MIME types:** explicit map for HTML, JS, CSS, JSON, WASM, fonts, images and the 3D
  model types (`.glb` → `model/gltf-binary`, `.gltf` → `model/gltf+json`,
  `.stl` → `model/stl`, `.obj`, `.bin`, `.hdr`), with `X-Content-Type-Options: nosniff`.
- **Query parameters:** only the URL pathname participates in resolution, so
  `?projectId=…`, session/token and cache-buster query strings are preserved end-to-end
  and reach the client-side router untouched.
- **GLB/STL and backend API:** model downloads and reconstruction API calls go to the
  separate geometry backend origin (`EXPO_PUBLIC_GEOMETRY_API_BASE`); this server never
  proxies or rewrites them, so frontend HTML routing can never corrupt a model artifact or
  API response. Model files hosted under the frontend (if any) are served with correct
  model MIME types and 404 plainly when missing.
- **Caching:** content-hashed `/_expo/*` bundles are `public, max-age=31536000, immutable`;
  HTML is `no-cache` so a redeploy is picked up immediately; other assets 1 h.
- **Operational:** gzip negotiation, HEAD support, 405 for other methods, path-traversal
  protection (resolved paths must stay inside `dist/`), `/healthz` for Render health
  checks, `PORT`/`HOST` from the environment.

### 2.2 Render configuration — [`deployment/render.staging.yaml`](deployment/render.staging.yaml)

`dragonfly-staging-frontend` is defined as a **free-plan Node web service** (no paid
infrastructure): build `npm ci && npm run build:web`, start `npm run serve:web`, health
check `/healthz`. No Redirects/Rewrites dashboard state is used or needed. The production
blueprint ([`render.yaml`](render.yaml)) and all backend services are unchanged.

## 3. Automated test coverage (all against the real server and real build artifact)

| Requirement | Test | Command |
| --- | --- | --- |
| Homepage loading | `serveWeb.test.ts` (`/`), WebKit suite | `npm run test:serve`, `npm run test:web` |
| Direct Account navigation | `/account`, `/account/`, `/account/index` → 200 `text/html` app shell | `npm run test:serve` |
| Account browser refresh | WebKit iPhone profile loads **and reloads** `/account` through the real `serve-web.mjs` process | `npm run test:web` |
| Direct 3D Preview navigation | `/snap/viewer`, `/snap/viewer/` → 200 `text/html` app shell | `npm run test:serve` |
| 3D Preview browser refresh | WebKit reloads `/snap/viewer` through `serve-web.mjs`; route, session, revisions, calibration asserted after refresh | `npm run test:web` |
| Query parameter preservation | `/account?tab=profile`, `/snap/viewer?projectId=p1&revision=2`, bundle `?v=1` (HTTP); WebKit asserts `location.search` survives navigation **and** refresh | `npm run test:serve`, `npm run test:web` |
| Authentication restoration | stored session token restores "Signed in as …" on direct navigation and after refresh | `npm run test:web` |
| Existing project restoration | saved project reopens with 2 revisions and 180 mm calibration intact; survives refresh | `npm run test:web` |
| Correct HTML/asset MIME types | app shell `text/html`, bundle `application/javascript` + immutable caching, no `Content-Disposition` | `npm run test:serve` |
| Missing asset handling | missing `.png`/`.js`/`.ico` → plain 404, never HTML | `npm run test:serve` |
| GLB/STL export regressions | fixture `.glb`/`.stl` served as `model/gltf-binary`/`model/stl`; missing model paths 404 plainly; viewer model loading + STL URL mapping covered by WebKit + functional suites | `npm run test:serve`, `npm run test:web`, `npm run test:projects` |
| Mobile browser compatibility | entire browser suite runs in Playwright **WebKit** with an iPhone 13 / CriOS device profile | `npm run test:web` |
| Live service acceptance | `stagingLive.test.ts` probes the deployed service for both historical failure modes (stale artifact, broken rule) | `npm run verify:staging` |

## 4. Test results (this session, Node v24.20.0)

| Command | Result |
| --- | --- |
| `npm run build:web` (staging API base) | PASS — 50 routes, 101 fallback files + `404.html`; entry hash `f86dd9c3…` identical to live (no app-code change) |
| `npm run test:serve` | PASS — all 10 check groups, incl. new query-string and GLB/STL groups |
| `npm run test:http` | PASS — artifact shape + rewrite/no-rules/broken-rule hosting models |
| `npm run test:web` (WebKit, iPhone profile) | PASS — all 10 scenarios, incl. serve-web refresh on `/account` & `/snap/viewer` with query-param preservation |
| `npm run test:history` / `test:projects` / `test:api` / `test:stabilization` / `test:plan` / `test:errors` | PASS (all 6) |
| `npm run typecheck` | PASS |
| `npm run verify:staging` (LIVE, pre-migration) | **FAIL as expected** — 6/13 checks fail, all in broken-rule mode (empty 200, no Content-Type on extensionless routes); artifact-freshness and fallback-file probes now PASS. This command is the post-migration acceptance gate. |

No other checks were skipped or blocked.

## 5. Functionality preservation

Zero application-code changes in this work: the exported entry bundle hash
(`entry-f86dd9c3af66248859129eea746a089a.js`) is byte-identical to the live deployment.
Authentication, saved projects, revision history, calibration (including the persisted
edited 100 mm model height), editing and GLB/STL export behavior are untouched by
construction and re-verified by the functional and WebKit suites. No staging backend,
production service, database or saved project was modified; no paid AI reconstruction was
invoked; no paid infrastructure was provisioned (the web service uses Render's free plan).

## 6. Remaining limitations

1. **Owner migration required:** the live service is still the static site with the broken
   dashboard rule. Follow
   [DRAGONFLY_RENDER_NODE_DEPLOYMENT_GUIDE.md](DRAGONFLY_RENDER_NODE_DEPLOYMENT_GUIDE.md),
   then run `cd eye-expo && npm run verify:staging` (all 13 checks must pass) and
   re-confirm on the iPhone.
2. **Free-plan cold start:** the free instance spins down after ~15 min idle; the first
   request after idle can take up to ~1 min. Acceptable for staging; a paid instance would
   remove it but is out of scope per the no-paid-infrastructure restriction.
3. **Production frontend** (`dragonfly-frontend`) remains a static site with a working
   rewrite rule (verified 2026-12-09). Migrating it to the same Node server model is
   optional hardening and requires a separate, explicitly authorized change.
