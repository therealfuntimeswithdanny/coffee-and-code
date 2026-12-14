import { Hono } from 'hono';
import { Env } from '../types';
import { fetchAuthorProfile, getEdgeCachedValue, getKvCachedValue, getPdsEndpoint, proxyAvatarUrl, proxyImageUrl } from '../lib/atproto';
import { checkIpRateLimit, rateLimitResponse } from '../lib/rateLimit';
import { mapWithConcurrency } from '../lib/batch';
import { bskyLikeMode, bustDocumentCaches, countSource, getBskyLinkerUrisForDoc, getBskyReplyTarget, BSKY_LIKE_SOURCE } from './reactions';

const comments = new Hono<{ Bindings: Env }>();
const constellationUrl = 'https://constellation.microcosm.blue/xrpc/blue.microcosm.links.getBacklinks';
const constellationCountUrl = 'https://constellation.microcosm.blue/xrpc/blue.microcosm.links.getBacklinksCount';
const commentCollection = 'cc.coffeencode.comment';
const linkCollection = 'cc.coffeencode.link';
const legacyCommentLikeCollection = 'cc.coffeencode.comment.like';
const likeSources = [
  // Legacy first: when an unmigrated like is present, returning that record
  // lets the reader remove it rather than stacking a duplicate new link on top.
  { collection: legacyCommentLikeCollection, source: `${legacyCommentLikeCollection}:subject.uri` },
  { collection: linkCollection, source: `${linkCollection}:subject.uri` },
] as const;
const pageSizeDefault = 40;
const maxPageSize = 100;
const maxTextLength = 3000;
// Replies to Bluesky posts that link a story fold into the comment section.
// A reply record's root is always the linking post, so one backlink index on
// app.bsky.feed.post:reply.root.uri covers every nested descendant.
const BSKY_REPLY_SOURCE = 'app.bsky.feed.post:reply.root.uri';
const bskyAppviewPostsUrl = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts';
const bskyPageSize = 20;

type Backlink = { did: string; collection: string; rkey: string };
type CommentRecord = {
  uri: string;
  cid?: string;
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  text: string;
  facets?: MentionFacet[];
  createdAt: string;
  parentUri?: string;
  likeCount: number;
  liked: boolean;
  likeRkey?: string;
  likeCollection?: string;
  bsky?: boolean;
  externalUrl?: string;
  root?: { uri: string; cid?: string };
  media?: {
    images?: Array<{ src: string; fullsize: string; alt: string }>;
    video?: { thumbnail?: string; alt?: string };
    external?: { uri: string; title?: string; description?: string; thumb?: string };
  };
};
type Profile = { handle?: string; displayName?: string; avatar?: string };

// Mentions ride along as app.bsky.richtext.facet#mention facets on the comment
// record. Only that feature type is forwarded — other facet features are
// dropped rather than trusted.
type MentionFacet = { index: { byteStart: number; byteEnd: number }; features: Array<{ $type: string; did: string }> };
function sanitizeFacets(value: unknown): MentionFacet[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const facets = value.flatMap((facet) => {
    const index = (facet as { index?: { byteStart?: unknown; byteEnd?: unknown } })?.index;
    const byteStart = index?.byteStart;
    const byteEnd = index?.byteEnd;
    if (!Number.isInteger(byteStart) || !Number.isInteger(byteEnd) || (byteStart as number) < 0 || (byteEnd as number) <= (byteStart as number) || (byteEnd as number) > 100000) return [];
    const features = (Array.isArray((facet as { features?: unknown })?.features) ? (facet as { features: unknown[] }).features : [])
      .filter((f): f is { $type: string; did: string } => {
        const feature = f as { $type?: unknown; did?: unknown };
        return feature?.$type === 'app.bsky.richtext.facet#mention'
          && typeof feature.did === 'string' && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(feature.did);
      })
      .map((f) => ({ $type: 'app.bsky.richtext.facet#mention', did: f.did }));
    return features.length ? [{ index: { byteStart: byteStart as number, byteEnd: byteEnd as number }, features }] : [];
  }).slice(0, 50);
  return facets.length ? facets : undefined;
}
type IndexPage = { records?: Backlink[]; total?: number; cursor?: string };

const headers = {
  Accept: 'application/json',
  'User-Agent': 'CoffeeAndCode (coffeencode.cc; @coffeencode.bsky.social)',
};

function validAtUri(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= 2048
    && /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9._:-]+\/[a-zA-Z0-9._~:-]+$/.test(value);
}

async function getBacklinks(url: URL) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Constellation returned ${response.status}`);
  return await response.json() as IndexPage;
}

async function countCommentLikes(uri: string): Promise<number> {
  // Busy threads otherwise multiply one page render into two Constellation
  // count requests per visible comment. Ten seconds is short enough for like
  // feedback while collapsing simultaneous readers.
  return getEdgeCachedValue('comment-like-count', uri, 10, () => countCommentLikesUncached(uri));
}

async function countCommentLikesUncached(uri: string): Promise<number> {
  const counts = await Promise.all(likeSources.map(async ({ source }) => {
    try {
      const url = new URL(constellationCountUrl);
      url.searchParams.set('subject', uri);
      url.searchParams.set('source', source);
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`Constellation returned ${response.status}`);
      const result = await response.json() as IndexPage;
      const count = Number(result.total);
      return Number.isFinite(count) && count >= 0 ? count : 0;
    } catch {
      return 0;
    }
  }));
  return counts.reduce((total, count) => total + count, 0);
}

async function getCommentLike(uri: string, did: string): Promise<Backlink | undefined> {
  const matches = await Promise.all(likeSources.map(async ({ collection, source }) => {
    try {
      const url = new URL(constellationUrl);
      url.searchParams.set('subject', uri);
      url.searchParams.set('source', source);
      url.searchParams.set('did', did);
      url.searchParams.set('limit', '1');
      const result = await getBacklinks(url);
      return result.records?.find((record) => record.collection === collection
        && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(record.did)
        && typeof record.rkey === 'string'
        && /^[a-zA-Z0-9._~:-]+$/.test(record.rkey));
    } catch {
      return undefined;
    }
  }));
  return matches.find(Boolean);
}

comments.get('/', async (c) => {
  const rate = await checkIpRateLimit(c, { name: 'comments-read', limit: 40 });
  if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSeconds);
  const subject = c.req.query('subject') || '';
  const did = c.req.query('did');
  const rawLimit = c.req.query('limit');
  const limit = rawLimit === undefined ? pageSizeDefault : Number(rawLimit);
  const cursor = c.req.query('cursor');
  if (!validAtUri(subject) || !subject.includes('/site.standard.document/')) {
    return c.json({ error: 'A site.standard.document AT URI is required.' }, 400);
  }
  if (did && !/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(did)) {
    return c.json({ error: 'A valid DID is required.' }, 400);
  }
  // A comment-like lookup is public AT Protocol data indexed by Constellation;
  // requiring a private proof here makes comments vanish for signed-in readers
  // without protecting anything private.
  if (!Number.isInteger(limit) || limit < 1 || limit > maxPageSize) {
    return c.json({ error: `limit must be between 1 and ${maxPageSize}.` }, 400);
  }
  if (cursor && (cursor.length > 2048 || /[\r\n]/.test(cursor))) {
    return c.json({ error: 'Invalid pagination cursor.' }, 400);
  }

  try {
    const url = new URL(constellationUrl);
    url.searchParams.set('subject', subject);
    url.searchParams.set('source', `${commentCollection}:subject.uri`);
    url.searchParams.set('limit', String(limit));
    if (cursor) url.searchParams.set('cursor', cursor);
    const index = await getBacklinks(url);
    const backlinks = (index.records || []).filter((item) => item.collection === commentCollection
      && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(item.did)
      && /^[a-zA-Z0-9._~:-]+$/.test(item.rkey));

    // Resolve each author's PDS once. A single unavailable DID should not make
    // every other comment disappear from the page.
    const pdsEntries = await Promise.all([...new Set(backlinks.map((item) => item.did))].map(async (authorDid) => {
      try { return [authorDid, await getPdsEndpoint(authorDid, c.env.OWNER_PDS)] as const; }
      catch { return [authorDid, undefined] as const; }
    }));
    const pdsByDid = new Map(pdsEntries);

    // Bound concurrent PDS reads so a busy thread cannot fan out hundreds of
    // simultaneous requests to remote repositories.
    const fetched: Array<CommentRecord | undefined> = [];
    for (let offset = 0; offset < backlinks.length; offset += 8) {
      const batch = backlinks.slice(offset, offset + 8);
      fetched.push(...await Promise.all(batch.map(async (item): Promise<CommentRecord | undefined> => {
        try {
          const pds = pdsByDid.get(item.did);
          if (!pds) return undefined;
          const recordUrl = new URL(`${pds}/xrpc/com.atproto.repo.getRecord`);
          recordUrl.searchParams.set('repo', item.did);
          recordUrl.searchParams.set('collection', item.collection);
          recordUrl.searchParams.set('rkey', item.rkey);
          const response = await fetch(recordUrl, { redirect: 'manual', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
          if (!response.ok) return undefined;
          const data = await response.json() as { uri?: string; value?: { subject?: { uri?: string }; text?: string; createdAt?: string; reply?: { parent?: { uri?: string } }; facets?: unknown } };
          const value = data.value;
          const text = typeof value?.text === 'string' ? value.text.trim() : '';
          const createdAt = value?.createdAt || '';
          const parentUri = value?.reply?.parent?.uri;
          const facets = sanitizeFacets(value?.facets);
          if (value?.subject?.uri !== subject || !text || text.length > maxTextLength
            || !Number.isFinite(Date.parse(createdAt))
            || (parentUri !== undefined && (!validAtUri(parentUri) || parentUri === data.uri))) return undefined;
          return {
            uri: validAtUri(data.uri) ? data.uri : `at://${item.did}/${item.collection}/${item.rkey}`,
            did: item.did,
            handle: item.did,
            text,
            createdAt,
            parentUri,
            facets,
            likeCount: 0,
            liked: false,
          };
        } catch { return undefined; }
      })));
    }

    const records = fetched.filter((item): item is CommentRecord => !!item)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.uri.localeCompare(b.uri));

    // Counts are useful but auxiliary. If Constellation has a temporary error,
    // keep the comments readable and render a zero/unknown-safe count. Start
    // profile enrichment first so it overlaps the per-comment count lookups.
    const profilesPromise = Promise.all([...new Set(records.map((item) => item.did))].map(async (authorDid): Promise<[string, Profile]> => {
      const profile = await fetchAuthorProfile(authorDid, c.env.OWNER_PDS).catch(() => undefined);
      return [authorDid, profile || {}];
    }));
    const commentsWithLikes: CommentRecord[] = [];
    for (let offset = 0; offset < records.length; offset += 8) {
      const batch = records.slice(offset, offset + 8);
      commentsWithLikes.push(...await Promise.all(batch.map(async (record) => {
        const [likeCount, like] = await Promise.all([
          countCommentLikes(record.uri).catch(() => 0),
          did ? getCommentLike(record.uri, did).catch(() => undefined) : Promise.resolve(undefined),
        ]);
        return { ...record, likeCount, liked: Boolean(like), likeRkey: like?.rkey, likeCollection: like?.collection };
      })));
    }

    const profiles = await profilesPromise;
    const profileByDid = new Map(profiles);
    commentsWithLikes.forEach((record) => {
      const profile = profileByDid.get(record.did);
      record.handle = profile?.handle || record.did;
      record.displayName = profile?.displayName;
      record.avatar = profile?.avatar ? proxyAvatarUrl(profile.avatar) : undefined;
    });

    return c.json({
      records: commentsWithLikes,
      total: Number.isFinite(Number(index.total)) ? Number(index.total) : commentsWithLikes.length,
      cursor: typeof index.cursor === 'string' ? index.cursor : null,
      hasMore: typeof index.cursor === 'string' && Boolean(index.cursor),
    }, 200, { 'Cache-Control': 'no-store' });
  } catch (error) {
    console.error('Failed to load comments:', error);
    return c.json({ error: 'Comments are temporarily unavailable.' }, 502, { 'Cache-Control': 'no-store' });
  }
});

// Reply URIs under every linking Bluesky post, newest first. Post rkeys are
// TIDs, so a descending lexicographic sort approximates chronological order
// without hydrating records. The full URI list is cached briefly and pages
// are sliced off it, so "load more" is a stable offset cursor.
async function getBskyReplyUris(subject: string, requestOrigin: string, env: Env, ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<string[]> {
  // The full reply URI set behind "load more" comes from up to ten backlink
  // pages per linker — share it across colos for a couple of minutes.
  return getKvCachedValue(env, ctx, 'bsky-reply-uris', `${subject}\n${requestOrigin}`, { ttlSeconds: 120, emptyTtlSeconds: 60, isEmpty: (value: string[]) => value.length === 0 }, async () => {
    const linkers = await getBskyLinkerUrisForDoc(subject, requestOrigin, env, ctx);
    const uris = new Set<string>();
    // The linker set is externally sized; a bounded worker pool keeps one
    // request from bursting hundreds of simultaneous upstream lookups.
    await mapWithConcurrency(linkers, 8, async (postUri) => {
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      do {
        const url = new URL(constellationUrl);
        url.searchParams.set('subject', postUri);
        url.searchParams.set('source', BSKY_REPLY_SOURCE);
        url.searchParams.set('limit', '100');
        if (cursor) url.searchParams.set('cursor', cursor);
        const index = await getBacklinks(url);
        for (const record of index.records || []) {
          if (record.collection === 'app.bsky.feed.post'
            && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(record.did)
            && /^[a-zA-Z0-9._~:-]+$/.test(record.rkey)) {
            uris.add(`at://${record.did}/app.bsky.feed.post/${record.rkey}`);
          }
        }
        cursor = typeof index.cursor === 'string' && index.cursor && !seenCursors.has(index.cursor)
          ? index.cursor
          : undefined;
        if (cursor) seenCursors.add(cursor);
        // Ten pages of 100 per linker bounds the fan-out on giant threads.
      } while (cursor && seenCursors.size < 10);
    });
    return [...uris].sort((a, b) => b.split('/').pop()!.localeCompare(a.split('/').pop()!));
  });
}

// The post readers reply to when they comment via Bluesky is resolved in
// reactions.ts (getBskyReplyTarget) and shared with the repost button.

type BskyPostView = {
  uri: string;
  cid?: string;
  likeCount?: unknown;
  author?: { did?: string; handle?: string; displayName?: string; avatar?: string };
  record?: { text?: string; createdAt?: string; reply?: { parent?: { uri?: string }; root?: { uri?: string; cid?: string } } };
  embed?: {
    $type?: string;
    media?: BskyPostView['embed'];
    images?: Array<{ thumb?: string; fullsize?: string; alt?: string }>;
    thumbnail?: string;
    alt?: string;
    external?: { uri?: string; title?: string; description?: string; thumb?: string };
  };
};

// Bluesky reply media is rewritten onto cdn.coffeencode.cc (same image CDN the
// rest of the site uses) so readers never fetch third-party hosts. Videos only
// contribute a thumbnail — the HLS playlist does not ride the image CDN, so
// watching opens the post on Bluesky.
function extractBskyMedia(embed: BskyPostView['embed']): CommentRecord['media'] | undefined {
  if (!embed || typeof embed !== 'object') return undefined;
  // recordWithMedia wraps the media block one level down.
  const media = embed.$type === 'app.bsky.embed.recordWithMedia#view' && embed.media ? embed.media : embed;
  const out: NonNullable<CommentRecord['media']> = {};
  if (Array.isArray(media.images)) {
    const images = media.images
      .map((image) => ({
        src: typeof image.thumb === 'string' ? proxyImageUrl(image.thumb) : '',
        fullsize: typeof image.fullsize === 'string' ? proxyImageUrl(image.fullsize, undefined, 'feed_large') : '',
        alt: typeof image.alt === 'string' ? image.alt : '',
      }))
      .filter((image) => image.src);
    if (images.length) out.images = images;
  }
  if (media.$type === 'app.bsky.embed.video#view' && typeof media.thumbnail === 'string' && media.thumbnail) {
    out.video = { thumbnail: proxyImageUrl(media.thumbnail), alt: typeof media.alt === 'string' ? media.alt : undefined };
  }
  if (media.external && typeof media.external.uri === 'string' && media.external.uri) {
    out.external = {
      uri: media.external.uri,
      title: typeof media.external.title === 'string' ? media.external.title : undefined,
      description: typeof media.external.description === 'string' ? media.external.description : undefined,
      thumb: typeof media.external.thumb === 'string' && media.external.thumb ? proxyImageUrl(media.external.thumb, undefined, 'feed_medium') : undefined,
    };
  }
  return Object.keys(out).length ? out : undefined;
}

// Whether a signed-in reader already liked a Bluesky reply — the same
// did-filtered backlink probe site likes use, aimed at app.bsky.feed.like.
async function getBskyPostLike(uri: string, did: string): Promise<Backlink | undefined> {
  try {
    const url = new URL(constellationUrl);
    url.searchParams.set('subject', uri);
    url.searchParams.set('source', 'app.bsky.feed.like:subject.uri');
    url.searchParams.set('did', did);
    url.searchParams.set('limit', '1');
    const result = await getBacklinks(url);
    return result.records?.find((record) => record.collection === 'app.bsky.feed.like'
      && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(record.did)
      && /^[a-zA-Z0-9._~:-]+$/.test(record.rkey));
  } catch {
    return undefined;
  }
}

comments.get('/bsky', async (c) => {
  const rate = await checkIpRateLimit(c, { name: 'comments-bsky-read', limit: 40 });
  if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSeconds);
  const subject = c.req.query('subject') || '';
  const did = c.req.query('did');
  const cursorRaw = c.req.query('cursor') || '0';
  const offset = /^\d{1,7}$/.test(cursorRaw) ? Number(cursorRaw) : -1;
  if (!validAtUri(subject) || !subject.includes('/site.standard.document/')) {
    return c.json({ error: 'A site.standard.document AT URI is required.' }, 400);
  }
  if (did && !/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(did)) {
    return c.json({ error: 'A valid DID is required.' }, 400);
  }
  if (offset < 0) return c.json({ error: 'Invalid pagination cursor.' }, 400);

  try {
    const requestOrigin = new URL(c.req.url).origin;
    if (c.req.query('refresh') === '1') await bustDocumentCaches(subject, requestOrigin, c.env);
    const replyUris = await getBskyReplyUris(subject, requestOrigin, c.env, c.executionCtx);
    const pageUris = replyUris.slice(offset, offset + bskyPageSize);
    if (!pageUris.length) {
      return c.json({ records: [], total: replyUris.length, cursor: null }, 200, { 'Cache-Control': 'no-store' });
    }

    const postsUrl = new URL(bskyAppviewPostsUrl);
    for (const uri of pageUris) postsUrl.searchParams.append('uris', uri);
    const postsResponse = await fetch(postsUrl, { headers, signal: AbortSignal.timeout(8000) });
    if (!postsResponse.ok) throw new Error(`Appview returned ${postsResponse.status}`);
    const { posts } = await postsResponse.json() as { posts?: BskyPostView[] };

    // Per-reply like counts honor the same switch as post likes: appview
    // counts ride along for free; backlink mode counts like records.
    const mode = bskyLikeMode(c.env);
    const backlinkLikes = mode === 'backlinks'
      ? new Map(await Promise.all(pageUris.map(async (uri) =>
        [uri, await countSource(uri, BSKY_LIKE_SOURCE).catch(() => 0)] as const)))
      : undefined;

    // Signed-in readers get their like record back per reply so the client can
    // render the filled state and delete the record on unlike.
    const viewerLikes = did
      ? new Map(await Promise.all(pageUris.map(async (uri) =>
        [uri, await getBskyPostLike(uri, did).catch(() => undefined)] as const)))
      : undefined;

    const records: CommentRecord[] = (posts || []).map((post) => {
      const author = post.author || {};
      const authorDid = typeof author.did === 'string' ? author.did : '';
      const handle = typeof author.handle === 'string' ? author.handle : authorDid;
      const rkey = post.uri.split('/').pop() || '';
      const text = typeof post.record?.text === 'string' ? post.record.text.trim() : '';
      const createdAt = post.record?.createdAt || '';
      const parentUri = validAtUri(post.record?.reply?.parent?.uri) ? post.record!.reply!.parent!.uri : undefined;
      const rootUri = validAtUri(post.record?.reply?.root?.uri) ? post.record!.reply!.root!.uri : undefined;
      const rootCid = typeof post.record?.reply?.root?.cid === 'string' ? post.record.reply.root.cid : undefined;
      const likeCount = backlinkLikes?.get(post.uri)
        ?? (Number.isFinite(Number(post.likeCount)) && Number(post.likeCount) >= 0 ? Number(post.likeCount) : 0);
      const like = viewerLikes?.get(post.uri);
      return {
        uri: post.uri,
        cid: typeof post.cid === 'string' ? post.cid : undefined,
        did: authorDid,
        handle,
        displayName: typeof author.displayName === 'string' && author.displayName.trim() ? author.displayName : undefined,
        avatar: typeof author.avatar === 'string' ? proxyAvatarUrl(author.avatar) : undefined,
        text: text.slice(0, maxTextLength),
        facets: sanitizeFacets((post.record as { facets?: unknown } | undefined)?.facets),
        createdAt: Number.isFinite(Date.parse(createdAt)) ? createdAt : '',
        parentUri,
        likeCount,
        liked: Boolean(like),
        likeRkey: like?.rkey,
        likeCollection: like?.collection,
        bsky: true,
        media: extractBskyMedia(post.embed),
        root: rootUri ? { uri: rootUri, cid: rootCid } : undefined,
        externalUrl: `https://bsky.app/profile/${encodeURIComponent(handle || authorDid)}/post/${encodeURIComponent(rkey)}`,
      };
    }).filter((record) => record.did && record.createdAt && (record.text || record.media));

    const nextOffset = offset + bskyPageSize;
    // The composer needs the publication's earliest linking post once — only
    // the first page carries it; later pages omit it to stay cheap.
    const replyTarget = offset === 0
      ? await getBskyReplyTarget(subject, requestOrigin, c.env, c.executionCtx).catch(() => null)
      : undefined;
    return c.json({
      records,
      total: replyUris.length,
      cursor: nextOffset < replyUris.length ? String(nextOffset) : null,
      ...(replyTarget !== undefined ? { replyTarget } : {}),
    }, 200, { 'Cache-Control': 'no-store' });
  } catch (error) {
    console.error('Failed to load Bluesky comments:', error);
    return c.json({ error: 'Bluesky comments are temporarily unavailable.' }, 502, { 'Cache-Control': 'no-store' });
  }
});

export default comments;
