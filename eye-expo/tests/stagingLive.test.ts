/**
 * Live staging HTTP verification for the deployed Render frontend.
 *
 * Local tests (renderHttp.test.ts, webRefresh.test.ts) simulate Render's
 * hosting semantics, but the December 2026 staging incident proved that a
 * simulation cannot stand in for the real service: the dashboard-created
 * dragonfly-staging-frontend site had a misconfigured catch-all rule that
 * answered every extensionless path with an empty 200 response without a
 * Content-Type header. Browser refresh on /account and /snap/viewer produced
 * a blank white screen and account.txt / viewer.txt download prompts on
 * iPhone Safari, while every local simulation passed.
 *
 * This script asserts the ACTUAL HTTP responses of the live service:
 * status, Content-Type, Content-Disposition, redirects and HTML delivery for
 * the app routes, plus the hashed entry bundle. Run it after every staging
 * deploy and after changing Redirects/Rewrites in the Render dashboard:
 *
 *   npm run verify:staging
 *   STAGING_FRONTEND_URL=https://other.onrender.com npm run verify:staging
 *
 * It fails loudly with remediation instructions when the live service is
 * still misconfigured.
 */

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const BASE = (process.env.STAGING_FRONTEND_URL || 'https://dragonfly-staging-frontend.onrender.com').replace(/\/$/, '');

const ROUTES = [
  '/',
  '/account',
  '/account/',
  '/account/index',
  '/snap/viewer',
  '/snap/viewer/',
  '/home',
  '/onboarding',
  '/onboarding/profile',
];

type CheckResult = { path: string; ok: boolean; detail: string };

async function checkRoute(path: string): Promise<CheckResult> {
  try {
    const res = await fetch(`${BASE}${path}`, { redirect: 'follow', headers: { 'cache-control': 'no-cache' } });
    const contentType = res.headers.get('content-type') || '';
    const disposition = res.headers.get('content-disposition') || '';
    const body = await res.text();
    const problems: string[] = [];
    if (res.status !== 200) problems.push(`status ${res.status} (expected 200)`);
    if (!contentType.includes('text/html')) problems.push(`Content-Type "${contentType || '(missing)'}" (expected text/html; empty/missing is the blank-screen + .txt-download bug)`);
    if (disposition) problems.push(`unexpected Content-Disposition "${disposition}"`);
    if (body.length === 0) problems.push('empty body');
    if (!body.includes('<div id="root">')) problems.push('body is not the app shell HTML');
    if (!/src="\/_expo\/[^"]+\.js"/.test(body)) problems.push('HTML does not reference the hashed entry bundle');
    return problems.length === 0
      ? { path, ok: true, detail: `200 ${contentType}, ${body.length} bytes` }
      : { path, ok: false, detail: problems.join('; ') };
  } catch (error) {
    return { path, ok: false, detail: `request failed: ${(error as Error).message}` };
  }
}

async function run() {
  console.log(`verifying live staging frontend at ${BASE}\n`);
  const results: CheckResult[] = [];
  for (const route of ROUTES) results.push(await checkRoute(route));

  // The entry bundle referenced by the live index.html must be served as JS.
  let bundleResult: CheckResult = { path: '(entry bundle)', ok: false, detail: 'index.html unreadable' };
  try {
    const indexRes = await fetch(`${BASE}/`, { headers: { 'cache-control': 'no-cache' } });
    const match = (await indexRes.text()).match(/src="(\/_expo\/[^"]+\.js)"/);
    if (match) {
      const bundleRes = await fetch(`${BASE}${match[1]}`, { headers: { 'cache-control': 'no-cache' } });
      const type = bundleRes.headers.get('content-type') || '';
      bundleResult =
        bundleRes.status === 200 && type.includes('javascript')
          ? { path: match[1], ok: true, detail: `200 ${type}` }
          : { path: match[1], ok: false, detail: `status ${bundleRes.status}, Content-Type "${type}"` };
    } else {
      bundleResult = { path: '(entry bundle)', ok: false, detail: 'live index.html does not reference a hashed entry bundle' };
    }
  } catch (error) {
    bundleResult = { path: '(entry bundle)', ok: false, detail: `request failed: ${(error as Error).message}` };
  }
  results.push(bundleResult);

  let failed = 0;
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.path} - ${r.detail}`);
    if (!r.ok) failed++;
  }

  if (failed > 0) {
    console.error(
      `\n${failed} live staging check(s) FAILED.\n\n` +
        'If deep routes return an empty 200 without a Content-Type header, the\n' +
        'Render service has a misconfigured Redirect/Rewrite rule. Fix it in the\n' +
        'Render dashboard for the STATIC SITE serving this URL:\n' +
        '  1. Open the service -> Redirects/Rewrites tab.\n' +
        '  2. Delete every existing rule.\n' +
        '  3. Add exactly one rule: Source "/*", Destination "/index.html", Action "Rewrite".\n' +
        '  4. Save, then run Manual Deploy -> "Clear build cache & deploy" from the branch under test.\n' +
        '  5. Re-run: npm run verify:staging\n',
    );
    process.exit(1);
  }
  console.log('\nlive staging verification PASS');
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
