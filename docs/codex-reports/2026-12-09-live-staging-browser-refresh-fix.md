# 2026-12-09 — Live Staging Browser-Refresh Fix (Render rewrite misconfiguration)

- **Branch:** `feature/real-ai-viewer-recovery`
- **Implementation commit:** `5f07a5f28d4d647916f4171d979105a43a8be618`
- **Live staging frontend:** https://dragonfly-staging-frontend.onrender.com
- **Deployment status:** NOT deployed/merged. A Render **dashboard configuration change plus a manual redeploy by the owner is required** (see below). No production service was touched; no database or user data was modified; no Replicate predictions were made.

## Task scope

Browser refresh / direct navigation on `/account` and `/snap/viewer` on live staging produced a blank white screen and `account.txt` / `viewer.txt` download prompts on the actual iPhone, even after the previous frontend routing fix (`3830ef5`). Investigate against the real live service (not simulations), find the root cause, implement a permanent fix, add HTTP-level regression tests, and document required Render changes.

## Live staging diagnosis (actual HTTP responses, 2026-12-09)

Probed with `curl` against the live service:

| Path | Status | Content-Type | Body |
| --- | --- | --- | --- |
| `/` | 200 | `text/html; charset=utf-8` | app shell (1179 bytes) |
| `/index.html` | 200 | `text/html; charset=utf-8` | app shell |
| `/_expo/static/js/web/entry-f86dd9c3….js` | 200 | `application/javascript` | bundle |
| `/account`, `/account/`, `/account/index` | 200 | **missing** | **empty (`content-length: 0`)** |
| `/snap/viewer`, `/home`, `/onboarding`, … | 200 | **missing** | **empty** |
| `/nonexistent-xyz-12345`, `/index`, `/foo.bar`, `/favicon.ico` | 200 | **missing** | **empty** |
| `/account.html`, `/xyz.html`, `/xyz.js`, `/xyz.png` | 404 | `text/plain` | `Not Found` |

The empty responses also carry `last-modified: <request time>` and no `Content-Disposition`, no caching headers, no redirects. An HTML navigation that receives an empty `200` with no `Content-Type` is why iPhone Safari renders a blank page and offers a `.txt` download named after the last path segment (`account.txt`, `viewer.txt`).

Control checks:

- **Deployed commit is current, not stale:** a fresh local `expo export` of the branch produces `entry-f86dd9c3af66248859129eea746a089a.js` — byte-for-byte the same hash the live site references. `last-modified` of `/` was 2026-12-09 21:28 UTC (same-day deploy).
- **Production control:** `dragonfly-frontend.onrender.com` (blueprint-created from `render.yaml`, identical build, correct `/* → /index.html` rewrite) returns `200 text/html` for `/`, `/account`, `/snap/viewer`, `/index`, and even `/nonexistent-xyz`. The rewrite mechanism itself works.
- **Clean-URL resolution is defeated by the broken rule:** live `/index` returns the empty 200 even though `index.html` exists, proving that on this service only *exact-path* resources beat the misconfigured rule (Render normally resolves `/page` → `page.html`; see render.com/docs/redirects-rewrites: resources are served before rules).

## Root cause

**A misconfigured Redirects/Rewrites rule on the dashboard-created `dragonfly-staging-frontend` static site.** Every path that is not an exact file in the publish directory is captured by the broken rule and answered with an empty `200` response without a `Content-Type` header, instead of being rewritten to `/index.html`.

Ruled out by evidence: incorrect MIME mapping (real files serve correct types), missing HTML in the build (dist contains `index.html`; live serves it), stale deployment (bundle hashes match), browser caching (responses are `cf-cache-status: MISS` from origin), and application code (production control works with the identical bundle).

Contributing factor: the correct rewrite exists in `deployment/render.staging.yaml` (`routes: rewrite /* → /index.html`), but **blueprint `routes` do not apply to services created manually in the dashboard** — which is how the staging frontend was created (per `DRAGONFLY_RENDER_STAGING_GUIDE.md`). The previous fix (`3830ef5`) validated the rewrite semantics in a local simulation that assumed the rule was configured correctly; the live service's rule is not.

## Implemented fix (commit `5f07a5f`)

Defense-in-depth in the repository plus the exact required dashboard change:

1. **`eye-expo/scripts/spa-fallback.mjs`** (new, wired into `npm run build:web` after `expo export`): derives all 50 concrete routes from `app/` (excluding layouts, `+`-files, and dynamic `[param]` segments) and materialises each as real resources in `dist/` — `<route>.html` and `<route>/index.html` copies of the SPA shell — plus `404.html`. Render always serves existing resources before applying any rule, so concrete-route refresh/deep links no longer depend on the rewrite rule at all (they survive a *fixed* rule, a *deleted* rule via Render's clean-URL/directory-index resolution, and partially even the broken rule for exact `.html` paths). Pre-rendered files are never overwritten; the script is idempotent.
2. **`eye-expo/tests/renderHttp.test.ts`** (`npm run test:http`, new): HTTP-level regression tests that build the real `build:web` artifact and assert status codes, `Content-Type`, absence of `Content-Disposition`, non-empty app-shell HTML, and hashed-bundle references for `/`, `/account(/)(index)`, `/snap/viewer(/)`, `/home`, `/onboarding(/profile)` and the dynamic `/challenge/42` under three hosting models: correct rewrite, no rules (clean URLs + `404.html`), and the broken staging rule (which the test reproduces exactly: empty 200, no Content-Type).
3. **`eye-expo/tests/stagingLive.test.ts`** (`npm run verify:staging`, new): verifies the **actual live** staging service — per-route status/Content-Type/Content-Disposition/HTML delivery plus bundle MIME type — and prints step-by-step dashboard remediation on failure. Exits non-zero while staging is broken.
4. **`eye-expo/tests/webRefresh.test.ts`**: browser-test exports now run the same `spa-fallback` step as production `build:web`, so the WebKit suite tests the deployed artifact shape.
5. **Docs/blueprints:** incident, root cause, and dashboard fix documented in `DRAGONFLY_RENDER_STAGING_GUIDE.md` (new troubleshooting section); `render.yaml` comment updated; `deployment/render.staging.yaml` annotated and given the same immutable `Cache-Control` header for `/_expo/*` as production.

No application code, authentication, project, calibration, revision, editing, or export logic was changed — the app bundle is untouched (same behavior, same stores, same API client).

## Required Render dashboard changes (owner action — staging service only)

1. Open the **`dragonfly-staging-frontend`** static site → **Redirects/Rewrites** tab.
2. **Delete every existing rule** (at least one is misconfigured and currently answers all extensionless paths with an empty 200).
3. Add exactly one rule: Source `/*`, Destination `/index.html`, Action **Rewrite**. Save.
4. **Manual Deploy → Clear build cache & deploy** from `feature/real-ai-viewer-recovery` (this also picks up the new per-route fallback files and `404.html` from `build:web`).
5. Verify from the repo: `cd eye-expo && npm run verify:staging` — all checks must PASS.

The dashboard rule fix is mandatory: live evidence shows the broken rule preempts Render's clean-URL resolution, so dynamic routes (`/challenge/:id`, `/design/:slug`) and worst-case extensionless handling can only be fully restored by correcting the rule. The repo-side fallback files additionally make all concrete routes independent of the rule going forward.

## Test commands and results

Local verification (all run on this branch, Node v24.20.0):

| Command | Result |
| --- | --- |
| `npm run build:web` (production artifact: export + spa-fallback, staging API base) | PASS — 50 routes, 101 fallback files + `404.html` |
| `npm run test:http` | PASS — rewrite-rule, no-rules, and broken-rule hosting models |
| `npm run test:web` (WebKit/iPhone profile browser suite) | PASS — deep-link nav, refresh on `/account` & `/snap/viewer`, session restore, saved project reopen with 2 revisions + 180 mm calibration intact, bundle MIME from nested routes, missing-env graceful boot |
| `npm run test:history` / `test:projects` / `test:api` / `test:stabilization` / `test:plan` / `test:errors` | PASS (all) |
| `npm run typecheck` | PASS |
| `npm run verify:staging` (LIVE staging) | **FAIL (expected)** — 8/10 checks fail with “Content-Type missing / empty body” on live staging; `/` and the entry bundle PASS. This is the pre-fix live state and the gate that must pass after the dashboard change + redeploy. |

**Local verification vs. live staging verification:** everything above except `verify:staging` is local. The issue is **not yet resolved on live staging** and cannot be from the repository alone — the Render dashboard rule must be corrected and the branch redeployed, after which `npm run verify:staging` is the acceptance check (plus an on-device iPhone refresh of `/account` and `/snap/viewer`).

## Remaining issues / follow-ups

- Owner must perform the dashboard rule fix + manual redeploy (steps above), then run `npm run verify:staging` and confirm on the iPhone.
- Optional hardening: recreate the staging frontend from `deployment/render.staging.yaml` as a blueprint service so routing rules are version-controlled instead of dashboard state.
- Restrictions honored: no AI model generated, no Replicate predictions, no user data touched, no database reset, no production changes, no merge/deploy.
