/**
 * Browser regression tests for the exported web frontend.
 *
 * Covers the staging incident where refreshing /account returned "Not Found"
 * (missing SPA fallback) and later a blank screen (stale deploy):
 *  - direct URL navigation / browser refresh for deep routes,
 *  - the Render rewrite semantics (serve existing files, else /index.html),
 *  - session restoration after refresh,
 *  - reopening saved projects with calibration and revision history intact,
 *  - JS bundle loading from nested routes.
 *
 * Runs against a real `expo export` output in a WebKit browser (the engine
 * used by iPhone Chrome, where the incident was reported).
 *
 * Usage: npm run test:web
 *   - builds dist-e2e and dist-e2e-noenv (set EYE_E2E_REUSE_DIST=1 to reuse existing builds)
 *   - downloads the matching WebKit build on first run
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync, rmSync } from 'node:fs';
import { join, extname, resolve } from 'node:path';
import { webkit, devices, type BrowserContext, type Page } from 'playwright-core';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const ROOT = resolve(import.meta.dirname, '..');
const DIST = join(ROOT, 'dist-e2e');
const DIST_NOENV = join(ROOT, 'dist-e2e-noenv');
const API_BASE = 'https://geometry.test';

function buildExport(outDir: string, apiBase?: string) {
  if (process.env.EYE_E2E_REUSE_DIST === '1' && existsSync(join(outDir, 'index.html'))) {
    console.log(`reusing existing ${outDir} export`);
    return;
  }
  rmSync(outDir, { recursive: true, force: true });
  console.log(`exporting web build to ${outDir} (API base: ${apiBase || 'unset'}) ...`);
  const env: Record<string, string | undefined> = { ...process.env, CI: '1' };
  delete env.EXPO_PUBLIC_GEOMETRY_API_BASE;
  delete env.EXPO_PUBLIC_API_BASE;
  if (apiBase) env.EXPO_PUBLIC_GEOMETRY_API_BASE = apiBase;
  // --clear is required: Metro's transform cache does not invalidate on
  // EXPO_PUBLIC_* changes, which would silently bake stale env values.
  const result = spawnSync('npx', ['expo', 'export', '--platform', 'web', '--output-dir', outDir.split('/').pop()!, '--clear'], {
    cwd: ROOT,
    stdio: 'inherit',
    env: env as NodeJS.ProcessEnv,
  });
  assert(result.status === 0, 'expo export failed');
  assert(existsSync(join(outDir, 'index.html')), `export must produce ${outDir}/index.html`);
  // Apply the same post-export SPA fallback files the production build:web
  // pipeline ships, so the browser tests run against the deployed artifact.
  const fallback = spawnSync('node', ['scripts/spa-fallback.mjs', outDir], { cwd: ROOT, stdio: 'inherit' });
  assert(fallback.status === 0, 'spa-fallback generation failed');
}

function ensureWebkit() {
  if (existsSync(webkit.executablePath())) return;
  console.log('downloading WebKit browser for playwright-core ...');
  const result = spawnSync('npx', ['playwright-core', 'install', 'webkit'], { cwd: ROOT, stdio: 'inherit' });
  assert(result.status === 0, 'playwright-core install webkit failed');
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.css': 'text/css',
};

/** Mirrors Render static-site semantics: serve the file if it exists, otherwise apply the /* -> /index.html rewrite. */
function startRenderLikeServer(dist: string): Promise<{ port: number; close: () => void }> {
  const server = createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url || '/', 'http://local').pathname);
    let filePath = join(dist, urlPath);
    const exists = filePath.startsWith(dist) && existsSync(filePath) && statSync(filePath).isFile();
    if (!exists) filePath = join(dist, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] || 'application/octet-stream' });
    res.end(readFileSync(filePath));
  });
  return new Promise((resolveServer) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert(address && typeof address === 'object', 'server must listen on a port');
      resolveServer({ port: address.port, close: () => server.close() });
    });
  });
}

/** Start the real production web server (scripts/serve-web.mjs) on a random port. */
function startServeWeb(dist: string): Promise<{ port: number; child: ChildProcess }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('node', ['scripts/serve-web.mjs', dist], {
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

const user = { id: 'u1', email: 'tester@example.com', name: 'Tester' };
const projectSummary = { id: 'p1', name: 'Bottle', label: 'bottle', updated_at: 1760000000, cursor_index: 1, revision_count: 2, has_source_image: true };
const projectDetail = {
  ...projectSummary,
  revisions: [
    { id: 'r0', seq: 0, kind: 'generate', job_id: 'j0', provider_kind: 'ai', scale_status: 'unknown', model_name: 'bottle.glb', model_url: `${API_BASE}/files/bottle.glb`, stl_url: `${API_BASE}/files/bottle.stl`, available: true },
    { id: 'r1', seq: 1, kind: 'calibration', job_id: 'j1', provider_kind: 'calibration', change_kind: 'geometry', scale_status: 'calibrated', calibration: { axis: 'height', value_mm: 180, source_measurement: '180 mm tall' }, model_name: 'bottle-calibrated.glb', model_url: `${API_BASE}/files/bottle-calibrated.glb`, available: true },
  ],
};

async function mockBackend(context: BrowserContext) {
  // Never let the test touch real networks: block third-party scripts and model files.
  await context.route('https://unpkg.com/**', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: 'export {};' }));
  await context.route(`${API_BASE}/**`, (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname === '/v1/auth/me') return json({ ok: true, user, session_expires_at: Date.now() / 1000 + 3600 });
    if (url.pathname === '/v1/projects') return json({ ok: true, projects: [projectSummary] });
    if (url.pathname === '/v1/projects/p1' && route.request().method() === 'GET') return json({ ok: true, project: projectDetail });
    if (url.pathname === '/v1/projects/p1/cursor') return json({ ok: true });
    if (url.pathname.startsWith('/files/')) return route.fulfill({ status: 200, contentType: 'model/gltf-binary', body: 'glTF' });
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: `unmocked path ${url.pathname}` }) });
  });
}

function waitForText(page: Page, text: string, timeout = 20000) {
  return page.waitForFunction((needle) => document.body.innerText.includes(needle), text, { timeout });
}

function persistedState(page: Page): Promise<any> {
  return page.evaluate(() => {
    const raw = window.localStorage.getItem('dragonfly-alpha-result');
    return raw ? JSON.parse(raw).state : null;
  });
}

async function run() {
  buildExport(DIST, API_BASE);
  buildExport(DIST_NOENV);
  ensureWebkit();
  const { port, close } = await startRenderLikeServer(DIST);
  const base = `http://127.0.0.1:${port}`;

  // 0. Startup safety: a build with a missing backend env var must still boot
  //    and render screens (regression for the module-scope env crash that
  //    produced a blank white screen on every load).
  {
    const { port: noenvPort, close: closeNoenv } = await startRenderLikeServer(DIST_NOENV);
    const browser = await webkit.launch();
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto(`http://127.0.0.1:${noenvPort}/account`, { waitUntil: 'networkidle' });
    await waitForText(page, 'Account');
    const rootLen = await page.evaluate(() => (document.getElementById('root')?.innerHTML || '').length);
    assert(rootLen > 0, `app with missing env var must render, not blank out (page errors: ${pageErrors.join('; ')})`);
    console.log('PASS missing backend env var degrades gracefully instead of blanking the app');
    await browser.close();
    closeNoenv();
  }

  // 1. Render rewrite semantics: deep paths fall back to index.html, existing files are served as-is.
  const indexHtml = readFileSync(join(DIST, 'index.html'), 'utf8');
  const accountRes = await fetch(`${base}/account`);
  assert((await accountRes.text()) === indexHtml, 'deep route must be rewritten to index.html');
  const entryMatch = indexHtml.match(/src="(\/_expo\/[^"]+\.js)"/);
  assert(entryMatch, 'index.html must reference the hashed entry bundle by absolute path');
  const entryRes = await fetch(`${base}${entryMatch[1]}`);
  assert(entryRes.headers.get('content-type') === 'application/javascript', 'entry bundle must be served as JavaScript, not rewritten HTML');
  console.log('PASS rewrite semantics: deep links rewritten, bundles untouched');

  const browser = await webkit.launch();
  // iPhone Chrome (CriOS) uses the WebKit engine; emulate the reported device profile.
  const context = await browser.newContext({
    ...devices['iPhone 13'],
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.54 Mobile/15E148 Safari/604.1',
  });
  await mockBackend(context);

  try {
    // 2. Direct URL navigation to a deep route renders the screen (signed out).
    {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('response', (r) => { if (r.status() >= 400 && r.url().startsWith(base)) errors.push(`HTTP ${r.status()} ${r.url()}`); });
      await page.goto(`${base}/account`, { waitUntil: 'networkidle' });
      await waitForText(page, 'Sign up');
      assert(errors.length === 0, `deep link must load without errors: ${errors.join('; ')}`);
      const rootLen = await page.evaluate(() => (document.getElementById('root')?.innerHTML || '').length);
      assert(rootLen > 0, 'deep link must render content, not a blank page');
      console.log('PASS direct navigation to /account renders (no blank screen)');
      await page.close();
    }

    // 3. JS bundles load from a nested route (absolute asset paths).
    {
      const page = await context.newPage();
      const jsResponses: { url: string; status: number; type: string }[] = [];
      page.on('response', (r) => { if (r.url().includes('/_expo/')) jsResponses.push({ url: r.url(), status: r.status(), type: r.headers()['content-type'] || '' }); });
      await page.goto(`${base}/snap/viewer`, { waitUntil: 'networkidle' });
      await waitForText(page, '3D Preview');
      assert(jsResponses.length > 0, 'nested route must load the exported bundles');
      for (const r of jsResponses) assert(r.status === 200 && r.type.includes('javascript'), `bundle must load as JS from nested route: ${r.url} -> ${r.status} ${r.type}`);
      console.log('PASS nested route /snap/viewer loads bundles with correct type');
      await page.close();
    }

    // 3b. The same deep-route refresh scenario through the REAL production
    //     web server (scripts/serve-web.mjs) that staging now runs on Render,
    //     covering the live incident end-to-end in the iPhone WebKit profile.
    {
      const { port: servePort, child } = await startServeWeb('dist-e2e');
      const serveBase = `http://127.0.0.1:${servePort}`;
      try {
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('response', (r) => { if (r.status() >= 400 && r.url().startsWith(serveBase)) errors.push(`HTTP ${r.status()} ${r.url()}`); });
        await page.goto(`${serveBase}/account`, { waitUntil: 'networkidle' });
        await waitForText(page, 'Sign up');
        await page.reload({ waitUntil: 'networkidle' });
        await waitForText(page, 'Sign up');
        await page.goto(`${serveBase}/snap/viewer`, { waitUntil: 'networkidle' });
        await waitForText(page, '3D Preview');
        await page.reload({ waitUntil: 'networkidle' });
        await waitForText(page, '3D Preview');
        // Query parameters must survive direct navigation AND refresh.
        await page.goto(`${serveBase}/snap/viewer?projectId=p1&revision=2`, { waitUntil: 'networkidle' });
        await waitForText(page, '3D Preview');
        assert(new URL(page.url()).search === '?projectId=p1&revision=2', `query params must survive direct navigation, got "${new URL(page.url()).search}"`);
        await page.reload({ waitUntil: 'networkidle' });
        await waitForText(page, '3D Preview');
        assert(new URL(page.url()).search === '?projectId=p1&revision=2', `query params must survive refresh, got "${new URL(page.url()).search}"`);
        assert(errors.length === 0, `serve-web refresh must load without errors: ${errors.join('; ')}`);
        console.log('PASS serve-web: refresh on /account and /snap/viewer renders in WebKit (query params preserved)');
        await page.close();
      } finally {
        child.kill();
      }
    }

    // 4. Session restoration: a stored session survives direct navigation and refresh.
    {
      const page = await context.newPage();
      await page.addInitScript(() => {
        if (!window.sessionStorage.getItem('dragonfly.session-token')) {
          window.sessionStorage.setItem('dragonfly.session-token', 'tok_regression');
        }
      });
      await page.goto(`${base}/account`, { waitUntil: 'networkidle' });
      await waitForText(page, 'Signed in as');
      await waitForText(page, user.email);
      await waitForText(page, 'Bottle');
      console.log('PASS auth + saved projects restored on direct navigation');

      await page.reload({ waitUntil: 'networkidle' });
      await waitForText(page, 'Signed in as');
      await waitForText(page, 'Bottle');
      console.log('PASS auth + saved projects restored after browser refresh');

      // 5. Reopening a saved project keeps revisions and calibration intact.
      await page.getByText('Open', { exact: true }).click();
      await page.waitForURL('**/snap/viewer', { timeout: 20000 });
      await page.waitForFunction(() => {
        const raw = window.localStorage.getItem('dragonfly-alpha-result');
        return raw ? JSON.parse(raw).state?.projectId === 'p1' : false;
      }, undefined, { timeout: 20000 });
      let state = await persistedState(page);
      assert(state.modelHistory?.length === 2, 'reopened project must keep both revisions');
      assert(state.modelHistoryIndex === 1, 'reopened project must keep the saved revision cursor');
      assert(state.modelHistory[1]?.calibration?.value_mm === 180, 'calibrated dimensions must survive reopen');
      console.log('PASS saved project reopened with revision history and calibration');

      // 6. Refreshing the viewer deep route keeps route, session and model data.
      await page.reload({ waitUntil: 'networkidle' });
      await waitForText(page, '3D Preview');
      assert(new URL(page.url()).pathname === '/snap/viewer', 'refresh must stay on the deep route');
      state = await persistedState(page);
      assert(state.projectId === 'p1' && state.modelHistory?.length === 2, 'model history must survive refresh');
      assert(state.modelHistory[1]?.calibration?.value_mm === 180, 'calibration must survive refresh');
      const token = await page.evaluate(() => window.sessionStorage.getItem('dragonfly.session-token'));
      assert(token === 'tok_regression', 'session token must survive refresh');
      console.log('PASS refresh on /snap/viewer keeps route, session, revisions and calibration');
      await page.close();
    }
  } finally {
    await browser.close();
    close();
  }
  console.log('web refresh regression PASS');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
