// Generic image proxy: /imgproxy/?url=...&w=...&h=...&fit=crop
import { NEGATIVE_TTL_S, PRESETS, PROXY_TTL_S } from './config.ts';
import { buildOptions, downloadName, imgproxyFetch, imgproxyReady, makeCacheKey } from './imgproxy.ts';
import { hostAllowed, isBlockedHost, resolvesToPrivateIp } from './net.ts';
import type { Env } from './types.ts';

export async function handleProxy(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (!imgproxyReady(env)) return new Response('Image proxy not configured', { status: 503 });

  const target = url.searchParams.get('url');
  if (!target) return new Response('Missing url parameter', { status: 400 });

  let src: URL;
  try { src = new URL(target); } catch { return new Response('Invalid url', { status: 400 }); }
  if (src.protocol !== 'https:' && src.protocol !== 'http:') return new Response('Invalid url scheme', { status: 400 });
  if (src.username || src.password
    || (src.port && src.port !== (src.protocol === 'https:' ? '443' : '80'))) return new Response('Invalid url', { status: 400 });
  if (isBlockedHost(src.hostname)) return new Response('Host not allowed', { status: 403 });
  if (!hostAllowed(env, src.hostname.replace(/\.$/, '').toLowerCase())) return new Response('Host not allowed', { status: 403 });
  if (!/^[0-9.]+$|^\[/.test(src.hostname) && await resolvesToPrivateIp(src.hostname.replace(/\.$/, '').toLowerCase())) {
    return new Response('Host not allowed', { status: 403 });
  }

  const presetName = url.searchParams.get('preset');
  const base = (presetName && PRESETS[presetName]) || null;
  const opt = buildOptions(env, request, url.searchParams, base, false);
  if (!opt.active) return new Response('Specify a size (w/h/preset) or at least one option', { status: 400 });

  const cache = caches.default;
  const download = downloadName(url.searchParams);
  const cacheKey = makeCacheKey(url, opt, {
    url: src.toString(),
    ...(download ? { download: '1', filename: download } : {}),
  });
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  try {
    const res = await imgproxyFetch(env, src.toString(), opt.opts);

    if (!res.ok) {
      res.body?.cancel();
      const code = res.status >= 500 ? 502 : 404;
      const err = new Response(code === 404 ? 'Image Not Found' : 'Bad Gateway', {
        status: code,
        headers: { 'Cache-Control': `public, max-age=${NEGATIVE_TTL_S}` },
      });
      if (code === 404) ctx.waitUntil(cache.put(cacheKey, err.clone()).catch(() => {}));
      return err;
    }

    const headers = new Headers({
      'Content-Type': res.headers.get('content-type') || 'application/octet-stream',
      'Cache-Control': `public, max-age=${PROXY_TTL_S}`,
      'Content-Disposition': 'inline',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
      'X-Cached-At': new Date().toUTCString(),
      'X-Format': 'proxy',
      'X-Imgproxy-Opts': opt.key,
      'Vary': 'Accept',
    });
    if (download) headers.set('Content-Disposition', `attachment; filename="${download}"`);

    const out = new Response(res.body, { status: 200, headers });
    ctx.waitUntil(cache.put(cacheKey, out.clone()).catch(() => {}));
    return out;
  } catch (err) {
    const timeout = (err as Error | null)?.name === 'TimeoutError';
    return new Response(timeout ? 'Gateway Timeout' : 'Bad Gateway', { status: timeout ? 504 : 502 });
  }
}
