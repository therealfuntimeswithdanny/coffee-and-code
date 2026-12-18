// Coffee & Code service worker: client-side caching for post pages and
// media. Everything remains revalidated against the network (and ultimately
// the AT Protocol) — the caches only make repeat reads instant and keep
// pages available through brief outages. Posting 'CLEAR_CACHE' empties
// every bucket; the account page also exposes that as a button.
const VERSION = 'v3';
const PAGES = `cc-pages-${VERSION}`;
const IMAGES = `cc-images-${VERSION}`;
const STATIC = `cc-static-${VERSION}`;
const ALL_CACHES = [PAGES, IMAGES, STATIC];
const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
// Byte budgets per cache: images may grow to 100 MB, text content (pages and
// scripts) to 10 MB each. Sizes live in a per-cache meta entry so budgets and
// stats survive worker restarts.
const LIMITS = {
  [IMAGES]: 100 * 1024 * 1024,
  [PAGES]: 10 * 1024 * 1024,
  [STATIC]: 10 * 1024 * 1024,
};
const META_URL = `${self.location.origin}/__cc-cache-meta`;
// State-changing and credential-adjacent pages must never serve stale
// snapshots — the same exclusions the edge HTML cache uses.
const NEVER_CACHE_PAGE = /^\/(auth|account|email)(\/|$)/;
const MAX_PAGE_ENTRIES = 150;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    try {
      const response = await fetch('/offline.html', { cache: 'no-cache' });
      if (response.ok) await (await caches.open(PAGES)).put(new URL('/offline.html', self.location.origin), response);
    } catch { /* Offline shell is best effort; page caching still works. */ }
    await self.skipWaiting();
  })());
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
  if (event.data === 'CACHE_STATS') {
    event.waitUntil((async () => {
      const stats = {};
      for (const name of ALL_CACHES) {
        const cache = await caches.open(name);
        const keys = await cache.keys();
        const meta = await loadMeta(cache);
        let bytes = 0, entries = 0;
        for (const request of keys) {
          if (request.url === META_URL) continue;
          entries += 1;
          bytes += meta[request.url] || 0;
        }
        stats[name] = { entries, bytes, limit: LIMITS[name] || 0 };
      }
      event.source?.postMessage({ type: 'CACHE_STATS', stats });
    })());
  }
});

async function loadMeta(cache) {
  try {
    const response = await cache.match(META_URL);
    const meta = response ? await response.json() : {};
    return meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
  } catch {
    return {};
  }
}

async function saveMeta(cache, meta) {
  try {
    await cache.put(META_URL, new Response(JSON.stringify(meta), {
      headers: { 'Content-Type': 'application/json' },
    }));
  } catch { /* Ledger loss just means the next trim rescans. */ }
}

async function entrySize(response) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > 0) return length;
  try {
    return (await response.clone().blob()).size;
  } catch {
    return 0;
  }
}

async function putSafe(cacheName, request, response) {
  try {
    const size = await entrySize(response);
    if (size > MAX_ENTRY_BYTES) return;
    const cache = await caches.open(cacheName);
    const meta = await loadMeta(cache);
    await cache.put(request, response);
    meta[request.url] = size;
    trimCache(cacheName, cache, meta).catch(() => {});
  } catch {
    // Quota errors and opaque responses are not worth failing a render over.
  }
}

// Evict oldest entries until the cache fits its byte budget, then persist the
// ledger. Entries the ledger doesn't know (from before budgets existed) get
// measured once here.
async function trimCache(cacheName, cache, meta) {
  const limit = LIMITS[cacheName];
  if (!limit) return;
  const keys = await cache.keys();
  for (const request of keys) {
    if (request.url === META_URL || request.url in meta) continue;
    try {
      const stored = await cache.match(request);
      meta[request.url] = stored ? await entrySize(stored) : 0;
    } catch { /* Unmeasurable entries count as zero. */ }
  }
  let total = Object.values(meta).reduce((sum, size) => sum + (size || 0), 0);
  for (const request of keys) {
    if (total <= limit) break;
    if (request.url === META_URL) continue;
    await cache.delete(request);
    total -= meta[request.url] || 0;
    delete meta[request.url];
  }
  await saveMeta(cache, meta);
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
    const cachedPage = caches.open(PAGES).then((cache) => cache.match(request));
    const network = cachedPage.then((cached) => fetch(request)
        .then((response) => {
          if (response.ok && (response.headers.get('content-type') || '').includes('text/html')) {
            const refresh = (async () => {
              let hasNewHomePost = false;
              if (url.pathname === '/' && cached) {
                try {
                  const [oldHtml, newHtml] = await Promise.all([cached.clone().text(), response.clone().text()]);
                  // The lead <article> carries more attributes than its class
                  // (data-block-author-did on every story), so match the
                  // class anywhere in the tag rather than the exact tag text.
                  const leadPost = (html) => html.match(/<article\b[^>]*\bclass="lead-story"[^>]*>[\s\S]*?<a\b[^>]*\bclass="lead-image"[^>]*\bhref="([^"]+)"/)?.[1] || '';
                  hasNewHomePost = Boolean(leadPost(newHtml) && leadPost(oldHtml) !== leadPost(newHtml));
                } catch { /* A comparison failure still refreshes the cached page. */ }
              }
              await putSafe(PAGES, request, response.clone());
              await trimPages();
              if (hasNewHomePost) {
                const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
                windows.filter((client) => {
                  try {
                    const clientUrl = new URL(client.url);
                    return clientUrl.origin === self.location.origin && clientUrl.pathname === '/';
                  } catch { return false; }
                }).forEach((client) => client.postMessage({ type: 'HOME_NEW_POST' }));
              }
            })();
            return refresh.then(() => response);
          }
          return response;
        })
        .catch(() => undefined));
    event.waitUntil(network);
    event.respondWith((async () => {
      const cached = await cachedPage;
      // The local copy is the immediate answer; the background response
      // replaces it in cache and notifies the home page if a new story arrived.
      if (cached) return cached;
      const response = await network;
      if (response) return response;
      if (cached) return cached;
      return (await (await caches.open(PAGES)).match(new URL('/offline.html', self.location.origin))) || Response.error();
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
