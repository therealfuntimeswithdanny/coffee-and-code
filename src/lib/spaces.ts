import { SpaceReader } from '@atproto/lex-space';
import { cc } from '../lexicons/index.js';
import { Env, StandardDocument } from '../types';
import { fetchArticleByUri, fetchArticles, type ArticlePagination } from './atproto';

export const SPACE_AUTHORITY_DID = 'did:plc:z7hzwpuv5ytin56wecfxa4mx';
export const PUBLICATION_SPACE_TYPE = 'cc.coffeencode.publication';
export const EDITORIAL_SPACE_TYPE = 'cc.coffeencode.editorial';
export const PUBLICATION_SPACE_URI = `at:space/${SPACE_AUTHORITY_DID}/${PUBLICATION_SPACE_TYPE}/self`;
export const EDITORIAL_SPACE_URI = `at:space/${SPACE_AUTHORITY_DID}/${EDITORIAL_SPACE_TYPE}/self`;

const PUBLICATION_INDEX_KEY = 'spaces:publication:index:v1';
const PUBLICATION_STATUS_KEY = 'spaces:publication:status:v1';

export type PublicationSpaceReference = {
  repo: string;
  rkey: string;
  document: string;
  leaflet?: string;
  site?: string;
  state?: 'published' | 'removed';
  publishedAt?: string;
  createdAt: string;
  updatedAt?: string;
};

export type PublicationSpaceIndex = {
  version: 1;
  space: string;
  syncedAt: string;
  writerCount: number;
  recordCount: number;
  invalidRecordCount: number;
  references: PublicationSpaceReference[];
};

export type PublicationSpaceStatus = {
  state: 'ok' | 'error' | 'disabled';
  at: string;
  space: string;
  writerCount?: number;
  recordCount?: number;
  invalidRecordCount?: number;
  error?: string;
};

function errorMessage(error: unknown) {
  if (error instanceof Error) {
    const detail = error as Error & { error?: unknown; status?: unknown };
    return [detail.error, detail.message].filter(Boolean).join(': ');
  }
  return String(error);
}

function blockedEndpointHost(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host || host.includes(':') || !host.includes('.')) return true;
  if (/^[0-9.]+$/.test(host)) return true;
  return host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.home.arpa');
}

// DID documents select the hosts SpaceReader contacts. Do not follow redirects
// into unvalidated destinations, and reject obviously local hostnames before
// making the request. Cloudflare Workers cannot inspect the resolved address,
// but this keeps the same endpoint policy as the rest of the application.
const spaceFetch: typeof globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (blockedEndpointHost(url.hostname)) throw new Error(`Blocked space sync endpoint host: ${url.hostname}`);
  return fetch(input, { ...init, redirect: 'manual' });
};

function publicationReader() {
  return SpaceReader.openSpace(
    cc.coffeencode.publication.main,
    { authority: SPACE_AUTHORITY_DID, skey: 'self' },
    { fetch: spaceFetch },
  );
}

async function writeStatus(env: Env, status: PublicationSpaceStatus) {
  await env.PUSH_TOKENS.put(PUBLICATION_STATUS_KEY, JSON.stringify(status));
}

export async function syncPublicationSpace(env: Env): Promise<PublicationSpaceStatus> {
  const at = new Date().toISOString();
  if (env.SPACE_SYNC_ENABLED !== 'true') {
    const status: PublicationSpaceStatus = { state: 'disabled', at, space: PUBLICATION_SPACE_URI };
    await writeStatus(env, status);
    return status;
  }

  try {
    const reader = publicationReader();
    const references: PublicationSpaceReference[] = [];
    const writers = new Set<string>();
    let recordCount = 0;
    let invalidRecordCount = 0;

    for await (const item of reader.allRecords()) {
      writers.add(item.repo);
      if (!item.valid) {
        invalidRecordCount += 1;
        continue;
      }
      if (item.collection !== cc.coffeencode.publication.item.$type) continue;
      recordCount += 1;
      const record = item.record;
      if (!record.document.startsWith('at://')) {
        invalidRecordCount += 1;
        continue;
      }
      references.push({
        repo: item.repo,
        rkey: item.rkey,
        document: record.document,
        ...(record.leaflet ? { leaflet: record.leaflet } : {}),
        ...(record.site ? { site: record.site } : {}),
        ...(record.state ? { state: record.state } : {}),
        ...(record.publishedAt ? { publishedAt: record.publishedAt } : {}),
        createdAt: record.createdAt,
        ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
      });
    }

    references.sort((a, b) => (Date.parse(b.publishedAt || b.createdAt) || 0) - (Date.parse(a.publishedAt || a.createdAt) || 0));
    const index: PublicationSpaceIndex = {
      version: 1,
      space: PUBLICATION_SPACE_URI,
      syncedAt: at,
      writerCount: writers.size,
      recordCount,
      invalidRecordCount,
      references,
    };
    const status: PublicationSpaceStatus = {
      state: 'ok',
      at,
      space: PUBLICATION_SPACE_URI,
      writerCount: writers.size,
      recordCount,
      invalidRecordCount,
    };
    await Promise.all([
      env.PUSH_TOKENS.put(PUBLICATION_INDEX_KEY, JSON.stringify(index)),
      writeStatus(env, status),
    ]);
    return status;
  } catch (error) {
    const status: PublicationSpaceStatus = {
      state: 'error',
      at,
      space: PUBLICATION_SPACE_URI,
      error: errorMessage(error),
    };
    await writeStatus(env, status);
    return status;
  }
}

export async function readPublicationSpaceStatus(env: Env): Promise<PublicationSpaceStatus | undefined> {
  const value = await env.PUSH_TOKENS.get(PUBLICATION_STATUS_KEY, 'json').catch(() => undefined);
  return value && typeof value === 'object' ? value as PublicationSpaceStatus : undefined;
}

export async function readPublicationSpaceIndex(env: Env): Promise<PublicationSpaceIndex | undefined> {
  const value = await env.PUSH_TOKENS.get(PUBLICATION_INDEX_KEY, 'json').catch(() => undefined);
  if (!value || typeof value !== 'object') return undefined;
  const index = value as PublicationSpaceIndex;
  return index.version === 1 && Array.isArray(index.references) ? index : undefined;
}

/** Resolves the public content records referenced by the publication Space. */
export async function fetchSpaceIndexedArticles(
  env: Env,
  fallbackPds: string,
  fallbackDid: string,
  opts?: { includeScheduled?: boolean },
): Promise<StandardDocument[] | undefined> {
  if (env.SPACE_INDEX_ENABLED !== 'true') return undefined;
  const index = await readPublicationSpaceIndex(env);
  if (!index) return undefined;

  const visibleReferences = index.references.filter((reference) => reference.state !== 'removed');
  const articles = (await Promise.all(
    visibleReferences.map((reference) => fetchArticleByUri(reference.document, fallbackPds, fallbackDid, {
      // A validated Space reference is itself the publication grant in the new
      // control plane, so do not require the legacy configured-publication scan
      // to know about that publication first.
      allowedPublicationUris: reference.site ? [reference.site] : [],
    })),
  )).filter((article): article is StandardDocument => Boolean(article));

  articles.sort((a, b) => (Date.parse(b.publishedAt) || 0) - (Date.parse(a.publishedAt) || 0));
  return opts?.includeScheduled ? articles : articles.filter((article) => !article.scheduled);
}

/**
 * Article discovery for the Spaces test deployment. Once a publication index
 * has synced successfully it is authoritative, including an empty index; before
 * then the legacy publication scan remains the fallback.
 */
export async function fetchArticlesForEnv(
  env: Env,
  fallbackPds: string,
  fallbackDid: string,
  pagination?: ArticlePagination,
  opts?: { includeScheduled?: boolean },
): Promise<StandardDocument[]> {
  const indexed = await fetchSpaceIndexedArticles(env, fallbackPds, fallbackDid, opts).catch((error) => {
    console.error('Could not read the publication Space index:', error);
    return undefined;
  });
  if (indexed) return indexed;
  return fetchArticles(fallbackPds, fallbackDid, pagination, opts);
}
