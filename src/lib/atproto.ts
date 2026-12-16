import { AuthorProfile, Env, PostMetadata, StandardDocument } from '../types';
import { USER_PROFILE_COLLECTION, USER_PROFILE_RKEY, readUserProfileFields, type UserProfileFields } from './userProfile';
import { isPrivateIpLiteral, resolvesToPrivateIp } from './endpointSafety';

export { proxyAvatarUrl, proxyBlobUrl, proxyImageUrl } from './imageProxy';

// Bound every repository crawl: a remote PDS can keep returning distinct
// cursors forever, so page count — not just record count — must be limited.
const MAX_LIST_PAGES = 10;

// Retry helper with exponential backoff
async function fetchWithRetry(url: string, options: any = {}, maxRetries = 2): Promise<Response> {
  // PDS and DID-document destinations come from remote identity data. Resolve
  // each hostname over DoH at the last decision point and refuse private or
  // unverifiable answers rather than trusting URL syntax alone.
  let hostname: string | undefined;
  try { hostname = new URL(url).hostname; } catch { throw new Error('Invalid request URL'); }
  if (isPrivateIpLiteral(hostname) || await resolvesToPrivateIp(hostname)) {
    throw new Error(`Refusing to fetch a private-resolving destination: ${hostname}`);
  }

  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      // PDS and DID documents are selected from remote identity data. Do not
      // follow a redirect into a destination that was not validated here.
      // Workers do not implement redirect:"error"; "manual" exposes the 3xx
      // response, which callers reject through their normal non-OK handling.
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000), ...options, redirect: 'manual' });
      // Only retry on 5xx errors or timeout-like issues
      if (response.ok || response.status < 500) {
        return response;
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }

    // Don't wait on the last attempt
    if (attempt < maxRetries) {
      const delay = Math.pow(2, attempt) * 100; // 100ms, 200ms, etc
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }

  throw lastError || new Error('Failed after retries');
}

function extractDocumentContent(value: any): { content: string; format?: string; mimeType?: string } {
  // Try to get format metadata
  const format = value.contentFormat || value.format;
  const mimeType = value.mimeType || value.contentType;

  // Try Leaflet content format
  if (value.content?.$type === 'pub.leaflet.content') {
    return {
      content: JSON.stringify(value.content),
      format: 'leaflet',
      mimeType: mimeType || 'application/json'
    };
  }

  // Try direct string content
  if (typeof value.content === 'string') {
    return { content: value.content, format, mimeType };
  }

  // Try text content variations
  if (typeof value.textContent === 'string') {
    return { content: value.textContent, format, mimeType };
  }
  if (typeof value.content?.textContent === 'string') {
    return { content: value.content.textContent, format, mimeType };
  }

  // Try structured content with items (rich text)
  if (Array.isArray(value.content?.items)) {
    const content = value.content.items
      .map((item: any) => (typeof item?.plaintext === 'string' ? item.plaintext : ''))
      .filter(Boolean)
      .join('\n\n');
    return { content, format: format || 'richtext', mimeType };
  }

  // Try blocks format
  if (Array.isArray(value.blocks)) {
    return {
      content: JSON.stringify(value.blocks),
      format: format || 'richtext',
      mimeType: mimeType || 'application/json'
    };
  }

  return { content: '', format, mimeType };
}

function firstContentImage(content: string): string | undefined {
  const markdownImage = content.match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)/i);
  const htmlImage = content.match(/<img\b[^>]*\bsrc=["'](https?:\/\/[^"']+)/i);
  return markdownImage?.[1] || htmlImage?.[1];
}

function documentCoverUrl(value: any, content: string, did: string, pdsUrl: string): string | undefined {
  const cid = value.coverImage?.ref?.$link || value.cover?.ref?.$link;
  if (cid) {
    return `${pdsUrl}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`;
  }

  return firstContentImage(content);
}

function validDomainHandle(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 253 || value !== value.toLowerCase()) return false;
  return value.split('.').every((label) => label.length > 0 && label.length <= 63
    && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
}

export async function fetchConfiguredHandles(pdsUrl: string, ownerDid: string): Promise<Map<string, string>> {
  const entries = await getEdgeCachedValue('configured-handles', `${pdsUrl}\n${ownerDid}`, 300, async () => {
    const record = await fetchRecord(pdsUrl, ownerDid, 'cc.coffeencode.config.handles', 'self');
    const configured = record?.value?.handles;
    const entries: [string, string][] = [];
    if (!isRecord(configured)) return entries;

    for (const [did, handle] of Object.entries(configured)) {
      if (/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(did) && validDomainHandle(handle)) {
        entries.push([did.toLowerCase(), handle]);
      }
    }
    return entries;
  });
  return new Map(entries);
}

function canonicalDocumentPath(did: string, authorHandle: string | undefined, rkey: string, handles: Map<string, string>): string {
  const handle = handles.get(did.toLowerCase()) || authorHandle || 'unknown';
  return `/author/${encodeURIComponent(handle)}/${encodeURIComponent(rkey)}`;
}

/** All author DIDs on a document: `author` plus any `authors` array entries (strings or {did}). */
function documentAuthorDids(value: any): string[] {
  const dids: string[] = [];
  const push = (entry: unknown) => {
    const did = typeof entry === 'string' ? entry : (entry as { did?: unknown } | undefined)?.did;
    if (typeof did === 'string' && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(did) && !dids.includes(did)) {
      dids.push(did);
    }
  };
  push(value?.author);
  if (Array.isArray(value?.authors)) value.authors.forEach(push);
  return dids;
}

function documentTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value
    .filter((tag): tag is string => typeof tag === 'string')
    .map((tag) => tag.trim())
    .filter((tag) => {
      const key = tag.toLocaleLowerCase();
      if (!tag || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

export type ArticlePagination = {
  pageSize?: number;
  cursors?: Record<string, string | null>;
  nextCursors?: Record<string, string | null>;
};

function blockedEndpointHost(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host || host.includes(':') || !host.includes('.')) return true;
  // Reject every numeric host form, not only four-part dotted IPv4. URL and
  // DNS implementations also accept shortened, decimal, and mixed IPv4 forms
  // that can represent loopback or other private destinations.
  if (/^[0-9.]+$/.test(host)) return true;
  if (host === 'localhost' || host.endsWith('.localhost')
    || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;

  const parts = host.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/.test(part) || Number(part) > 255)) return false;
  const [first, second] = parts.map(Number);
  return first === 0 || first === 10 || first === 127 || first === 169 && second === 254
    || first === 172 && second >= 16 && second <= 31
    || first === 192 && second === 168
    || first === 100 && second >= 64 && second <= 127
    || first === 198 && (second === 18 || second === 19)
    || first >= 224;
}

export function normalizePdsEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password
      || blockedEndpointHost(hostname)) return undefined;
    return url.toString().replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

function recordsUrl(pdsUrl: string, did: string, collection: string, limit: number, cursor?: string): URL {
  const url = new URL(`${pdsUrl}/xrpc/com.atproto.repo.listRecords`);
  url.searchParams.set('repo', did);
  url.searchParams.set('collection', collection);
  url.searchParams.set('limit', String(limit));
  if (cursor) url.searchParams.set('cursor', cursor);
  return url;
}

function didDocumentUrl(did: string) {
  if (!did.startsWith('did:web:')) return `https://plc.coffeencode.cc/${encodeURIComponent(did)}`;
  const segments = did.slice('did:web:'.length).split(':').map((segment) => {
    try { return decodeURIComponent(segment); } catch { return ''; }
  });
  if (!segments.length) return undefined;
  const rawHost = segments.shift()!;
  const host = rawHost.toLowerCase();
  if (!validDomainHandle(host) || blockedEndpointHost(host)) return undefined;
  if (segments.some((segment) => !segment || segment === '.' || segment === '..'
    || /[\\/\u0000-\u001f\u007f]/.test(segment))) return undefined;

  // did:web uses /.well-known/did.json for the root identifier and appends
  // /did.json to a path-bearing identifier (for example,
  // did:web:example.com:user:alice -> /user/alice/did.json).
  const path = segments.length
    ? `/${segments.map((segment) => encodeURIComponent(segment)).join('/')}/did.json`
    : '/.well-known/did.json';
  return normalizePdsEndpoint(`https://${host}${path}`);
}

export async function getPdsEndpoint(did: string, fallbackPds: string): Promise<string> {
  // DID document resolution is stable and otherwise repeats on nearly every
  // request, often several times per page. Cache it aggressively; the fallback
  // remains available whenever resolution fails.
  return getEdgeCachedValue('pds-endpoint', `${did}\n${fallbackPds}`, 3600, () =>
    getPdsEndpointUncached(did, fallbackPds));
}

async function getPdsEndpointUncached(did: string, fallbackPds: string): Promise<string> {
  const safeFallback = normalizePdsEndpoint(fallbackPds) || '';
  try {
    const documentUrl = didDocumentUrl(did);
    if (!documentUrl) return safeFallback;
    const res = await fetchWithRetry(documentUrl, {
      headers: { 'User-Agent': 'CoffeeAndCode-Worker' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return safeFallback;
    const data: any = await res.json();
    const pdsService = data.service?.find(
      (s: any) => s.type === 'AtprotoPersonalDataServer' || s.id === '#atproto_pds'
    );
    return normalizePdsEndpoint(pdsService?.serviceEndpoint) || safeFallback;
  } catch (e) {
    console.error('Error fetching PDS endpoint:', e);
    return safeFallback;
  }
}

export async function isPdsAvailable(pdsUrl: string): Promise<boolean> {
  try {
    const response = await fetchWithRetry(`${pdsUrl}/xrpc/com.atproto.server.describeServer`);
    return response.ok;
  } catch (error) {
    console.error('Error checking PDS availability:', error);
    return false;
  }
}

function profileBlobUrl(blob: any, did: string, pdsUrl: string): string | undefined {
  const cid = blob?.ref?.$link;
  if (typeof cid !== 'string') return undefined;

  return `${pdsUrl}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function fetchAuthorProfile(did: string, fallbackPds: string): Promise<AuthorProfile | undefined> {
  // Profile reads fan out badly on listing pages: each uncached article load
  // otherwise performs a DID lookup, a repository read, and a Bluesky AppView
  // request per author. Ten minutes is short enough for ordinary profile edits
  // while taking that work off the critical path.
  return getEdgeCachedValue('author-profile', `${did}\n${fallbackPds}`, 600, () =>
    fetchAuthorProfileUncached(did, fallbackPds));
}

async function fetchAuthorProfileUncached(did: string, fallbackPds: string): Promise<AuthorProfile | undefined> {
  try {
    const pdsUrl = await getPdsEndpoint(did, fallbackPds);
    const [record, response] = await Promise.all([
      fetchRecord(pdsUrl, did, 'cc.coffeencode.author.profile', 'self'),
      fetchWithRetry(
        `https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`
      ).catch((error) => {
        console.error('Error fetching author profile from Bluesky:', error);
        return undefined;
      }),
    ]);

    const profileData: unknown = response?.ok ? await response.json() : undefined;
    const profile = isRecord(profileData) ? profileData : {};
    let handle = typeof profile.handle === 'string' ? profile.handle : undefined;
    if (!handle) {
      try {
        const describeUrl = new URL(`${pdsUrl}/xrpc/com.atproto.repo.describeRepo`);
        describeUrl.searchParams.set('repo', did);
        const describeResponse = await fetchWithRetry(describeUrl.toString());
        if (describeResponse.ok) {
          const description: unknown = await describeResponse.json();
          if (isRecord(description) && typeof description.handle === 'string') handle = description.handle;
        }
      } catch (error) {
        console.error(`Error resolving account handle for ${did}:`, error);
      }
    }
    const custom = isRecord(record?.value) && record.value.$type === 'cc.coffeencode.author.profile'
      ? record.value
      : undefined;
    if (!handle) return undefined;

    return {
      did,
      handle,
      displayName: typeof custom?.displayName === 'string'
        ? custom.displayName
        : typeof profile.displayName === 'string'
          ? profile.displayName
          : undefined,
      avatar: profileBlobUrl(custom?.avatar, did, pdsUrl) ||
        (typeof profile.avatar === 'string' ? profile.avatar : undefined),
      banner: profileBlobUrl(custom?.banner, did, pdsUrl) ||
        (typeof profile.banner === 'string' ? profile.banner : undefined),
      description: typeof custom?.description === 'string'
        ? custom.description
        : typeof profile.description === 'string'
          ? profile.description
          : undefined,
      pronouns: typeof custom?.pronouns === 'string' ? custom.pronouns : undefined,
      pinnedPosts: Array.isArray(custom?.pinnedPosts)
        ? custom.pinnedPosts.filter((uri: unknown): uri is string => typeof uri === 'string' && uri.startsWith('at://'))
        : undefined,
    };
  } catch (error) {
    console.error('Error fetching author profile:', error);
    return undefined;
  }
}

/** Reads the reader profile (cc.coffeencode.profile/self) fields, if the account has one. */
export async function fetchUserProfileFields(did: string, pdsUrl: string): Promise<UserProfileFields> {
  const record = await fetchRecord(pdsUrl, did, USER_PROFILE_COLLECTION, USER_PROFILE_RKEY);
  return isRecord(record?.value) && record.value.$type === USER_PROFILE_COLLECTION
    ? readUserProfileFields(record.value)
    : {};
}

export async function resolveAtprotoIdentifier(identifier: string): Promise<string | undefined> {
  if (/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(identifier)) return identifier;
  if (!/^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(identifier)) return undefined;

  const url = new URL('https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle');
  url.searchParams.set('handle', identifier);
  const response = await fetchWithRetry(url.toString());
  if (response.status === 400 || response.status === 404) return undefined;
  if (!response.ok) throw new Error(`Handle resolution returned ${response.status}`);
  const result = await response.json() as { did?: unknown };
  return typeof result.did === 'string' && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(result.did)
    ? result.did
    : undefined;
}

/** A document whose publishedAt is in the future is scheduled: hidden from listings but live at its URL. */
export function isScheduledDocument(publishedAt?: string): boolean {
  const time = Date.parse(publishedAt || '');
  return Number.isFinite(time) && time > Date.now();
}

export async function fetchRecord(pdsUrl: string, repo: string, collection: string, rkey: string): Promise<any | undefined> {
  try {
    const url = new URL(`${pdsUrl}/xrpc/com.atproto.repo.getRecord`);
    url.searchParams.set('repo', repo);
    url.searchParams.set('collection', collection);
    url.searchParams.set('rkey', rkey);
    const response = await fetchWithRetry(url.toString());
    if (!response.ok) return undefined;
    return await response.json();
  } catch (error) {
    console.error(`Error fetching ${collection}/${rkey}:`, error);
    return undefined;
  }
}

export async function fetchConfiguredLists(pdsUrl: string, ownerDid: string): Promise<{ publicationUris: string[]; pinnedUris: string[] }> {
  return getEdgeCachedValue('configured-lists', `${pdsUrl}\n${ownerDid}`, 300, () =>
    fetchConfiguredListsUncached(pdsUrl, ownerDid));
}

async function fetchConfiguredListsUncached(pdsUrl: string, ownerDid: string): Promise<{ publicationUris: string[]; pinnedUris: string[] }> {
  const [publicationsRecord, ownerPublicationUris] = await Promise.all([
    fetchRecord(pdsUrl, ownerDid, 'cc.coffeencode.publications', 'self'),
    // Standard.site discovery: every site.standard.publication record in the
    // owner's repository is a publication of this site — no separate config
    // needed. Foreign publications still register via cc.coffeencode.publications.
    (async () => {
      const uris: string[] = [];
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      try {
        do {
          const response = await fetchWithRetry(recordsUrl(pdsUrl, ownerDid, 'site.standard.publication', 100, cursor).toString());
          if (!response.ok) break;
          const data: any = await response.json();
          for (const record of data.records || []) {
            if (typeof record?.uri === 'string'
              && /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/site\.standard\.publication\/[^/]+$/.test(record.uri)) {
              uris.push(record.uri);
            }
          }
          cursor = typeof data.cursor === 'string' && data.cursor && !seenCursors.has(data.cursor) ? data.cursor : undefined;
          if (cursor) seenCursors.add(cursor);
        } while (cursor && seenCursors.size < MAX_LIST_PAGES);
      } catch (error) {
        console.error('Error listing site.standard.publication records:', error);
      }
      return uris;
    })(),
  ]);

  const publicationUris = (Array.isArray(publicationsRecord?.value?.publications)
    ? publicationsRecord.value.publications.filter((uri: unknown): uri is string => typeof uri === 'string' && uri.startsWith('at://'))
    : []) as string[];
  for (const uri of ownerPublicationUris) {
    if (!publicationUris.includes(uri)) publicationUris.push(uri);
  }

  return {
    publicationUris,
    pinnedUris: Array.isArray(publicationsRecord?.value?.pinned)
      ? publicationsRecord.value.pinned.filter((uri: unknown): uri is string => typeof uri === 'string' && /^at:\/\/[^/]+\/site\.standard\.document\/[^/]+$/.test(uri))
      : [],
  };
}

export type PublicationInfo = {
  uri: string;
  name: string;
  description?: string;
  url?: string;
  icon?: string;
};

/**
 * Reads a site.standard.publication record for display details.
 */
export async function fetchPublicationInfo(publicationUri: string, fallbackPds: string): Promise<PublicationInfo | undefined> {
  return getEdgeCachedValue('publication', publicationUri, 300, async () => {
    const match = publicationUri.match(/^at:\/\/(did:[a-z0-9]+:[a-zA-Z0-9._:%-]+)\/site\.standard\.publication\/([a-zA-Z0-9._~:-]+)$/);
    if (!match) return undefined;
    const [, did, rkey] = match;
    const pdsUrl = await getPdsEndpoint(did, fallbackPds);
    const record = await fetchRecord(pdsUrl, did, 'site.standard.publication', rkey);
    const value = record?.value;
    if (!isRecord(value)) return undefined;
    const iconCid = isRecord(value.icon) && isRecord(value.icon.ref) && typeof value.icon.ref.$link === 'string'
      ? value.icon.ref.$link
      : undefined;
    return {
      uri: publicationUri,
      name: typeof value.name === 'string' && value.name ? value.name : 'Publication',
      description: typeof value.description === 'string' ? value.description : undefined,
      url: typeof value.url === 'string' && /^https?:\/\//.test(value.url) ? value.url : undefined,
      icon: iconCid ? `${pdsUrl}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(iconCid)}` : undefined,
    };
  });
}

/**
 * Lists site.standard.document records belonging to one publication,
 * without requiring it to be in the site's configured publications list.
 * Documents get local paths under /docs/<rkey>.
 */
export async function fetchPublicationDocuments(publicationUri: string, fallbackPds: string): Promise<StandardDocument[]> {
  return getEdgeCachedValue('pubdocs', publicationUri, 120, () =>
    fetchPublicationDocumentsUncached(publicationUri, fallbackPds));
}

async function fetchPublicationDocumentsUncached(publicationUri: string, fallbackPds: string): Promise<StandardDocument[]> {
  const match = publicationUri.match(/^at:\/\/(did:[a-z0-9]+:[a-zA-Z0-9._:%-]+)\/site\.standard\.publication\/([a-zA-Z0-9._~:-]+)$/);
  if (!match) return [];
  const [, did] = match;
  const pdsUrl = await getPdsEndpoint(did, fallbackPds);
  const documents: StandardDocument[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    let response: Response;
    try {
      response = await fetchWithRetry(recordsUrl(pdsUrl, did, 'site.standard.document', 100, cursor).toString());
    } catch (error) {
      console.error('Error listing publication documents:', error);
      break;
    }
    if (!response.ok) break;
    const data: any = await response.json();
    const records = Array.isArray(data.records) ? data.records : [];
    for (const rec of records) {
      if (!rec?.value || rec.value.site !== publicationUri) continue;
      const rkey = rec.uri ? String(rec.uri).split('/').pop() || '' : '';
      if (!rkey) continue;
      const { content, format, mimeType } = extractDocumentContent(rec.value);
      const publishedAt = rec.value.publishedAt || rec.value.createdAt || new Date().toISOString();
      documents.push({
        uri: rec.uri || '',
        cid: rec.cid || '',
        rkey,
        title: typeof rec.value.title === 'string' && rec.value.title ? rec.value.title : 'Untitled',
        content,
        publishedAt,
        scheduled: isScheduledDocument(publishedAt),
        tags: documentTags(rec.value.tags),
        path: `/docs/${encodeURIComponent(rkey)}`,
        description: rec.value.description || rec.value.summary || '',
        cover: documentCoverUrl(rec.value, content, did, pdsUrl),
        format,
        mimeType,
        record: rec.value,
        repoDid: did,
        pdsUrl,
        publicationUri,
      });
    }
    cursor = typeof data.cursor === 'string' && data.cursor && records.length >= 100 ? data.cursor : undefined;
    if (!cursor) break;
  }
  documents.sort((a, b) => a.title.localeCompare(b.title));
  return documents.filter((document) => !document.scheduled);
}

export async function fetchArticles(
  fallbackPds: string,
  fallbackDid: string,
  pagination?: ArticlePagination,
  opts?: { includeScheduled?: boolean },
): Promise<StandardDocument[]> {
  let articles: StandardDocument[];
  if (pagination && !pagination.cursors) {
    // Archive landing pages need cursor metadata, but that must not bypass the
    // shared edge cache: without it the first archive render repeated the full
    // publication fan-out even when the front page had just loaded the same
    // records. Cache the first page together with its opaque cursors.
    const pageSize = pagination.pageSize || 100;
    const page = await getEdgeCachedValue('articles-first-page', `${fallbackPds}\n${fallbackDid}\n${pageSize}`, 120, async () => {
      const nextCursors: NonNullable<ArticlePagination['nextCursors']> = {};
      const pageArticles = await fetchArticlesUncached(fallbackPds, fallbackDid, {
        pageSize,
        nextCursors,
      });
      return { articles: pageArticles, nextCursors };
    });
    if (pagination.nextCursors) Object.assign(pagination.nextCursors, page.nextCursors);
    articles = page.articles;
  } else if (pagination) {
    articles = await fetchArticlesUncached(fallbackPds, fallbackDid, pagination);
  } else {
    articles = await getEdgeCachedValue('articles', `${fallbackPds}\n${fallbackDid}`, 120, () =>
      fetchArticlesUncached(fallbackPds, fallbackDid));
  }
  // Scheduled stories stay out of every listing until their publishedAt
  // passes; the article route opts in so a scheduled story's own URL works as
  // a preview link.
  if (opts?.includeScheduled) return articles;
  return articles.filter((article) => !article.scheduled);
}

async function fetchArticlesUncached(
  fallbackPds: string,
  fallbackDid: string,
  pagination?: ArticlePagination,
): Promise<StandardDocument[]> {
  const articles: StandardDocument[] = [];
  const did = fallbackDid;
  const pdsUrl = fallbackPds;
  try {
    const [configuredLists, configuredHandles] = await Promise.all([
      fetchConfiguredLists(pdsUrl, fallbackDid),
      fetchConfiguredHandles(pdsUrl, fallbackDid),
    ]);
    const publicationUris = configuredLists.publicationUris;
    const pinnedOrderByUri = new Map(configuredLists.pinnedUris.map((uri, index) => [uri, index]));
    const articleAuthors = new Map<string, string>();

    // Fetch documents from every configured publication's repository in
    // parallel. These repositories are independent; serializing them made the
    // slowest publication gate the whole front page, and one failure used to
    // prevent every later publication from being read.
    if (publicationUris.length) {
      const publicationResults = await Promise.all(publicationUris.map(async (publicationUri) => {
        const publicationArticles: StandardDocument[] = [];
        const publicationAuthors = new Map<string, string>();
        try {
          if (pagination?.cursors && !Object.hasOwn(pagination.cursors, publicationUri)) {
            return { publicationArticles, publicationAuthors };
          }
          const cursor = pagination?.cursors?.[publicationUri];
          if (cursor === null) {
            if (pagination?.nextCursors) pagination.nextCursors[publicationUri] = null;
            return { publicationArticles, publicationAuthors };
          }
          const match = publicationUri.match(/^at:\/\/([^/]+)\/site\.standard\.publication\/([^/]+)$/);
          if (!match) return { publicationArticles, publicationAuthors };

          const [, did] = match;
          const pdsUrl = await getPdsEndpoint(did, fallbackPds);
          const stdUrl = recordsUrl(pdsUrl, did, 'site.standard.document', pagination?.pageSize || 100, cursor || undefined);
          const stdRes = await fetchWithRetry(stdUrl.toString());
          if (!stdRes.ok) return { publicationArticles, publicationAuthors };

          const data: any = await stdRes.json();
          if (pagination?.nextCursors) {
            pagination.nextCursors[publicationUri] = Array.isArray(data.records)
              && data.records.length >= (pagination?.pageSize || 100)
              && typeof data.cursor === 'string' && data.cursor
              ? data.cursor
              : null;
          }
          for (const rec of data.records || []) {
            if (!rec?.value || rec.value.site !== publicationUri) continue;
            const rkey = rec.uri ? rec.uri.split('/').pop() : Math.random().toString();
            const { content, format, mimeType } = extractDocumentContent(rec.value);
            const articleAuthorDid = typeof rec.value.author === 'string'
              ? rec.value.author
              : typeof rec.value.author?.did === 'string'
                ? rec.value.author.did
                : did;
            publicationAuthors.set(rec.uri || '', articleAuthorDid);
            const publishedAt = rec.value.publishedAt || rec.value.createdAt || new Date().toISOString();
            publicationArticles.push({
              uri: rec.uri || '',
              cid: rec.cid || '',
              rkey: rkey || '',
              title: rec.value.title || 'Untitled Post',
              content: content,
              publishedAt,
              scheduled: isScheduledDocument(publishedAt),
              tags: documentTags(rec.value.tags),
              pinnedOrder: pinnedOrderByUri.get(rec.uri || ''),
              path: canonicalDocumentPath(articleAuthorDid, undefined, rkey || '', configuredHandles),
              description: rec.value.description || rec.value.summary || '',
              cover: documentCoverUrl(rec.value, content, did, pdsUrl),
              format,
              mimeType,
              record: rec.value,
              repoDid: did,
              pdsUrl,
              publicationUri,
              coAuthorDids: documentAuthorDids(rec.value).filter((d) => d !== articleAuthorDid),
            });
          }
        } catch (e) {
          console.error(`Error fetching documents for ${publicationUri}:`, e);
        }
        return { publicationArticles, publicationAuthors };
      }));
      for (const result of publicationResults) {
        articles.push(...result.publicationArticles);
        result.publicationAuthors.forEach((authorDid, uri) => articleAuthors.set(uri, authorDid));
      }

      articles.sort((a, b) => {
        const timeA = new Date(a.publishedAt).getTime() || 0;
        const timeB = new Date(b.publishedAt).getTime() || 0;
        return timeB - timeA;
      });
      const pinnedAuthorDids = [...new Set(articles
        .filter((article) => article.pinnedOrder !== undefined)
        .sort((a, b) => a.pinnedOrder! - b.pinnedOrder!)
        .map((article) => articleAuthors.get(article.uri))
        .filter((authorDid): authorDid is string => Boolean(authorDid)))];
      const recentAuthorDids = [...new Set(articles
        .map((article) => articleAuthors.get(article.uri))
        .filter((authorDid): authorDid is string => Boolean(authorDid)))];
      const authorDids = [...new Set([...pinnedAuthorDids, ...recentAuthorDids])];
      const authorProfiles = await Promise.all(authorDids.map(async (authorDid) => [
        authorDid,
        await fetchAuthorProfile(authorDid, fallbackPds),
      ] as const));
      const authors = new Map(authorProfiles);
      articles.forEach((article) => {
        const authorDid = articleAuthors.get(article.uri);
        if (authorDid) {
          article.author = authors.get(authorDid);
          article.path = canonicalDocumentPath(authorDid, article.author?.handle, article.rkey, configuredHandles);
          const domainHandle = configuredHandles.get(authorDid.toLowerCase());
          article.alternatePaths = domainHandle && article.author?.handle && domainHandle !== article.author.handle
            ? [`/author/${encodeURIComponent(article.author.handle)}/${encodeURIComponent(article.rkey)}`]
            : undefined;
        }
      });
      return articles;
    }

    // 1. Fetch site.standard.document records (if no publications are configured)
    const ownerProfile = await fetchAuthorProfile(did, pdsUrl);
    try {
      const standardKey = 'legacy-standard';
      const standardCursor = pagination?.cursors?.[standardKey];
      const shouldFetchStandard = !pagination?.cursors
        || (Object.hasOwn(pagination.cursors, standardKey) && standardCursor !== null);
      const stdRes = shouldFetchStandard
        ? await fetchWithRetry(recordsUrl(pdsUrl, did, 'site.standard.document', pagination?.pageSize || 50, standardCursor || undefined).toString())
        : undefined;

      if (stdRes?.ok) {
        const data: any = await stdRes.json();
        if (pagination?.nextCursors) {
          pagination.nextCursors[standardKey] = Array.isArray(data.records)
            && data.records.length >= (pagination?.pageSize || 50)
            && typeof data.cursor === 'string' && data.cursor
            ? data.cursor
            : null;
        }
        for (const rec of data.records || []) {
          if (!rec?.value) continue;
          const rkey = rec.uri ? rec.uri.split('/').pop() : Math.random().toString();
          const { content, format, mimeType } = extractDocumentContent(rec.value);
          const authorDid = ownerProfile?.did || did;
          const domainHandle = configuredHandles.get(authorDid.toLowerCase());
          const publishedAt = rec.value.publishedAt || rec.value.createdAt || new Date().toISOString();

          articles.push({
            uri: rec.uri || '',
            cid: rec.cid || '',
            rkey: rkey || '',
            title: rec.value.title || 'Untitled Post',
            content: content,
            publishedAt,
            scheduled: isScheduledDocument(publishedAt),
            tags: documentTags(rec.value.tags),
            path: canonicalDocumentPath(authorDid, ownerProfile?.handle, rkey || '', configuredHandles),
            alternatePaths: domainHandle
              ? [`/author/${encodeURIComponent(domainHandle)}/${encodeURIComponent(rkey || '')}`]
              : undefined,
            description: rec.value.description || rec.value.summary || '',
            cover: documentCoverUrl(rec.value, content, did, pdsUrl),
            format,
            mimeType,
            record: rec.value,
            repoDid: did,
            pdsUrl,
            publicationUri: typeof rec.value.site === 'string' ? rec.value.site : undefined,
            author: ownerProfile,
            coAuthorDids: documentAuthorDids(rec.value).filter((d) => d !== authorDid),
          });
        }
      }
    } catch (e) {
      console.error('Error fetching standard documents:', e);
    }

    // 2. Fallback to app.bsky.feed.post if no standard.site documents exist
    const bskyKey = 'legacy-bsky';
    const bskyCursor = pagination?.cursors?.[bskyKey];
    const shouldFetchBsky = articles.length === 0
      && (!pagination?.cursors
        ? true
        : Object.hasOwn(pagination.cursors, bskyKey) && bskyCursor !== null);
    if (shouldFetchBsky) {
      try {
        const bskyRes = await fetchWithRetry(recordsUrl(pdsUrl, did, 'app.bsky.feed.post', pagination?.pageSize || 30, bskyCursor || undefined).toString());
        if (bskyRes.ok) {
          const data: any = await bskyRes.json();
          if (pagination?.nextCursors) {
            pagination.nextCursors[bskyKey] = Array.isArray(data.records)
              && data.records.length >= (pagination?.pageSize || 30)
              && typeof data.cursor === 'string' && data.cursor
              ? data.cursor
              : null;
          }
          for (const rec of data.records || []) {
            if (!rec?.value || rec.value.reply) continue;

            const rkey = rec.uri ? rec.uri.split('/').pop() : Math.random().toString();
            const rawText = typeof rec.value.text === 'string' ? rec.value.text : '';
            const textLines = rawText.split('\n');
            const title = textLines[0]
              ? (textLines[0].length > 60 ? textLines[0].substring(0, 60) + '...' : textLines[0])
              : 'Tech Note';

            articles.push({
              uri: rec.uri || '',
              cid: rec.cid || '',
              rkey: rkey || '',
              title: title,
              content: rawText,
              publishedAt: rec.value.createdAt || new Date().toISOString(),
              path: `/author/${encodeURIComponent(ownerProfile?.handle || 'unknown')}/${encodeURIComponent(rkey)}`,
              description: rawText ? (rawText.length > 160 ? rawText.substring(0, 160) + '...' : rawText) : '',
              repoDid: did,
              pdsUrl,
              author: ownerProfile,
            });
          }
        }
      } catch (e) {
        console.error('Error fetching Bluesky posts:', e);
      }
    }
  } catch (e) {
    console.error('Error fetching articles from PDS:', e);
  }

  return articles.sort((a, b) => {
    const timeA = new Date(a.publishedAt).getTime() || 0;
    const timeB = new Date(b.publishedAt).getTime() || 0;
    return timeB - timeA;
  });
}

/** Reads cc.coffeencode.post.metadata/<rkey> from the same repository as the post document. */
export async function fetchPostMetadata(pdsUrl: string, repoDid: string, rkey: string): Promise<PostMetadata | undefined> {
  const record = await fetchRecord(pdsUrl, repoDid, 'cc.coffeencode.post.metadata', rkey);
  const value = record?.value;
  if (!isRecord(value) || value.$type !== 'cc.coffeencode.post.metadata') return undefined;

  return {
    uri: typeof record.uri === 'string' ? record.uri : `at://${repoDid}/cc.coffeencode.post.metadata/${rkey}`,
    cid: typeof record.cid === 'string' ? record.cid : '',
    sources: Array.isArray(value.sources)
      ? value.sources.filter((source): source is string => typeof source === 'string' && /^https?:\/\//.test(source))
      : [],
    backlink: typeof value.backlink === 'string' && /^(at:\/\/|https?:\/\/)/.test(value.backlink) ? value.backlink : undefined,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : undefined,
  };
}

export async function fetchArticleByUri(uri: string, fallbackPds: string, fallbackDid: string): Promise<StandardDocument | undefined> {
  return getEdgeCachedValue('article', `${fallbackPds}\n${fallbackDid}\n${uri}`, 300, () =>
    fetchArticleByUriUncached(uri, fallbackPds, fallbackDid));
}

export async function fetchArticleByPath(
  handle: string,
  rkey: string,
  fallbackPds: string,
  fallbackDid: string,
): Promise<StandardDocument | undefined> {
  const requestedPath = `/author/${encodeURIComponent(handle)}/${encodeURIComponent(rkey)}`;
  const configuredLists = await fetchConfiguredLists(fallbackPds, fallbackDid);
  const repositoryDids = new Set([fallbackDid]);
  configuredLists.publicationUris.forEach((uri) => {
    const match = uri.match(/^at:\/\/(did:[^/]+)\/site\.standard\.publication\/[^/]+$/);
    if (match) repositoryDids.add(match[1]);
  });

  const documents = await Promise.all([...repositoryDids].map((repoDid) =>
    fetchArticleByUri(`at://${repoDid}/site.standard.document/${rkey}`, fallbackPds, fallbackDid)));
  return documents.find((document) => document
    && (document.path === requestedPath || document.alternatePaths?.includes(requestedPath)));
}

async function fetchArticleByUriUncached(uri: string, fallbackPds: string, fallbackDid: string): Promise<StandardDocument | undefined> {
  const match = uri.match(/^at:\/\/(did:[a-z0-9]+:[a-zA-Z0-9._:%-]+)\/site\.standard\.document\/([a-zA-Z0-9._~:-]+)$/);
  if (!match) return undefined;
  const [, repoDid, rkey] = match;
  const pdsUrl = await getPdsEndpoint(repoDid, fallbackPds);
  const [record, configuredLists, configuredHandles] = await Promise.all([
    fetchRecord(pdsUrl, repoDid, 'site.standard.document', rkey),
    fetchConfiguredLists(fallbackPds, fallbackDid),
    fetchConfiguredHandles(fallbackPds, fallbackDid),
  ]);
  if (!record?.value || record.uri !== uri) return undefined;
  const publicationUri = typeof record.value.site === 'string' ? record.value.site : undefined;
  const allowed = configuredLists.publicationUris.length
    ? configuredLists.publicationUris.includes(publicationUri || '')
    : repoDid === fallbackDid;
  if (!allowed) return undefined;

  const { content, format, mimeType } = extractDocumentContent(record.value);
  const authorDid = typeof record.value.author === 'string'
    ? record.value.author
    : typeof record.value.author?.did === 'string'
      ? record.value.author.did
      : repoDid;
  const [author, metadata] = await Promise.all([
    fetchAuthorProfile(authorDid, fallbackPds),
    fetchPostMetadata(pdsUrl, repoDid, rkey),
  ]);
  const path = canonicalDocumentPath(authorDid, author?.handle, rkey, configuredHandles);
  const domainHandle = configuredHandles.get(authorDid.toLowerCase());
  const publishedAt = typeof record.value.publishedAt === 'string'
    ? record.value.publishedAt
    : typeof record.value.createdAt === 'string' ? record.value.createdAt : new Date().toISOString();
  return {
    uri,
    cid: typeof record.cid === 'string' ? record.cid : '',
    rkey,
    title: typeof record.value.title === 'string' && record.value.title ? record.value.title : 'Untitled Post',
    content,
    publishedAt,
    scheduled: isScheduledDocument(publishedAt),
    tags: documentTags(record.value.tags),
    pinnedOrder: configuredLists.pinnedUris.indexOf(uri) >= 0 ? configuredLists.pinnedUris.indexOf(uri) : undefined,
    path,
    alternatePaths: domainHandle && author?.handle && domainHandle !== author.handle
      ? [`/author/${encodeURIComponent(author.handle)}/${encodeURIComponent(rkey)}`]
      : undefined,
    description: typeof record.value.description === 'string'
      ? record.value.description
      : typeof record.value.summary === 'string' ? record.value.summary : '',
    cover: documentCoverUrl(record.value, content, repoDid, pdsUrl),
    format,
    mimeType,
    record: record.value,
    repoDid,
    pdsUrl,
    publicationUri,
    author,
    metadata,
    coAuthorDids: documentAuthorDids(record.value).filter((d) => d !== authorDid),
  };
}

async function edgeCacheRequest(namespace: string, key: string): Promise<Request | undefined> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    return new Request(`https://coffeencode.cc/__worker_cache/${namespace}/${hash}`);
  } catch (error) {
    console.error(`Could not create the ${namespace} edge cache key:`, error);
    return undefined;
  }
}

const edgeCacheInflight = new Map<string, Promise<unknown>>();
const edgeMemoryCache = new Map<string, { expires: number; value: unknown; chars: number }>();
const EDGE_MEMORY_CACHE_LIMIT = 100;
// Article lists embed full document bodies, so an unbounded count-only cache
// can grow a reused isolate far beyond the small values it is meant to hold.
// Track approximate serialized size as well as entry count.
const EDGE_MEMORY_CACHE_CHARS = 8_000_000;
const EDGE_MEMORY_ENTRY_CHARS = 1_000_000;
let edgeMemoryCacheChars = 0;

function removeEdgeMemoryCacheEntry(key: string) {
  const existing = edgeMemoryCache.get(key);
  if (!existing) return;
  edgeMemoryCacheChars -= existing.chars;
  edgeMemoryCache.delete(key);
}

function setEdgeMemoryCacheEntry(key: string, entry: { expires: number; value: unknown; chars: number }) {
  if (entry.chars > EDGE_MEMORY_ENTRY_CHARS) return;
  removeEdgeMemoryCacheEntry(key);
  const now = Date.now();
  for (const [cachedKey, cachedEntry] of edgeMemoryCache) {
    if (cachedEntry.expires <= now) removeEdgeMemoryCacheEntry(cachedKey);
  }
  while (edgeMemoryCache.size >= EDGE_MEMORY_CACHE_LIMIT
    || edgeMemoryCacheChars + entry.chars > EDGE_MEMORY_CACHE_CHARS) {
    const oldest = edgeMemoryCache.keys().next().value;
    if (!oldest) break;
    removeEdgeMemoryCacheEntry(oldest);
  }
  edgeMemoryCache.set(key, entry);
  edgeMemoryCacheChars += entry.chars;
}

// Shared cross-colo cache layered under the per-colo edge/memory caches: a
// cold colo reads one global KV value instead of every colo re-crawling
// Constellation or re-resolving the same PDS. The edge cache still serves hot
// hits for free; KV only pays on edge misses and backfills asynchronously.
// Empty results are the dangerous ones to cache long: a document with zero
// linking Bluesky posts today usually has one tomorrow, so a stale "none"
// answer hides real backlinks. Callers pass an options object to give
// empty-shaped results a much shorter TTL than hits.
type KvTtl<T> = number | { ttlSeconds: number; emptyTtlSeconds: number; isEmpty(value: T): boolean };

export async function getKvCachedValue<T>(
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void } | undefined,
  namespace: string,
  key: string,
  ttl: KvTtl<T>,
  load: () => Promise<T>,
): Promise<T> {
  const ttlFor = (value: T) => typeof ttl === 'object'
    ? (ttl.isEmpty(value) ? Math.min(ttl.ttlSeconds, ttl.emptyTtlSeconds) : ttl.ttlSeconds)
    : ttl;
  // When TTL varies by value, the per-colo layer keeps the short empty window
  // for every result; KV still carries the long TTL for hits.
  const edgeTtl = typeof ttl === 'object' ? Math.min(60, ttl.emptyTtlSeconds) : ttl;
  return getEdgeCachedValue(`kv:${namespace}`, key, edgeTtl, async () => {
    const kv = env.CC_CACHE;
    if (!kv) return load();
    const kvKey = await sharedKvKey(namespace, key);
    let stale: { value: T } | undefined;
    try {
      const hit = await kv.get(kvKey, 'json');
      const envelope = parseCacheEnvelope(hit);
      if (envelope) {
        if (envelope.fresh) return envelope.value as T;
        stale = { value: envelope.value as T };
      } else if (hit !== null) return hit as T; // Legacy bare value.
    } catch { /* KV trouble falls through to the upstream loader. */ }
    try {
      const value = await load();
      const write = kv.put(kvKey, JSON.stringify(cacheEnvelope(ttlFor(value), value)), {
        expirationTtl: Math.max(60, ttlFor(value) + STALE_RETENTION_SECONDS),
      }).catch(() => undefined);
      if (ctx) ctx.waitUntil(write); else await write;
      return value;
    } catch (error) {
      // A reload failure with a stale value still renders — the PDS may be
      // down briefly and the last lookup is better than nothing.
      if (stale) return stale.value;
      throw error;
    }
  });
}

// Bust one shared key out of every layer — used by the manual resync hooks.
export async function deleteKvCachedValue(env: Env, namespace: string, key: string): Promise<void> {
  await deleteEdgeCachedValue(`kv:${namespace}`, key);
  try {
    if (env.CC_CACHE) await env.CC_CACHE.delete(await sharedKvKey(namespace, key));
  } catch { /* A failed delete just means the value expires naturally. */ }
}

// Namespaces whose values are safe and worthwhile to share globally through
// the CC_CACHE KV namespace: stable identity/config lookups plus the document
// payloads that drive page renders — a cold colo then reads KV (~tens of ms)
// instead of re-running the PDS/Constellation fetch (~hundreds of ms). Churny
// per-second counts and forum views stay on the per-colo edge cache only.
const kvSharedNamespaces = new Set([
  'pds-endpoint',
  'author-profile',
  'configured-handles',
  'configured-lists',
  'publication',
  'pubdocs',
  'article',
  'articles',
  'articles-first-page',
  'most-read-week',
  'rendered-content-embeds',
  'verifications',
  'verified-did',
]);

// The binding is identical for every request in a deployment, so holding it
// in module state avoids threading env/ctx through sixty call sites.
let sharedKvCache: KVNamespace | undefined;
// PDS maintenance mode (env.PDS_MAINTENANCE): expired cache entries count as
// fresh for the duration of a planned PDS outage, so the site renders from
// cache instead of hammering a known-down upstream. A normal load failure
// always falls back to the stale value regardless of the flag.
let maintenanceMode = false;
export function configureSharedCache(env: Env): void {
  sharedKvCache = env.CC_CACHE;
  maintenanceMode = !!env.PDS_MAINTENANCE && env.PDS_MAINTENANCE !== '0' && env.PDS_MAINTENANCE !== 'false';
}

// Cached payloads carry their own expiry inside the body — the physical
// retention (Cache-Control max-age / KV expirationTtl) is far longer than the
// logical TTL so an expired entry stays reachable as a stale fallback.
const STALE_RETENTION_SECONDS = 24 * 3600;
type CacheEnvelope = { __ccEnvelope: 1; e: number; v: unknown };
function cacheEnvelope(ttlSeconds: number, value: unknown): CacheEnvelope {
  return { __ccEnvelope: 1, e: Date.now() + ttlSeconds * 1000, v: value };
}
function parseCacheEnvelope(hit: unknown): { value: unknown; fresh: boolean } | undefined {
  const env = hit as CacheEnvelope | undefined;
  if (env && env.__ccEnvelope === 1 && typeof env.e === 'number') {
    return { value: env.v, fresh: env.e > Date.now() || maintenanceMode };
  }
  return undefined;
}

async function sharedKvKey(namespace: string, key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${namespace}\n${key}`));
  return `cc:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export async function getEdgeCachedValue<T>(namespace: string, key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> {
  if (typeof caches === 'undefined') return load();

  const cacheKey = await edgeCacheRequest(namespace, key);
  if (!cacheKey) return load();

  // Workers isolates are commonly reused. Keep small serialized values in
  // memory too so a warm request does not pay a JSON parse for large article
  // lists before it can render. Entries use the same TTL as the edge cache.
  const memoryHit = edgeMemoryCache.get(cacheKey.url);
  if (memoryHit && (memoryHit.expires > Date.now() || maintenanceMode)) {
    // Refresh insertion order so a full cache evicts cold entries rather than
    // whichever hot publication/profile happened to be inserted first.
    edgeMemoryCache.delete(cacheKey.url);
    edgeMemoryCache.set(cacheKey.url, memoryHit);
    return memoryHit.value as T;
  }
  if (memoryHit) removeEdgeMemoryCacheEntry(cacheKey.url);

  // An expired edge entry stays reachable as a stale fallback: if the reload
  // fails (e.g. the PDS is down), the last good value still renders.
  let stale: { value: T } | undefined;
  try {
    const cached = await caches.default.match(cacheKey);
    if (cached) {
      const serialized = await cached.text();
      const parsed = JSON.parse(serialized);
      const envelope = parseCacheEnvelope(parsed);
      if (envelope) {
        if (envelope.fresh) {
          setEdgeMemoryCacheEntry(cacheKey.url, {
            expires: Date.now() + ttlSeconds * 1000,
            value: envelope.value,
            chars: serialized.length,
          });
          return envelope.value as T;
        }
        stale = { value: envelope.value as T };
      } else {
        // Legacy bare value — match() already honored its max-age.
        setEdgeMemoryCacheEntry(cacheKey.url, {
          expires: Date.now() + ttlSeconds * 1000,
          value: parsed,
          chars: serialized.length,
        });
        return parsed as T;
      }
    }
  } catch (error) {
    console.error(`Could not read the ${namespace} edge cache:`, error);
  }

  // A cache miss under traffic otherwise makes every concurrent request repeat
  // the same fan-out to PLC, PDS, and AppView services. Share one load per
  // isolate; the edge cache then shares the result across subsequent requests.
  const inflightKey = cacheKey.url;
  const existing = edgeCacheInflight.get(inflightKey);
  if (existing) return existing as Promise<T>;

  const pending = (async () => {
    // Stable shared lookups check Workers KV first: one global value serves
    // every colo, so Constellation/PLC/PDS see a single cold miss worldwide.
    let kvKey: string | undefined;
    let kvStale: { value: T } | undefined;
    let value: T | undefined;
    if (sharedKvCache && kvSharedNamespaces.has(namespace)) {
      try {
        kvKey = await sharedKvKey(namespace, key);
        const hit = await sharedKvCache.get(kvKey, 'json');
        const envelope = parseCacheEnvelope(hit);
        if (envelope) {
          if (envelope.fresh) value = envelope.value as T;
          else kvStale = { value: envelope.value as T };
        } else if (hit !== null) value = hit as T; // Legacy bare value.
      } catch { /* KV trouble falls through to the upstream loader. */ }
    }
    if (value === undefined) {
      try {
        value = await load();
      } catch (error) {
        const fallback = kvStale ?? stale;
        if (fallback) return fallback.value;
        throw error;
      }
    }
    if (value !== undefined) {
      try {
        const serialized = JSON.stringify(cacheEnvelope(ttlSeconds, value));
        setEdgeMemoryCacheEntry(cacheKey.url, {
          expires: Date.now() + ttlSeconds * 1000,
          value,
          chars: serialized.length,
        });
        await Promise.all([
          caches.default.put(cacheKey, new Response(serialized, {
            headers: {
              // Physical retention outlasts the logical TTL so expired entries
              // remain fetchable as stale fallbacks.
              'Cache-Control': `public, max-age=${Math.max(ttlSeconds, STALE_RETENTION_SECONDS)}`,
              'Content-Type': 'application/json; charset=utf-8',
            },
          })),
          kvKey && sharedKvCache
            ? sharedKvCache.put(kvKey, serialized, { expirationTtl: Math.max(60, ttlSeconds + STALE_RETENTION_SECONDS) }).catch(() => undefined)
            : Promise.resolve(),
        ]);
      } catch (error) {
        console.error(`Could not write the ${namespace} edge cache:`, error);
      }
    }
    return value;
  })().finally(() => {
    edgeCacheInflight.delete(inflightKey);
  });
  edgeCacheInflight.set(inflightKey, pending);
  return pending as Promise<T>;
}

export async function deleteEdgeCachedValue(namespace: string, key: string): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const cacheKey = await edgeCacheRequest(namespace, key);
    if (cacheKey) {
      removeEdgeMemoryCacheEntry(cacheKey.url);
      await caches.default.delete(cacheKey);
    }
  } catch (error) {
    console.error(`Could not delete the ${namespace} edge cache entry:`, error);
  }
  // Shared namespaces keep a global KV copy — purge paths (publish, cache
  // buttons) must drop it too, or the next read resurrects the stale value.
  if (sharedKvCache && kvSharedNamespaces.has(namespace)) {
    try {
      await sharedKvCache.delete(await sharedKvKey(namespace, key));
    } catch { /* A missed delete just expires naturally. */ }
  }
}

/**
 * Drops the edge-cached copies of a story and the publication's post list after
 * a publish/update, so the next read renders the latest record. `siteUri` is
 * the site.standard.publication the document belongs to — its document list is
 * cached separately under 'pubdocs'.
 */
export async function purgePublishedPostCache(
  pds: string,
  ownerDid: string,
  repoDid: string,
  rkey: string,
  siteUri?: string,
): Promise<void> {
  const uri = `at://${repoDid}/site.standard.document/${rkey}`;
  await Promise.all([
    deleteEdgeCachedValue('article', `${pds}\n${ownerDid}\n${uri}`),
    deleteEdgeCachedValue('articles', `${pds}\n${ownerDid}`),
    // First pages are cached by page size. Clear the sizes used by the public
    // archive/editor surfaces; less common API sizes still expire naturally
    // within the same two-minute TTL.
    deleteEdgeCachedValue('articles-first-page', `${pds}\n${ownerDid}\n20`),
    deleteEdgeCachedValue('articles-first-page', `${pds}\n${ownerDid}\n30`),
    deleteEdgeCachedValue('articles-first-page', `${pds}\n${ownerDid}\n100`),
    ...(siteUri ? [deleteEdgeCachedValue('pubdocs', siteUri)] : []),
  ]);
}

export function searchArticles(articles: StandardDocument[], query: string): StandardDocument[] {
  if (!query.trim()) return articles;

  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  return articles.filter((article) => {
    const searchable = [article.title, article.description, article.content, article.author?.handle, article.author?.displayName]
      .filter((value): value is string => typeof value === 'string')
      .join(' ')
      .toLocaleLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
}
