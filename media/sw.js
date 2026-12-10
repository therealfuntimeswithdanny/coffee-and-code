// Coffee & Code service worker: client-side caching for post pages and
// media. Everything remains revalidated against the network (and ultimately
// the AT Protocol) — the caches only make repeat reads instant and keep
// pages available through brief outages. Posting 'CLEAR_CACHE' empties
// every bucket; the account page also exposes that as a button.
const VERSION = 'v2';
const PAGES = `cc-pages-${VERSION}`;
const IMAGES = `cc-images-${VERSION}`;
const STATIC = `cc-static-${VERSION}`;
const ALL_CACHES = [PAGES, IMAGES, STATIC];
const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
// State-changing and credential-adjacent pages must never serve stale
// snapshots — the same exclusions the edge HTML cache uses.
const NEVER_CACHE_PAGE = /^\/(auth|account|email)(\/|$)/;
const MAX_PAGE_ENTRIES = 150;

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => !ALL_CACHES.includes(key)).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'CLEAR_CACHE') {
    event.waitUntil(caches.keys().then((keys) => Promise.all(keys.map((key) => caches.delete(key)))));
  }
});

async function putSafe(cacheName, request, response) {
  try {
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > MAX_ENTRY_BYTES) return;
    const cache = await caches.open(cacheName);
    await cache.put(request, response);
  } catch {
    // Quota errors and opaque responses are not worth failing a render over.
  }
}

// Keep the page store bounded so a long browsing session does not grow it
// without limit — oldest entries out first, like the edge memory cache.
async function trimPages() {
  try {
    const cache = await caches.open(PAGES);
    const keys = await cache.keys();
    for (let i = 0; i <= keys.length - MAX_PAGE_ENTRIES; i += 1) {
      await cache.delete(keys[i]);
    }
  } catch { /* best effort */ }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);

  // Post pages and other document navigations: serve the cached copy
  // instantly while the network refresh lands for the next visit. Auth,
  // account, and email pages stay network-only.
  if (request.mode === 'navigate') {
    if (NEVER_CACHE_PAGE.test(url.pathname)) return;
    event.respondWith((async () => {
      const cached = await (await caches.open(PAGES)).match(request);
      const network = fetch(request)
        .then((response) => {
          if (response.ok && (response.headers.get('content-type') || '').includes('text/html')) {
            putSafe(PAGES, request, response.clone()).then(trimPages);
          }
          return response;
        })
        .catch(() => undefined);
      // Prefer the fresh copy when it is fast; the cached page is the
      // immediate answer and the offline fallback.
      if (cached) return cached;
      const response = await network;
      if (response) return response;
      return cached || Response.error();
    })());
    return;
  }

  // Images through the site CDN (blob URLs are content-addressed by cid, so
  // cache-first is safe) and content-hashed chunk files get hard client-side
  // caching. Every other same-origin script/style is mutable — the entry files
  // that import the hashed chunks change on every deploy, so they must
  // revalidate. (A cache-first entry once pinned an entire stale chunk graph,
  // including a dead handleResolver host that broke OAuth sign-in.)
  const isImage = url.hostname === 'cdn.coffeencode.cc'
    || url.pathname.startsWith('/blob/')
    || request.destination === 'image';
  const isImmutableStatic = url.origin === self.location.origin && url.pathname.startsWith('/components/chunks/');
  const isMutableStatic = !isImmutableStatic
    && url.origin === self.location.origin
    && /\.(js|css|woff2?)$/.test(url.pathname);
  if (!isImage && !isImmutableStatic && !isMutableStatic) return;

  event.respondWith((async () => {
    if (isImage || isImmutableStatic) {
      const cached = await caches.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await putSafe(isImage ? IMAGES : STATIC, request, response.clone());
      return response;
    }
    // Mutable static: network-first, cache as the offline fallback.
    try {
      const response = await fetch(request);
      if (response.ok) await putSafe(STATIC, request, response.clone());
      return response;
    } catch {
      const cached = await caches.match(request);
      return cached || Response.error();
    }
  })());
});
