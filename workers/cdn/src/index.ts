// atCDN: a public CDN for AT Protocol images (cdn.coffeencode.cc).
//
// The homepage is public/index.html, served by Workers static assets before
// this code runs; everything else lands here.
import { handleBlob, parseRoute } from './blob.ts';
import { DID_TTL_MS, OPTION_DOCS, PRESETS, SERVICE_NAME } from './config.ts';
import { health, json } from './health.ts';
import { handleProxy } from './proxy.ts';
import { clearMemo } from './resolve.ts';
import type { Env } from './types.ts';

export type { Env } from './types.ts';

function d1Enabled(env: Env): boolean {
  return env.D1_CACHE_ENABLED !== 'false' && !!env.DB;
}

async function clear(request: Request, env: Env): Promise<Response> {
  // Never expose an unauthenticated administrative cache-clear operation
  // when the deployment forgot to configure its secret.
  if (!env.CLEAR_TOKEN) return json({ error: 'not configured' }, 404);
  // Keep the bearer secret out of URLs, access logs, browser history, and
  // referrer headers. Administrative callers must use Authorization.
  const supplied = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '').trim();
  if (!supplied || supplied !== env.CLEAR_TOKEN) return json({ error: 'unauthorized' }, 401);
  clearMemo();
  if (!d1Enabled(env) || !env.DB) return json({ cleared: 0, message: 'D1 cache is disabled' });
  const { meta } = await env.DB.prepare('DELETE FROM did_cache').run();
  return json({ cleared: meta.changes });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }

    const url = new URL(request.url);

    switch (url.pathname) {
      case '/xrpc/_health':
        return health(env, d1Enabled(env));
      case '/presets':
        return json({
          service: SERVICE_NAME,
          usage: '/blob/{did}/{cid}/{preset}',
          query_params: 'Or use /blob/{did}/{cid}?w=256&h=256&fit=crop',
          generic_proxy: '/imgproxy/?url=https://example.com/a.jpg&w=400&h=300&fit=crop',
          note: 'Resized by imgproxy. WebP when the client sends Accept: image/webp, otherwise JPEG. Unknown presets serve the original.',
          options: OPTION_DOCS,
          presets: PRESETS,
        });
      case '/clear':
        return clear(request, env);
      case '/imgproxy':
      case '/imgproxy/':
        return handleProxy(request, env, ctx, url);
    }

    const parsed = parseRoute(url);
    if (!parsed) return new Response('Not Found', { status: 404 });
    return handleBlob(request, env, ctx, url, parsed, d1Enabled(env));
  },

  // Cron: prune expired DID cache entries
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    if (!d1Enabled(env) || !env.DB) return;
    await env.DB.batch([
      env.DB.prepare('DELETE FROM did_cache WHERE cached_at < ?').bind(Date.now() - DID_TTL_MS),
      env.DB.prepare(
        `INSERT INTO meta (key, value) VALUES ('last_cache_clear', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).bind(new Date().toISOString()),
    ]);
  },
} satisfies ExportedHandler<Env>;
