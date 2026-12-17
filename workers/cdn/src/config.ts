export const VERSION = '5.7.0';
export const ADMIN_DID = 'did:plc:l37td5yhxl2irrzrgvei4qay';
export const CONTACT_EMAIL = 'atcdn@danielmorrisey.com';
export const SERVICE_NAME = 'atCDN for Bluesky & the AT Protocol by Coffee & Code';
export const USER_AGENT = `atCDN/${VERSION} (+https://cdn.coffeencode.cc)`;

// Mirrors answer everyday lookups. A mirror can lag, cache, or time out, so a
// DID none of them can answer for (a brand-new account, a slow mirror) falls
// through to plc.directory, which is authoritative and is also preferred when
// a blob miss forces a refresh (an old PDS a mirror still lists).
export const PLC_DIRECTORIES = ['https://plc.coffeencode.cc', 'https://plc.eurosky.network'];
export const AUTHORITATIVE_PLC = 'https://plc.directory';

export const DID_TTL_MS = 86_400_000; // 24 hours
export const NEGATIVE_TTL_S = 60; // remember missing blobs briefly
export const IMG_CACHE_VERSION = 'imgproxy-v5';
export const PDS_TIMEOUT_MS = 10_000;
export const PLC_TIMEOUT_MS = 5_000;
export const MAX_REDIRECTS = 3;
export const MAX_DIM = 4000;
export const PROXY_TTL_S = 86_400;
export const IMGPROXY_EDGE_TTL_S = 604_800;
export const MEMO_MAX = 5000;
// Keep the no-D1 path responsive to PDS migrations. D1 remains a longer-lived
// cache, but a blob miss triggers an explicit refresh regardless of this TTL.
export const MEMO_TTL_MS = 5 * 60_000;

export const DID_RE = /^did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9._:%-]+)$/;
export const CID_RE = /^[A-Za-z0-9]{10,128}$/;

export type Fit = 'cover' | 'inside';
export interface SizeSpec { width: number; height: number; fit: Fit }

// Preset definitions for /blob/{did}/{cid}/{preset} format
export const PRESETS: Record<string, SizeSpec> = {
  // Avatar presets
  avatar_thumb: { width: 64, height: 64, fit: 'cover' },
  avatar_small: { width: 128, height: 128, fit: 'cover' },
  avatar_medium: { width: 256, height: 256, fit: 'cover' },
  avatar_large: { width: 512, height: 512, fit: 'cover' },
  avatar_full: { width: 1000, height: 1000, fit: 'inside' },

  // Banner presets
  banner_thumb: { width: 300, height: 100, fit: 'cover' },
  banner_small: { width: 600, height: 200, fit: 'cover' },
  banner_medium: { width: 900, height: 300, fit: 'cover' },
  banner_large: { width: 1500, height: 500, fit: 'cover' },
  banner_full: { width: 3000, height: 1000, fit: 'inside' },

  // Generic image presets
  thumb: { width: 150, height: 150, fit: 'cover' },
  small: { width: 320, height: 320, fit: 'inside' },
  medium: { width: 640, height: 640, fit: 'inside' },
  large: { width: 1024, height: 1024, fit: 'inside' },
  full: { width: 2000, height: 2000, fit: 'inside' },

  // Feed/post image presets. These bound the box but never crop: apps can
  // opt into cropping with fit=cover in query params, but a preset alone
  // must not silently recompose someone's photo.
  feed_thumb: { width: 200, height: 200, fit: 'inside' },
  feed_card: { width: 360, height: 360, fit: 'inside' },
  feed_small: { width: 400, height: 400, fit: 'inside' },
  feed_medium: { width: 800, height: 800, fit: 'inside' },
  feed_large: { width: 1200, height: 1200, fit: 'inside' },
  feed_fullsize: { width: 2000, height: 2000, fit: 'inside' },

  // 16:9 widescreen
  wide_thumb: { width: 320, height: 180, fit: 'cover' },
  wide_small: { width: 640, height: 360, fit: 'cover' },
  wide_card: { width: 800, height: 450, fit: 'cover' },
  wide_medium: { width: 1280, height: 720, fit: 'cover' },
  wide_large: { width: 1920, height: 1080, fit: 'cover' },
};

// /img/{type} sizes (matches the landing page table).
// avatar, avatar_thumbnail, banner, feed_thumbnail and feed_fullsize are the
// names Bluesky's AppView puts in its cdn.bsky.app URLs, so clients that swap
// the host land here: they get the same bounds Bluesky serves (measured on
// cdn.bsky.app), re-encoded to WebP/JPEG instead of whatever was uploaded.
// "inside" never enlarges or crops. avatar_fullsize/banner_fullsize serve the
// original.
export const IMG_TYPES: Record<string, SizeSpec> = {
  avatar: { width: 1000, height: 1000, fit: 'cover' },
  banner: { width: 3000, height: 1000, fit: 'cover' },
  feed_thumbnail: { width: 1000, height: 1000, fit: 'inside' },
  feed_fullsize: { width: 4000, height: 4000, fit: 'inside' },
  avatar_thumbnail: { width: 128, height: 128, fit: 'cover' },
  avatar_thumb: { width: 128, height: 128, fit: 'cover' },
  avatar_small: { width: 240, height: 240, fit: 'cover' },
  avatar_medium: { width: 400, height: 400, fit: 'cover' },
  avatar_large: { width: 640, height: 640, fit: 'cover' },
  banner_thumb: { width: 600, height: 200, fit: 'cover' },
  banner_small: { width: 900, height: 300, fit: 'cover' },
  banner_medium: { width: 1200, height: 400, fit: 'cover' },
  banner_large: { width: 1500, height: 500, fit: 'cover' },
  feed_thumb: { width: 400, height: 400, fit: 'inside' },
  feed_small: { width: 600, height: 600, fit: 'inside' },
  feed_medium: { width: 800, height: 800, fit: 'inside' },
  feed_large: { width: 1200, height: 1200, fit: 'inside' },
};

// ── Option vocabulary (query params → imgproxy processing options) ────────────

export const RESIZE_TYPES: Record<string, string> = {
  inside: 'fit', fit: 'fit',
  crop: 'fill', cover: 'fill', fill: 'fill',
  'fill-down': 'fill-down',
  force: 'force', stretch: 'force',
  auto: 'auto',
};
export const GRAVITIES = new Set(['no', 'so', 'ea', 'we', 'noea', 'nowe', 'soea', 'sowe', 'ce', 'sm']);
export const WM_POSITIONS = new Set(['no', 'so', 'ea', 'we', 'noea', 'nowe', 'soea', 'sowe', 'ce', 're']);
export const FORMATS: Record<string, string> = { webp: 'webp', jpeg: 'jpeg', jpg: 'jpeg', png: 'png', avif: 'avif', gif: 'gif' };
// Any of these params makes a request "active" even without a size
export const ACTIVE_PARAMS = [
  'format', 'quality', 'blur', 'sharpen', 'pixelate', 'rotate', 'trim', 'pad', 'crop',
  'bg', 'wm', 'wm_pos', 'wm_scale', 'gravity', 'fp', 'keep_meta', 'copyright', 'profile',
  'lqip', 'dpr', 'zoom', 'maxbytes', 'enlarge', 'extend',
];

export const OPTION_DOCS = {
  size: 'w, h (0-4000), preset, fit=inside|crop|cover|fill|fill-down|force|auto, enlarge=1, extend=1, dpr=1-3, zoom=0.1-4',
  crop_and_gravity: 'gravity=no|so|ea|we|noea|nowe|soea|sowe|ce|sm, fp=x,y (0-1), crop=w,h, trim=0-100',
  layout: 'pad=n or top,right,bottom,left (0-200), rotate=90|180|270, bg=hex (for padding / transparent areas)',
  effects: 'blur=0-50, sharpen=0-10, pixelate=1-100, lqip=1 (tiny blurred placeholder)',
  output: 'format=webp|jpeg|png|avif|gif, quality=1-100, maxbytes=1000-5000000',
  metadata: 'keep_meta=1 (keep EXIF), copyright=1 (keep copyright tags), profile=keep (keep colour profile)',
  watermark: 'wm=0-1 (opacity), wm_pos=no|so|ea|we|noea|nowe|soea|sowe|ce|re, wm_scale=0-1 (needs watermark enabled)',
  download: 'download=1, filename=name',
};
