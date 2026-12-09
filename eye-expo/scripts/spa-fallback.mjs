/**
 * Post-export SPA fallback generator for Render static hosting.
 *
 * The Expo Router single-output export produces only dist/index.html, which
 * makes every deep link (/account, /snap/viewer, ...) depend entirely on the
 * host's /* -> /index.html rewrite rule. The staging incident on
 * dragonfly-staging-frontend.onrender.com showed what happens when that rule
 * is misconfigured at the service level: Render answered every extensionless
 * path with an empty `200` response without a Content-Type header, so iPhone
 * Safari rendered a blank page and offered an `account.txt` / `viewer.txt`
 * download instead of the app.
 *
 * This script makes every concrete route a *real resource* in the publish
 * directory, because Render always serves existing resources before applying
 * any redirect/rewrite rule (https://render.com/docs/redirects-rewrites):
 *   - <route>.html        (clean-URL lookup used by Render for /<route>)
 *   - <route>/index.html  (directory-index lookup used for /<route>/ and
 *                          /<route>/index)
 *   - 404.html            (Render's custom not-found page, so unknown and
 *                          dynamic paths still boot the app when no catch-all
 *                          rewrite rule exists)
 *
 * Routes are derived from the app/ directory at build time: every screen file
 * except layouts (_layout.tsx), special files (+not-found, +html, ...) and
 * dynamic segments ([id], [slug], ...). Dynamic routes cannot be materialised
 * as files and still require the /* -> /index.html rewrite rule.
 *
 * Usage: node scripts/spa-fallback.mjs [distDir]
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const APP_DIR = join(ROOT, 'app');
const dist = resolve(ROOT, process.argv[2] || 'dist');

if (!existsSync(join(dist, 'index.html'))) {
  console.error(`spa-fallback: ${dist}/index.html not found - run "expo export --platform web" first`);
  process.exit(1);
}

/** Collect concrete (non-dynamic) route paths from the app/ router directory. */
function collectRoutes(appDir) {
  const routes = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry.startsWith('(') || entry.startsWith('[') || entry.startsWith('+')) continue;
        walk(full, prefix ? `${prefix}/${entry}` : entry);
        continue;
      }
      if (!/\.(tsx|ts|jsx|js)$/.test(entry)) continue;
      const name = entry.replace(/\.(tsx|ts|jsx|js)$/, '');
      if (name === '_layout' || name.startsWith('+') || name.includes('[')) continue;
      const route = name === 'index' ? prefix : prefix ? `${prefix}/${name}` : name;
      if (route) routes.push(route);
    }
  };
  walk(appDir, '');
  return [...new Set(routes)].sort();
}

const indexHtml = readFileSync(join(dist, 'index.html'));
const routes = collectRoutes(APP_DIR);
const written = [];

for (const route of routes) {
  const htmlFile = join(dist, `${route}.html`);
  const dirIndex = join(dist, route, 'index.html');
  for (const target of [htmlFile, dirIndex]) {
    if (existsSync(target)) continue; // keep real prerendered pages if present
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, indexHtml);
    written.push(target.slice(dist.length + 1));
  }
}

const notFound = join(dist, '404.html');
if (!existsSync(notFound)) {
  writeFileSync(notFound, indexHtml);
  written.push('404.html');
}

console.log(`spa-fallback: ${routes.length} concrete routes, wrote ${written.length} fallback files into ${dist}`);
