/**
 * WHO RUNS THIS: developers and AI sessions working on this repo. The app
 * never ships it and no user ever sees it.
 *
 * WHAT IT PROVES: the website build's service worker really carries the app
 * through an offline reload (#456). Unit tests cover registration only, so this
 * harness is the only place that answers, against system Chrome and a real
 * production build: (1) does the hashed bundle reach Cache Storage at all, on a
 * root deployment and on a GitHub-Pages subpath; (2) once only the browser
 * context is offline, is the document, the JS and the CSS really answered by
 * the worker from Cache Storage, with the right MIME types; (3) is the offline
 * app operable — files import, the timeline plays; (4) does a missing script,
 * image, external or foreign request get an honest failure instead of
 * index.html; (5) does the worker keep to its own scope — another same-origin
 * app's pages and caches stay untouched; (6) does a new worker version replace
 * the old cache; (7) do the desktop-shell gate and the dev server still
 * register nothing; (8) do several PathBlenders on one origin keep apart —
 * /A/ and /B/ with different builds and with the same build, nested scopes
 * (/ and /PathBlender/, /A/ and /A/sub/), and a version upgrade of one path
 * alone — so that no deployment deletes another's cache or an unrelated
 * pb-notes-v1, and each still opens offline with its own document (#475).
 *
 * It cannot pass by accident through the HTTP cache: the embedded static server
 * sends `Cache-Control: no-store`, the HTTP cache is disabled over CDP, and
 * every offline phase asserts the server saw zero requests. Only Cache Storage
 * can satisfy an offline load here. Offline is emulated on the browser context
 * only; system network and browser settings are never touched.
 *
 * The multi-scope checks find a worker's cache by what it holds, not by a
 * fixed spelling, so the same checks show the old worker deleting its
 * neighbour and the new one keeping it.
 *
 * Usage: VITE_VIEWER_ONLY=1 npm run build -w @pathblender/web
 *        node scripts/pwa-offline-check.mjs                # root + /PathBlender/ subpath, then the multi-scope matrix
 *        node scripts/pwa-offline-check.mjs --mount /PathBlender/ --label after --out evidence.json
 *        node scripts/pwa-offline-check.mjs --matrix       # the multi-scope matrix alone
 *        node scripts/pwa-offline-check.mjs --dev http://127.0.0.1:5199/   # dev server registers nothing
 * System Chrome is used through the channel when present (no 150 MB download).
 * Exits non-zero on any failed check.
 */
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { writeFileSync } from 'node:fs';

const DIST = fileURLToPath(new URL('../packages/web/dist/', import.meta.url));
const SAMPLES = resolve(process.cwd(), 'samples');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain', '.md': 'text/markdown', '.woff2': 'font/woff2', '.map': 'application/json',
};
/** A second app on the same origin, outside PathBlender's own files. */
const OTHER = '/OtherApp/';

const { values: args } = parseArgs({
  options: {
    mount: { type: 'string', multiple: true },
    matrix: { type: 'boolean' },
    label: { type: 'string', default: 'run' },
    out: { type: 'string' },
    dev: { type: 'string' },
  },
});
const mounts = args.dev || args.matrix ? [] : (args.mount?.length ? args.mount : ['/', '/PathBlender/']);
for (const m of mounts) {
  if (!/^\/([A-Za-z0-9_.-]+\/)*$/.test(m)) {
    console.error(`--mount must look like "/" or "/PathBlender/": ${m}`);
    process.exit(2);
  }
}

const results = [];
let group = '';
const check = (name, ok, detail = '') => {
  results.push({ group, name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${group ? `${group} · ` : ''}${name}${detail ? ` — ${detail}` : ''}`);
};
/** One failing step must not hide the evidence of the steps after it. The stack goes to stderr: the results stay one line per check. */
async function step(what, fn) {
  try {
    await fn();
  } catch (e) {
    console.error(`step "${what}" threw:\n${e?.stack ?? e}`);
    check(what, false, `step threw: ${e?.message ?? e}`);
  }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// --------------------------------------------------------------- server ---
/**
 * Static server for packages/web/dist under one or more URL prefixes (a root,
 * a GitHub Pages project subpath, several deployments on one origin). The
 * longest matching prefix wins, so "/" does not swallow "/PathBlender/".
 * Everything is `no-store`; each request is logged with the harness phase so an
 * offline phase can prove the server stayed silent. Each mount serves its own
 * build: `setVersion(mount, name)` rewrites the worker's CACHE line for that
 * mount alone, so two deployments of one build can be told apart and a new
 * deployment can be simulated without a second build. The document names its
 * mount and its build in two meta tags, so a shell answered offline can be
 * told from another deployment's and from an older build.
 */
async function startServer(mountList) {
  const mounts = [...mountList].sort((a, b) => b.length - a.length);
  const built = (await readFile(join(DIST, 'sw.js'), 'utf8')).match(/const CACHE = '([^']+)'/)[1];
  const versions = new Map(mounts.map((m) => [m, null]));
  const log = [];
  const state = { phase: 'idle' };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    log.push({ phase: state.phase, method: req.method, path: url.pathname });
    const send = (status, type, body) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    };
    if (url.pathname === OTHER || url.pathname === `${OTHER}index.html`) {
      return send(200, 'text/html; charset=utf-8', '<!doctype html><title>OtherApp</title><p id="other">other app</p>');
    }
    if (url.pathname === `${OTHER}app.js`) {
      return send(200, 'text/javascript', 'window.otherAppLoaded = true;');
    }
    const mount = mounts.find((m) => url.pathname.startsWith(m));
    if (!mount) return send(404, 'text/plain', 'not found');
    let rel = url.pathname.slice(mount.length) || 'index.html';
    if (rel.endsWith('/')) rel += 'index.html';
    const file = normalize(join(DIST, rel));
    if (!file.startsWith(DIST)) return send(403, 'text/plain', 'forbidden');
    try {
      let body = await readFile(file);
      const build = versions.get(mount) ?? built;
      if (rel === 'sw.js' && versions.get(mount)) {
        body = Buffer.from(body.toString('utf8').replace(/const CACHE = 'pb-[^']*';/, `const CACHE = '${build}';`));
      } else if (rel === 'index.html') {
        body = Buffer.from(body.toString('utf8').replace(/<head([^>]*)>/i, (tag) => `${tag}<meta name="pb-deploy" content="${mount}"><meta name="pb-build" content="${build}">`));
      }
      send(200, MIME[extname(file)] ?? 'application/octet-stream', body);
    } catch {
      send(404, 'text/plain', 'not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, mounts, base: `${origin}${mountList[0]}`, log,
    setPhase: (p) => { state.phase = p; },
    /** From now on this mount serves a worker whose cache version is `name`. */
    setVersion: (mount, name) => { versions.set(mount, name); },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

// --------------------------------------------------------------- browser ---
const launch = { headless: true, args: ['--mute-audio'] };
const browser = await chromium.launch({ ...launch, channel: 'chrome' }).catch(() => chromium.launch(launch));
process.on('uncaughtException', (err) => {
  console.error(err);
  browser.close().finally(() => process.exit(1));
});

function sink() {
  return { responses: [], console: [], pageerrors: [], failed: [] };
}
async function openPage(ctx, s) {
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  page.on('console', (m) => { if (m.type() === 'error') s.console.push(m.text()); });
  page.on('pageerror', (e) => s.pageerrors.push(String(e)));
  page.on('crash', () => s.pageerrors.push('page crashed'));
  page.on('response', (r) => s.responses.push({
    url: r.url(), status: r.status(), fromServiceWorker: r.fromServiceWorker(), type: r.headers()['content-type'] ?? '',
  }));
  page.on('requestfailed', (r) => s.failed.push({ url: r.url(), error: r.failure()?.errorText }));
  return page;
}
const newContext = (options) => browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'en-US', ...options });

async function waitFor(what, pred, ms) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > end) return null;
    await wait(250);
  }
}
/** Registration state plus every Cache Storage entry, as pathnames. */
const storageInfo = (page) => page.evaluate(async () => {
  const reg = await navigator.serviceWorker.getRegistration();
  const list = {};
  for (const k of await caches.keys()) {
    const c = await caches.open(k);
    list[k] = (await c.keys()).map((r) => new URL(r.url).pathname).sort();
  }
  return { active: reg?.active?.state ?? null, controller: navigator.serviceWorker.controller?.scriptURL ?? null, caches: list };
});
const waitControlled = (page, ms = 30000) => waitFor('controlled', () => page.evaluate(() => {
  const sw = navigator.serviceWorker;
  return !!(sw.controller && sw.controller.state === 'activated');
}).catch(() => null), ms);
/** How sw.js spells a registration scope inside a cache name: the scope URL, encoded. */
const scopeKey = (base) => encodeURIComponent(base);
/**
 * The caches the worker at `base` (origin + mount) owns — found by what they
 * hold, not by a fixed spelling: the cache with the app's shell document,
 * plus any cache named for that scope in the shape sw.js writes.
 */
const workerCaches = (info, base) => {
  const mount = new URL(base).pathname;
  return Object.keys(info.caches).filter((k) => k.startsWith(`pathblender@${scopeKey(base)}@`) || info.caches[k].includes(mount));
};
const workerEntries = (info, base) => workerCaches(info, base).flatMap((k) => info.caches[k]);
/** The build the shell document in cache `name` was served with, read from its meta tag. */
const shellBuild = (page, name, base) => page.evaluate(async ([n, u]) => {
  const hit = await (await caches.open(n)).match(u);
  return hit ? /name="pb-build" content="([^"]+)"/.exec(await hit.text())?.[1] ?? null : null;
}, [name, base]);

/** Wait until the worker's own cache at `base` satisfies `test` (paths as pathname list). */
const waitCached = (page, base, test, ms) => waitFor('cached', async () => (test(workerEntries(await storageInfo(page), base)) ? true : null), ms);
/** Everything the app reaches for on its own: warmed build assets plus the 3D models its hidden canvas loads. */
const lazySettled = (paths) => paths.some((p) => /assets\/welcome-example-/.test(p)) && paths.some((p) => /\/fields3d\//.test(p));

/** Wait until the app is up: workspace toolbar plus either the welcome screen or a restored session. */
async function appUp(page, base, what) {
  await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForSelector('header.workspace-toolbar', { timeout: 15000 });
  await Promise.race([
    page.waitForSelector('.welcome-import', { timeout: 15000 }),
    page.waitForSelector('.robot-library-row', { timeout: 15000 }),
  ]);
  await wait(300);
}

// ------------------------------------------------------------ scenarios ---
async function importAndPlay(page, s, label) {
  const before = await page.locator('.robot-library-row').count();
  await page.getByTestId('toolbar-file-menu').click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 10000 }),
    page.locator('.menu-panel').getByRole('menuitem', { name: 'Import files', exact: true }).click(),
  ]);
  await chooser.setFiles([`${SAMPLES}/ghostauto/straight_run.ghostauto`, `${SAMPLES}/ghostauto/stop_and_score.ghostauto`]);
  await page.waitForFunction((n) => document.querySelectorAll('.robot-library-row').length >= n + 2, before, { timeout: 15000 });
  const rows = await page.locator('.robot-library-row').count();
  check(`${label}: two path files import`, rows >= before + 2, `${before} → ${rows} robots`);
  // The canvas asks for the season's artwork once robots exist; offline it must
  // come from the worker as a real image, not as index.html.
  const art = s.responses.find((r) => /assets\/[^/]*2026[^/]*\.png$/.test(r.url));
  check(`${label}: the field artwork is answered as a real image`, !!art && art.fromServiceWorker === true && art.status === 200 && /image\/png/.test(art.type), art ? `${art.status} ${art.type} sw=${art.fromServiceWorker}` : 'no artwork request seen');
  const clock1 = (await page.locator('.timeline-clock').textContent())?.trim();
  await page.locator('.timeline-play').click();
  await wait(800);
  const clock2 = (await page.locator('.timeline-clock').textContent())?.trim();
  await page.locator('.timeline-play').click();
  check(`${label}: the timeline plays`, !!clock1 && !!clock2 && clock1 !== clock2, `${clock1} → ${clock2}`);
}

/** In-page probes: what does a missing / foreign / external request get offline? */
const probe = (page, urls) => page.evaluate(async (list) => {
  const out = {};
  for (const [key, u] of Object.entries(list)) {
    try {
      const r = await fetch(u, { cache: 'no-store' });
      const body = await r.text();
      out[key] = { ok: true, status: r.status, type: r.headers.get('content-type') ?? '', isHtml: /^\s*(<!doctype|<html)/i.test(body) || /<div id="root">/.test(body), len: body.length };
    } catch (e) {
      out[key] = { ok: false, error: String(e) };
    }
  }
  return out;
}, urls);
const honestFailure = (r) => r && r.ok === false;
/** A probe result that is the real file, not index.html standing in for it. */
const realScript = (r) => r && r.ok === true && r.status === 200 && /javascript/.test(r.type) && !r.isHtml;
/** A recorded page response that the worker answered as a real, correctly typed file. */
const servedByWorker = (r, type) => !!r && r.status === 200 && r.fromServiceWorker === true && type.test(r.type);

async function scenario(mount) {
  group = mount === '/' ? 'root /' : `subpath ${mount}`;
  const srv = await startServer([mount]);
  const { base, origin } = srv;
  const ctx = await newContext();
  // Recorded from inside the page, before any app script runs: by the time the
  // harness can ask, a fast local install may already have claimed the page.
  await ctx.addInitScript(() => {
    window.__pbControl = { atStart: !!(navigator.serviceWorker && navigator.serviceWorker.controller), claims: 0 };
    navigator.serviceWorker?.addEventListener('controllerchange', () => { window.__pbControl.claims += 1; });
  });
  const s = sink();
  let page = null;
  try {
    // ------------------------------------------ seed another app's cache ---
    srv.setPhase('seed');
    const seed = await openPage(ctx, sink());
    await seed.goto(`${origin}${OTHER}`, { waitUntil: 'domcontentloaded' });
    await seed.evaluate(async () => {
      const c = await caches.open('other-app-cache-v1');
      await c.put('/OtherApp/app.js', new Response('window.otherAppLoaded = true;', { headers: { 'content-type': 'text/javascript' } }));
    });
    await seed.close();

    // ------------------------------------------- first visit, uncontrolled ---
    srv.setPhase('visit');
    page = await openPage(ctx, s);
    await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForSelector('.welcome-import', { timeout: 15000 });
    const controlled = await waitControlled(page);
    const ctl = await page.evaluate(() => window.__pbControl);
    check('first visit loads before any worker controls it', ctl?.atStart === false, `controller at document start: ${ctl?.atStart}`);
    check('the worker activates and claims the first visit without a reload', !!controlled && ctl?.claims >= 1, `controllerchange ×${ctl?.claims}`);
    // After the fix the shell is precached on install and the first page reports
    // the artwork it already displayed; wait for all three before judging.
    await waitFor('shell cached', async () => {
      const entries = workerEntries(await storageInfo(page), base);
      return /assets\/index-[^/]+\.js$/.test(entries.join('\n')) && /assets\/index-[^/]+\.css$/.test(entries.join('\n')) && entries.some((p) => /2026[^/]*\.png$/.test(p));
    }, 15000);
    const visited = await storageInfo(page);
    const entries = workerEntries(visited, base);
    const artwork = s.responses.find((r) => /assets\/[^/]*2026[^/]*\.png$/.test(r.url))?.url;
    check('Cache Storage holds the hashed entry script after one visit', entries.some((p) => /assets\/index-[^/]+\.js$/.test(p)), `${workerCaches(visited, base).length} worker cache(s), ${entries.length} entries`);
    check('Cache Storage holds the stylesheet after one visit', entries.some((p) => /assets\/index-[^/]+\.css$/.test(p)));
    check('Cache Storage holds the season artwork (warmed on activate)', entries.some((p) => /2026[^/]*\.png$/.test(p)), artwork ? `requested by the first visit: ${new URL(artwork).pathname}` : 'not requested by the welcome screen; warmed from the entry bundle');
    check('the app shell, manifest and icons are cached', [mount, `${mount}manifest.webmanifest`, `${mount}icon-192.png`, `${mount}icon-512.png`].every((p) => entries.includes(p)), entries.filter((p) => !p.includes('/assets/')).join(' '));
    check('another same-origin app\'s cache survives activation', !!visited.caches['other-app-cache-v1'], Object.keys(visited.caches).join(', '));

    // ----------------------------------------------- controlled reload -----
    srv.setPhase('reload');
    s.responses.length = 0;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('.welcome-import', { timeout: 15000 });
    const answered = (re) => s.responses.find((r) => re.test(r.url));
    const doc = answered(new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\?.*)?$`));
    const js = answered(/assets\/index-[^/]+\.js$/);
    const css = answered(/assets\/index-[^/]+\.css$/);
    check('controlled reload: the worker answers the document', doc?.fromServiceWorker === true, doc ? `${doc.status} ${doc.type}` : 'not seen');
    check('controlled reload: the worker answers the entry script as JavaScript', js?.fromServiceWorker === true && /javascript/.test(js.type), js ? `${js.status} ${js.type}` : 'not seen');
    check('controlled reload: the worker answers the stylesheet as CSS', css?.fromServiceWorker === true && /css/.test(css.type), css ? `${css.status} ${css.type}` : 'not seen');

    // --------------------------------- a lazy resource visited while online ---
    srv.setPhase('lazy');
    const lazySink = sink();
    const lazy = await openPage(ctx, lazySink);
    await lazy.goto(base, { waitUntil: 'domcontentloaded' });
    await lazy.waitForSelector('.welcome-try-example', { timeout: 15000 });
    await lazy.locator('.welcome-try-example').click();
    await lazy.waitForSelector('.robot-library-row', { timeout: 15000 });
    const lazyChunk = lazySink.responses.find((r) => /assets\/welcome-example-[^/]+\.js$/.test(r.url))?.url;
    // The hidden 3D canvas fetches the season model and the chassis meshes in
    // idle time; give them the same chance a visitor would give them.
    const settled = await waitCached(lazy, base, lazySettled, 15000);
    const afterLazy = workerEntries(await storageInfo(lazy), base);
    check('a lazy chunk the page visited is cached', !!lazyChunk && afterLazy.some((p) => p.endsWith(new URL(lazyChunk).pathname)), lazyChunk ?? 'no welcome-example request seen');
    check('the 3D models the app loads on its own are cached while online', !!settled, afterLazy.filter((p) => /\/(fields3d|models)\//.test(p)).length + ' model file(s)');
    await lazy.close();
    await page.close();

    // ---------------------------------------------- offline reopen (new tab) ---
    srv.setPhase('offline-reopen');
    const offlineLogStart = srv.log.length;
    await ctx.setOffline(true);
    const o = sink();
    const offline = await openPage(ctx, o);
    await step('offline reopen: the app comes up', async () => {
      await appUp(offline, base, 'offline');
      check('offline reopen: the app comes up (welcome or restored session)', true);
    });
    await step('offline reopen: provenance', async () => {
      const oDoc = o.responses.find((r) => r.url === base);
      const oJs = o.responses.find((r) => /assets\/index-[^/]+\.js$/.test(r.url));
      const oCss = o.responses.find((r) => /assets\/index-[^/]+\.css$/.test(r.url));
      check('offline reopen: the worker answers the document from Cache Storage', oDoc?.fromServiceWorker === true && oDoc.status === 200 && /html/.test(oDoc.type), oDoc ? `${oDoc.status} ${oDoc.type} sw=${oDoc.fromServiceWorker}` : 'not seen');
      check('offline reopen: the worker answers the entry script as JavaScript', servedByWorker(oJs, /javascript/), oJs ? `${oJs.status} ${oJs.type} sw=${oJs.fromServiceWorker}` : 'not seen');
      check('offline reopen: the worker answers the stylesheet as CSS', servedByWorker(oCss, /css/), oCss ? `${oCss.status} ${oCss.type} sw=${oCss.fromServiceWorker}` : 'not seen');
    });
    await step('offline reopen: console', async () => {
      await wait(500);
      const mime = o.console.filter((t) => /MIME type|Expected a JavaScript/i.test(t));
      check('offline reopen: no module MIME error in the console', mime.length === 0, mime[0] ?? (o.console.slice(0, 2).join(' | ') || 'clean'));
      check('offline reopen: no console errors or page errors', o.console.length === 0 && o.pageerrors.length === 0, [...o.console, ...o.pageerrors].slice(0, 3).join(' | ') || 'clean');
      check('offline reopen: no request fails', o.failed.length === 0, o.failed.map((f) => `${new URL(f.url).pathname} (${f.error})`).slice(0, 4).join(' | ') || 'none failed');
    });
    await step('offline reopen: operability', () => importAndPlay(offline, o, 'offline reopen'));
    await step('offline reopen: probes', async () => {
      const p = await probe(offline, {
        lazyChunk: lazyChunk ?? `${base}assets/welcome-example-none.js`,
        missingJs: `${base}assets/missing-AbCdEf12.js`,
        missingImg: `${base}assets/missing-AbCdEf12.png`,
        otherApp: `${origin}${OTHER}app.js`,
        external: 'https://example.invalid/x.js',
      });
      check('offline: the visited lazy chunk is answered as a real script', realScript(p.lazyChunk), JSON.stringify(p.lazyChunk));
      check('offline: a missing script fails honestly (no index.html)', honestFailure(p.missingJs), JSON.stringify(p.missingJs));
      check('offline: a missing image fails honestly (no index.html)', honestFailure(p.missingImg), JSON.stringify(p.missingImg));
      check('offline: another same-origin app\'s file is not answered by PathBlender', honestFailure(p.otherApp), JSON.stringify(p.otherApp));
      check('offline: an external request fails on its own (no index.html)', honestFailure(p.external), JSON.stringify(p.external));
    });
    await step('offline reopen: foreign navigation', async () => {
      const foreign = sink();
      const fp = await openPage(ctx, foreign);
      let navigated = true;
      try { await fp.goto(`${origin}${OTHER}`, { waitUntil: 'domcontentloaded', timeout: 15000 }); } catch { navigated = false; }
      const title = navigated ? await fp.title().catch(() => '') : '';
      const toolbar = navigated ? await fp.locator('header.workspace-toolbar').count() : 0;
      check('offline: navigating to another same-origin app never renders PathBlender', !/PathBlender/i.test(title) && toolbar === 0, navigated ? `title "${title}", toolbar ${toolbar}` : 'navigation failed (expected offline)');
      await fp.close();
    });
    await step('offline reopen: isolation and data', async () => {
      await ctx.setOffline(false);
      // The browser's own worker-script update check runs outside the context's
      // offline emulation; it is the one request that may reach the server.
      const served = srv.log.slice(offlineLogStart).filter((r) => !r.path.endsWith('/sw.js'));
      const updateChecks = srv.log.slice(offlineLogStart).length - served.length;
      check('offline phases: the static server saw no request but the worker update check', served.length === 0, `${served.length} request(s)${served.length ? `: ${served.slice(0, 3).map((r) => r.path).join(', ')}` : ''}${updateChecks ? ` (+${updateChecks} sw.js update check(s))` : ''}`);
    });
    await offline.close();

    // ------------------------------------------------- new worker version ---
    srv.setPhase('switch');
    page = await openPage(ctx, sink());
    await appUp(page, base, 'switch');
    const before = await storageInfo(page);
    const oldNames = workerCaches(before, base);
    // What the offline session left behind: app static resources only — hashed
    // build output, the shell files, the 3D models under the app's own scope —
    // and nothing of the import or of the other app.
    const list = workerEntries(before, base);
    const allowed = (p) => p === mount || ['assets/', 'fields3d/', 'models/'].some((dir) => p.startsWith(`${mount}${dir}`)) || ['manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'index.html'].includes(p.slice(mount.length));
    check('the worker cache holds app static resources only', list.length > 0 && list.every(allowed) && !list.some((p) => /^(blob|data):/.test(p)), list.filter((p) => !allowed(p)).slice(0, 3).join(' ') || `${list.length} entries, all app static`);
    check('another same-origin app\'s cache is still intact after the offline session', !!before.caches['other-app-cache-v1'] && before.caches['other-app-cache-v1'].includes('/OtherApp/app.js'), Object.keys(before.caches).join(', '));
    const newVersion = 'pb-switch-1';
    srv.setVersion(mount, newVersion);
    await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()));
    // Unload the app before warming finishes: its 3D canvas otherwise keeps fetching model files
    // that the new worker's cacheFirst adds to the fresh cache, mixing page traffic into warm counts.
    // A plain same-origin page outside the app scope still reads origin-wide Cache Storage via storageInfo.
    await page.goto(`${origin}${OTHER}`, { waitUntil: 'domcontentloaded' });
    // The worker's cache after the switch: one cache, holding the shell, that did not exist before.
    const switched = await waitFor('switched', async () => {
      const info = await storageInfo(page);
      const now = workerCaches(info, base);
      return now.length === 1 && !oldNames.includes(now[0]) && info.caches[now[0]].some((p) => /assets\/index-[^/]+\.js$/.test(p)) ? { info, name: now[0] } : null;
    }, 30000);
    check('a new worker version installs, activates and replaces the old cache', !!switched, `${oldNames.join(', ')} → ${switched?.name ?? [...workerCaches(switched ?? before, base), '(none new)'].join(', ')}`);
    check('the new version precaches the shell again', !!switched && switched.info.caches[switched.name].some((p) => /assets\/index-[^/]+\.js$/.test(p)));
    // Warming runs in the background of activate; a visitor would normally still be online here.
    // Wait for the 2026 artwork and a stable entry count too — welcome-example alone lands before found PNGs.
    const rewarmed = await waitWarmed(page, base);
    const warmedInfo = await storageInfo(page);
    check('the new version warms the lazy build assets again', !!rewarmed, `${workerCaches(warmedInfo, base).map((k) => warmedInfo.caches[k].length).join(' + ') || 0} entries`);
    check('the cache switch leaves another app\'s cache alone', !!switched?.info.caches['other-app-cache-v1']);

    // ------------------------------------ offline again under the new version ---
    srv.setPhase('offline-after-switch');
    const switchLogStart = srv.log.length;
    await ctx.setOffline(true);
    const n = sink();
    const again = await openPage(ctx, n);
    await step('offline after the switch: the app comes up', async () => {
      await appUp(again, base, 'offline-after-switch');
      const aJs = n.responses.find((r) => /assets\/index-[^/]+\.js$/.test(r.url));
      check('offline after the switch: the new version serves the app', aJs?.fromServiceWorker === true && /javascript/.test(aJs.type), aJs ? `${aJs.status} ${aJs.type}` : 'not seen');
    });
    await step('offline after the switch: operability', () => importAndPlay(again, n, 'offline after the switch'));
    await ctx.setOffline(false);
    await again.close();
    const servedLater = srv.log.slice(switchLogStart).filter((r) => !r.path.endsWith('/sw.js'));
    check('offline after the switch: the static server saw no request', servedLater.length === 0, `${servedLater.length} request(s)`);
    await page.close();
  } finally {
    await ctx.close().catch(() => {});
    await srv.close();
  }
}

/** A worker can only exist after one online visit: nothing to assert but the fact. */
async function offlineFirstVisit(mount) {
  group = mount === '/' ? 'root /' : `subpath ${mount}`;
  const srv = await startServer([mount]);
  const ctx = await newContext();
  try {
    await ctx.setOffline(true);
    const page = await openPage(ctx, sink());
    let failed = false;
    try { await page.goto(srv.base, { waitUntil: 'domcontentloaded', timeout: 15000 }); } catch { failed = true; }
    const regs = await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length)).catch(() => 'n/a');
    check('boundary — an offline first visit cannot load (no worker has ever run)', failed, failed ? `registrations: ${regs}` : `loaded unexpectedly (${regs} registration(s))`);
  } finally {
    await ctx.close().catch(() => {});
    await srv.close();
  }
}

/** The desktop shell gate, exercised on the real bundle: the Tauri marker makes the page skip registration. */
async function desktopGate(mount) {
  group = 'desktop shell (simulated marker)';
  const srv = await startServer([mount]);
  const ctx = await newContext();
  try {
    await ctx.addInitScript(() => {
      window.__TAURI_INTERNALS__ = {
        metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
        invoke: () => Promise.reject(new Error('stub: no desktop shell in this harness')),
        transformCallback: () => 0,
        unregisterCallback: () => {},
        convertFileSrc: (p) => p,
      };
    });
    srv.setPhase('desktop');
    const d = sink();
    const page = await openPage(ctx, d);
    // A stub is not the real shell: the page may or may not finish rendering,
    // but main.tsx reaches the registration call either way (render() returns
    // before React runs), and the gate answers before anything is registered.
    await page.goto(srv.base, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await wait(2500);
    const rendered = await page.locator('header.workspace-toolbar').count();
    const regs = await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.map((x) => x.active?.scriptURL ?? x.installing?.scriptURL)));
    check('the desktop shell never registers the worker', Array.isArray(regs) && regs.length === 0, `${JSON.stringify(regs)}, page rendered: ${rendered > 0}${d.pageerrors.length ? `, page errors: ${d.pageerrors[0].slice(0, 120)}` : ''}`);
    check('the desktop shell never even requests sw.js', !srv.log.some((r) => r.path === `${mount}sw.js`), `${srv.log.filter((r) => r.path.endsWith('sw.js')).length} sw.js request(s)`);
  } finally {
    await ctx.close().catch(() => {});
    await srv.close();
  }
}

// ------------------------------------------------------ multi-scope matrix ---
/**
 * Caches nobody in PathBlender owns, with content to recognise them by:
 * another app's store, two "notes" stores that merely share a prefix with
 * PathBlender, and what every worker before #475 left behind —
 * `pb-<version>-<stamp>`, with no scope in the name, so no way to tell which
 * deployment made it.
 */
const UNRELATED = {
  'other-app-cache-v1': [['/OtherApp/app.js', 'window.otherAppLoaded = true;', 'text/javascript']],
  'pb-notes-v1': [['/notes/one', 'a note', 'text/plain']],
  'pathblender-notes-v1': [['/notes/two', 'another note', 'text/plain']],
  'pb-0.1.10-beta.29-202612251515': [['/legacy/', '<!doctype html><title>legacy</title>', 'text/html; charset=utf-8'], ['/legacy/assets/old-AbCdEf12.js', 'old', 'text/javascript']],
};
const expectedEntries = (name) => UNRELATED[name].map(([u]) => u).sort();
/** Which of the unrelated caches are gone or changed, by name. */
const unrelatedDamaged = (info) => Object.keys(UNRELATED).filter((n) => JSON.stringify(info.caches[n]) !== JSON.stringify(expectedEntries(n)));

async function seedUnrelated(ctx, origin) {
  const seed = await openPage(ctx, sink());
  await seed.goto(`${origin}${OTHER}`, { waitUntil: 'domcontentloaded' });
  await seed.evaluate(async (all) => {
    for (const [name, entries] of Object.entries(all)) {
      const cache = await caches.open(name);
      for (const [url, body, type] of entries) await cache.put(url, new Response(body, { headers: { 'content-type': type } }));
    }
  }, UNRELATED);
  const written = await seed.evaluate(async () => {
    const out = {};
    for (const k of await caches.keys()) out[k] = (await (await caches.open(k)).keys()).map((r) => new URL(r.url).pathname).sort();
    return out;
  });
  await seed.close();
  return written;
}

/**
 * Wait until the warming activate starts has written all it will. The welcome
 * page never asks for the 3D field models, so `lazySettled` does not apply
 * here; what the worker warms is the entry bundle's own reach — its lazy
 * chunks (welcome-example, gifenc) and every season artwork — and it finishes
 * within about a second. The entry count has to stop growing as well, since
 * the files are warmed in parallel.
 */
async function waitWarmed(page, base, ms = 30000) {
  const end = Date.now() + ms;
  let last = -1;
  let calm = 0;
  for (;;) {
    const paths = workerEntries(await storageInfo(page), base);
    calm = paths.length === last ? calm + 1 : 0;
    last = paths.length;
    if (calm >= 2
      && paths.some((p) => /assets\/welcome-example-/.test(p))
      && paths.some((p) => /assets\/gifenc\.esm-/.test(p))
      && paths.some((p) => /2026[^/]*\.png$/.test(p))) return true;
    if (Date.now() > end) return false;
    await wait(400);
  }
}

/** One deployment comes up at `base`: the worker activates, claims, caches the shell and warms the build assets. The page stays open. `info` is the last look at Cache Storage, so a deployment that never gets there fails its checks with detail instead of throwing. */
async function bringUp(ctx, base) {
  const s = sink();
  const page = await openPage(ctx, s);
  await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await page.waitForSelector('header.workspace-toolbar', { timeout: 15000 });
  const controlled = await waitControlled(page, 30000);
  let info = null;
  await waitFor('shell cached', async () => {
    info = await storageInfo(page);
    const mine = workerCaches(info, base);
    return mine.length === 1 && info.caches[mine[0]].some((p) => /assets\/index-[^/]+\.js$/.test(p)) ? info : null;
  }, 30000);
  const settled = await waitWarmed(page, base);
  return { page, controlled, info, settled };
}

/** Offline, a new tab opens `base`: what did the navigation get, and is it that deployment's own document? */
async function offlineOpen(ctx, base) {
  const s = sink();
  const page = await openPage(ctx, s);
  let status = null;
  let error = null;
  try {
    const response = await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 20000 });
    status = response?.status() ?? null;
  } catch (e) {
    error = s.failed.find((f) => f.url === base)?.error ?? e?.message ?? String(e);
  }
  let facts = null;
  if (status === 200) {
    await page.waitForSelector('header.workspace-toolbar', { timeout: 15000 }).catch(() => {});
    facts = await page.evaluate(() => ({
      deploy: document.querySelector('meta[name="pb-deploy"]')?.content ?? null,
      build: document.querySelector('meta[name="pb-build"]')?.content ?? null,
      toolbar: !!document.querySelector('header.workspace-toolbar'),
    })).catch(() => null);
  }
  const doc = s.responses.find((r) => r.url === base);
  const js = s.responses.find((r) => /assets\/index-[^/]+\.js$/.test(r.url));
  await page.close();
  return { status, error, facts, doc, js };
}

/** With the browser context offline, every deployment opens with its own document and build; the server must hear nothing. */
async function offlineRound(ctx, srv, builds, label) {
  const start = srv.log.length;
  await ctx.setOffline(true);
  for (const [mount, build] of builds) {
    const r = await offlineOpen(ctx, `${srv.origin}${mount}`);
    check(`${label} offline: ${mount} opens with HTTP 200`, r.status === 200, r.error ? `navigation failed: ${r.error}` : `HTTP ${r.status}`);
    check(`${label} offline: ${mount} gets its own document (deployment ${mount}, build ${build})`, r.facts?.deploy === mount && r.facts?.build === build, JSON.stringify(r.facts));
    check(`${label} offline: ${mount} comes up, answered from Cache Storage`, !!r.facts?.toolbar && r.doc?.fromServiceWorker === true && r.js?.fromServiceWorker === true && /javascript/.test(r.js?.type ?? ''),
      `toolbar: ${!!r.facts?.toolbar}; document ${r.doc ? `${r.doc.status} from worker: ${r.doc.fromServiceWorker}` : 'not seen'}; script ${r.js ? `${r.js.status} ${r.js.type} from worker: ${r.js.fromServiceWorker}` : 'not seen'}`);
  }
  await ctx.setOffline(false);
  // The browser's own worker-script update check runs outside the context's
  // offline emulation; it is the one request that may reach the server.
  const served = srv.log.slice(start).filter((r) => !r.path.endsWith('/sw.js'));
  const updateChecks = srv.log.slice(start).length - served.length;
  check(`${label} offline: the static server saw no request but the worker update check`, served.length === 0, `${served.length} request(s)${served.length ? `: ${served.slice(0, 3).map((r) => r.path).join(', ')}` : ''}${updateChecks ? ` (+${updateChecks} sw.js update check(s))` : ''}`);
}

/**
 * Several PathBlender deployments on one origin, brought up one after the
 * other in the order of `paths`, each serving its own `build`. After every
 * activation nothing that existed before may be gone; each cache holds only
 * its own deployment's files; every deployment opens offline with its own
 * document. With `upgrade`, that one path is then redeployed while its page
 * is open and must swap only its own cache.
 */
async function scopeMatrix({ title, paths, upgrade }) {
  group = title;
  const srv = await startServer(paths.map((p) => p.mount));
  const url = (mount) => `${srv.origin}${mount}`;
  for (const p of paths) srv.setVersion(p.mount, p.build);
  const ctx = await newContext();
  try {
    const seeded = await seedUnrelated(ctx, srv.origin);
    check('the unrelated caches exist before any PathBlender worker runs', unrelatedDamaged({ caches: seeded }).length === 0, Object.keys(seeded).join(', '));

    const open = new Map();
    const earlier = [];
    for (const p of paths) {
      const base = url(p.mount);
      const { page, controlled, info, settled } = await bringUp(ctx, base);
      open.set(p.mount, page);
      const names = workerCaches(info, base);
      const mine = names.length === 1 ? names[0] : null;
      const entries = mine ? info.caches[mine] : [];
      check(`${p.mount}: the worker activates and claims the page`, !!controlled);
      check(`${p.mount}: one cache holds the shell of build ${p.build}`, !!mine && settled, mine ? `${mine} (${entries.length} entries, warmed: ${!!settled})` : `worker cache(s): ${names.join(', ') || 'none'}`);
      check(`${p.mount}: the cache is named for the product, this scope and this build`, mine === `pathblender@${scopeKey(base)}@${p.build}`, `expected pathblender@${scopeKey(base)}@${p.build}, found ${names.join(', ') || 'none'}`);
      // Under "/" every path is "its own"; the nested checks below are what keep that mount honest.
      check(`${p.mount}: the cache holds this deployment's files only`, entries.length > 0 && entries.every((e) => e === p.mount || e.startsWith(p.mount)), entries.filter((e) => e !== p.mount && !e.startsWith(p.mount)).slice(0, 3).join(' ') || `${entries.length} entries, all under ${p.mount}`);
      for (const nested of paths.filter((q) => q.mount !== p.mount && q.mount.startsWith(p.mount))) {
        check(`${p.mount}: nothing of the nested ${nested.mount} is in its cache`, !entries.some((e) => e.startsWith(nested.mount)), entries.filter((e) => e.startsWith(nested.mount)).slice(0, 3).join(' ') || 'none');
      }
      // Everything that existed before this activation is still here, unchanged.
      for (const prev of earlier) {
        check(`${p.mount} activates: ${prev.mount}'s cache ${prev.name} is still there, unchanged`, JSON.stringify(info.caches[prev.name]) === JSON.stringify(prev.entries), info.caches[prev.name] ? `${info.caches[prev.name].length} entries` : 'deleted');
      }
      for (const [name, list] of Object.entries(seeded)) {
        check(`${p.mount} activates: the unrelated cache ${name} is untouched`, JSON.stringify(info.caches[name]) === JSON.stringify(list), info.caches[name] ? 'intact' : 'deleted');
      }
      earlier.push({ mount: p.mount, name: mine, entries });
    }
    const final = await storageInfo([...open.values()].at(-1));
    const workerNames = paths.flatMap((p) => workerCaches(final, url(p.mount)));
    check('one cache per deployment, no two sharing a name', workerNames.length === paths.length && new Set(workerNames).size === paths.length, workerNames.join(', '));
    check('no cache is left that no worker and no other app owns', Object.keys(final.caches).every((k) => workerNames.includes(k) || Object.keys(UNRELATED).includes(k)), Object.keys(final.caches).join(', '));

    await offlineRound(ctx, srv, paths.map((p) => [p.mount, p.build]), 'all active');

    if (upgrade) {
      const target = paths.find((p) => p.mount === upgrade.mount);
      const base = url(upgrade.mount);
      const page = open.get(upgrade.mount);
      const before = await storageInfo(page);
      const oldName = workerCaches(before, base)[0];
      const others = Object.keys(before.caches).filter((n) => n !== oldName);
      srv.setVersion(upgrade.mount, upgrade.build);
      await page.evaluate(() => navigator.serviceWorker.getRegistration().then((r) => r.update()));
      const switched = await waitFor('upgraded', async () => {
        const state = await storageInfo(page);
        const now = workerCaches(state, base);
        return now.length === 1 && now[0] !== oldName && (await shellBuild(page, now[0], base)) === upgrade.build ? { state, name: now[0] } : null;
      }, 30000);
      check(`${upgrade.mount} is redeployed: build ${target.build} gives way to ${upgrade.build}`, !!switched, `${oldName} → ${switched?.name ?? [...workerCaches(switched?.state ?? before, base), '(still the old one)'].join(', ')}`);
      check(`${upgrade.mount}: the new cache is named for the same scope and the new build`, switched?.name === `pathblender@${scopeKey(base)}@${upgrade.build}`, switched?.name ?? 'none');
      for (const name of others) {
        check(`the redeploy of ${upgrade.mount} leaves ${name} untouched`, JSON.stringify(switched?.state.caches[name]) === JSON.stringify(before.caches[name]), switched?.state.caches[name] ? 'intact' : 'deleted or missing');
      }
      const settled = await waitWarmed(page, base);
      check(`${upgrade.mount}: the new build warms its assets`, !!settled);
      await offlineRound(ctx, srv, paths.map((p) => [p.mount, p.mount === upgrade.mount ? upgrade.build : p.build]), 'after the redeploy');
    }
  } finally {
    await ctx.close().catch(() => {});
    await srv.close();
  }
}

const A = '/A/';
const B = '/B/';
async function multiScopeMatrix() {
  await step('matrix: /A/ and /B/ with different builds', () => scopeMatrix({
    title: 'matrix · /A/ and /B/, different builds',
    paths: [{ mount: A, build: 'pb-r3-A' }, { mount: B, build: 'pb-r3-B' }],
  }));
  await step('matrix: /A/ and /B/ with the same build', () => scopeMatrix({
    title: 'matrix · /A/ and /B/, same build',
    paths: [{ mount: A, build: 'pb-r3-same' }, { mount: B, build: 'pb-r3-same' }],
  }));
  await step('matrix: nested / and /PathBlender/', () => scopeMatrix({
    title: 'matrix · nested: / and /PathBlender/',
    paths: [{ mount: '/PathBlender/', build: 'pb-r3-sub' }, { mount: '/', build: 'pb-r3-root' }],
  }));
  await step('matrix: nested /A/ and /A/sub/', () => scopeMatrix({
    title: 'matrix · nested: /A/ and /A/sub/',
    paths: [{ mount: A, build: 'pb-r3-A' }, { mount: '/A/sub/', build: 'pb-r3-sub' }],
  }));
  await step('matrix: redeploy /A/ alone', () => scopeMatrix({
    title: 'matrix · /A/ and /B/, then /A/ alone is redeployed',
    paths: [{ mount: A, build: 'pb-r3-A1' }, { mount: B, build: 'pb-r3-B' }],
    upgrade: { mount: A, build: 'pb-r3-A2' },
  }));
}

if (args.dev) {
  group = 'dev server';
  const ctx = await newContext();
  try {
    const s = sink();
    const page = await openPage(ctx, s);
    await page.goto(args.dev, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await Promise.race([
      page.waitForSelector('.welcome-import', { timeout: 20000 }),
      page.waitForSelector('.robot-library-row', { timeout: 20000 }),
    ]);
    await wait(2000);
    const regs = await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length));
    check('the dev server registers no worker', regs === 0, `${regs} registration(s)`);
    check('the dev server never requests sw.js', !s.responses.some((r) => /\/sw\.js$/.test(r.url)), `${s.responses.length} responses`);
  } finally {
    await ctx.close().catch(() => {});
  }
} else {
  for (const mount of mounts) {
    await step(`${mount}: scenario`, () => scenario(mount));
    await step(`${mount}: offline first visit`, () => offlineFirstVisit(mount));
    await step(`${mount}: desktop gate`, () => desktopGate(mount));
  }
  if (!args.mount?.length) await multiScopeMatrix();
}

await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed (${args.label})`);
if (args.out) {
  writeFileSync(resolve(args.out), `${JSON.stringify({ label: args.label, at: new Date().toISOString(), mounts, results }, null, 2)}\n`);
}
process.exit(failed.length ? 1 : 0);
