// Query params / presets → validated imgproxy processing options.
import {
  ACTIVE_PARAMS, FORMATS, GRAVITIES, IMG_CACHE_VERSION, IMGPROXY_EDGE_TTL_S, MAX_DIM,
  PDS_TIMEOUT_MS, RESIZE_TYPES, WM_POSITIONS, type SizeSpec,
} from './config.ts';
import type { Env, ImgOptions } from './types.ts';

export function imgproxyReady(env: Env): boolean {
  return !!env.IMGPROXY_URL;
}

function num(v: string | null, min: number, max: number, int = false): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const c = Math.min(max, Math.max(min, n));
  return int ? Math.round(c) : Math.round(c * 100) / 100;
}

export function downloadName(q: URLSearchParams): string | null {
  if (q.get('download') !== '1') return null;
  const n = (q.get('filename') || 'image').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
  return n || 'image';
}

// Builds a validated imgproxy option list.
// base = { width, height, fit } from a preset/type, or null. lock = ignore query params (the /img/ routes).
// ext = the /img/ URL's @suffix. As on cdn.bsky.app it picks the output format
// (@png keeps transparency, @avif asks for AVIF); an unsupported suffix such
// as @heic or @jxl falls back to the Accept-based default instead of failing.
export function buildOptions(
  env: Env,
  request: Request,
  q: URLSearchParams,
  base: SizeSpec | null,
  lock: boolean,
  ext: string | null = null,
): ImgOptions {
  const accept = request.headers.get('Accept') || '';
  const get = (k: string) => (lock ? null : q.get(k));

  // Output format: explicit, else AVIF (only if enabled), else WebP, else JPEG
  const extFmt = lock && ext ? FORMATS[ext] ?? null : null;
  let fmt = FORMATS[(get('format') || '').toLowerCase()] || extFmt;
  if (!fmt) {
    fmt = env.IMGPROXY_AVIF === 'true' && accept.includes('image/avif') ? 'avif'
      : accept.includes('image/webp') ? 'webp'
        : 'jpeg';
  }

  // Tiny blurred placeholder
  if (get('lqip') === '1') {
    const opts = ['rt:fit', 's:24:0', 'bl:4', 'q:40', 'sm:1', `f:${fmt === 'avif' ? 'webp' : fmt}`];
    return { opts, key: opts.join('/'), hasSize: true, active: true };
  }

  // Size
  let width = base?.width ?? 0;
  let height = base?.height ?? 0;
  let rt = base?.fit === 'cover' ? 'fill' : 'fit';
  const w = num(get('w'), 0, MAX_DIM, true);
  const h = num(get('h'), 0, MAX_DIM, true);
  if (w !== null) width = w;
  if (h !== null) height = h;
  const fitParam = (get('fit') || '').toLowerCase();
  if (RESIZE_TYPES[fitParam]) rt = RESIZE_TYPES[fitParam];

  const dpr = num(get('dpr'), 1, 3);
  const zoom = num(get('zoom'), 0.1, 4);
  const mult = Math.max((dpr ?? 1) * (zoom ?? 1), 1);
  const maxSide = Math.max(1, Math.floor(MAX_DIM / mult));
  width = Math.min(width, maxSide);
  height = Math.min(height, maxSide);
  const hasSize = width > 0 || height > 0;

  const opts: string[] = [];
  if (hasSize) {
    opts.push(`rt:${rt}`, `s:${width}:${height}`);
    if (get('enlarge') === '1') opts.push('el:1');
    if (get('extend') === '1') opts.push('ex:1:ce');
  }
  if (dpr !== null) opts.push(`dpr:${dpr}`);
  if (zoom !== null) opts.push(`z:${zoom}`);

  // Gravity (center crop is the default for fill modes; sm/others via ?gravity=)
  const gParam = (get('gravity') || '').toLowerCase();
  const fp = (get('fp') || '').split(',').map(Number);
  let gravity: string | null = null;
  if (fp.length === 2 && fp.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) gravity = `fp:${fp[0]}:${fp[1]}`;
  else if (GRAVITIES.has(gParam)) gravity = gParam;
  // Smart crop is the default for fill modes: center-cropping other people's
  // photos decapitates them too often. imgproxy falls back to center when
  // built without smartcrop support, so this is safe either way.
  else if (hasSize && (rt === 'fill' || rt === 'fill-down')) gravity = 'sm';
  if (gravity) opts.push(`g:${gravity}`);

  // Pre-crop, trim, padding, rotation, background
  const crop = (get('crop') || '').split(',').map(Number);
  if (crop.length === 2 && crop.every((n) => Number.isFinite(n) && n >= 1 && n <= MAX_DIM)) {
    opts.push(`c:${Math.round(crop[0])}:${Math.round(crop[1])}`);
  }
  const trim = num(get('trim'), 0, 100);
  if (trim !== null) opts.push(`t:${trim}`);

  const pad = (get('pad') || '').split(',').map((v) => num(v, 0, 200, true));
  if (pad.length === 1 && pad[0] !== null) opts.push(`pd:${pad[0]}`);
  else if (pad.length === 4 && pad.every((v) => v !== null)) opts.push(`pd:${pad.join(':')}`);

  const rot = num(get('rotate'), 0, 270, true);
  if (rot === 90 || rot === 180 || rot === 270) opts.push(`rot:${rot}`);

  const bg = (get('bg') || '').replace(/^#/, '');
  if (/^(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(bg)) opts.push(`bg:${bg.toLowerCase()}`);

  // Effects
  const blur = num(get('blur'), 0, 50);
  if (blur) opts.push(`bl:${blur}`);
  const sharpen = num(get('sharpen'), 0, 10);
  if (sharpen) opts.push(`sh:${sharpen}`);
  const pix = num(get('pixelate'), 1, 100, true);
  if (pix !== null) opts.push(`pix:${pix}`);

  // Watermark (needs IMGPROXY_WATERMARK_PATH on imgproxy and WATERMARK_ENABLED=true here)
  if (env.WATERMARK_ENABLED === 'true') {
    const opacity = num(get('wm'), 0, 1);
    if (opacity) {
      const pos = (get('wm_pos') || 'soea').toLowerCase();
      const scale = num(get('wm_scale'), 0, 1);
      opts.push(`wm:${opacity}:${WM_POSITIONS.has(pos) ? pos : 'soea'}:10:10${scale ? ':' + scale : ''}`);
    }
  }

  // Output + metadata
  const quality = num(get('quality'), 1, 100, true);
  if (quality !== null) opts.push(`q:${quality}`);
  const maxBytes = num(get('maxbytes'), 1000, 5_000_000, true);
  if (maxBytes !== null) opts.push(`mb:${maxBytes}`);

  opts.push(get('keep_meta') === '1' ? 'sm:0' : 'sm:1');
  if (get('copyright') === '1') opts.push('kcr:1');
  if (get('profile') === 'keep') opts.push('scp:0');
  opts.push(`f:${fmt}`);

  // An explicit /img/ format converts even without a size (avatar_fullsize@png).
  const active = hasSize || !!extFmt || (!lock && ACTIVE_PARAMS.some((k) => q.has(k)));
  return { opts, key: opts.join('/'), hasSize, active };
}

function imgproxyUrl(env: Env, sourceUrl: string, opts: string[]): string {
  const path = `/${opts.join('/')}/plain/${encodeURIComponent(sourceUrl)}`;
  return `${(env.IMGPROXY_URL ?? '').replace(/\/$/, '')}${path}`;
}

export function imgproxyFetch(env: Env, target: string, opts: string[]): Promise<Response> {
  return fetch(imgproxyUrl(env, target, opts), {
    // Do not let imgproxy redirect a request carrying its optional bearer token.
    redirect: 'manual',
    headers: env.IMGPROXY_SECRET ? { Authorization: `Bearer ${env.IMGPROXY_SECRET}` } : {},
    // cacheTtl alone also pins 404s for the full TTL, so one transient miss
    // (PDS down, account mid-migration) would stick for a week. Only cache
    // successes.
    cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': IMGPROXY_EDGE_TTL_S, '300-599': -1 } },
    signal: AbortSignal.timeout(PDS_TIMEOUT_MS + 5_000),
  });
}

// Cache key from the final options, so extra/random query params can't fragment the cache
export function makeCacheKey(url: URL, opt: ImgOptions | null, extra: Record<string, string> = {}): Request {
  const k = new URL(url.origin + url.pathname);
  k.searchParams.set('__cache', IMG_CACHE_VERSION);
  k.searchParams.set('__o', opt ? opt.key : 'orig');
  for (const [a, b] of Object.entries(extra)) k.searchParams.set(a, b);
  return new Request(k, { method: 'GET' });
}
