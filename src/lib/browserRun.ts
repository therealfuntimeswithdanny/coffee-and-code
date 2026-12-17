// Signed URLs for /api/browser-run, the page-screenshot endpoint used as the
// og:image of pages without a cover. Link-card crawlers and <img> tags cannot
// send credentials, so access is granted by the URL itself: the Worker signs
// every screenshot URL it emits with BROWSER_RUN_SIGNING_KEY, and the endpoint
// refuses any path/version pair whose signature does not verify. That keeps
// strangers from spending the site's Browser Rendering time on arbitrary
// pages while the site's own meta tags keep working.

export const BROWSER_RUN_ENDPOINT = '/api/browser-run';
export const MAX_BROWSER_RUN_PATH_LENGTH = 512;
export const MAX_BROWSER_RUN_VERSION_LENGTH = 128;
// 24 bytes of HMAC-SHA256 (192 bits) — plenty against forgery, shorter URLs.
const SIGNATURE_BYTES = 24;

const encoder = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function importKey(secret: string) {
  let key = keyCache.get(secret);
  if (!key) {
    key = crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keyCache.set(secret, key);
  }
  return key;
}

function base64Url(bytes: Uint8Array) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * A same-site path the renderer may load: absolute, no scheme-relative or
 * backslash tricks, no fragment, no control characters, bounded length.
 */
export function isRenderablePath(path: string) {
  return path.length > 0
    && path.length <= MAX_BROWSER_RUN_PATH_LENGTH
    && path.startsWith('/')
    && !path.startsWith('//')
    && !/[\\#\s\u0000-\u001f\u007f]/.test(path);
}

export function isValidVersion(version: string) {
  return version.length <= MAX_BROWSER_RUN_VERSION_LENGTH && /^[A-Za-z0-9._:+-]*$/.test(version);
}

export async function signBrowserRun(secret: string, path: string, version = '') {
  const mac = await crypto.subtle.sign('HMAC', await importKey(secret), encoder.encode(`browser-run\n${path}\n${version}`));
  return base64Url(new Uint8Array(mac).subarray(0, SIGNATURE_BYTES));
}

export async function verifyBrowserRun(secret: string, path: string, version: string, signature: string) {
  const expected = await signBrowserRun(secret, path, version);
  if (signature.length !== expected.length) return false;
  let diff = 0;
  for (let index = 0; index < expected.length; index += 1) {
    diff |= expected.charCodeAt(index) ^ signature.charCodeAt(index);
  }
  return diff === 0;
}

/**
 * Signed screenshot URL for a page on this site. `version` changes whenever
 * the page does (e.g. the post's record CID), which gives the image a new URL
 * and cache key so crawlers and caches pick up the new render. Falls back to
 * the static site card when no signing key is configured or the path is not
 * renderable.
 */
export async function browserRunScreenshotUrl(
  env: { BROWSER_RUN_SIGNING_KEY?: string; SITE_ORIGIN?: string },
  requestUrl: string,
  path: string,
  version = '',
) {
  const origin = new URL(env.SITE_ORIGIN || requestUrl).origin;
  // Versions are opaque change markers (CIDs, dates); keep the URL-safe part.
  version = version.replace(/[^A-Za-z0-9._:+-]/g, '').slice(0, MAX_BROWSER_RUN_VERSION_LENGTH);
  if (!env.BROWSER_RUN_SIGNING_KEY || !isRenderablePath(path) || !isValidVersion(version)) {
    return `${origin}/og.png`;
  }
  const params = new URLSearchParams({ path });
  if (version) params.set('v', version);
  params.set('sig', await signBrowserRun(env.BROWSER_RUN_SIGNING_KEY, path, version));
  return `${origin}${BROWSER_RUN_ENDPOINT}?${params.toString()}`;
}
