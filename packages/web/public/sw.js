/*
 * PathBlender service worker — static assets only (study §7.1 PWA).
 * App shell: precached on install; hashed build assets are cache-first, the
 * document is network-first so updates land on reload. Only a navigation to the
 * app itself may fall back to the cached shell. Nothing outside the
 * registration scope is read, cached or deleted — every cache this worker owns
 * is named for that scope, so deployments of the app on one origin keep apart —
 * and no user path data is ever cached or sent.
 */
// CACHE is rewritten by scripts/set-sw-version.mjs on every build
// so each release ships a fresh cache namespace automatically.
const CACHE = 'pb-0.1.8-beta.100-202610081357';
// That build version says which release this is, not which deployment: two
// PathBlenders on one origin (/A/ and /B/, or / and /PathBlender/) ship the
// same value, and a worker cleaning up by it deleted its neighbour's cache and
// every unrelated `pb-` store such as pb-notes-v1 (#475). So every cache this
// worker opens or removes is named at run time from three parts:
//
//   pathblender @ <the registration scope, URL-encoded> @ <the build version>
//
// `pathblender@` is this product's own namespace — `pb-` is a prefix anyone
// might pick — and the scope is the normalised registration.scope, so /A/,
// /A/sub/ and /AB/ never share a name. Caches from before this scheme
// (`pb-<version>-<stamp>`, no scope in the name) cannot be attributed to any
// one deployment — two subpath deployments of one build shared the name — so
// this worker never deletes them. The browser reclaims them under storage
// pressure, as it does any origin's caches.
const NAMESPACE = 'pathblender';
const CORE = ['./', './manifest.webmanifest', './icon-192.png', './icon-512.png'];
// Un-hashed static directories the app owns, relative to its scope. Everything
// under assets/ is content-hashed build output.
const STATIC_DIRS = ['assets/', 'fields3d/', 'models/'];
// Vite's content-hashed file names (`index-CALpeLJ6.js`): the entry bundle
// names every asset and lazy chunk it can reach in this shape.
const HASHED_NAME = /\b([A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+)\b/g;
const REFERENCE = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;

// Paths are resolved against the registration scope — where the app lives —
// never against this script's own URL: on a subpath deployment the worker sits
// at /PathBlender/sw.js while the assets are under /PathBlender/assets/.
const SCOPE = new URL(self.registration.scope);
// The cache of this deployment, and the prefix every build of it shares.
// Encoding the scope leaves no separator inside it, so a name can be read one way only.
const OWNED = `${NAMESPACE}@${encodeURIComponent(SCOPE.href)}@`;
const CACHE_NAME = `${OWNED}${CACHE}`;
/** The build version a cache name was made for, or null unless this product made it for exactly this scope. */
function ownBuild(name) {
  if (!name.startsWith(OWNED)) return null;
  const build = name.slice(OWNED.length);
  return build.startsWith('pb-') ? build : null;
}
// The document is cached under this one key, so any navigation to the app
// (with or without a query string, as / or /index.html) finds it offline.
const SHELL = SCOPE.href;
const STATIC_FILES = new Set([...CORE, 'index.html'].map((rel) => new URL(rel, SCOPE).pathname.slice(SCOPE.pathname.length)));

/** Path of `url` relative to the scope, or null when the URL is not this app's. */
function appPath(url) {
  return url.origin === SCOPE.origin && url.href.startsWith(SCOPE.href)
    ? url.pathname.slice(SCOPE.pathname.length)
    : null;
}
const isShell = (path) => path === '' || path === 'index.html';
const isStatic = (path) => STATIC_FILES.has(path) || STATIC_DIRS.some((dir) => path.startsWith(dir));
const isCode = (url) => /\.(?:js|css)$/.test(url.pathname);
/** A reference resolved against `base` (the scope for the document, the module for a bundle), or null when it is not one of the app's static files. */
function staticReference(rel, base = SCOPE) {
  let url;
  try {
    url = new URL(rel, base);
  } catch {
    return null; // a malformed href in the document is not worth failing the install
  }
  const path = appPath(url);
  return path !== null && isStatic(path) ? { url, path } : null;
}
// Only complete same-origin responses are worth keeping: no partial content,
// no opaque or cross-origin copy that could not be reused anyway.
const cacheable = (response) => response.status === 200 && response.type === 'basic';
const isHtml = (response) => /text\/html/i.test(response.headers.get('content-type') ?? '');

/** Keep the worker alive until a cache write finishes, without delaying the response. */
function keepAlive(event, write) {
  try {
    event.waitUntil(Promise.resolve(write).catch(() => {}));
  } catch {
    /* the event is already closed; the write is best effort */
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheShell().then(() => self.skipWaiting()));
});

/**
 * Fetch the document straight from the server — the HTTP cache may still hold
 * the previous deployment's index.html — and cache it with everything it
 * references. Nothing is written unless every request succeeded, so a failed
 * install never leaves a half-filled cache behind.
 */
async function precacheShell() {
  const document = await fetch(SHELL, { cache: 'reload' });
  if (!cacheable(document)) throw new Error(`app shell unavailable: ${document.status}`);
  const copy = document.clone();
  const html = await document.text();
  // The manifest's icons are not linked from the document; the PWA needs them too.
  const wanted = [...CORE.filter((rel) => rel !== './'), ...[...html.matchAll(REFERENCE)].map((m) => m[1])];
  const referenced = [...new Set(wanted.map((rel) => staticReference(rel)?.url.href))]
    .filter((href) => href && href !== SHELL);
  const files = await Promise.all(referenced.map(async (href) => {
    // Hashed names are immutable, so the HTTP cache may answer this one.
    const response = await fetch(href);
    if (!cacheable(response)) throw new Error(`precache failed: ${new URL(href).pathname} ${response.status}`);
    // Drain the copy now: an unread body keeps its connection, and on HTTP/1.1 the
    // requests still waiting for a connection would never get one otherwise.
    await response.clone().text();
    return [href, response];
  }));
  const cache = await caches.open(CACHE_NAME);
  await Promise.all([[SHELL, copy], ...files].map(([href, response]) => cache.put(href, response)));
}

self.addEventListener('activate', (event) => {
  // Nothing here may reject: a rejected activate discards the new worker and
  // leaves the previous version in charge. Stale caches it fails to remove are
  // removed by the next activation instead.
  event.waitUntil((async () => {
    // Only earlier builds of this very deployment: another deployment path of
    // the app on the same origin keeps its own caches, named for its own scope.
    const stale = (await caches.keys().catch(() => [])).filter((name) => {
      const build = ownBuild(name);
      return build !== null && build !== CACHE;
    });
    await Promise.all(stale.map((name) => caches.delete(name).catch(() => false)));
    await self.clients.claim().catch(() => undefined);
    await warmBuildAssets().catch(() => undefined);
  })());
});

/**
 * The first visit loads before this worker can intercept anything, and its
 * welcome screen never asks for the field artwork — so the hashed assets the
 * app can only reach later (other seasons' artwork, lazy chunks, the WPILOG
 * worker) are warmed here rather than on first use. Best effort: whatever fails
 * is cached when it is first requested online.
 */
async function warmBuildAssets() {
  const cache = await caches.open(CACHE_NAME);
  const shell = await cache.match(SHELL, { ignoreVary: true });
  if (!shell) return;
  const queue = new Set(); // scripts and styles to read for more names
  const found = new Set();
  for (const m of (await shell.text()).matchAll(REFERENCE)) {
    const ref = staticReference(m[1]);
    if (ref?.path.startsWith('assets/')) (isCode(ref.url) ? queue : found).add(ref.url.href);
  }
  // Read one after another: each script may name further chunks of its own.
  for (const href of queue) {
    const script = await cachedCopy(cache, href);
    if (!script) continue;
    for (const m of (await script.text()).matchAll(HASHED_NAME)) {
      const ref = staticReference(m[1], href); // build assets live beside the module that names them
      if (!ref?.path.startsWith('assets/') || queue.has(ref.url.href) || found.has(ref.url.href)) continue;
      (isCode(ref.url) ? queue : found).add(ref.url.href);
    }
  }
  await Promise.all([...queue, ...found].map(async (href) => {
    if (await cache.match(href, { ignoreVary: true }).catch(() => null)) return;
    try {
      const response = await fetch(href);
      if (cacheable(response)) await cache.put(href, response);
    } catch {
      /* best effort: cached when first requested online */
    }
  }));
}
/** A build file's cached copy, fetched and cached on the spot when missing; null when it cannot be had. */
async function cachedCopy(cache, href) {
  const hit = await cache.match(href, { ignoreVary: true }).catch(() => null);
  if (hit) return hit;
  try {
    const response = await fetch(href);
    if (!cacheable(response)) return null;
    const copy = response.clone();
    await cache.put(href, response);
    return copy;
  } catch {
    return null;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (!/^https?:$/.test(url.protocol)) return; // blob: and data: URLs are never ours
  const path = appPath(url);
  if (path === null) return; // another origin, or another app on a shared origin
  if (request.mode === 'navigate') {
    // Only a navigation to the app itself may degrade to the cached shell.
    if (isShell(path)) event.respondWith(networkFirstDocument(event, request));
    return;
  }
  // Not ours to cache (the worker script, other files on a shared origin), or a
  // range request whose partial response must not become the cached copy.
  if (!isStatic(path) || request.headers.has('range')) return;
  event.respondWith(cacheFirst(event, request));
});

async function cacheFirst(event, request) {
  const cache = await caches.open(CACHE_NAME);
  const hit = await cache.match(request, { ignoreVary: true });
  if (hit) return hit;
  try {
    const response = await fetch(request);
    if (cacheable(response)) keepAlive(event, cache.put(request, response.clone()));
    return response;
  } catch {
    return Response.error(); // a missing file stays missing — it never becomes index.html
  }
}

async function networkFirstDocument(event, request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetchDocument(request);
    if (cacheable(response) && isHtml(response)) keepAlive(event, cache.put(SHELL, response.clone()));
    return response;
  } catch {
    return (await cache.match(SHELL, { ignoreVary: true })) ?? Response.error();
  }
}

/** Revalidate with the server so a reload really sees a new deployment. */
async function fetchDocument(request) {
  try {
    return await fetch(request, { cache: 'no-cache' });
  } catch {
    // Offline fails here and the plain fetch fails the same way; the fallback is
    // for engines that refuse init on a navigation request.
    return fetch(request);
  }
}
