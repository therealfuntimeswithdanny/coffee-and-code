// DID → PDS resolution: memory → D1 → PLC directories (or did:web).
import {
  AUTHORITATIVE_PLC, DID_TTL_MS, MEMO_MAX, MEMO_TTL_MS, PLC_DIRECTORIES, PLC_TIMEOUT_MS,
} from './config.ts';
import { isBlockedHost, safeFetch, safePdsEndpoint } from './net.ts';
import type { Env } from './types.ts';

const memo = new Map<string, { pds: string; t: number }>();
const pdsLookups = new Map<string, Promise<string | null>>();

/** Forget every in-memory DID → PDS mapping in this isolate (/clear). */
export function clearMemo(): void {
  memo.clear();
}

interface DidService { id?: unknown; type?: unknown; serviceEndpoint?: unknown }

export function extractPds(doc: unknown): string | null {
  const raw = (doc as { service?: unknown } | null)?.service;
  const services: DidService[] = Array.isArray(raw) ? raw : [];
  // The id may be relative ("#atproto_pds", as PLC writes it) or qualified
  // with the DID ("did:web:example.com#atproto_pds", common in did:web docs
  // and in some PLC mirrors' answers).
  const isPdsId = (x: DidService) => typeof x?.id === 'string' && x.id.endsWith('#atproto_pds');
  const s = services.find((x) => isPdsId(x) && x.type === 'AtprotoPersonalDataServer')
    || services.find(isPdsId)
    || services.find((x) => x?.type === 'AtprotoPersonalDataServer');
  return safePdsEndpoint(s?.serviceEndpoint);
}

export function didWebUrl(did: string): string | null {
  let segments: string[];
  try {
    segments = did.slice(8).split(':').map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
  const rawHost = segments.shift() || '';
  const host = rawHost.toLowerCase();
  const labels = host.split('.');
  if (!host || host.length > 253 || isBlockedHost(host)
    || labels.some((label) => !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) return null;
  if (segments.some((segment) => !segment || segment === '.' || segment === '..'
    || /[\\/\u0000-\u001f\u007f]/.test(segment))) return null;
  const path = segments.length
    ? `/${segments.map((segment) => encodeURIComponent(segment)).join('/')}/did.json`
    : '/.well-known/did.json';
  return `https://${host}${path}`;
}

async function fetchPdsFrom(src: string, refresh = false, { followRedirects = false } = {}): Promise<string> {
  // A did:web document host is attacker-controlled; safeFetch checks its DNS
  // answers (and any redirect's). PLC directory hosts go through the same
  // check (cached) rather than being exempted. PLC lookups never follow
  // redirects; did:web lookups follow a few validated ones.
  const res = await safeFetch(src, {
    cf: refresh ? { cacheTtl: 0, cacheEverything: false } : { cacheTtl: 60, cacheEverything: true },
    signal: AbortSignal.timeout(PLC_TIMEOUT_MS),
  }, { followRedirects });
  if (!res.ok) { res.body?.cancel(); throw new Error('not ok'); }
  const pds = extractPds(await res.json());
  if (!pds) throw new Error('no pds');
  return pds;
}

// Everyday lookups ask the mirrors in parallel, in priority order, and only go
// to plc.directory when neither knows the DID. A refresh (the cached PDS just
// failed to serve a blob) asks plc.directory too and believes it first, so a
// mirror that has not caught up with a migration cannot pin a DID to its old PDS.
async function resolvePlc(did: string, refresh: boolean): Promise<string | null> {
  const ask = (dirs: string[]) => Promise.allSettled(dirs.map((dir) => fetchPdsFrom(`${dir}/${did}`, refresh)))
    .then((results) => results.map((r) => (r.status === 'fulfilled' ? r.value : null)));

  if (refresh) {
    const [authoritative, ...mirrors] = await ask([AUTHORITATIVE_PLC, ...PLC_DIRECTORIES]);
    return authoritative || mirrors.find(Boolean) || null;
  }
  const mirrored = (await ask(PLC_DIRECTORIES)).find(Boolean);
  if (mirrored) return mirrored;
  return fetchPdsFrom(`${AUTHORITATIVE_PLC}/${did}`, refresh).catch(() => null);
}

export async function resolvePds(
  env: Env,
  ctx: ExecutionContext,
  did: string,
  d1: boolean,
  { refresh = false } = {},
): Promise<string | null> {
  const hit = refresh ? null : memo.get(did);
  if (refresh) memo.delete(did);
  const hitPds = hit ? safePdsEndpoint(hit.pds) : null;
  if (hit && hitPds && Date.now() - hit.t < MEMO_TTL_MS) return hitPds;
  if (hit && !hitPds) memo.delete(did);

  // Coalesce cold-cache lookups. A popular DID should not create one D1 read
  // or pair of PLC requests per simultaneous miss in each Worker isolate.
  const lookupKey = refresh ? `refresh:${did}` : did;
  const existing = pdsLookups.get(lookupKey);
  if (existing) return existing;

  const lookup = lookupPds(env, ctx, did, d1, refresh);
  // Bound bookkeeping during bursts of requests for many distinct DIDs. Calls
  // beyond this cap still resolve normally; they simply do not get coalesced.
  if (pdsLookups.size >= MEMO_MAX) return lookup;
  pdsLookups.set(lookupKey, lookup);
  try {
    return await lookup;
  } finally {
    if (pdsLookups.get(lookupKey) === lookup) pdsLookups.delete(lookupKey);
  }
}

async function lookupPds(env: Env, ctx: ExecutionContext, did: string, d1: boolean, refresh: boolean): Promise<string | null> {
  const remember = (pds: string) => {
    if (memo.size >= MEMO_MAX) {
      // Evict expired entries first, then only the oldest live entry. Clearing
      // the whole map at capacity turns one hot isolate into a burst of
      // duplicate D1/PLC lookups for every popular DID at once.
      const now = Date.now();
      for (const [cachedDid, entry] of memo) {
        if (now - entry.t >= MEMO_TTL_MS) memo.delete(cachedDid);
      }
      const oldest = memo.keys().next();
      if (memo.size >= MEMO_MAX && !oldest.done) memo.delete(oldest.value);
    }
    memo.delete(did); // reinsert so Map order also reflects recent use
    memo.set(did, { pds, t: Date.now() });
    return pds;
  };

  if (d1 && env.DB && !refresh) {
    try {
      const row = await env.DB.prepare('SELECT pds_url, cached_at FROM did_cache WHERE did = ?')
        .bind(did).first<{ pds_url: string; cached_at: number }>();
      const cachedPds = row ? safePdsEndpoint(row.pds_url) : null;
      if (row && cachedPds && Date.now() - row.cached_at < DID_TTL_MS) return remember(cachedPds);
    } catch {
      // The persistent cache is an optimization. PLC/did:web resolution keeps
      // the CDN available if D1 is unavailable or its schema is misconfigured.
    }
  }

  let pds: string | null;
  if (did.startsWith('did:web:')) {
    const source = didWebUrl(did);
    pds = source ? await fetchPdsFrom(source, refresh, { followRedirects: true }).catch(() => null) : null;
  } else {
    pds = await resolvePlc(did, refresh);
  }
  if (!pds) return null;

  if (d1 && env.DB) {
    ctx.waitUntil(
      env.DB.prepare(
        `INSERT INTO did_cache (did, pds_url, cached_at) VALUES (?, ?, ?)
         ON CONFLICT(did) DO UPDATE SET pds_url = excluded.pds_url, cached_at = excluded.cached_at`,
      ).bind(did, pds, Date.now()).run().then(() => {}, () => {}),
    );
  }
  return remember(pds);
}
