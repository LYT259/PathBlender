// @vitest-environment node
// Runs the real public/sw.js in a sandbox and drives its install, activate and
// fetch handlers the way the browser would: a scope, a Cache Storage, a network
// and request objects. jsdom has no service worker, and pwa.test.ts only covers
// registration — this is where the caching behaviour is pinned (#456, #475),
// including several deployments of the app on one origin.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const source = readFileSync(fileURLToPath(new URL('../public/sw.js', import.meta.url)), 'utf8');
const BUILD = source.match(/const CACHE = '([^']+)'/)![1];
const ORIGIN = 'http://127.0.0.1:4173';
/** The cache of one deployment as sw.js names it: the product, the registration scope, the build (#475). */
const cacheName = (scope: string, build: string = BUILD) => `pathblender@${encodeURIComponent(new URL(scope).href)}@${build}`;

type Reply = { status?: number; type?: string; body?: string };
type Site = Record<string, Reply>;

/** What a deployment looks like under a mount (`/` or `/PathBlender/`): the document, the entry bundle, lazy chunks. */
function deployment(mount: string): Site {
  // Site keys are pathnames: under `/` the document is `/` and its files `/manifest.webmanifest`.
  const p = (rel: string) => `${mount}${rel}`;
  return {
    [p('')]: { type: 'text/html; charset=utf-8', body: `<!doctype html><html><head>
<link rel="manifest" href="./manifest.webmanifest" />
<link rel="icon" href="./assets/favicon-day-D0fKFuoh.png" />
<link rel="stylesheet" href="./assets/index-T0gfB9qI.css">
<script type="module" crossorigin src="./assets/index-CALpeLJ6.js"></script>
<script async src="https://cdn.example.com/analytics.js"></script>
</head><body data-deploy="${mount}"><div id="root"></div></body></html>` },
    [p('manifest.webmanifest')]: { type: 'application/manifest+json', body: '{"icons":["icon-192.png"]}' },
    [p('icon-192.png')]: { type: 'image/png', body: 'icon192' },
    [p('icon-512.png')]: { type: 'image/png', body: 'icon512' },
    [p('assets/index-CALpeLJ6.js')]: { type: 'text/javascript', body: `
__vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["./FieldCanvas3D-BjoEizWd.js","./FieldCanvas3D-CctXJmlO.css"])));
const art = new URL("chargedup2023-rendered-iwfPzYHu.png", import.meta.url);
import("./welcome-example-DkrRV_fF.js");
import("./gifenc.esm-sOOlYEo8.js");
const field = BASE_URL + "fields3d/2026-rebuilt/model.glb";
const sample = "photo-12345678.png";` },
    [p('assets/index-T0gfB9qI.css')]: { type: 'text/css', body: 'body{margin:0}' },
    [p('assets/favicon-day-D0fKFuoh.png')]: { type: 'image/png', body: 'favicon' },
    [p('assets/FieldCanvas3D-BjoEizWd.js')]: { type: 'text/javascript', body: 'import("./worker-CIVfvm_e.js"); new URL("app-icon-day-CsUg3EiN.png", import.meta.url)' },
    [p('assets/FieldCanvas3D-CctXJmlO.css')]: { type: 'text/css', body: '.viewcube{color:red}' },
    [p('assets/FieldCanvas3D-CctXJmlO.css')]: { type: 'text/css', body: '.viewcube{color:red}' },
    [p('assets/welcome-example-DkrRV_fF.js')]: { type: 'text/javascript', body: 'export const createWelcomeExample = () => ({});' },
    [p('assets/gifenc.esm-sOOlYEo8.js')]: { type: 'text/javascript', body: 'export const GIFEncoder = 0;' },
    [p('assets/worker-CIVfvm_e.js')]: { type: 'text/javascript', body: 'self.onmessage = () => {};' },
    [p('assets/chargedup2023-rendered-iwfPzYHu.png')]: { type: 'image/png', body: 'chargedup' },
    [p('assets/app-icon-day-CsUg3EiN.png')]: { type: 'image/png', body: 'appicon' },
    [p('fields3d/2026-rebuilt/model.glb')]: { type: 'model/gltf-binary', body: 'glb' },
    [p('models/mk5i-module.glb')]: { type: 'model/gltf-binary', body: 'glb' },
    [p('sw.js')]: { type: 'text/javascript', body: source },
  };
}

class FakeCaches {
  readonly stores = new Map<string, Map<string, Response>>();
  keys = () => Promise.resolve([...this.stores.keys()]);
  delete = (name: string) => Promise.resolve(this.stores.delete(name));
  open = (name: string) => {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    const map = this.stores.get(name)!;
    const key = (req: string | { url: string }) => (typeof req === 'string' ? req : req.url);
    return Promise.resolve({
      match: async (req: string | { url: string }) => map.get(key(req))?.clone(),
      put: async (req: string | { url: string }, response: Response) => {
        if (response.status === 0) throw new TypeError('a network error response cannot be cached');
        const body = await response.text(); // the real API consumes the body too
        map.set(key(req), new Response(body, { status: response.status, headers: response.headers }));
      },
      addAll: async (requests: string[]) => {
        for (const req of requests) {
          const response = await fetch(req);
          if (!response.ok) throw new TypeError('addAll failed');
          await this.open(name).then((c) => c.put(req, response));
        }
      },
    });
  }
  entries(name: string) {
    return [...(this.stores.get(name)?.keys() ?? [])].map((href) => new URL(href).pathname).sort();
  }
}

/**
 * The network as a worker sees it. A response holds its connection until its
 * body has been pulled — an unread HTTP/1.1 response does exactly that — and
 * `budget` caps the connections, so a handler that leaves bodies unread while
 * it waits for every request to arrive deadlocks the way Chrome did (#456).
 */
function network(site: Site, options: { budget?: number } = {}) {
  const state = { online: true, calls: [] as Array<{ url: string; cache?: string }> };
  let inUse = 0;
  const waiting: Array<() => void> = [];
  const acquire = async () => {
    if (options.budget === undefined || inUse < options.budget) { inUse += 1; return; }
    await new Promise<void>((resolve) => waiting.push(resolve));
    inUse += 1;
  };
  const release = () => { inUse -= 1; waiting.shift()?.(); };
  const fetch = async (input: string | { url: string }, init?: { cache?: string }) => {
    const url = typeof input === 'string' ? input : input.url;
    state.calls.push({ url, cache: init?.cache });
    if (!state.online) throw new TypeError('Failed to fetch');
    await acquire();
    const reply = site[new URL(url).pathname];
    const body = reply?.body ?? 'not found';
    let released = false;
    const stream = new ReadableStream({
      pull: (controller: ReadableStreamDefaultController<Uint8Array>) => {
        controller.enqueue(new TextEncoder().encode(body));
        if (!released) { released = true; release(); }
        controller.close();
      },
    });
    const response = new Response(stream, { status: reply?.status ?? (reply ? 200 : 404), headers: { 'content-type': reply?.type ?? 'text/plain' } });
    // Node builds Responses as "default"; a same-origin fetch in a browser yields "basic".
    Object.defineProperty(response, 'type', { value: 'basic' });
    return response;
  };
  return { fetch, state };
}

type Listener = (event: Record<string, unknown>) => void;

/** A fresh worker for one deployment. `caches` may be shared between workers to model several deployments on one origin. */
function worker(options: { scope?: string; site?: Site; budget?: number; caches?: FakeCaches; build?: string } = {}) {
  const scope = options.scope ?? `${ORIGIN}/`;
  const caches = options.caches ?? new FakeCaches();
  const net = network(options.site ?? deployment('/'), { budget: options.budget });
  const listeners = new Map<string, Listener>();
  const location = new URL(`${scope}sw.js`);
  const self = {
    registration: { scope },
    location,
    addEventListener: (type: string, fn: Listener) => listeners.set(type, fn),
    skipWaiting: vi.fn(async () => undefined),
    clients: { claim: vi.fn(async () => undefined) },
  };
  // Another build of the app is the same worker with another CACHE line, as the build script writes it.
  const script = options.build ? source.replace(/const CACHE = 'pb-[^']*';/, `const CACHE = '${options.build}';`) : source;
  runInNewContext(script, {
    self, location, URL, Response, Request, Headers, Promise, Set, Error,
    caches,
    // Relative URLs resolve against the worker's own script, as in a browser.
    fetch: (input: string | { url: string }, init?: { cache?: string }) => net.fetch(typeof input === 'string' ? new URL(input, location).href : input, init),
  });
  const fire = async (type: string, fields: Record<string, unknown> = {}) => {
    const pending: Promise<unknown>[] = [];
    listeners.get(type)?.({ waitUntil: (p: Promise<unknown>) => pending.push(p), ...fields });
    return within(Promise.all(pending));
  };
  const request = (url: string, init: { mode?: string; method?: string; headers?: Record<string, string> } = {}) => ({
    url, method: init.method ?? 'GET', mode: init.mode ?? 'cors', headers: new Headers(init.headers), destination: '',
  });
  /** One fetch event; resolves to what the worker answered, or null when it stayed out of it.
   *  Cache writes handed to waitUntil are awaited too, as the browser would keep the worker alive for them. */
  const get = async (req: object) => {
    const waitUntil = vi.fn();
    let answered: Promise<Response | void> | null = null;
    let handled = false;
    await fire('fetch', { request: req, waitUntil, respondWith: (p: Promise<Response | void>) => { handled = true; answered = p; } });
    const response = handled ? await answered : null;
    await Promise.all(waitUntil.mock.calls.map(([write]) => write));
    return { handled, waitUntil, response };
  };
  return { caches, net, self, fire, get, request, scope, name: cacheName(scope, options.build ?? BUILD) };
}

/** Fails a promise that never settles (the deadlock symptom) instead of hanging the suite. */
function within<T>(p: Promise<T>, ms = 3000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`did not settle within ${ms} ms`)), ms); })])
    .finally(() => clearTimeout(timer));
}

const nav = (url: string) => ({ url, method: 'GET', mode: 'navigate', headers: new Headers(), destination: 'document' });

describe('service worker precaches the app shell on install', () => {
  it.each(['/', '/PathBlender/'])('caches the document and everything it references under the scope %s', async (scopePath) => {
    const w = worker({ scope: `${ORIGIN}${scopePath}`, site: deployment(scopePath) });
    await w.fire('install');
    const p = (rel: string) => `${scopePath}${rel}`;
    expect(w.caches.entries(w.name)).toEqual([
      p(''), p('assets/favicon-day-D0fKFuoh.png'), p('assets/index-CALpeLJ6.js'), p('assets/index-T0gfB9qI.css'),
      p('icon-192.png'), p('icon-512.png'), p('manifest.webmanifest'),
    ]);
    // One cache, and only the one named for this deployment — not the bare build name earlier workers used.
    expect(await w.caches.keys()).toEqual([w.name]);
    // The document comes from the server, never from a stale HTTP cache copy.
    expect(w.net.state.calls.find((c) => c.url === `${w.scope}`)?.cache).toBe('reload');
    // The analytics script lives on another origin: not ours to fetch.
    expect(w.net.state.calls.some((c) => c.url.startsWith('https://cdn.example.com'))).toBe(false);
    expect(w.self.skipWaiting).toHaveBeenCalledOnce();
  });

  it('writes nothing when a referenced file is missing, and does not skip waiting', async () => {
    const site = deployment('/');
    delete site['/assets/index-T0gfB9qI.css'];
    const w = worker({ site });
    await expect(w.fire('install')).rejects.toThrow(/index-T0gfB9qI\.css 404/);
    expect(await w.caches.keys()).toEqual([]);
    expect(w.self.skipWaiting).not.toHaveBeenCalled();
  });

  it('still installs when the server only grants three connections at a time', async () => {
    // Five files are fetched together; three unread bodies would hold every
    // connection and the other two would never get one.
    const w = worker({ budget: 3 });
    await w.fire('install');
    expect(w.caches.entries(w.name)).toHaveLength(7);
    expect(w.self.skipWaiting).toHaveBeenCalledOnce();
  });
});

describe('service worker activate', () => {
  it('removes only the previous builds of its own scope, claims clients and warms the hashed build assets', async () => {
    const w = worker();
    // An earlier build of this very deployment: the same scope, another version.
    const previous = cacheName(`${ORIGIN}/`, 'pb-0.1.9-beta.3-202610171400');
    await w.caches.open(previous).then((c) => c.put(`${ORIGIN}/assets/old-AbCdEf12.js`, new Response('old')));
    await w.caches.open('other-app-cache-v1').then((c) => c.put(`${ORIGIN}/OtherApp/app.js`, new Response('other')));
    await w.fire('install');
    await w.fire('activate');
    expect((await w.caches.keys()).sort()).toEqual([w.name, 'other-app-cache-v1'].sort());
    expect(w.self.clients.claim).toHaveBeenCalledOnce();

    const entries = w.caches.entries(w.name);
    for (const asset of ['FieldCanvas3D-BjoEizWd.js', 'FieldCanvas3D-CctXJmlO.css', 'welcome-example-DkrRV_fF.js', 'gifenc.esm-sOOlYEo8.js',
      'worker-CIVfvm_e.js', 'chargedup2023-rendered-iwfPzYHu.png', 'app-icon-day-CsUg3EiN.png']) {
      expect(entries).toContain(`/assets/${asset}`);
    }
    // A name that merely looks hashed is skipped, and public 3D models are left
    // to be cached when they are actually used.
    expect(entries).not.toContain('/assets/photo-12345678.png');
    expect(entries.some((e) => e.startsWith('/fields3d/') || e.startsWith('/models/'))).toBe(false);
    expect(w.net.state.calls.some((c) => /\/(fields3d|models)\//.test(c.url))).toBe(false);
  });

  it('still activates offline: warming is best effort and must not discard the new worker', async () => {
    const w = worker();
    await w.fire('install');
    w.net.state.online = false;
    await expect(w.fire('activate')).resolves.toEqual([undefined]);
    expect(w.self.clients.claim).toHaveBeenCalledOnce();
    expect(await w.caches.keys()).toEqual([w.name]);
    // Nothing new could be warmed, but the shell is still served.
    expect(await (await w.get(nav(`${ORIGIN}/`))).response!.text()).toContain('<div id="root">');
  });

  it('keeps the previous cache when the names do not belong to this app', async () => {
    const w = worker();
    await w.caches.open('workbox-precache-v2-https://example.invalid');
    await w.fire('install');
    await w.fire('activate');
    expect((await w.caches.keys()).sort()).toEqual([w.name, 'workbox-precache-v2-https://example.invalid'].sort());
  });
});

describe('service worker fetch handler', () => {
  it.each(['/', '/PathBlender/'])('serves a hashed asset from the cache under the scope %s', async (scopePath) => {
    const w = worker({ scope: `${ORIGIN}${scopePath}`, site: deployment(scopePath) });
    const url = `${ORIGIN}${scopePath}assets/welcome-example-DkrRV_fF.js`;
    const first = await w.get(w.request(url));
    expect(first.handled).toBe(true);
    expect(await first.response.text()).toContain('createWelcomeExample');
    expect(first.waitUntil).toHaveBeenCalledOnce();
    expect(w.caches.entries(w.name)).toEqual([`${scopePath}assets/welcome-example-DkrRV_fF.js`]);

    w.net.state.online = false;
    const second = await w.get(w.request(url));
    expect(await second.response.text()).toContain('createWelcomeExample');
    expect(second.waitUntil).not.toHaveBeenCalled();
    // Offline without a copy is an honest failure, never index.html.
    const missing = await w.get(w.request(`${ORIGIN}${scopePath}assets/missing-AbCdEf12.js`));
    expect(missing.response?.type).toBe('error');
    expect(w.caches.entries(w.name)).toHaveLength(1);
  });

  it.each(['/', '/PathBlender/'])('only a navigation to the app falls back to the cached shell (scope %s)', async (scopePath) => {
    const w = worker({ scope: `${ORIGIN}${scopePath}`, site: deployment(scopePath) });
    await w.fire('install');
    await w.fire('activate');
    w.net.state.online = false;
    for (const suffix of ['', 'index.html', '?utm_source=chat']) {
      const hit = await w.get(nav(`${ORIGIN}${scopePath}${suffix}`));
      expect(hit.handled).toBe(true);
      expect(hit.response?.headers.get('content-type')).toMatch(/text\/html/);
      expect(await hit.response!.text()).toContain('<div id="root">');
    }
    // The missing script and image under the same scope get nothing, not the shell.
    for (const rel of ['assets/missing-AbCdEf12.js', 'assets/missing-AbCdEf12.png', 'assets/missing-AbCdEf12.css']) {
      const miss = await w.get(w.request(`${ORIGIN}${scopePath}${rel}`));
      expect(miss.response?.type).toBe('error');
    }
  });

  it('refreshes the shell from the server on an online navigation and stores the new copy', async () => {
    const site = deployment('/');
    const w = worker({ site });
    await w.fire('install');
    site['/'] = { type: 'text/html; charset=utf-8', body: '<!doctype html><div id="root">v2</div>' };
    const hit = await w.get(nav(`${ORIGIN}/`));
    expect(await hit.response!.text()).toContain('v2');
    expect(w.net.state.calls.at(-1)?.cache).toBe('no-cache');
    expect(hit.waitUntil).toHaveBeenCalledOnce();
    w.net.state.online = false;
    expect(await (await w.get(nav(`${ORIGIN}/`))).response!.text()).toContain('v2');
  });

  it('does not store a non-HTML answer as the shell', async () => {
    const site = deployment('/');
    const w = worker({ site });
    await w.fire('install');
    site['/'] = { type: 'application/json', body: '{"error":1}' };
    const hit = await w.get(nav(`${ORIGIN}/`));
    expect(hit.response?.headers.get('content-type')).toBe('application/json');
    expect(hit.waitUntil).not.toHaveBeenCalled();
    w.net.state.online = false;
    expect(await (await w.get(nav(`${ORIGIN}/`))).response!.text()).toContain('<div id="root">');
  });

  it('caches public 3D models when they are used, and keeps serving them offline', async () => {
    const w = worker();
    await w.fire('install');
    const url = `${ORIGIN}/models/mk5i-module.glb`;
    expect(await (await w.get(w.request(url))).response!.text()).toBe('glb');
    w.net.state.online = false;
    expect(await (await w.get(w.request(url))).response!.text()).toBe('glb');
    expect(w.caches.entries(w.name)).toContain('/models/mk5i-module.glb');
  });

  it.each([
    ['the worker script', 'http://127.0.0.1:4173/sw.js'],
    ['another app on the same origin', 'http://127.0.0.1:4173/OtherApp/app.js'],
    ['an extension-less path under the scope', 'http://127.0.0.1:4173/api/robots'],
    ['another origin', 'https://cdn.example.com/analytics.js'],
    ['a blob URL', 'blob:http://127.0.0.1:4173/8e1c7a2e-1b2b-4c3d-9e8f-0a1b2c3d4e5f'],
    ['a data URL', 'data:text/javascript,export default 1'],
    ['a navigation to another app on the same origin', 'http://127.0.0.1:4173/OtherApp/'],
  ])('leaves %s alone', async (_what, url) => {
    const w = worker();
    await w.fire('install');
    const calls = w.net.state.calls.length;
    const res = await w.get(url.endsWith('/OtherApp/') ? nav(url) : w.request(url));
    expect(res.handled).toBe(false);
    expect(w.net.state.calls).toHaveLength(calls);
    expect(w.caches.entries(w.name)).toHaveLength(7);
  });

  it('ignores non-GET and range requests', async () => {
    const w = worker();
    await w.fire('install');
    const calls = w.net.state.calls.length;
    const post = await w.get(w.request(`${ORIGIN}/assets/index-CALpeLJ6.js`, { method: 'POST' }));
    const range = await w.get(w.request(`${ORIGIN}/assets/index-CALpeLJ6.js`, { headers: { range: 'bytes=0-99' } }));
    expect(post.handled).toBe(false);
    expect(range.handled).toBe(false);
    expect(w.net.state.calls).toHaveLength(calls);
  });

  it('keeps only complete, successful copies', async () => {
    const site = deployment('/');
    site['/assets/partial-AbCdEf12.js'] = { status: 206, type: 'text/javascript', body: 'partial' };
    site['/models/broken.glb'] = { status: 404, type: 'text/html', body: 'not found' };
    const w = worker({ site });
    const partial = await w.get(w.request(`${ORIGIN}/assets/partial-AbCdEf12.js`));
    expect(partial.response?.status).toBe(206);
    expect(partial.waitUntil).not.toHaveBeenCalled();
    const broken = await w.get(w.request(`${ORIGIN}/models/broken.glb`));
    expect(broken.response?.status).toBe(404);
    expect(broken.waitUntil).not.toHaveBeenCalled();
    expect(w.caches.entries(w.name)).toEqual([]);
  });
});

describe('several deployments on one origin keep separate caches (#475)', () => {
  /** Caches on the shared origin that no PathBlender worker owns. */
  const UNRELATED = {
    'other-app-cache-v1': '/OtherApp/app.js',
    'pb-notes-v1': '/notes/one',
    'pathblender-notes-v1': '/notes/two',
    // What every worker before #475 left behind: `pb-<version>-<stamp>`, with no scope in the name.
    'pb-0.1.10-beta.29-202612251515': '/legacy/',
  };
  /** One origin's Cache Storage with the unrelated caches already on it. */
  async function origin() {
    const caches = new FakeCaches();
    for (const [name, path] of Object.entries(UNRELATED)) await caches.open(name).then((c) => c.put(`${ORIGIN}${path}`, new Response(name)));
    return caches;
  }
  type Worker = ReturnType<typeof worker>;
  const names = (caches: FakeCaches) => caches.keys().then((k) => k.sort());
  /** What is left in each unrelated cache, as pathnames. */
  const unrelatedNow = async (caches: FakeCaches) =>
    Object.fromEntries(await Promise.all(Object.keys(UNRELATED).map(async (name) => [name, caches.entries(name)])));
  const unrelatedIntact = Object.fromEntries(Object.entries(UNRELATED).map(([name, path]) => [name, [path]]));
  const under = (mount: string, paths: string[]) => paths.length > 0 && paths.every((p) => p.startsWith(mount));
  const activate = async (w: Worker) => { await w.fire('install'); await w.fire('activate'); };
  /** What a navigation to `mount` gets once the network is gone. */
  const offlineNavigation = async (w: Worker, mount: string) => {
    const hit = await w.get(nav(`${ORIGIN}${mount}`));
    return { handled: hit.handled, status: hit.response?.status, body: await hit.response?.text() };
  };
  const expectOwnDocumentOffline = async (w: Worker, mount: string, marker = `data-deploy="${mount}"`) => {
    w.net.state.online = false;
    const hit = await offlineNavigation(w, mount);
    expect(hit).toMatchObject({ handled: true, status: 200 });
    expect(hit.body).toContain(marker);
  };

  it('two subpaths with different builds: the second to activate deletes nothing, and each opens offline with its own document', async () => {
    const caches = await origin();
    const site = { ...deployment('/A/'), ...deployment('/B/') };
    const a = worker({ scope: `${ORIGIN}/A/`, site, caches, build: 'pb-1.0.0-202612290001' });
    const b = worker({ scope: `${ORIGIN}/B/`, site, caches, build: 'pb-1.0.0-202612290002' });
    await activate(a);
    expect(await names(caches)).toEqual([...Object.keys(UNRELATED), a.name].sort());
    expect(a.caches.entries(a.name)).toContain('/A/');
    await activate(b);
    expect(await names(caches)).toEqual([...Object.keys(UNRELATED), a.name, b.name].sort());
    expect(await unrelatedNow(caches)).toEqual(unrelatedIntact);
    expect(under('/A/', a.caches.entries(a.name))).toBe(true);
    expect(under('/B/', b.caches.entries(b.name))).toBe(true);
    await expectOwnDocumentOffline(a, '/A/');
    await expectOwnDocumentOffline(b, '/B/');
  });

  it('two subpaths with the same build: two caches, nothing mixed, each opens offline with its own document', async () => {
    const caches = await origin();
    const site = { ...deployment('/A/'), ...deployment('/B/') };
    const a = worker({ scope: `${ORIGIN}/A/`, site, caches });
    const b = worker({ scope: `${ORIGIN}/B/`, site, caches });
    await activate(a);
    await activate(b);
    expect(a.name).not.toBe(b.name);
    expect(await names(caches)).toEqual([...Object.keys(UNRELATED), a.name, b.name].sort());
    expect(under('/A/', a.caches.entries(a.name))).toBe(true);
    expect(under('/B/', b.caches.entries(b.name))).toBe(true);
    expect(await unrelatedNow(caches)).toEqual(unrelatedIntact);
    // A request of one deployment is never answered from the other's files.
    expect((await b.get(b.request(`${ORIGIN}/A/assets/index-CALpeLJ6.js`))).handled).toBe(false);
    expect((await b.get(nav(`${ORIGIN}/A/`))).handled).toBe(false);
    await expectOwnDocumentOffline(a, '/A/');
    await expectOwnDocumentOffline(b, '/B/');
  });

  it.each([
    ['/', '/PathBlender/'],
    ['/A/', '/A/sub/'],
  ])('nested scopes %s and %s: neither activation touches the other, and the outer one does not serve the inner files', async (outer, inner) => {
    const caches = await origin();
    const site = { ...deployment(outer), ...deployment(inner) };
    const o = worker({ scope: `${ORIGIN}${outer}`, site, caches, build: 'pb-1.0.0-202612290001' });
    const i = worker({ scope: `${ORIGIN}${inner}`, site, caches, build: 'pb-1.0.0-202612290002' });
    await activate(o);
    await activate(i);
    expect(await names(caches)).toEqual([...Object.keys(UNRELATED), o.name, i.name].sort());
    expect(await unrelatedNow(caches)).toEqual(unrelatedIntact);
    expect(o.caches.entries(o.name).some((p) => p.startsWith(inner))).toBe(false);
    expect(under(inner, i.caches.entries(i.name))).toBe(true);
    const before = o.caches.entries(o.name).length;
    expect((await o.get(o.request(`${ORIGIN}${inner}assets/index-CALpeLJ6.js`))).handled).toBe(false);
    expect((await o.get(nav(`${ORIGIN}${inner}`))).handled).toBe(false);
    expect(o.caches.entries(o.name)).toHaveLength(before);
    await expectOwnDocumentOffline(o, outer);
    await expectOwnDocumentOffline(i, inner);
  });

  it.each([
    ['/A/', '/AB/'],
    ['/A/', '/A%2FB/'],
    ['/A/', '/a/'],
  ])('look-alike scopes %s and %s are two deployments with two caches', async (first, second) => {
    const caches = await origin();
    const site = { ...deployment(first), ...deployment(second) };
    const one = worker({ scope: `${ORIGIN}${first}`, site, caches, build: 'pb-1.0.0-202612290001' });
    const two = worker({ scope: `${ORIGIN}${second}`, site, caches, build: 'pb-1.0.0-202612290002' });
    await activate(one);
    await activate(two);
    expect(one.name).not.toBe(two.name);
    expect(await names(caches)).toEqual([...Object.keys(UNRELATED), one.name, two.name].sort());
    expect(await unrelatedNow(caches)).toEqual(unrelatedIntact);
    await expectOwnDocumentOffline(one, first);
    await expectOwnDocumentOffline(two, second);
  });

  it('a redeploy of one path replaces only that path\'s previous build; the neighbour and the unrelated caches stay', async () => {
    const caches = await origin();
    const site = { ...deployment('/A/'), ...deployment('/B/') };
    const a1 = worker({ scope: `${ORIGIN}/A/`, site, caches, build: 'pb-1.0.0-202612290001' });
    const b = worker({ scope: `${ORIGIN}/B/`, site, caches, build: 'pb-1.0.0-202612290002' });
    await activate(a1);
    await activate(b);
    const neighbour = b.caches.entries(b.name);
    // The redeploy: the server now serves a new document and a worker with a new version.
    site['/A/'] = { type: 'text/html; charset=utf-8', body: '<!doctype html><body data-deploy="/A/">v2</body>' };
    const a2 = worker({ scope: `${ORIGIN}/A/`, site, caches, build: 'pb-1.0.0-202612290003' });
    await activate(a2);
    expect(await names(caches)).toEqual([...Object.keys(UNRELATED), b.name, a2.name].sort());
    expect(await unrelatedNow(caches)).toEqual(unrelatedIntact);
    expect(b.caches.entries(b.name)).toEqual(neighbour);
    await expectOwnDocumentOffline(a2, '/A/', 'v2');
    await expectOwnDocumentOffline(b, '/B/');
  });

  it('one scope written two ways is one deployment: the newer build replaces the older', async () => {
    const caches = new FakeCaches();
    const site = deployment('/My%20App/');
    const spelt = worker({ scope: `${ORIGIN}/My%20App/`, site, caches, build: 'pb-1.0.0-202612290001' });
    const typed = worker({ scope: `${ORIGIN}/My App/`, site, caches, build: 'pb-1.0.0-202612290002' });
    await activate(spelt);
    expect(await names(caches)).toEqual([cacheName(`${ORIGIN}/My%20App/`, 'pb-1.0.0-202612290001')]);
    await activate(typed);
    expect(await names(caches)).toEqual([typed.name]);
    await expectOwnDocumentOffline(typed, '/My%20App/', 'data-deploy="/My%20App/"');
  });

  it('leaves alone every cache it cannot positively own', async () => {
    const caches = await origin();
    const here = encodeURIComponent(`${ORIGIN}/`);
    // A bare build name (what workers before #475 opened), another deployment
    // of this product, this scope with something that is not a build, no scope
    // at all, another case, and names that merely start the same way.
    const strangers = [
      BUILD,
      `pathblender@${encodeURIComponent(`${ORIGIN}/OtherApp/`)}@pb-1.0.0-202612290001`,
      `pathblender@${here}@notes`,
      'pathblender@pb-1.0.0-202612290001',
      `PathBlender@${here}@${BUILD}`,
      'pathblender@',
      'pathblender@x',
    ];
    for (const name of strangers) await caches.open(name).then((c) => c.put(`${ORIGIN}/x`, new Response(name)));
    const w = worker({ caches });
    await activate(w);
    expect(await names(caches)).toEqual([...Object.keys(UNRELATED), ...strangers, w.name].sort());
    for (const name of strangers) expect(caches.entries(name)).toEqual(['/x']);
  });

  it('names a cache by the normalised scope, so look-alike paths never share one', () => {
    const key = encodeURIComponent(`${ORIGIN}/A/`);
    // Three parts, in order: the product, the scope, the build.
    expect(cacheName(`${ORIGIN}/A/`, 'pb-1.0.0-202612290001')).toBe(`pathblender@${key}@pb-1.0.0-202612290001`);
    // The scope is the URL the browser normalised, whatever way it was written.
    expect(cacheName('http://EXAMPLE.com:80/A/')).toBe(cacheName('http://example.com/A/'));
    expect(cacheName(`${ORIGIN}/My%20App/`)).toBe(cacheName(`${ORIGIN}/My App/`));
    // No separator occurs inside the encoded scope, so the name cannot be read two ways.
    expect(key).not.toMatch(/[@/]/);
  });
});

describe('service worker contract with the build', () => {
  const extractCacheNames = (text: string) =>
    text.split(/\r?\n/).map((line) => line.match(/^.*const CACHE = '(pb-[^']+)'.*$/)?.[1]).filter(Boolean);

  it('exposes one single-line CACHE constant, the first pb- name in the file', () => {
    // deploy.yml reads the cache name with `sed -nE "s/^.*const CACHE = '(pb-[^']+)'.*$/\1/p" | head -1`
    // and scripts/set-sw-version.mjs rewrites that same line on every build.
    expect(extractCacheNames(source)).toEqual([BUILD]);
    // Windows checkouts convert sw.js to CRLF; the single-line contract must hold for both LF and CRLF (#495).
    expect(extractCacheNames(source.replace(/\r?\n/g, '\r\n'))).toEqual([BUILD]);
    expect(BUILD).toMatch(/^pb-\d+\.\d+\.\d+(?:-beta\.\d+)?-\d{12}$/);
  });
});
