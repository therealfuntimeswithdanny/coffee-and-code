import { Hono, type Context } from 'hono';
import { Env } from './types';
import homeRouter from './routes/home';
import postsRouter from './routes/posts';
import pagesRouter from './routes/pages';
import metaRouter from './routes/meta';
import searchRouter from './routes/search';
import reactionsRouter from './routes/reactions';
import commentsRouter from './routes/comments';
import verificationsRouter from './routes/verifications';
import usersRouter from './routes/users';
import forumRouter from './routes/forum';
import forumApiRouter from './routes/forumApi';
import apiRouter from './routes/api';
import pushRouter from './routes/push';
import emailRouter from './routes/email';
import authProofRouter from './routes/authProof';
import browserRunRouter from './routes/browserRun';
import { typeaheadApi, typeaheadPages } from './routes/typeahead';
import { dispatchPushNotifications } from './lib/push';
import { dispatchEmailNotifications } from './lib/emailSubscriptions';
import { configureSharedCache } from './lib/atproto';
import { renderLayout } from './templates/layout';
import { isPreviewOrigin, PREVIEW_METADATA_PATH, previewClientMetadata } from './lib/previewOAuth';
import productionClientMetadata from '../media/oauth-client-metadata.json';

const app = new Hono<{ Bindings: Env }>();
const PUBLIC_HTML_CACHE_TTL_SECONDS = 60;
const isPathOrChild = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

// Public pages render the same HTML for every visitor except the nav chrome,
// which the cc_nav hint cookie paints signed-in. Key the edge page cache on a
// hash of that cookie so signed-in shells never leak into the anonymous
// entry, then cache briefly so hot pages skip the Worker render and AT
// Protocol reads. Account/auth/email flows stay uncached because they carry
// state-changing or credential-adjacent links, and the short TTL bounds how
// long a newly published story can wait before appearing.
app.use('*', async (c, next) => {
  // Publish the shared KV binding for the atproto cache layer before any route
  // resolves — the module-level binding avoids threading env through helpers.
  configureSharedCache(c.env);
  const path = new URL(c.req.url).pathname;
  // The home page is the live publication front page: render it on each load
  // so readers checking back after a publish see the newest posts.
  if (path === '/') return next();
  const cacheablePath = !isPathOrChild(path, '/auth')
    && !isPathOrChild(path, '/account')
    && !isPathOrChild(path, '/email');
  if (c.req.method !== 'GET' || !cacheablePath || typeof caches === 'undefined') return next();

  let pageCacheUrl = c.req.url;
  const navCookie = (c.req.header('cookie') || '').match(/(?:^|;\s*)cc_nav=([^;]*)/)?.[1];
  if (navCookie) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(navCookie));
      const hash = Array.from(new Uint8Array(digest).subarray(0, 12), (byte) => byte.toString(16).padStart(2, '0')).join('');
      const keyed = new URL(pageCacheUrl);
      keyed.searchParams.set('__ccnav', hash);
      pageCacheUrl = keyed.toString();
    } catch { /* A hashing failure falls back to the anonymous cache entry. */ }
  }
  const cacheKey = new Request(pageCacheUrl);
  try {
    const cached = await caches.default.match(cacheKey);
    const cachedAt = cached ? Date.parse(cached.headers.get('X-Cached-At') || '') : Number.NaN;
    if (cached && Number.isFinite(cachedAt) && Date.now() - cachedAt < PUBLIC_HTML_CACHE_TTL_SECONDS * 1000) return cached;
  } catch {
    // The Cache API is unavailable in some local/test contexts; render normally.
  }

  await next();

  const contentType = c.res.headers.get('content-type') || '';
  if (c.res.status !== 200 || !contentType.includes('text/html') || c.res.headers.has('set-cookie')) return;
  const cacheable = new Response(c.res.clone().body, {
    status: c.res.status,
    statusText: c.res.statusText,
    headers: c.res.headers,
  });
  cacheable.headers.set('Cache-Control', `public, max-age=${PUBLIC_HTML_CACHE_TTL_SECONDS}`);
  cacheable.headers.set('X-Cached-At', new Date().toISOString());
  try {
    c.executionCtx.waitUntil(caches.default.put(cacheKey, cacheable));
  } catch {
    // Cache writes are an optimization, never a reason to fail the request.
  }
});

// Mount routes
// Preview deployments serve their own OAuth client metadata (see previewOAuth).
app.get(PREVIEW_METADATA_PATH, (c) => {
  const origin = new URL(c.req.url).origin;
  if (!isPreviewOrigin(origin)) return c.notFound();
  return c.json(previewClientMetadata(productionClientMetadata, origin), 200, { 'Cache-Control': 'public, max-age=300' });
});
app.route('/tools/typeahead', typeaheadPages);
app.route('/api/typeahead', typeaheadApi);
app.route('/', homeRouter);
app.route('/', pagesRouter);
app.route('/', metaRouter);
app.route('/search', searchRouter);
app.route('/api/reactions', reactionsRouter);
app.route('/api/comments', commentsRouter);
app.route('/api/verifications', verificationsRouter);
app.route('/api/browser-run', browserRunRouter);
app.route('/api', apiRouter);
app.route('/api/push', pushRouter);
app.route('/api/auth/proof', authProofRouter);
app.route('/', emailRouter);
app.route('/api/forum', forumApiRouter);
app.route('/user', usersRouter);
app.route('/forum', forumRouter);
// Keep the two-segment story route after named page and API routes.
app.route('/', postsRouter);

app.get('/:rkey', (c) => {
  const rkey = encodeURIComponent(c.req.param('rkey'));
  const search = new URL(c.req.url).search;
  return c.redirect(`/post/${rkey}${search}`, 301);
});

const escapeHtml = (value: string) => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const wantsJson = (c: Context<{ Bindings: Env }>) => {
  const path = new URL(c.req.url).pathname;
  return isPathOrChild(path, '/api') || (c.req.header('accept') || '').includes('application/json');
};

function renderNotFound(c: Context<{ Bindings: Env }>) {
  if (wantsJson(c)) return c.json({ error: 'Not found.' }, 404);
  const body = `
    <section class="not-found">
      <h1>Page not found</h1>
      <p>The page you're looking for doesn't exist. It may have moved or been removed.</p>
      <div class="not-found__actions">
        <a href="/" class="read-link">Home <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>
        <a href="/archive" class="read-link">Browse archive <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>
        <button type="button" class="read-link search-button-link" data-open-search>Search articles <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></button>
      </div>
    </section>
  `;

  const metaTags = `
    <meta property="og:title" content="Page not found — ${escapeHtml(c.env.PUB_NAME)}">
    <meta property="og:description" content="The requested page could not be found.">
    <meta property="og:type" content="website">
  `;

  return c.html(renderLayout(c, 'Page Not Found', body, metaTags), 404);
}

// Routes that call c.notFound() get the same page as unmatched paths.
app.notFound(renderNotFound);
app.all('*', renderNotFound);

// Anything a route throws lands here instead of Hono's bare "Internal Server
// Error": API callers get JSON, readers get the site shell with a way back.
// Error responses are never edge-cached (the page cache only stores 200s).
app.onError((error, c) => {
  console.error(`Unhandled error on ${c.req.method} ${new URL(c.req.url).pathname}:`, error);
  if (wantsJson(c)) return c.json({ error: 'Something went wrong. Please try again.' }, 500);
  const body = `
    <section class="not-found">
      <h1>Something went wrong</h1>
      <p>This page hit an unexpected error. It’s usually temporary — try again in a moment.</p>
      <div class="not-found__actions">
        <a href="${escapeHtml(new URL(c.req.url).pathname)}" class="read-link">Try again <i class="fa-solid fa-rotate-right" aria-hidden="true"></i></a>
        <a href="/" class="read-link">Home <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>
        <a href="https://status.coffeencode.cc" class="read-link" target="_blank" rel="noopener">System status <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a>
      </div>
    </section>
  `;
  try {
    return c.html(renderLayout(c, 'Something went wrong', body, '<meta name="robots" content="noindex">'), 500);
  } catch {
    return c.text('Something went wrong. Please try again.', 500);
  }
});

export default {
  fetch: app.fetch,
  scheduled: (_event: ScheduledEvent, env: Env, ctx: ExecutionContext) => {
    ctx.waitUntil(dispatchPushNotifications(env));
    ctx.waitUntil(dispatchEmailNotifications(env));
  },
};
