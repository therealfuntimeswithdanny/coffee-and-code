// Outbound fetch safety: every host this worker fetches from is named by
// someone else (a DID document, a redirect, a /imgproxy/ caller), so it is
// checked by syntax here and by its DNS answers before each request.
import { MAX_REDIRECTS, PDS_TIMEOUT_MS, USER_AGENT } from './config.ts';
import type { Env } from './types.ts';

export function hostAllowed(env: Env, hostname: string): boolean {
  const list = (env.PROXY_ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length) return true; // no allowlist set: any public host
  return list.some((p) => (p.startsWith('*.') ? hostname.endsWith(p.slice(1)) : hostname === p));
}

export function isPrivateIp(ip: string): boolean {
  // IPv4-mapped IPv6 forms (e.g. ::ffff:127.0.0.1) resolve to the IPv4 host.
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return isPrivateIp(mapped[1]);
  if (ip.includes('.')) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19 || b === 51))
      || (a === 203 && b === 0) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd')
    || v6.startsWith('fe80') || v6.startsWith('fe90') || v6.startsWith('fea0') || v6.startsWith('feb0');
}

/**
 * A host this worker must not contact: it resolves to a private address, or a
 * redirect pointed somewhere unsafe. Callers must not turn this into a client
 * redirect either.
 */
export class UnsafeHostError extends Error {
  name = 'UnsafeHostError';
}

interface DohAnswer { type: number; data: string }

// hostname-only validation is not enough: a public hostname can resolve to a
// private/loopback address (DNS rebinding SSRF). Resolve via DNS-over-HTTPS
// and reject targets with any private address. Results cache briefly in
// module scope so every image doesn't cost a DoH round trip. A lookup that
// errors fails closed: skipping validation when it cannot complete is what a
// rebind attacker is counting on.
const dohCache = new Map<string, { private: boolean; expiresAt: number }>();
export async function resolvesToPrivateIp(hostname: string): Promise<boolean> {
  const cached = dohCache.get(hostname);
  if (cached && cached.expiresAt > Date.now()) return cached.private;
  let privateResult = true; // fail closed until a lookup proves otherwise
  let answered = false;
  try {
    const lookup = async (type: 'A' | 'AAAA') => {
      const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`, {
        headers: { accept: 'application/dns-json' },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return { answers: [] as string[], ok: false };
      const data = await res.json<{ Answer?: DohAnswer[] }>();
      const wanted = type === 'A' ? 1 : 28;
      return { answers: (data.Answer || []).filter((a) => a.type === wanted).map((a) => a.data), ok: true };
    };
    const [a, aaaa] = await Promise.all([lookup('A'), lookup('AAAA')]);
    if (a.ok || aaaa.ok) {
      answered = true;
      const ips = [...a.answers, ...aaaa.answers];
      // No addresses at all means the host cannot resolve — block it rather
      // than guessing.
      privateResult = ips.length === 0 || ips.some(isPrivateIp);
    }
  } catch {
    // DoH unreachable: fail closed, documented above.
  }
  // A failed lookup still fails closed, but only for a few seconds: caching a
  // DoH hiccup for five minutes blocked every image on that PDS for as long.
  const ttl = answered ? 5 * 60 * 1000 : 15 * 1000;
  if (dohCache.size >= 5000) dohCache.clear();
  dohCache.set(hostname, { private: privateResult, expiresAt: Date.now() + ttl });
  return privateResult;
}

export function isBlockedHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!h || h.includes(':') || !h.includes('.')) return true;
  // Reject dotted, shortened, and decimal numeric host forms. They can all
  // represent loopback or other private IPv4 destinations to a URL fetcher.
  if (/^[0-9.]+$/.test(h)) return true;
  return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')
    || h.endsWith('.internal') || h.endsWith('.home.arpa');
}

export function safePdsEndpoint(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password
      || (url.port && url.port !== '443') || isBlockedHost(url.hostname)
      || url.search || url.hash) return null;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

// Validates a redirect target the same way as a PDS endpoint, but allows a
// query string (object storage hands out signed URLs).
export function safeRedirectTarget(location: string, base: string): string | null {
  try {
    const url = new URL(location, base);
    if (url.protocol !== 'https:' || url.username || url.password
      || (url.port && url.port !== '443') || isBlockedHost(url.hostname)) return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

// fetch() that checks every hop's DNS answers and, when asked, follows a few
// redirects itself. Some PDS implementations (Bluesky's included) answer
// getBlob with a redirect to object storage, and some did:web hosts redirect
// did.json; following those through the same checks lets them load (and be
// cached) instead of failing or bouncing the browser elsewhere.
export async function safeFetch(
  url: string,
  init: RequestInit,
  { followRedirects = false }: { followRedirects?: boolean } = {},
): Promise<Response> {
  let current = url;
  for (let hop = 0; ; hop++) {
    const hostname = new URL(current).hostname.replace(/\.$/, '').toLowerCase();
    // Syntax checks cannot see DNS answers; an attacker-controlled DID
    // document or redirect can name a hostname resolving to a private address.
    if (await resolvesToPrivateIp(hostname)) throw new UnsafeHostError(`Private-resolving host: ${hostname}`);
    const res = await fetch(current, { ...init, redirect: 'manual' });
    const location = res.headers.get('Location');
    if (!followRedirects || res.status < 300 || res.status >= 400 || !location) return res;
    res.body?.cancel();
    const next = safeRedirectTarget(location, current);
    if (!next || hop >= MAX_REDIRECTS) throw new UnsafeHostError(`Refused redirect from ${hostname}`);
    current = next;
  }
}

export function pdsFetch(url: string): Promise<Response> {
  return safeFetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(PDS_TIMEOUT_MS),
  }, { followRedirects: true });
}
