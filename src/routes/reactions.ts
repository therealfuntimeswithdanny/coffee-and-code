import { Hono } from 'hono';
import { Env } from '../types';
import { checkIpRateLimit, rateLimitResponse } from '../lib/rateLimit';
import { mapWithConcurrency } from '../lib/batch';
import { deleteKvCachedValue, fetchAuthorProfile, fetchConfiguredHandles, fetchConfiguredLists, getEdgeCachedValue, getKvCachedValue, getPdsEndpoint } from '../lib/atproto';

const reactions = new Hono<{ Bindings: Env }>();
const constellationEndpoint = 'https://constellation.microcosm.blue/xrpc/blue.microcosm.links.getBacklinksCount';
const constellationBacklinksEndpoint = 'https://constellation.microcosm.blue/xrpc/blue.microcosm.links.getBacklinks';
const LINK_COLLECTION = 'cc.coffeencode.link';
const LEGACY_POST_LIKE_COLLECTION = 'cc.coffeencode.interact.like';
const postLikeSources = [
  // Check the legacy collection first so a signed-in reader can remove an
  // unmigrated legacy like instead of layering a duplicate new link over it.
  { collection: LEGACY_POST_LIKE_COLLECTION, source: `${LEGACY_POST_LIKE_COLLECTION}:document` },
  { collection: LINK_COLLECTION, source: `${LINK_COLLECTION}:subject.uri` },
] as const;
const SAVE_COLLECTION = 'cc.coffeencode.save';
const LEGACY_SAVE_COLLECTION = 'cc.coffeencode.interact.save';
const saveSources = [
  { collection: LEGACY_SAVE_COLLECTION, source: `${LEGACY_SAVE_COLLECTION}:document` },
  { collection: SAVE_COLLECTION, source: `${SAVE_COLLECTION}:target.document` },
] as const;
// Bluesky likes are folded into the like total: posts that link a story pick
// up likes on Bluesky that never become cc.coffeencode.link records. The
// linking posts are found through Constellation backlinks on the story's
// public https URL (Bluesky embeds carry the URL, not the at:// URI), filtered
// to the DIDs that own this site's configured publications. Their like counts
// then come from either Constellation like backlinks or the Bluesky appview,
// selected by BSKY_LIKE_MODE ('backlinks' | 'appview' | 'off').
const BSKY_POST_LINK_SOURCE = 'app.bsky.feed.post:embed.external.uri';
// Posts can also link the document's at:// URI directly — record quote embeds
// and strong refs inside link cards (associatedRefs, which Constellation does
// not index yet, but the probe is cheap and starts working if it ever does).
const BSKY_POST_AT_SOURCES = [
  'app.bsky.feed.post:embed.record.uri',
  'app.bsky.feed.post:embed.external.associatedRefs.uri',
] as const;
export const BSKY_LIKE_SOURCE = 'app.bsky.feed.like:subject.uri';
const BSKY_REPOST_SOURCE = 'app.bsky.feed.repost:subject.uri';
// danielmorrisey.com — the publication account whose first linking post is
// the target readers reply to and repost.
export const BSKY_REPLY_TARGET_DID = 'did:plc:l37td5yhxl2irrzrgvei4qay';
const bskyAppviewPostsEndpoint = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts';

type Backlink = { did: string; collection: string; rkey: string };
type WaitUntil = { waitUntil(promise: Promise<unknown>): void };
export type BskyLikeMode = 'appview' | 'backlinks' | 'off';

export function bskyLikeMode(env: Env): BskyLikeMode {
  const mode = (env.BSKY_LIKE_MODE || 'appview').toLowerCase();
  return mode === 'backlinks' || mode === 'off' ? mode : 'appview';
}

const backlinkHeaders = {
  Accept: 'application/json',
  'User-Agent': 'CoffeeAndCode (coffeencode.cc; @coffeencode.bsky.social)',
};

export async function countSource(subject: string, source: string) {
  const url = new URL(constellationEndpoint);
  url.searchParams.set('subject', subject);
  url.searchParams.set('source', source);
  const response = await fetch(url, { headers: backlinkHeaders, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Constellation returned ${response.status}`);
  const result = await response.json() as { total?: unknown };
  const total = Number(result.total);
  return Number.isFinite(total) && total >= 0 ? total : 0;
}

export async function countBacklinks(subject: string, collection: 'like' | 'view' | 'recommend' | 'save' | 'subscription', env?: Env, ctx?: WaitUntil) {
  // Public totals change continually, but a ten-second edge cache collapses
  // the large fan-out caused by every card on a listing page asking for the
  // same few counts. With the KV binding configured the count is also shared
  // across colos, so Constellation sees one caller worldwide, not one per
  // colo. Post-write client refreshes keep polling beyond this window, so
  // interactions still converge on the fresh total.
  if (env) {
    return getKvCachedValue(env, ctx, 'backlink-count', `${subject}\n${collection}`, 60, () =>
      countBacklinksUncached(subject, collection));
  }
  return getEdgeCachedValue('backlink-count', `${subject}\n${collection}`, 10, () =>
    countBacklinksUncached(subject, collection));
}

async function countBacklinksUncached(subject: string, collection: 'like' | 'view' | 'recommend' | 'save' | 'subscription') {
  if (collection === 'like') {
    // New likes are cc.coffeencode.link records. Keep counting the legacy
    // interact.like records too so unmigrated accounts do not lose their
    // public backlink counts.
    const counts = await Promise.all(postLikeSources.map(({ source }) => countSource(subject, source).catch(() => 0)));
    return counts.reduce((total, count) => total + count, 0);
  }
  if (collection === 'save') {
    // Saves live in cc.coffeencode.save now. Keep counting legacy interact.save
    // records so unmigrated accounts do not lose their public backlink counts.
    const counts = await Promise.all(saveSources.map(({ source }) => countSource(subject, source).catch(() => 0)));
    return counts.reduce((total, count) => total + count, 0);
  }
  if (collection === 'view') {
    // Views live in cc.coffeencode.view now. Keep counting legacy interact.view
    // records so unmigrated accounts do not lose their public backlink counts.
    const counts = await Promise.all([
      countSource(subject, 'cc.coffeencode.interact.view:document').catch(() => 0),
      countSource(subject, 'cc.coffeencode.view:document').catch(() => 0),
    ]);
    return counts.reduce((total, count) => total + count, 0);
  }
  const source = collection === 'subscription'
    ? 'site.standard.graph.subscription'
    : 'site.standard.graph.recommend';
  return countSource(subject, `${source}:${collection === 'subscription' ? 'publication' : 'document'}`);
}

export async function countComments(subject: string, env?: Env, ctx?: WaitUntil) {
  const load = async () => countSource(subject, 'cc.coffeencode.comment:subject.uri');
  if (env) return getKvCachedValue(env, ctx, 'comment-count', subject, 60, load);
  return getEdgeCachedValue('comment-count', subject, 10, load);
}

// Rebuild the public story URL that Bluesky posts embed. Backlink lookups key
// on that https URL, so the document's at:// subject has to be resolved to the
// path this site actually serves it at — /author/<handle>/<rkey> — not the
// record's own path (a guest author's record path describes their publication,
// not ours). SITE_ORIGIN (when set) keeps dev and preview hosts resolving the
// canonical URLs that posts actually embedded; otherwise the request origin
// is used.
export function publicOrigin(requestOrigin: string, env: Env): string {
  const configured = (env.SITE_ORIGIN || '').trim().replace(/\/+$/, '');
  return /^https?:\/\/[^/]+$/.test(configured) ? configured : requestOrigin;
}

async function getServingPath(subject: string, env: Env, ctx?: WaitUntil): Promise<string | undefined> {
  const match = subject.match(/^at:\/\/(did:[a-z0-9]+:[a-zA-Z0-9._:%-]+)\/site\.standard\.document\/([a-zA-Z0-9._~:-]+)$/);
  if (!match) return undefined;
  const [, did, rkey] = match;
  // Serving paths are stable once published; an hour of shared caching is safe.
  return getKvCachedValue(env, ctx, 'serving-path', subject, 3600, async () => {
    const ownerPds = await getPdsEndpoint(env.OWNER_DID, env.OWNER_PDS);
    const [handles, author] = await Promise.all([
      fetchConfiguredHandles(ownerPds, env.OWNER_DID),
      fetchAuthorProfile(did, env.OWNER_PDS),
    ]);
    const handle = handles.get(did.toLowerCase()) || author?.handle || 'unknown';
    return `/author/${encodeURIComponent(handle)}/${encodeURIComponent(rkey)}`;
  });
}

async function getBskyLinkerUrisForSource(subject: string, source: string, allowedDids: Set<string>): Promise<string[]> {
  const uris: string[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  // Ten pages of 100 is far beyond any real story while still bounding the
  // fan-out on a heavily linked post.
  do {
    const url = new URL(constellationBacklinksEndpoint);
    url.searchParams.set('subject', subject);
    url.searchParams.set('source', source);
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetch(url, { headers: backlinkHeaders, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`Constellation returned ${response.status}`);
    const result = await response.json() as { records?: Backlink[]; cursor?: string | null };
    for (const record of result.records || []) {
      if (validBacklink(record, 'app.bsky.feed.post') && allowedDids.has(record.did)) {
        uris.push(`at://${record.did}/app.bsky.feed.post/${record.rkey}`);
      }
    }
    cursor = typeof result.cursor === 'string' && result.cursor && !seenCursors.has(result.cursor)
      ? result.cursor
      : undefined;
    if (cursor) seenCursors.add(cursor);
  } while (cursor && seenCursors.size < 10);
  return uris;
}

// DIDs whose Bluesky posts count as official story links: the site owner, the
// owners of every configured publication, and BSKY_LIKE_EXTRA_DIDS for
// cross-posting accounts that do not own a publication.
export async function getBskyAllowedDids(env: Env): Promise<Set<string>> {
  const ownerPds = await getPdsEndpoint(env.OWNER_DID, env.OWNER_PDS);
  const { publicationUris } = await fetchConfiguredLists(ownerPds, env.OWNER_DID);
  const allowedDids = new Set<string>([env.OWNER_DID]);
  for (const did of (env.BSKY_LIKE_EXTRA_DIDS || '').split(',')) {
    const trimmed = did.trim();
    if (/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(trimmed)) allowedDids.add(trimmed);
  }
  for (const uri of publicationUris) {
    const did = uri.match(/^at:\/\/(did:[a-z0-9]+:[a-zA-Z0-9._:%-]+)\//)?.[1];
    if (did) allowedDids.add(did);
  }
  return allowedDids;
}

// app.bsky.feed.post records that link the story, limited to the DIDs that
// own this site's publications so drive-by quote links do not count. The
// public https URL probe is the one that works today (link cards embed the
// URL); the at:// probes cover posts that reference the record itself.
export async function getBskyLinkerUris(canonicalUrl: string, subject: string, allowedDids: Set<string>): Promise<string[]> {
  const perSource = await Promise.all([
    getBskyLinkerUrisForSource(canonicalUrl, BSKY_POST_LINK_SOURCE, allowedDids).catch(() => [] as string[]),
    ...BSKY_POST_AT_SOURCES.map((source) =>
      getBskyLinkerUrisForSource(subject, source, allowedDids).catch(() => [] as string[])),
  ]);
  const uris = [...new Set(perSource.flat())];
  if (uris.length) return uris;
  // Constellation can lag a fresh Bluesky post by several minutes; the appview
  // search index sees link cards within seconds, so a linker the index has not
  // caught up with still shows here. Authors are filtered the same way.
  try {
    const url = new URL('https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts');
    url.searchParams.set('url', canonicalUrl);
    url.searchParams.set('limit', '25');
    const response = await fetch(url, { headers: backlinkHeaders, signal: AbortSignal.timeout(5000) });
    if (!response.ok) return [];
    const { posts } = await response.json() as { posts?: Array<{ uri?: string; author?: { did?: string } }> };
    return (posts || [])
      .filter((post) => typeof post.uri === 'string' && typeof post.author?.did === 'string' && allowedDids.has(post.author.did))
      .map((post) => post.uri as string);
  } catch {
    return [];
  }
}

async function sumBskyPostCountsAppview(postUris: string[], field: 'likeCount' | 'bookmarkCount' | 'repostCount'): Promise<number> {
  let total = 0;
  // app.bsky.feed.getPosts accepts at most 25 URIs per call.
  for (let offset = 0; offset < postUris.length; offset += 25) {
    const url = new URL(bskyAppviewPostsEndpoint);
    for (const uri of postUris.slice(offset, offset + 25)) url.searchParams.append('uris', uri);
    const response = await fetch(url, { headers: backlinkHeaders, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`Appview returned ${response.status}`);
    const result = await response.json() as { posts?: Array<Record<string, unknown>> };
    for (const post of result.posts || []) {
      const count = Number(post[field]);
      if (Number.isFinite(count) && count > 0) total += count;
    }
  }
  return total;
}

async function countBskyLikesAppview(postUris: string[]): Promise<number> {
  return sumBskyPostCountsAppview(postUris, 'likeCount');
}

async function countBskyLikesBacklinks(postUris: string[]): Promise<number> {
  // Post URIs come from an externally sized linker set; bound the fan-out so a
  // single request cannot burst hundreds of upstream lookups at once.
  const counts = await mapWithConcurrency(postUris, 8, (uri) => countSource(uri, BSKY_LIKE_SOURCE).catch(() => 0));
  return counts.reduce((total, count) => total + count, 0);
}

// at:// URIs of Bluesky posts that link this document, from the DIDs allowed
// to speak for the site (publication owners plus BSKY_LIKE_EXTRA_DIDS).
export async function getBskyLinkerUrisForDoc(subject: string, requestOrigin: string, env: Env, ctx?: WaitUntil): Promise<string[]> {
  // The multi-page Constellation crawl is the single most expensive upstream
  // call per document — share its result across colos for five minutes. An
  // empty result means the linker may simply not be indexed yet, so it gets a
  // one-minute TTL instead of hiding a fresh Bluesky post for five.
  return getKvCachedValue(env, ctx, 'bsky-linkers', `${subject}\n${publicOrigin(requestOrigin, env)}`, { ttlSeconds: 300, emptyTtlSeconds: 60, isEmpty: (value: string[]) => value.length === 0 }, async () => {
    const [path, allowedDids] = await Promise.all([
      getServingPath(subject, env, ctx),
      getBskyAllowedDids(env),
    ]);
    if (!path) return [];
    return getBskyLinkerUris(`${publicOrigin(requestOrigin, env)}${path}`, subject, allowedDids);
  });
}

// The post readers reply to and repost: the earliest linker post by the
// publication account (smallest rkey — TIDs sort chronologically). Hydrated
// once to return a strong ref so reply/repost records validate.
export async function getBskyReplyTarget(subject: string, requestOrigin: string, env: Env, ctx?: WaitUntil): Promise<{ uri: string; cid?: string } | null> {
  // The earliest linker post changes rarely, so a half-hour shared TTL is fine
  // — worst case a reader replies to the second-earliest post briefly.
  return getKvCachedValue(env, ctx, 'bsky-reply-target', `${subject}\n${requestOrigin}`, { ttlSeconds: 1800, emptyTtlSeconds: 120, isEmpty: (value) => !value }, async () => {
    const linkers = await getBskyLinkerUrisForDoc(subject, requestOrigin, env, ctx);
    const own = linkers.filter((uri) => uri.startsWith(`at://${BSKY_REPLY_TARGET_DID}/`));
    if (!own.length) return null;
    const uri = own.sort((a, b) => a.split('/').pop()!.localeCompare(b.split('/').pop()!))[0];
    try {
      const url = new URL(bskyAppviewPostsEndpoint);
      url.searchParams.set('uris', uri);
      const response = await fetch(url, { headers: backlinkHeaders, signal: AbortSignal.timeout(5000) });
      if (!response.ok) return { uri };
      const { posts } = await response.json() as { posts?: Array<{ uri?: string; cid?: string }> };
      const post = posts?.find((item) => item.uri === uri);
      return { uri, cid: typeof post?.cid === 'string' ? post.cid : undefined };
    } catch {
      return { uri };
    }
  });
}

// Reposts of the publication's linking post, counted the same way Bluesky
// likes are: appview repostCount or Constellation repost backlinks, per
// BSKY_LIKE_MODE.
async function countBskyReposts(target: { uri: string } | null, env: Env, ctx?: WaitUntil): Promise<number> {
  const mode = bskyLikeMode(env);
  if (!target || mode === 'off') return 0;
  return getKvCachedValue(env, ctx, 'bsky-repost-count', `${target.uri}\n${mode}`, 60, async () => {
    if (mode === 'backlinks') return countSource(target.uri, BSKY_REPOST_SOURCE).catch(() => 0);
    const url = new URL(bskyAppviewPostsEndpoint);
    url.searchParams.set('uris', target.uri);
    const response = await fetch(url, { headers: backlinkHeaders, signal: AbortSignal.timeout(5000) });
    if (!response.ok) return 0;
    const { posts } = await response.json() as { posts?: Array<{ repostCount?: unknown }> };
    const count = Number(posts?.[0]?.repostCount);
    return Number.isFinite(count) && count >= 0 ? count : 0;
  });
}

// Bluesky bookmarks are private — there is no public backlink index for them —
// so the appview's bookmarkCount is the only source. The merge still honors
// BSKY_LIKE_MODE 'off'; 'backlinks' mode has no bookmark equivalent and reads
// the appview too.
async function countBskyPostBookmarks(subject: string, requestOrigin: string, env: Env, ctx?: WaitUntil): Promise<number> {
  if (bskyLikeMode(env) === 'off') return 0;
  return getKvCachedValue(env, ctx, 'bsky-bookmark-count', `${subject}\n${requestOrigin}`, 60, async () => {
    const postUris = await getBskyLinkerUrisForDoc(subject, requestOrigin, env, ctx);
    if (!postUris.length) return 0;
    return sumBskyPostCountsAppview(postUris, 'bookmarkCount');
  });
}

// Likes that linking Bluesky posts received, merged into the site like total.
async function countBskyPostLikes(subject: string, requestOrigin: string, env: Env, ctx?: WaitUntil): Promise<number> {
  const mode = bskyLikeMode(env);
  if (mode === 'off') return 0;
  return getKvCachedValue(env, ctx, 'bsky-like-count', `${subject}\n${requestOrigin}\n${mode}`, 60, async () => {
    const postUris = await getBskyLinkerUrisForDoc(subject, requestOrigin, env, ctx);
    if (!postUris.length) return 0;
    return mode === 'backlinks' ? countBskyLikesBacklinks(postUris) : countBskyLikesAppview(postUris);
  });
}

function validBacklink(record: Backlink | undefined, collection: string): record is Backlink {
  return Boolean(record && record.collection === collection
    && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(record.did)
    && /^[a-zA-Z0-9._~:-]+$/.test(record.rkey));
}

async function getBacklink(subject: string, source: string, collection: string, did: string): Promise<Backlink | undefined> {
  const url = new URL(constellationBacklinksEndpoint);
  url.searchParams.set('subject', subject);
  url.searchParams.set('source', source);
  url.searchParams.set('did', did);
  url.searchParams.set('limit', '1');
  const response = await fetch(url, { headers: backlinkHeaders, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Constellation returned ${response.status}`);
  const result = await response.json() as { records?: Backlink[] };
  return (result.records || []).find((record) => validBacklink(record, collection));
}

async function getPostLikeBacklink(subject: string, did: string) {
  const matches = await Promise.all(postLikeSources.map(({ source, collection }) =>
    getBacklink(subject, source, collection, did).catch(() => undefined)));
  return matches.find(Boolean);
}

// Likes on the linking Bluesky posts count toward the total, so a reader who
// liked one of them on Bluesky should see the heart lit here too.
async function getBskyViewerLike(subject: string, requestOrigin: string, env: Env, did: string): Promise<Backlink | undefined> {
  const linkers = await getBskyLinkerUrisForDoc(subject, requestOrigin, env);
  const matches = await mapWithConcurrency(linkers, 8, (postUri) =>
    getBacklink(postUri, BSKY_LIKE_SOURCE, 'app.bsky.feed.like', did).catch(() => undefined));
  return matches.find(Boolean);
}

async function getSaveBacklink(subject: string, did: string) {
  // Legacy first: when an unmigrated save is present, returning that record
  // lets the reader remove it rather than stacking a duplicate new save on top.
  const matches = await Promise.all(saveSources.map(({ source, collection }) =>
    getBacklink(subject, source, collection, did).catch(() => undefined)));
  return matches.find(Boolean);
}

async function hasRecommendation(subject: string, did: string) {
  return Boolean(await getBacklink(subject, 'site.standard.graph.recommend:document', 'site.standard.graph.recommend', did));
}

async function loadPublicReactionCounts(subject: string, requestOrigin: string, env: Env, ctx?: WaitUntil) {
  let partial = false;
  const safe = async <T,>(label: string, request: Promise<T>, fallback: T): Promise<T> => {
    try { return await request; }
    catch (error) {
      partial = true;
      console.error(`Failed to load ${label}:`, error);
      return fallback;
    }
  };
  const [siteLikes, bskyLikes, views, comments, siteSaves, bskyBookmarks, repostTarget] = await Promise.all([
    safe('like count', countBacklinks(subject, 'like', env, ctx), 0),
    safe('bluesky like count', countBskyPostLikes(subject, requestOrigin, env, ctx), 0),
    safe('view count', countBacklinks(subject, 'view', env, ctx), 0),
    safe('comment count', countComments(subject, env, ctx), 0),
    safe('save count', countBacklinks(subject, 'save', env, ctx), 0),
    safe('bluesky bookmark count', countBskyPostBookmarks(subject, requestOrigin, env, ctx), 0),
    safe('repost target', getBskyReplyTarget(subject, requestOrigin, env, ctx), null),
  ]);
  const reposts = await safe('repost count', countBskyReposts(repostTarget, env, ctx), 0);
  return { likes: siteLikes + bskyLikes, views, comments, saves: siteSaves + bskyBookmarks, reposts, repostTarget, partial };
}

const validDocumentSubject = (subject: string) => subject.startsWith('at://')
  && subject.includes('/site.standard.document/')
  && subject.length <= 2048;

// `refresh=1` on the read endpoints drops every shared key derived from the
// document, so a just-posted Bluesky link is re-detected immediately instead
// of waiting out a cached empty result. Keyed off the same subjects as the
// loaders — each still uses its normal path afterward.
export async function bustDocumentCaches(subject: string, requestOrigin: string, env: Env): Promise<void> {
  const mode = bskyLikeMode(env);
  await Promise.all([
    deleteKvCachedValue(env, 'bsky-linkers', `${subject}\n${publicOrigin(requestOrigin, env)}`),
    deleteKvCachedValue(env, 'bsky-reply-target', `${subject}\n${requestOrigin}`),
    deleteKvCachedValue(env, 'bsky-reply-uris', `${subject}\n${requestOrigin}`),
    deleteKvCachedValue(env, 'bsky-like-count', `${subject}\n${requestOrigin}\n${mode}`),
    deleteKvCachedValue(env, 'comment-count', subject),
    ...(['like', 'view', 'save'] as const).map((collection) =>
      deleteKvCachedValue(env, 'backlink-count', `${subject}\n${collection}`)),
  ]);
}

reactions.post('/batch', async (c) => {
  const rate = await checkIpRateLimit(c, { name: 'reactions-batch-read', limit: 30 });
  if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSeconds);
  const body = await c.req.json().catch(() => undefined) as { subjects?: unknown } | undefined;
  const subjects = [...new Set((Array.isArray(body?.subjects) ? body.subjects : [])
    .filter((subject): subject is string => typeof subject === 'string' && validDocumentSubject(subject)))]
    .slice(0, 50);
  if (!subjects.length) return c.json({ error: 'At least one valid site.standard.document AT URI is required.' }, 400);
  // Keep the client batch to one round trip without letting a maximum-size
  // request fan out into hundreds of simultaneous Constellation calls.
  const requestOrigin = new URL(c.req.url).origin;
  const entries: Array<readonly [string, Awaited<ReturnType<typeof loadPublicReactionCounts>>]> = [];
  for (let offset = 0; offset < subjects.length; offset += 10) {
    entries.push(...await Promise.all(subjects.slice(offset, offset + 10).map(async (subject) =>
      [subject, await loadPublicReactionCounts(subject, requestOrigin, c.env, c.executionCtx)] as const)));
  }
  return c.json({ results: Object.fromEntries(entries) }, 200, { 'Cache-Control': 'no-store' });
});

reactions.get('/', async (c) => {
  const rate = await checkIpRateLimit(c, { name: 'reactions-read', limit: 60 });
  if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSeconds);
  const subject = c.req.query('subject') || '';
  const did = c.req.query('did');
  if (!validDocumentSubject(subject)) {
    return c.json({ error: 'A site.standard.document AT URI is required.' }, 400);
  }
  if (did && !/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(did)) {
    return c.json({ error: 'A valid DID is required.' }, 400);
  }
  // Per-user reaction state is derived from public repository backlinks, so it
  // does not need a private capability proof. Treating it as private makes
  // signed-in readers fail a verification write before they can even see or
  // change the public interaction state.
  let partial = false;
  const safe = async <T,>(label: string, request: Promise<T>, fallback: T): Promise<T> => {
    try { return await request; }
    catch (error) {
      partial = true;
      console.error(`Failed to load ${label}:`, error);
      return fallback;
    }
  };
  try {
    const requestOrigin = new URL(c.req.url).origin;
    if (c.req.query('refresh') === '1') await bustDocumentCaches(subject, requestOrigin, c.env);
    const [publicCounts, like, bskyLike, recommended, save] = await Promise.all([
      loadPublicReactionCounts(subject, requestOrigin, c.env, c.executionCtx),
      did ? safe<Backlink | undefined>('your like state', getPostLikeBacklink(subject, did), undefined) : Promise.resolve(undefined),
      did ? safe<Backlink | undefined>('your bluesky like state', getBskyViewerLike(subject, requestOrigin, c.env, did), undefined) : Promise.resolve(undefined),
      did ? safe('your recommendation state', hasRecommendation(subject, did), false) : Promise.resolve(false),
      did ? safe<Backlink | undefined>('your saved state', getSaveBacklink(subject, did), undefined) : Promise.resolve(undefined),
    ]);
    partial = partial || publicCounts.partial;
    const { likes, views, comments, saves: savedCount, reposts, repostTarget } = publicCounts;
    const repost = did && repostTarget
      ? await safe<Backlink | undefined>('your repost state',
        getBacklink(repostTarget.uri, BSKY_REPOST_SOURCE, 'app.bsky.feed.repost', did), undefined)
      : undefined;
    return c.json({
      likes,
      views,
      comments,
      saves: savedCount,
      reposts,
      repostTarget,
      reposted: Boolean(repost),
      repostRkey: repost?.rkey,
      liked: Boolean(like || bskyLike),
      bskyLiked: Boolean(bskyLike),
      recommended,
      saved: Boolean(save),
      likeCollection: like?.collection,
      likeRkey: like?.rkey,
      saveCollection: save?.collection,
      saveRkey: save?.rkey,
      partial,
    }, 200, { 'Cache-Control': 'no-store' });
  } catch (error) {
    console.error('Failed to load reaction counts:', error);
    return c.json({ error: 'Reaction counts are temporarily unavailable.' }, 502);
  }
});

export default reactions;
