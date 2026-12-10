# DragonFly — Render Node.js Web Service Deployment Guide (Staging Frontend)

This guide migrates `dragonfly-staging-frontend` from a Render **static site** (whose SPA
routing depends on a dashboard-managed rewrite rule that is currently misconfigured) to a
**free-plan Node.js web service** that serves the Expo web build via
[`eye-expo/scripts/serve-web.mjs`](eye-expo/scripts/serve-web.mjs).

**Why:** browser refresh on `/account` and `/snap/viewer` returns an empty `200` with no
`Content-Type` from the static site's broken dashboard rule, producing a blank white
screen and an `account.txt` / `viewer.txt` download prompt on iPhone. The Node service
owns routing and MIME types in version-controlled code, so no dashboard rewrite state can
break it again. See [DRAGONFLY_NODE_HOSTING_REPORT.md](DRAGONFLY_NODE_HOSTING_REPORT.md)
for the full diagnosis.

## Exact Render Web Service configuration

| Setting | Value |
| --- | --- |
| Service type | **Web Service** |
| Name | `dragonfly-staging-frontend` (exact — preserves the URL and backend CORS origin) |
| Repository / branch | `DjMuepo/DragonFly` / `feature/real-ai-viewer-recovery` |
| Runtime | **Node** |
| Instance type | **Free** (no paid infrastructure) |
| Root directory | `eye-expo` |
| Build command | `npm ci && npm run build:web` |
| Start command | `npm run serve:web` |
| Health check path | `/healthz` |
| Auto-deploy | Off (matches existing staging policy; deploy manually) |

Environment variables:

| Key | Value |
| --- | --- |
| `EXPO_PUBLIC_GEOMETRY_API_BASE` | `https://dragonfly-staging-geometry-backend.onrender.com` |
| `NODE_VERSION` | `24` |

The same definition exists as a blueprint in
[`deployment/render.staging.yaml`](deployment/render.staging.yaml).

> Note: `PORT` is injected by Render automatically; `serve-web.mjs` reads it. Do **not**
> configure any Redirects/Rewrites — the web service does not use them.

## Manual deployment steps (owner action, staging only)

1. **Free the service name.** In the Render dashboard, delete (or first rename) the
   existing `dragonfly-staging-frontend` **static site**. This releases the
   `dragonfly-staging-frontend.onrender.com` URL so the backend's
   `EYE_ALLOWED_ORIGINS` CORS origin keeps working unchanged.
2. **Create the web service.** New → Web Service → connect `DjMuepo/DragonFly`, branch
   `feature/real-ai-viewer-recovery`, then enter exactly the configuration table above
   (or apply `deployment/render.staging.yaml` as a blueprint).
3. **Deploy** and wait for the service to report **Live** (the first build takes several
   minutes: `npm ci` + Expo export).
4. **Verify from the repository:**

   ```bash
   cd eye-expo
   npm run verify:staging
   ```

   All 13 checks must PASS (every route returns `200 text/html` app shell; fallback files
   present; entry bundle served as JavaScript).
5. **Verify on device (iPhone):**
   - Open `https://dragonfly-staging-frontend.onrender.com/account`, sign in, then
     **refresh the browser** — the Account page must render (no blank screen, no
     `account.txt` download).
   - Open a saved project into the 3D Preview (`/snap/viewer`) and **refresh** — the
     viewer must restore the model, revisions and calibration (no `viewer.txt` download).
   - Note: on the free plan the first request after ~15 min idle can take up to ~1 min
     while the instance wakes.

No other service is touched: the staging geometry backend, production services, database
and saved projects are preserved.

## Rollback instructions

If the new web service misbehaves:

1. **Immediate rollback within the web service:** Render dashboard → the service →
   *Events* → redeploy the previous successful deploy (or Manual Deploy from the last
   known-good commit). The server is stateless, so rolling back is risk-free.
2. **Full rollback to static hosting** (restores the previous architecture, including its
   dashboard-state dependency):
   1. Delete the `dragonfly-staging-frontend` web service.
   2. Recreate the **Static Site**: name `dragonfly-staging-frontend`, root directory
      `eye-expo`, build command `npm ci && npm run build:web`, publish directory `dist`,
      env `EXPO_PUBLIC_GEOMETRY_API_BASE=https://dragonfly-staging-geometry-backend.onrender.com`.
   3. In *Redirects/Rewrites*, delete every rule, then add exactly one:
      Source `/*` → Destination `/index.html` → Action **Rewrite**. (The empty-200 bug
      came from this rule being misconfigured — it must be recreated correctly.)
   4. Manual Deploy → "Clear build cache & deploy", then run `npm run verify:staging`.
3. Either path keeps the same service URL, so no backend CORS or database change is ever
   required for rollback.

## Acceptance criteria

- `cd eye-expo && npm run verify:staging` → **13/13 PASS** against the live service.
- iPhone: browser refresh on Account and 3D Preview renders the app (no blank screen, no
  `.txt` download), with session, saved projects, revisions and calibrated dimensions
  intact.
