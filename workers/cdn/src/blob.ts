// /img/{type}/plain/{did}/{cid}[@ext] and /blob/{did}/{cid}[@ext][/{preset}]
import { CID_RE, DID_RE, DID_TTL_MS, IMG_TYPES, NEGATIVE_TTL_S, PRESETS } from './config.ts';
import { buildOptions, downloadName, imgproxyFetch, imgproxyReady, makeCacheKey } from './imgproxy.ts';
import { pdsFetch, UnsafeHostError } from './net.ts';
import { resolvePds } from './resolve.ts';
import type { Env, ParsedRoute, Route } from './types.ts';

// /img/{type}/plain/{did}/{cid}[@ext]
const IMG_PATH_RE = /^\/img\/([^/]+)\/plain\/((?:did:[^/]+|did%3[Aa][^/]+))\/([^@/]+)(?:@(\w+))?/;
// /blob/{did}/{cid}[@ext][/{preset or params}]
const BLOB_PATH_RE = /^\/blob\/((?:did:[^/]+|did%3[Aa][^/]+))\/([^@/]+)(?:@\w+)?(?:\/(.*))?$/;

function decodeDid(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

export function parseRoute(url: URL): ParsedRoute | null {
  const img = url.pathname.match(IMG_PATH_RE);
  if (img) {
    return { format: 'img', type: img[1], did: decodeDid(img[2]), cid: img[3], ext: img[4]?.toLowerCase() || null, preset: null };
  }

  const blob = url.pathname.match(BLOB_PATH_RE);
  if (blob) {
    return { format: 'blob', type: null, did: decodeDid(blob[1]), cid: blob[2], ext: null, preset: blob[3] || null };
  }
  return null;
}

// 400 is what the reference PDS answers for "Blob not found" and for a
// deactivated or unknown repo.
function isMissingStatus(status: number): boolean {
  return status === 400 || status === 404 || status === 410;
}

function cdnBlobUrl(route: Route, cid: string): string | null {
  if (!route.origin) return null;
  return `${route.origin}/blob/${encodeURIComponent(route.did)}/${cid}`;
}

// Fetch the blob via imgproxy when options apply; fall back to the original if imgproxy fails.
// Some PDSes are unreachable from the imgproxy host even though the worker can reach
// them. When a proxied source 404s but the PDS blob exists, retry through this
// worker's unresized /blob/ URL so the CDN acts as a network bridge for imgproxy.
async function fetchSource(env: Env, blobUrl: string, route: Route, bridgeUrl: string | null): Promise<Response> {
  // Each attempt (first PDS, refreshed PDS, current avatar CID) starts clean,
  // so an earlier attempt's fallback cannot mark a later resized hit degraded.
  route.fellBack = false;
  if (!route.opt) return pdsFetch(blobUrl);

  let proxied: Response | null = null;
  try {
    proxied = await imgproxyFetch(env, blobUrl, route.opt.opts);
    if (proxied.ok) return proxied;
    proxied.body?.cancel();
  } catch {}

  // Errors from the PDS itself propagate (fetchBlob may retry elsewhere).
  const direct = await pdsFetch(blobUrl);
  if (!direct.ok) return direct; // really missing or blocked by the PDS edge

  if (bridgeUrl && (proxied?.status === 404 || proxied?.status === 403)) {
    try {
      const bridged = await imgproxyFetch(env, bridgeUrl, route.opt.opts);
      if (bridged.ok) {
        direct.body?.cancel();
        return bridged;
      }
      bridged.body?.cancel();
    } catch {}
  }

  route.fellBack = true; // serve the original, cache it only briefly, and say so in a header
  return direct;
}

async function currentProfileCid(pds: string, did: string, field: 'avatar' | 'banner'): Promise<string | null> {
  try {
    const res = await pdsFetch(
      `${pds}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(did)}&collection=app.bsky.actor.profile&rkey=self`,
    );
    if (!res.ok) { res.body?.cancel(); return null; }
    const record = await res.json<{ value?: Record<string, { ref?: { $link?: string } } | undefined> }>();
    return record.value?.[field]?.ref?.$link ?? null;
  } catch {
    return null;
  }
}

// Returns a Response from imgproxy/the PDS, or null if the DID can't be resolved.
async function fetchBlob(env: Env, ctx: ExecutionContext, route: Route, d1: boolean): Promise<Response | null> {
  const { did, cid, format, type, preset } = route;
  route.substituted = false;
  let pds = await resolvePds(env, ctx, did, d1);
  if (!pds) return null;

  const blobUrlFor = (endpoint: string, blobCid: string) =>
    `${endpoint}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${blobCid}`;
  // Returns null when the PDS is unreachable (timeout, connection error). An
  // unsafe host still throws: it must never be handed out as a client redirect.
  const attempt = async (endpoint: string, blobCid: string): Promise<Response | null> => {
    try {
      return await fetchSource(env, blobUrlFor(endpoint, blobCid), route, cdnBlobUrl(route, blobCid));
    } catch (err) {
      if (err instanceof UnsafeHostError) throw err;
      return null;
    }
  };

  let res = await attempt(pds, cid);

  // A migrated account can still be mapped to its former PDS by D1 or an edge
  // cache. A missing blob, or a former PDS that no longer answers at all, is a
  // signal to bypass those caches and ask PLC (or did:web) again before
  // treating the asset as missing or the origin as down.
  if (!res || isMissingStatus(res.status)) {
    res?.body?.cancel();
    const refreshedPds = await resolvePds(env, ctx, did, d1, { refresh: true }).catch(() => null);
    if (refreshedPds && refreshedPds !== pds) {
      pds = refreshedPds;
      res = await attempt(pds, cid);
    }
  }

  // Avatar/banner CIDs go stale when a profile changes, and the PDS may have
  // deleted the old blob: retry with the current one. This covers /img/ types
  // and /blob/ avatar_* / banner_* presets, which is how the app links them.
  const kind = format === 'img' ? type : preset;
  const field = kind?.startsWith('avatar') ? 'avatar' : kind?.startsWith('banner') ? 'banner' : null;
  if (res && isMissingStatus(res.status) && field) {
    res.body?.cancel();
    const current = await currentProfileCid(pds, did, field);
    if (current && current !== cid && CID_RE.test(current)) {
      res = await attempt(pds, current);
      // The URL names the old CID, so this is not immutable content.
      if (res?.ok) route.substituted = true;
    }
  }

  // If the PDS blocks this server-side request (e.g. a WAF or bot rule in
  // front of a self-hosted PDS), let the visitor's browser fetch the public
  // blob directly from that same PDS rather than showing a broken image.
  if (res?.status === 403) {
    res.body?.cancel();
    return Response.redirect(blobUrlFor(pds, cid), 302);
  }

  // Still no answer: the PDS is too slow, unreachable, or failing on the
  // Worker's side. Let the visitor's browser try the same public blob URL.
  if (!res || res.status >= 500) {
    res?.body?.cancel();
    return Response.redirect(blobUrlFor(pds, cid), 302);
  }

  return res;
}

function buildResponse(source: Response, route: Route): Response {
  let cacheControl = route.format === 'img'
    ? 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400'
    : 'public, max-age=31536000, immutable';
  // A substituted avatar/banner answers for an old CID, so it can change again.
  if (route.substituted) cacheControl = 'public, max-age=3600, stale-while-revalidate=86400';
  if (route.fellBack) cacheControl = 'public, max-age=60'; // degraded response, keep it only briefly
  const headers = new Headers({
    'Content-Type': source.headers.get('content-type') || 'application/octet-stream',
    'Cache-Control': cacheControl,
    'Content-Disposition': 'inline',
    'Content-Security-Policy': "default-src 'none'; sandbox", // blobs are user-controlled
    'X-Content-Type-Options': 'nosniff',
    'X-Cached-At': new Date().toUTCString(),
    'X-Format': route.format,
  });
  if (route.opt) {
    headers.set('Vary', 'Accept');
    headers.set('X-Imgproxy-Opts', route.opt.key);
  }
  if (route.fellBack) headers.set('X-Imgproxy-Fallback', '1');
  if (route.download) headers.set('Content-Disposition', `attachment; filename="${route.download}"`);
  for (const h of ['etag', 'last-modified']) {
    const v = source.headers.get(h);
    if (v) headers.set(h, v);
  }
  return new Response(source.body, { status: 200, headers });
}

async function refresh(env: Env, ctx: ExecutionContext, route: Route, cache: Cache, cacheKey: Request, d1: boolean): Promise<void> {
  try {
    route.fellBack = false;
    const res = await fetchBlob(env, ctx, route, d1);
    if (res?.ok && !route.fellBack) await cache.put(cacheKey, buildResponse(res, route));
    else res?.body?.cancel(); // keep the existing copy
  } catch {}
}

const refreshing = new Set<string>();
function scheduleRefresh(env: Env, ctx: ExecutionContext, route: Route, cache: Cache, cacheKey: Request, d1: boolean): void {
  const key = cacheKey.url;
  if (refreshing.has(key)) return;
  refreshing.add(key);
  ctx.waitUntil(refresh(env, ctx, route, cache, cacheKey, d1).finally(() => refreshing.delete(key)));
}

export async function handleBlob(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
  parsed: ParsedRoute,
  d1: boolean,
): Promise<Response> {
  if (!DID_RE.test(parsed.did)) return new Response('Invalid DID', { status: 400 });
  if (!CID_RE.test(parsed.cid)) return new Response('Invalid CID', { status: 400 });

  // Work out which imgproxy options (if any) apply to this request
  const route: Route = {
    ...parsed,
    origin: url.origin,
    opt: null,
    download: parsed.format === 'blob' ? downloadName(url.searchParams) : null,
    fellBack: false,
    substituted: false,
  };
  if (imgproxyReady(env)) {
    const base = route.format === 'img'
      ? (route.type && IMG_TYPES[route.type]) || null
      : (route.preset && PRESETS[route.preset]) || null;
    const o = buildOptions(env, request, url.searchParams, base, route.format === 'img', route.ext);
    if (o.active) route.opt = o;
  }

  const cache = caches.default;
  const cacheKey = makeCacheKey(url, route.opt, route.download
    ? { download: '1', filename: route.download }
    : {});
  const cached = await cache.match(cacheKey);
  if (cached) {
    const age = Date.now() - Date.parse(cached.headers.get('X-Cached-At') || '0');
    if (cached.status === 200 && !(age < DID_TTL_MS)) {
      scheduleRefresh(env, ctx, route, cache, cacheKey, d1);
    }
    return cached;
  }

  try {
    const res = await fetchBlob(env, ctx, route, d1);

    if (res === null) return new Response('PDS Not Found', { status: 404 });

    // Preserve redirects created by the 403 fallback instead of treating
    // them as failed asset fetches.
    const location = res.headers.get('Location');
    if (res.status >= 300 && res.status < 400 && location) {
      return new Response(null, {
        status: res.status,
        headers: { Location: location, 'Cache-Control': 'no-store' },
      });
    }

    if (!res.ok) {
      res.body?.cancel();
      // Only a definite "not here" is negative-cached. A rate limit or an
      // auth/WAF refusal says nothing about the blob, and caching it as a
      // 404 made the image disappear for every visitor of that colo.
      if (res.status === 429) {
        return new Response('Upstream Rate Limited', {
          status: 503,
          headers: { 'Retry-After': '30', 'Cache-Control': 'no-store' },
        });
      }
      if (!isMissingStatus(res.status)) {
        return new Response('Bad Gateway', { status: 502, headers: { 'Cache-Control': 'no-store' } });
      }
      const notFound = new Response('Asset Not Found', {
        status: 404,
        headers: { 'Cache-Control': `public, max-age=${NEGATIVE_TTL_S}` },
      });
      ctx.waitUntil(cache.put(cacheKey, notFound.clone()).catch(() => {}));
      return notFound;
    }

    const out = buildResponse(res, route);
    // A degraded (unresized) response carries max-age=60, so the edge keeps
    // it only that long. Not caching it at all sent every view straight to
    // the PDS, full size, for as long as imgproxy was down.
    ctx.waitUntil(cache.put(cacheKey, out.clone()).catch(() => {}));
    return out;
  } catch (err) {
    const timeout = (err as Error | null)?.name === 'TimeoutError';
    return new Response(timeout ? 'Gateway Timeout' : 'Bad Gateway', { status: timeout ? 504 : 502 });
  }
}
