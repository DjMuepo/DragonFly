/**
 * Regression tests for scripts/serve-web.mjs - the version-controlled web
 * server that replaces Render static-site hosting for the staging frontend.
 *
 * Covers the ACTUAL live failure observed on
 * dragonfly-staging-frontend.onrender.com (2026-12-09/10): browser refresh /
 * direct navigation on /account and /snap/viewer answered with an empty 200
 * response without a Content-Type header, which iPhone Safari rendered as a
 * blank page with an account.txt / viewer.txt download prompt.
 *
 * The test spawns the real production entrypoint (node scripts/serve-web.mjs)
 * against the real `npm run build:web` artifact and asserts the HTTP
 * behaviour end-to-end: status, Content-Type, caching, HTML delivery, bundle
 * MIME types, SPA fallback for dynamic routes, 404 semantics for assets,
 * path-traversal protection, HEAD and compression.
 *
 * Usage: npm run test:serve   (set EYE_E2E_REUSE_DIST=1 to reuse ./dist)
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist');

function buildDist() {
  if (process.env.EYE_E2E_REUSE_DIST === '1' && existsSync(join(DIST, 'index.html'))) {
    console.log('reusing existing ./dist export');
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

function startServer(): Promise<{ port: number; child: ChildProcess }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('node', ['scripts/serve-web.mjs', 'dist'], {
      cwd: ROOT,
      env: { ...process.env, PORT: '0', HOST: '127.0.0.1' },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    const timer = setTimeout(() => rejectPromise(new Error(`serve-web did not start: ${output}`)), 15000);
    child.stdout!.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/http:\/\/[^:]+:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolvePromise({ port: Number(match[1]), child });
      }
    });
    child.on('exit', (code) => rejectPromise(new Error(`serve-web exited early (code ${code}): ${output}`)));
  });
}

async function expectHtmlApp(base: string, path: string, entryPath: string) {
  const res = await fetch(`${base}${path}`);
  const contentType = res.headers.get('content-type') || '';
  const disposition = res.headers.get('content-disposition');
  const body = await res.text();
  assert(res.status === 200, `${path} must return 200, got ${res.status}`);
  assert(contentType.includes('text/html'), `${path} must be served as text/html, got "${contentType}" (this is the blank-screen/.txt-download bug)`);
  assert(!disposition, `${path} must not carry Content-Disposition, got "${disposition}"`);
  assert(body.length > 0, `${path} must have a non-empty HTML body`);
  assert(body.includes('<div id="root">'), `${path} must deliver the app shell HTML`);
  assert(body.includes(entryPath), `${path} HTML must reference the hashed entry bundle ${entryPath}`);
  assert((res.headers.get('cache-control') || '') === 'no-cache', `${path} HTML must be no-cache so redeploys are picked up, got "${res.headers.get('cache-control')}"`);
}

/** Raw HTTP GET so we can observe Content-Encoding before fetch() decompresses. */
function rawGet(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpGet({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolvePromise({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', rejectPromise);
  });
}

async function run() {
  buildDist();

  const indexHtml = readFileSync(join(DIST, 'index.html'), 'utf8');
  const entryMatch = indexHtml.match(/src="(\/_expo\/[^"]+\.js)"/);
  assert(entryMatch, 'index.html must reference the hashed entry bundle by absolute path');
  const entryPath = entryMatch[1];

  const { port, child } = await startServer();
  const base = `http://127.0.0.1:${port}`;
  try {
    // THE live regression: refresh/direct navigation on every concrete route.
    for (const route of ['/', '/account', '/account/', '/account/index', '/snap/viewer', '/snap/viewer/', '/home', '/onboarding', '/onboarding/profile', '/index.html', '/account.html']) {
      await expectHtmlApp(base, route, entryPath);
    }
    console.log('PASS concrete-route refresh serves the app shell as text/html');

    // Dynamic routes and unknown extensionless paths boot the app (SPA fallback).
    await expectHtmlApp(base, '/challenge/42', entryPath);
    await expectHtmlApp(base, '/design/some-slug', entryPath);
    await expectHtmlApp(base, '/nonexistent-xyz-12345', entryPath);
    console.log('PASS dynamic and unknown extensionless routes fall back to the app shell');

    // Query strings never change resolution: routes still get the app shell
    // and assets still resolve, so ?projectId=... / cache-buster URLs survive
    // direct navigation and refresh.
    await expectHtmlApp(base, '/account?tab=profile', entryPath);
    await expectHtmlApp(base, '/snap/viewer?projectId=p1&revision=2', entryPath);
    console.log('PASS query parameters do not break route resolution');

    // Hashed bundle: correct MIME type and immutable caching.
    const bundle = await fetch(`${base}${entryPath}`);
    assert(bundle.status === 200, `entry bundle must return 200, got ${bundle.status}`);
    assert((bundle.headers.get('content-type') || '').includes('javascript'), `entry bundle must be served as JavaScript, got "${bundle.headers.get('content-type')}"`);
    assert((bundle.headers.get('cache-control') || '') === 'public, max-age=31536000, immutable', 'hashed /_expo bundle must be immutable');
    const bundleWithQuery = await fetch(`${base}${entryPath}?v=1`);
    assert(bundleWithQuery.status === 200 && (bundleWithQuery.headers.get('content-type') || '').includes('javascript'), 'bundle with a query string must still resolve as JavaScript');
    console.log('PASS entry bundle served as JavaScript with immutable caching');

    // Model artifacts (GLB/STL): correct model MIME types when present, and a
    // plain 404 - never the HTML app shell - when missing, so frontend SPA
    // routing can never corrupt a model download or export.
    const fixtureDir = join(DIST, '__model-fixtures__');
    mkdirSync(fixtureDir, { recursive: true });
    try {
      writeFileSync(join(fixtureDir, 'bottle.glb'), Buffer.from('glTF\u0002fixture'));
      writeFileSync(join(fixtureDir, 'bottle.stl'), Buffer.from('solid fixture\nendsolid fixture\n'));
      const glb = await fetch(`${base}/__model-fixtures__/bottle.glb`);
      assert(glb.status === 200 && glb.headers.get('content-type') === 'model/gltf-binary', `GLB must be served as model/gltf-binary, got ${glb.status} ${glb.headers.get('content-type')}`);
      assert(!glb.headers.get('content-disposition'), 'GLB must not carry Content-Disposition');
      const stl = await fetch(`${base}/__model-fixtures__/bottle.stl`);
      assert(stl.status === 200 && stl.headers.get('content-type') === 'model/stl', `STL must be served as model/stl, got ${stl.status} ${stl.headers.get('content-type')}`);
      for (const missingModel of ['/__model-fixtures__/missing.glb', '/exports/missing.stl']) {
        const res = await fetch(`${base}${missingModel}`);
        const type = res.headers.get('content-type') || '';
        assert(res.status === 404 && !type.includes('text/html'), `${missingModel} must 404 plainly, got ${res.status} ${type}`);
      }
    } finally {
      rmSync(fixtureDir, { recursive: true, force: true });
    }
    console.log('PASS GLB/STL served with model MIME types; missing models 404 plainly');

    // Missing assets are genuine 404s, never masked as HTML.
    for (const missing of ['/missing.png', '/_expo/static/js/web/entry-0000000000000000.js', '/favicon-does-not-exist.ico']) {
      const res = await fetch(`${base}${missing}`);
      assert(res.status === 404, `${missing} must 404, got ${res.status}`);
      assert(!((res.headers.get('content-type') || '').includes('text/html')), `${missing} must not be masked as HTML`);
    }
    console.log('PASS missing assets return plain 404');

    // Path traversal must never leak files outside dist/.
    for (const evil of ['/../package.json', '/%2e%2e/package.json', '/..%2f..%2fpackage.json']) {
      const res = await rawGet(port, evil, {});
      const text = res.body.toString();
      assert(!text.includes('"dependencies"'), `${evil} must not leak package.json`);
      assert(res.status === 200 || res.status === 404 || res.status === 400, `${evil} unexpected status ${res.status}`);
    }
    console.log('PASS path traversal is contained');

    // HEAD support (Safari/preload probes) and method restrictions.
    const head = await fetch(`${base}/account`, { method: 'HEAD' });
    assert(head.status === 200 && (head.headers.get('content-type') || '').includes('text/html'), 'HEAD /account must mirror GET headers');
    assert((await head.text()).length === 0, 'HEAD must have no body');
    const post = await fetch(`${base}/account`, { method: 'POST' });
    assert(post.status === 405, `POST must 405, got ${post.status}`);
    console.log('PASS HEAD and 405 semantics');

    // gzip negotiation for the large entry bundle.
    const gz = await rawGet(port, entryPath, { 'accept-encoding': 'gzip' });
    assert(gz.headers['content-encoding'] === 'gzip', 'bundle must be gzip-compressed when the client accepts gzip');
    assert(gunzipSync(gz.body).length > gz.body.length, 'gzip body must inflate');
    const identity = await rawGet(port, entryPath, { 'accept-encoding': 'identity' });
    assert(identity.headers['content-encoding'] === undefined, 'identity requests must not be compressed');
    console.log('PASS gzip negotiation');

    // Render health check endpoint.
    const health = await fetch(`${base}/healthz`);
    assert(health.status === 200 && (await health.text()) === 'ok', '/healthz must return 200 ok');
    console.log('PASS /healthz');
  } finally {
    child.kill();
  }

  console.log('serve-web regression PASS');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
