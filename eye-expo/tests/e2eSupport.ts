/** Shared helpers for WebKit browser tests against the exported web build served by scripts/serve-web.mjs. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { webkit, type Page } from 'playwright-core';

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export const ROOT = resolve(import.meta.dirname, '..');
export const API_BASE = 'https://geometry.test';

export function buildExport(outDir: string, apiBase?: string) {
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
  // --clear: Metro's transform cache does not invalidate on EXPO_PUBLIC_* changes.
  const result = spawnSync('npx', ['expo', 'export', '--platform', 'web', '--output-dir', outDir.split('/').pop()!, '--clear'], { cwd: ROOT, stdio: 'inherit', env: env as NodeJS.ProcessEnv });
  assert(result.status === 0, 'expo export failed');
  assert(existsSync(join(outDir, 'index.html')), `export must produce ${outDir}/index.html`);
  const fallback = spawnSync('node', ['scripts/spa-fallback.mjs', outDir], { cwd: ROOT, stdio: 'inherit' });
  assert(fallback.status === 0, 'spa-fallback generation failed');
}

export function ensureWebkit() {
  if (existsSync(webkit.executablePath())) return;
  console.log('downloading WebKit browser for playwright-core ...');
  const result = spawnSync('npx', ['playwright-core', 'install', 'webkit'], { cwd: ROOT, stdio: 'inherit' });
  assert(result.status === 0, 'playwright-core install webkit failed');
}

/** Start the real production web server (scripts/serve-web.mjs) on a random port. */
export function startServeWeb(dist: string): Promise<{ port: number; child: ChildProcess }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('node', ['scripts/serve-web.mjs', dist], { cwd: ROOT, env: { ...process.env, PORT: '0', HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    const timer = setTimeout(() => rejectPromise(new Error(`serve-web did not start: ${output}`)), 15000);
    child.stdout!.on('data', (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/http:\/\/[^:]+:(\d+)/);
      if (match) { clearTimeout(timer); resolvePromise({ port: Number(match[1]), child }); }
    });
    child.on('exit', (code) => rejectPromise(new Error(`serve-web exited early (code ${code}): ${output}`)));
  });
}

export function waitForText(page: Page, text: string, timeout = 20000) {
  return page.waitForFunction((needle) => document.body.innerText.includes(needle), text, { timeout });
}

export function persistedState(page: Page): Promise<any> {
  return page.evaluate(() => {
    const raw = window.localStorage.getItem('dragonfly-alpha-result');
    return raw ? JSON.parse(raw).state : null;
  });
}

/** 1x1 opaque PNG, enough for <img> previews and file pickers. */
export const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
