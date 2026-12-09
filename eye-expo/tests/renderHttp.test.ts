/**
 * HTTP-level regression tests for the exported web frontend on Render-like
 * static hosting.
 *
 * Covers the live staging incident where browser refresh on /account and
 * /snap/viewer returned an empty `200` response with no Content-Type header
 * (iPhone Safari showed a blank page and offered account.txt / viewer.txt
 * downloads). Unlike the browser tests in webRefresh.test.ts, these tests
 * assert the actual HTTP responses - status codes, Content-Type headers and
 * HTML delivery - under the hosting semantics documented by Render
 * (https://render.com/docs/redirects-rewrites):
 *
 *  1. resource-first serving with the correct /* -> /index.html rewrite rule
 *     (how production dragonfly-frontend is configured),
 *  2. resource-first serving with NO rules at all (clean URLs + 404.html,
 *     what the fallback files produced by scripts/spa-fallback.mjs must
 *     survive if the catch-all rule is deleted instead of fixed),
 *  3. the broken staging behaviour (empty 200, no Content-Type for anything
 *     that is not an exact file match), verifying deployment integrity of the
 *     exact-path resources and documenting why the Render dashboard rule must
 *     be fixed for dynamic routes.
 *
 * Usage: npm run test:http   (set EYE_E2E_REUSE_DIST=1 to reuse ./dist)
 */
import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.css': 'text/css',
};

function buildDist() {
  if (process.env.EYE_E2E_REUSE_DIST === '1' && existsSync(join(DIST, 'index.html'))) {
    console.log('reusing existing ./dist export');
    // The fallback generator is idempotent and cheap - always re-apply it so a
    // reused dist still matches the production build:web artifact.
    const fallback = spawnSync('node', ['scripts/spa-fallback.mjs', 'dist'], { cwd: ROOT, stdio: 'inherit' });
    assert(fallback.status === 0, 'spa-fallback must succeed');
    return;
  }
  console.log('building production web artifact via npm run build:web ...');
  const result = spawnSync('npm', ['run', 'build:web'], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, CI: '1', EXPO_PUBLIC_GEOMETRY_API_BASE: 'https://geometry.test' } as NodeJS.ProcessEnv,
  });
  assert(result.status === 0, 'npm run build:web failed');
}

type ServerMode = 'rewrite' | 'no-rules' | 'broken-rule';

/** Resolve a request path to an existing file the way Render resolves resources. */
function resolveResource(dist: string, urlPath: string): string | null {
  const safe = join(dist, urlPath);
  if (!safe.startsWith(dist)) return null;
  const tryFile = (p: string) => (existsSync(p) && statSync(p).isFile() ? p : null);
  if (urlPath.endsWith('/')) return tryFile(join(safe, 'index.html'));
  return tryFile(safe) || tryFile(`${safe}.html`) || tryFile(join(safe, 'index.html'));
}

function startServer(dist: string, mode: ServerMode): Promise<{ port: number; close: () => void }> {
  const server: Server = createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url || '/', 'http://local').pathname);
    if (mode === 'broken-rule') {
      // Live staging bug reproduction: only exact file paths are served; every
      // other path hits the misconfigured rule and returns an empty 200 with
      // no Content-Type header (observed on dragonfly-staging-frontend).
      const exact = join(dist, urlPath === '/' ? 'index.html' : urlPath);
      if (exact.startsWith(dist) && existsSync(exact) && statSync(exact).isFile()) {
        res.writeHead(200, { 'Content-Type': MIME[extname(exact)] || 'application/octet-stream' });
        res.end(readFileSync(exact));
        return;
      }
      res.writeHead(200, { 'Content-Length': '0' });
      res.end();
      return;
    }
    const file = resolveResource(dist, urlPath);
    if (file) {
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
      res.end(readFileSync(file));
      return;
    }
    if (mode === 'rewrite') {
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(readFileSync(join(dist, 'index.html')));
      return;
    }
    // no-rules: Render serves the custom 404.html page with a 404 status.
    const notFound = join(dist, '404.html');
    if (existsSync(notFound)) {
      res.writeHead(404, { 'Content-Type': MIME['.html'] });
      res.end(readFileSync(notFound));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });
  return new Promise((resolveServer) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert(address && typeof address === 'object', 'server must listen on a port');
      resolveServer({ port: address.port, close: () => server.close() });
    });
  });
}

const APP_ROUTES = [
  '/account',
  '/account/',
  '/account/index',
  '/snap/viewer',
  '/snap/viewer/',
  '/home',
  '/onboarding',
  '/onboarding/profile',
];

async function expectHtmlApp(base: string, path: string, entryPath: string, expectedStatus = 200) {
  const res = await fetch(`${base}${path}`);
  const contentType = res.headers.get('content-type') || '';
  const disposition = res.headers.get('content-disposition');
  const body = await res.text();
  assert(res.status === expectedStatus, `${path} must return ${expectedStatus}, got ${res.status}`);
  assert(contentType.includes('text/html'), `${path} must be served as text/html, got "${contentType}" (this is the blank-screen/.txt-download bug)`);
  assert(!disposition, `${path} must not carry Content-Disposition, got "${disposition}"`);
  assert(body.length > 0, `${path} must have a non-empty HTML body`);
  assert(body.includes('<div id="root">'), `${path} must deliver the app shell HTML`);
  assert(body.includes(entryPath), `${path} HTML must reference the hashed entry bundle ${entryPath}`);
}

async function run() {
  buildDist();

  // Artifact shape: every concrete route must be materialised as real files.
  for (const file of ['index.html', '404.html', 'account.html', 'account/index.html', 'snap/viewer.html', 'snap/viewer/index.html', 'home.html', 'onboarding.html', 'onboarding/profile.html']) {
    assert(existsSync(join(DIST, file)), `dist/${file} must exist so /${file.replace(/(\/)?index\.html$|\.html$/, '')} is a real resource on Render`);
  }
  const indexHtml = readFileSync(join(DIST, 'index.html'), 'utf8');
  const entryMatch = indexHtml.match(/src="(\/_expo\/[^"]+\.js)"/);
  assert(entryMatch, 'index.html must reference the hashed entry bundle by absolute path');
  const entryPath = entryMatch[1];
  console.log('PASS artifact contains per-route fallback HTML files and 404.html');

  // 1. Correct rewrite rule configured (production behaviour).
  {
    const { port, close } = await startServer(DIST, 'rewrite');
    const base = `http://127.0.0.1:${port}`;
    try {
      await expectHtmlApp(base, '/', entryPath);
      for (const route of APP_ROUTES) await expectHtmlApp(base, route, entryPath);
      await expectHtmlApp(base, '/challenge/42', entryPath); // dynamic route via rewrite
      const bundle = await fetch(`${base}${entryPath}`);
      assert(bundle.status === 200 && (bundle.headers.get('content-type') || '').includes('javascript'), 'entry bundle must be served as JavaScript');
      console.log('PASS rewrite-rule hosting serves HTML for every route and JS for bundles');
    } finally {
      close();
    }
  }

  // 2. No rules at all: fallback files must carry every concrete route via
  //    Render's clean-URL/directory-index resolution; unknown paths get the
  //    404.html app shell (status 404, but the app still boots).
  {
    const { port, close } = await startServer(DIST, 'no-rules');
    const base = `http://127.0.0.1:${port}`;
    try {
      await expectHtmlApp(base, '/', entryPath);
      for (const route of APP_ROUTES) await expectHtmlApp(base, route, entryPath);
      await expectHtmlApp(base, '/challenge/42', entryPath, 404);
      console.log('PASS no-rules hosting still serves every concrete route as HTML (clean URLs + 404.html)');
    } finally {
      close();
    }
  }

  // 3. Broken staging rule (the live incident): exact-path resources must
  //    still be intact. Extensionless deep links cannot be rescued from the
  //    publish directory in this mode - fixing the dashboard rule is the only
  //    complete remedy, which is why tests/stagingLive.test.ts verifies the
  //    real staging service after deployment.
  {
    const { port, close } = await startServer(DIST, 'broken-rule');
    const base = `http://127.0.0.1:${port}`;
    try {
      await expectHtmlApp(base, '/', entryPath);
      await expectHtmlApp(base, '/index.html', entryPath);
      await expectHtmlApp(base, '/account.html', entryPath);
      await expectHtmlApp(base, '/account/index.html', entryPath);
      await expectHtmlApp(base, '/snap/viewer.html', entryPath);
      const bundle = await fetch(`${base}${entryPath}`);
      assert(bundle.status === 200 && (bundle.headers.get('content-type') || '').includes('javascript'), 'entry bundle must survive the broken rule as an exact path');
      const broken = await fetch(`${base}/account`);
      assert(broken.status === 200 && !broken.headers.get('content-type') && (await broken.text()).length === 0, 'broken-rule simulation must reproduce the live empty-200 symptom');
      console.log('PASS broken-rule simulation: exact resources intact, live symptom reproduced (dashboard rule fix required)');
    } finally {
      close();
    }
  }

  console.log('render http regression PASS');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
