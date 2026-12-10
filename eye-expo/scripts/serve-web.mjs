/**
 * Lightweight production web server for the exported Expo web app.
 *
 * Why this exists: the staging frontend was hosted as a Render *static site*
 * whose SPA behaviour depended on a dashboard-managed Redirects/Rewrites rule.
 * Live diagnosis on 2026-12-09/10 showed that rule was misconfigured (every
 * extensionless path answered with an empty 200 response without a
 * Content-Type header -> blank screen and account.txt/viewer.txt download
 * prompts on iPhone Safari on refresh of /account and /snap/viewer), and that
 * dashboard state cannot be fixed or even inspected from this repository.
 *
 * This server removes that dependency entirely: SPA routing, MIME types and
 * caching are explicit, version-controlled code. It is dependency-free
 * (node:http only) and runs on Render's FREE web-service plan:
 *
 *   Build Command: npm ci && npm run build:web
 *   Start Command: npm run serve:web            (this file)
 *   Health check:  /healthz
 *
 * Request resolution (GET/HEAD only):
 *   1. exact file in dist/            -> served with correct MIME type
 *   2. <path>.html / <path>/index.html -> served (clean URLs, matches the
 *      spa-fallback.mjs artifact shape and Render's own resource resolution)
 *   3. extensionless path              -> 200 dist/index.html (SPA fallback;
 *      expo-router renders the screen, incl. dynamic routes /challenge/:id)
 *   4. missing path WITH extension     -> 404 text/plain (never masks a
 *      broken asset reference as HTML)
 *
 * Caching: content-hashed /_expo/* bundles are immutable for a year; HTML is
 * always revalidated so a redeploy is picked up immediately.
 *
 * Usage: node scripts/serve-web.mjs [distDir]   (PORT/HOST via environment)
 */
import { createServer } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { createGzip, constants as zlibConstants } from 'node:zlib';

const ROOT = resolve(import.meta.dirname, '..');
const DIST = resolve(ROOT, process.argv[2] || 'dist');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.wasm': 'application/wasm',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.obj': 'text/plain; charset=utf-8',
  '.mtl': 'text/plain; charset=utf-8',
  '.stl': 'model/stl',
  '.bin': 'application/octet-stream',
  '.hdr': 'application/octet-stream',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

const COMPRESSIBLE = /^(text\/|application\/(javascript|json|xml)|image\/svg\+xml|model\/gltf\+json)/;

if (!existsSync(join(DIST, 'index.html'))) {
  console.error(`serve-web: ${DIST}/index.html not found - run "npm run build:web" first`);
  process.exit(1);
}

/** Resolve a URL path to a file inside DIST, or null. Mirrors Render's resource resolution. */
function resolveResource(urlPath) {
  const candidate = resolve(DIST, `.${urlPath}`);
  if (candidate !== DIST && !candidate.startsWith(DIST + sep)) return null; // path traversal
  const tryFile = (p) => (existsSync(p) && statSync(p).isFile() ? p : null);
  if (urlPath.endsWith('/')) return tryFile(join(candidate, 'index.html'));
  return tryFile(candidate) || tryFile(`${candidate}.html`) || tryFile(join(candidate, 'index.html'));
}

function cacheControlFor(urlPath, file) {
  if (urlPath.startsWith('/_expo/')) return 'public, max-age=31536000, immutable'; // content-hashed
  if (file.endsWith('.html')) return 'no-cache';
  return 'public, max-age=3600';
}

function send(req, res, status, file, urlPath) {
  const type = MIME[extname(file)] || 'application/octet-stream';
  const size = statSync(file).size;
  const headers = {
    'Content-Type': type,
    'Cache-Control': cacheControlFor(urlPath, file),
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Accept-Encoding',
  };
  const acceptsGzip = /(^|[,\s])gzip($|[;,\s])/.test(req.headers['accept-encoding'] || '');
  const compress = acceptsGzip && COMPRESSIBLE.test(type) && size > 1024;
  if (req.method === 'HEAD') {
    res.writeHead(status, { ...headers, 'Content-Length': size });
    res.end();
    return;
  }
  if (compress) {
    res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip' });
    createReadStream(file).pipe(createGzip({ level: zlibConstants.Z_BEST_SPEED })).pipe(res);
    return;
  }
  res.writeHead(status, { ...headers, 'Content-Length': size });
  createReadStream(file).pipe(res);
}

const server = createServer((req, res) => {
  let urlPath;
  try {
    urlPath = decodeURIComponent(new URL(req.url || '/', 'http://local').pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  if (urlPath.includes('\0')) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
    res.end('Method Not Allowed');
    return;
  }
  if (urlPath === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : 'ok');
    return;
  }

  const file = resolveResource(urlPath === '/' ? '/index.html' : urlPath);
  if (file) {
    send(req, res, 200, file, urlPath);
    return;
  }
  // SPA fallback: extensionless paths (incl. dynamic routes like
  // /challenge/42) boot the app shell; expo-router renders the screen or its
  // +not-found page. Paths with a file extension are genuine 404s.
  const lastSegment = urlPath.slice(urlPath.lastIndexOf('/') + 1);
  if (!extname(lastSegment)) {
    send(req, res, 200, join(DIST, 'index.html'), '/index.html');
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
  res.end(req.method === 'HEAD' ? undefined : 'Not Found');
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : PORT;
  console.log(`serve-web: serving ${DIST} on http://${HOST}:${port} (SPA fallback enabled)`);
});
