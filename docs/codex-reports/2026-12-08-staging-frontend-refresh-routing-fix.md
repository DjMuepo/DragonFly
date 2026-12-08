# 2026-12-08 — Staging frontend browser refresh and deep-link routing fix

## Task scope

Fix the DragonFly staging frontend (Render static site, `eye-expo`) so that browser refresh and direct URL navigation work on all supported routes. Investigate the original "Not Found" on refresh, the blank white screen on iPhone Chrome that appeared after a `/* → /index.html` rewrite rule was added, verify authentication/saved-project restoration after refresh, add browser-based regression tests, and document the exact Render configuration.

Implementation commit: **`3830ef5608b45c41c6b61ed8e03a55936992640e`** on `feature/real-ai-viewer-recovery`.

## Root cause analysis

Three distinct causes were identified; none of them is the rewrite rule itself.

1. **Missing SPA fallback (original "Not Found").** `expo export --platform web` produces a single-page app: `dist/` contains only `index.html` plus content-hashed bundles under `/_expo/`. Any direct request to `/account`, `/snap/viewer`, etc. hit Render's 404 page. The added rewrite rule (`Source: /*`, `Destination: /index.html`, `Action: Rewrite`) is the *correct, Render-documented* fix — Render serves files that exist at the requested path and only applies the rewrite when no file exists, so `/_expo/*` bundles are never rewritten. This was verified live against the staging site: `/` and `/account` return byte-identical HTML and the referenced bundle is served with `content-type: application/javascript`.

2. **Startup crash on missing build-time env (blank white screen).** `eye-expo/src/lib/api.ts` evaluated `const API_BASE = baseUrl()` at **module scope**. `baseUrl()` throws when `EXPO_PUBLIC_GEOMETRY_API_BASE` / `EXPO_PUBLIC_API_BASE` is absent at build time, and Metro constant-folds the missing env var into an unconditional throw, so the entire bundle crashes during initialization — a blank white page on every route with no error UI. This was reproduced exactly with a build made without the env var. Compounding factor: Metro's transform cache does **not** invalidate when `EXPO_PUBLIC_*` values change, so a rebuild without "clear build cache" can silently bake a stale/empty value into the bundle. Fixed by resolving the base URL lazily per request (the pattern the rest of the file already used), so misconfiguration now surfaces as a per-request error message on screen instead of a dead app.

3. **Stale staging deploy.** The staging static site is serving a build dated **2026-10-07** (`last-modified` header; old UI copy "Create an account so shared designs are linked to you"; bundle contains none of the current session-restore code). Automatic deploys were intentionally disabled (commit `45ac044`), and the service was never redeployed after the rewrite was added or the auth/projects/revision work landed. A stale deploy cannot restore authentication or saved projects after refresh regardless of routing, and a stale cached `index.html` referencing purged hashed bundles renders as a blank page once the rewrite answers those bundle requests with HTML.

## Changed files

- `eye-expo/src/lib/api.ts` — replaced module-scope `const API_BASE = baseUrl()` with lazy `${baseUrl()}` resolution at every call site (mechanical substitution; no endpoint changes).
- `eye-expo/app.json` — pinned `web.bundler: metro`, `web.output: single` so the export mode can never drift away from what the rewrite rule expects.
- `eye-expo/babel.config.js` — removed the deprecated `expo-router/babel` plugin (covered by `babel-preset-expo`; export previously warned).
- `render.yaml` — documented the rewrite semantics inline; added `Cache-Control: public, max-age=31536000, immutable` for `/_expo/*` (content-hashed bundles), leaving `index.html` on Render's default `max-age=0` revalidation.
- `eye-expo/tests/webRefresh.test.ts` — new browser regression suite (details below).
- `eye-expo/package.json` / `package-lock.json` — `test:web` script; dev deps `playwright-core@~1.65.2`, `@types/node`.
- `eye-expo/tsconfig.json` — `"types": ["node"]` so `node:` builtin imports typecheck.
- `eye-expo/.gitignore` — ignore `dist` and `dist-e2e*` build outputs.
- `DRAGONFLY_RENDER_STAGING_GUIDE.md` — exact rewrite rule, cache header, build-time env caveats, manual redeploy procedure.

## Regression tests added

`npm run test:web` (`eye-expo/tests/webRefresh.test.ts`) builds two real `expo export` outputs (with and without the backend env var, using `--clear` to defeat the Metro env-cache pitfall), serves them through an HTTP server that mirrors Render's static-site semantics (serve existing files; otherwise rewrite to `/index.html`), and drives a WebKit browser (the engine iPhone Chrome uses) with an iPhone 13 / CriOS profile and a fully mocked backend (no real network, no paid predictions):

1. Missing backend env var degrades gracefully instead of blanking the app (regression for root cause 2).
2. Rewrite semantics: deep links rewritten to `index.html`; hashed bundles served as JavaScript, never rewritten.
3. Direct navigation to `/account` renders (no blank screen, no failed requests).
4. Nested route `/snap/viewer` loads all `/_expo/*` bundles with HTTP 200 and JavaScript content type.
5. Auth + saved projects restored on direct navigation with a stored session token.
6. Auth + saved projects restored after `page.reload()` (browser refresh).
7. Reopening a saved project restores both revisions, the saved cursor, and the calibrated dimension (`value_mm: 180`).
8. Refreshing `/snap/viewer` keeps the route, the session token, the revision history, and the calibration in persisted state.

No existing data is touched: tests run against throwaway local exports with mocked APIs; saved models, calibrated dimensions, edits and revision history semantics are additionally covered by the untouched existing unit suites (`projectMapping`, `modelHistory`, `betaRecovery`).

## Test commands and results

All run in `eye-expo/` at commit `3830ef5`:

| Command | Result |
| --- | --- |
| `npm run typecheck` | PASS (no errors) |
| `npm run build:web` (production export) | PASS — single `index.html` + hashed bundles; deprecation warning gone |
| `npm run test:web` (browser suite, WebKit/iPhone profile) | PASS — all 9 scenarios listed above |
| `npm run test:history` | PASS |
| `npm run test:projects` | PASS |
| `npm run test:api` | PASS |
| `npm run test:stabilization` | PASS |
| `npm run test:plan` | PASS |
| `npm run test:errors` | PASS |

Live staging verification (read-only): `/` and `/account` both return HTTP 200 with identical HTML; the referenced entry bundle loads with `application/javascript`; `/account`, `/home`, `/snap/viewer`, `/snap/result` all render in headless WebKit with an iPhone profile against the currently deployed (stale) build.

Skipped/blocked checks: none skipped; Chromium-engine runs of the new suite were not wired in (WebKit chosen as it is the reported device's engine; the harness also validated the scenarios in Chromium during investigation).

## Required Render configuration (exact)

Static site `dragonfly-frontend` (and any staging clone):

- **Rewrite rule** (Redirects/Rewrites tab, or `routes` in `render.yaml`): Source `/*`, Destination `/index.html`, Action **Rewrite**. Exactly one rule; nothing else. This is already correct in `render.yaml` and reportedly in the dashboard.
- **Header rule** (recommended): Path `/_expo/*`, Name `Cache-Control`, Value `public, max-age=31536000, immutable`.
- **Env var**: `EXPO_PUBLIC_GEOMETRY_API_BASE` must point to the backend public URL *before* the build runs.

## Deployment status and instructions (owner action required — not performed)

Nothing was deployed; per task constraints no deploys, merges, or production changes were made.

The staging static site is still serving the 2026-10-07 build. To take this fix live on staging:

1. In Render, open the staging frontend service → **Manual Deploy → Clear build cache & deploy**, from `feature/real-ai-viewer-recovery` (or the reviewed staging branch). Clearing the build cache is required so `EXPO_PUBLIC_GEOMETRY_API_BASE` is re-baked (Metro cache pitfall above).
2. Confirm the rewrite rule and env var per the section above before the build.
3. Verify after deploy: `curl -sI https://<staging-frontend>/` shows a new `last-modified`; refresh `/account` on a device — it must render the account screen (sign-in form when logged out); sign in, refresh, and confirm the session and project list restore.

## Remaining issues

- The staging frontend remains on the stale build until the owner triggers the manual deploy described above.
- Render's precedence between overlapping dashboard *header* rules is not documented, so only the non-overlapping `/_expo/*` header was added; `index.html` keeps Render's default revalidation behavior.
- `npm audit` reports pre-existing advisories in the dependency tree (unrelated to this change; not addressed).
- The first `npm run test:web` run downloads a WebKit browser build (~90 MB) and performs two full exports (~2–3 min total); `EYE_E2E_REUSE_DIST=1` reuses existing exports for faster iteration.
