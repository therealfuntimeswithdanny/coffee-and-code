import { Hono, type Context } from 'hono';
import { Env, StandardDocument } from '../types';
import { deleteEdgeCachedValue, fetchArticles, fetchArticleByUri, fetchConfiguredLists, fetchPostMetadata, fetchRecord, getPdsEndpoint, isPdsAvailable, proxyAvatarUrl, proxyImageUrl, purgePublishedPostCache } from '../lib/atproto';
import { toPlainText } from '../lib/contentRenderer';
import { loadNotificationsForUser } from '../lib/notifications';
import legal from '../legal.json';
import { getSiteCapabilityDid } from '../lib/siteAuth';
import { isPrivateIpLiteral, resolvesToPrivateIp } from '../lib/endpointSafety';
import { countBacklinks, countComments } from './reactions';
import { AwsClient } from 'aws4fetch';

const api = new Hono<{ Bindings: Env }>();

async function documentMetadata(document: StandardDocument, pds: string) {
  const metadata = document.metadata
    || await fetchPostMetadata(document.pdsUrl || pds, document.repoDid || '', document.rkey);
  if (!metadata) return undefined;
  return {
    uri: metadata.uri,
    cid: metadata.cid,
    sources: metadata.sources,
    backlink: metadata.backlink,
    createdAt: metadata.createdAt,
  };
}

function documentSnippet(post: StandardDocument, length = 240) {
  const text = toPlainText(post.content || '', post.mimeType);
  return text.length > length ? `${text.substring(0, length).trimEnd()}…` : text;
}

function documentSummary(post: StandardDocument, pds: string) {
  return {
    uri: post.uri,
    title: post.title,
    description: post.description || '',
    snippet: documentSnippet(post),
    publishedAt: post.publishedAt,
    path: post.path,
    cover: post.cover ? proxyImageUrl(post.cover, pds, 'feed_medium') : undefined,
    tags: post.tags || [],
    author: post.author
      ? {
          did: post.author.did,
          handle: post.author.handle,
          displayName: post.author.displayName || post.author.handle,
          avatar: post.author.avatar ? proxyAvatarUrl(post.author.avatar) : undefined,
        }
      : undefined,
  };
}

async function loadDocuments(c: Context<{ Bindings: Env }>) {
  const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
  const documents = await fetchArticles(pds, c.env.OWNER_DID);
  return { pds, documents };
}

function encodeDocumentCursor(cursors: Record<string, string | null>) {
  const bytes = new TextEncoder().encode(JSON.stringify(cursors));
  let binary = '';
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeDocumentCursor(value: string): Record<string, string | null> | null {
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
    const decoded = JSON.parse(new TextDecoder().decode(bytes));
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    return Object.fromEntries(Object.entries(decoded).filter(([key, cursor]) =>
      typeof key === 'string' && (cursor === null || typeof cursor === 'string'))
    ) as Record<string, string | null>;
  } catch {
    return null;
  }
}

async function loadDocumentsSafely(c: Context<{ Bindings: Env }>) {
  try {
    return await loadDocuments(c);
  } catch (error) {
    console.error('Could not load Coffee & Code posts:', error);
    return null;
  }
}

function findDocument(documents: StandardDocument[], rkey: string | undefined, uri: string | undefined) {
  const recordMatches = documents.filter((document) => document.rkey === rkey);
  const matches = uri ? recordMatches.filter((document) => document.uri === uri) : recordMatches;
  return {
    document: matches.length === 1 ? matches[0] : undefined,
    ambiguous: !uri && matches.length > 1,
  };
}

async function findDocumentForRequest(documents: StandardDocument[], rkey: string | undefined, uri: string | undefined, pds: string, ownerDid: string) {
  const result = findDocument(documents, rkey, uri);
  if (result.document || result.ambiguous || !uri || !rkey) return result;
  try {
    const exact = await fetchArticleByUri(uri, pds, ownerDid);
    return exact?.rkey === rkey ? { document: exact, ambiguous: false } : result;
  } catch (error) {
    console.error('Could not load the requested Coffee & Code post directly:', error);
    return result;
  }
}

// Single source of truth for the privacy policy and terms of service,
// shared by the /privacy and /terms pages and the mobile app.
api.get('/legal', (c) => c.json(legal, 200, { 'Cache-Control': 'public, max-age=300' }));

// The Worker version currently serving requests, from the CF_VERSION_METADATA
// binding. The footer polls this once a minute to flag stale pages after a
// deploy; it must never be cached or the check is meaningless.
api.get('/version', (c) => {
  const meta = c.env.CF_VERSION_METADATA;
  if (!meta) return c.json({ error: 'Version metadata unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  return c.json({ id: meta.id, tag: meta.tag, timestamp: meta.timestamp }, 200, { 'Cache-Control': 'no-store' });
});

api.get('/home', async (c) => {
  const loaded = await loadDocumentsSafely(c);
  if (!loaded) return c.json({ error: 'The publication is temporarily unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  const { pds, documents } = loaded;
  if (!documents.length && !await isPdsAvailable(pds)) {
    return c.json({ error: 'The publication is temporarily unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  }

  const pinned = documents
    .filter((document) => document.pinnedOrder !== undefined)
    .sort((a, b) => a.pinnedOrder! - b.pinnedOrder!);
  const hero = documents[0];
  const pinnedStories = pinned.filter((document) => document.uri !== hero?.uri).slice(0, 3);
  const excludedUris = new Set([hero?.uri, ...pinnedStories.map((document) => document.uri)]);
  const latest = documents.filter((document) => !excludedUris.has(document.uri)).slice(0, 4);
  latest.forEach((document) => excludedUris.add(document.uri));
  const more = documents.filter((document) => !excludedUris.has(document.uri)).slice(0, 9);
  const displayed = [hero, ...latest, ...pinnedStories, ...more]
    .filter((document): document is StandardDocument => Boolean(document));
  const authors = new Map<string, { did: string; handle: string; displayName: string; avatar?: string; storyCount: number }>();
  displayed.forEach((document) => {
    const author = document.author;
    if (!author) return;
    const existing = authors.get(author.did);
    authors.set(author.did, {
      did: author.did,
      handle: author.handle,
      displayName: author.displayName || author.handle,
      avatar: author.avatar ? proxyAvatarUrl(author.avatar) : undefined,
      storyCount: (existing?.storyCount || 0) + 1,
    });
  });
  const origin = new URL(c.req.url).origin;
  const summary = (document: StandardDocument | undefined) =>
    document ? documentSummary(document, pds) : null;

  return c.json({
    publication: {
      name: c.env.PUB_NAME,
      description: c.env.PUB_DESCRIPTION,
    },
    promotion: {
      title: "We're looking for writers",
      description: 'Coffee & Code is made possible thanks to you! One way you can contribute is to write for us!',
      action: 'Write for us',
      url: `${origin}/become-an-author`,
    },
    totalAvailable: documents.length,
    hero: summary(hero),
    latest: latest.map((document) => documentSummary(document, pds)),
    pinned: pinnedStories.map((document) => documentSummary(document, pds)),
    more: more.map((document) => documentSummary(document, pds)),
    authors: [...authors.values()],
  }, 200, { 'Cache-Control': 'public, max-age=60' });
});

api.get('/documents', async (c) => {
  const uri = c.req.query('uri');
  if (uri) {
    if (uri.length > 2048 || !/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/site\.standard\.document\/[a-zA-Z0-9._~:-]+$/.test(uri)) {
      return c.json({ error: 'A valid site.standard.document AT URI is required.' }, 400, { 'Cache-Control': 'no-store' });
    }
    try {
      const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
      const document = await fetchArticleByUri(uri, pds, c.env.OWNER_DID);
      if (!document) return c.json({ error: 'Document not found.' }, 404, { 'Cache-Control': 'no-store' });
      return c.json({
        ...documentSummary(document, pds),
        metadata: await documentMetadata(document, pds),
        record: { uri: document.uri, cid: document.cid, value: document.record },
      }, 200, { 'Cache-Control': 'no-store' });
    } catch (error) {
      console.error('Could not load the requested Coffee & Code post:', error);
      return c.json({ error: 'The post is temporarily unavailable.' }, 502, { 'Cache-Control': 'no-store' });
    }
  }

  const rawLimit = c.req.query('limit');
  const limit = rawLimit === undefined ? 20 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return c.json({ error: 'limit must be an integer between 1 and 100.' }, 400);
  }

  const rawCursor = c.req.query('cursor');
  const cursors = rawCursor ? decodeDocumentCursor(rawCursor) : {};
  if (rawCursor && !cursors) {
    return c.json({ error: 'cursor must be a valid pagination cursor.' }, 400);
  }

  // The cursor contains one ATProto listRecords cursor per configured
  // publication. fetchArticles merges those pages and reports their next
  // cursors, so the public cursor remains opaque to clients.
  const nextCursors: Record<string, string | null> = {};
  let loaded: Awaited<ReturnType<typeof loadDocumentsSafely>>;
  try {
    const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
    const documents = await fetchArticles(pds, c.env.OWNER_DID, {
      pageSize: limit,
      cursors: rawCursor ? cursors || {} : undefined,
      nextCursors,
    });
    loaded = { pds, documents };
  } catch (error) {
    console.error('Could not load paginated Coffee & Code posts:', error);
    loaded = null;
  }
  if (!loaded) return c.json({ error: 'The publication is temporarily unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  const { pds, documents } = loaded;
  if (!documents.length && !await isPdsAvailable(pds)) {
    return c.json({ error: 'The publication is temporarily unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  }
  const hasMore = Object.values(nextCursors).some((cursor) => typeof cursor === 'string' && cursor.length > 0);
  const nextCursor = hasMore ? encodeDocumentCursor(nextCursors) : null;
  return c.json({
    documents: documents.slice(0, limit).map((document) => documentSummary(document, pds)),
    totalAvailable: documents.length,
    limit,
    cursor: nextCursor,
    nextCursor,
    hasMore,
  }, 200, { 'Cache-Control': 'public, max-age=60' });
});

// AT Protocol records are public and immutable in normal use. Constellation
// indexes backlinks across repositories, so this endpoint can produce a
// current activity feed without maintaining a separate copy of the firehose.
api.get('/notifications', async (c) => {
  const rawLimit = c.req.query('limit');
  const limit = rawLimit === undefined ? 40 : Number(rawLimit);
  const did = c.req.query('did') || '';
  const countOnly = c.req.query('count') === '1';
  const rawLastRead = c.req.query('lastRead');
  const lastRead = rawLastRead && Number.isFinite(Date.parse(rawLastRead)) ? rawLastRead : undefined;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return c.json({ error: 'limit must be an integer between 1 and 100.' }, 400);
  }
  if (!/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(did)) {
    return c.json({ error: 'A valid account DID is required.' }, 400);
  }
  if (await getSiteCapabilityDid(c) !== did) {
    return c.json({ error: 'Sign in to view this account’s notifications.' }, 401, { 'Cache-Control': 'no-store' });
  }
  if (countOnly && rawLastRead && !lastRead) {
    return c.json({ error: 'lastRead must be a valid timestamp.' }, 400);
  }

  try {
    const notifications = await loadNotificationsForUser(c.env, did);
    if (countOnly) {
      const cutoff = lastRead ? Date.parse(lastRead) : Number.NEGATIVE_INFINITY;
      const unreadCount = notifications.filter((notification) => {
        const timestamp = notification.createdAt ? Date.parse(notification.createdAt) : Number.NaN;
        return !Number.isFinite(timestamp) || timestamp > cutoff;
      }).length;
      return c.json({ unreadCount }, 200, { 'Cache-Control': 'no-store' });
    }
    let offset = 0;
    const rawCursor = c.req.query('cursor');
    if (rawCursor) {
      try {
        const padded = rawCursor.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - rawCursor.length % 4) % 4);
        const decoded = JSON.parse(atob(padded));
        if (!Number.isSafeInteger(decoded?.offset) || decoded.offset < 0) throw new Error('invalid offset');
        offset = decoded.offset;
      } catch {
        return c.json({ error: 'cursor must be a valid pagination cursor.' }, 400);
      }
    }
    // Notifications are served from the per-user KV snapshot. The snapshot is
    // intentionally capped upstream (50 documents and 50 comments), so this
    // cursor pages through that loaded window only; it does not imply that
    // older activity exists beyond the cache cap.
    const page = notifications.slice(offset, offset + limit);
    const nextOffset = offset + page.length;
    const hasMore = nextOffset < notifications.length;
    const nextCursor = hasMore
      ? btoa(JSON.stringify({ offset: nextOffset })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
      : null;
    return c.json({ notifications: page, limit, cursor: nextCursor, nextCursor, hasMore }, 200, {
      'Cache-Control': 'no-store',
    });
  } catch (error) {
    console.error('Failed to load notifications:', error);
    return c.json({ error: 'Notifications are temporarily unavailable.' }, 502);
  }
});

const VIDEO_MIME_EXT: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-m4v': '.m4v',
  'video/ogg': '.ogv',
  'video/mpeg': '.mpg',
  'video/3gpp': '.3gp',
  'video/3gpp2': '.3g2',
};
// Direct R2 PUTs bypass the Worker request-body limit. The application allows
// videos up to 1 GB, with 3 GB of total stored video per account.
const VIDEO_MAX_BYTES = 1 * 1024 * 1024 * 1024;
const VIDEO_DAILY_UPLOAD_LIMIT = 20;
const VIDEO_ACCOUNT_BYTES_LIMIT = 3 * 1024 * 1024 * 1024;
const VIDEO_PRESIGN_TTL_SECONDS = 15 * 60;
const DID_PATTERN = /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/;

// Video usage is measured from the R2 bucket itself, not from upload-time KV
// counters. The counters raced (concurrent completes could both pass) and the
// byte total never decreased on delete, so quota inflated permanently. The
// bucket listing is strongly consistent and self-healing: deleting a video
// restores its bytes automatically.
async function measureVideoStorage(storage: R2Bucket, did: string) {
  let usedBytes = 0;
  let uploadedToday = 0;
  const videos: { key: string; size: number; uploadedAt: string }[] = [];
  const dayStart = new Date();
  dayStart.setUTCHours(0, 0, 0, 0);
  const startOfDay = dayStart.getTime();
  let cursor: string | undefined;
  // One page is 1000 objects; a handful of pages covers any realistic author
  // library without risking a runaway loop.
  for (let page = 0; page < 10; page++) {
    const listing = await storage.list({ prefix: `video/${did}/`, cursor });
    for (const object of listing.objects) {
      usedBytes += object.size;
      // Timeline-preview sprites are derived artifacts, not uploads — they
      // count toward stored bytes but not toward the daily upload count or
      // the per-video breakdown.
      if (object.key.endsWith('.sprite.jpg')) continue;
      videos.push({ key: object.key, size: object.size, uploadedAt: object.uploaded.toISOString() });
      if (object.uploaded.getTime() >= startOfDay) {
        uploadedToday += 1;
      }
    }
    if (!listing.truncated) break;
    cursor = listing.cursor;
  }
  return { usedBytes, uploadedToday, videos };
}

// Monotonic per-day upload counter in KV. It complements the inventory count:
// unlike the listing it still records uploads whose objects were later deleted
// (including rejected ones), so delete-and-reupload cannot reset the daily
// limit. Best-effort — a lost increment only slightly relaxes the daily cap,
// while the byte cap stays exact because it comes from the inventory.
async function incrementDailyVideoCount(env: Env, did: string) {
  const day = new Date().toISOString().slice(0, 10);
  const countKey = `video:quota:count:${did}:${day}`;
  const record = await env.PUSH_TOKENS.get<{ count?: number }>(countKey, 'json').catch(() => null);
  const count = (record?.count || 0) + 1;
  await env.PUSH_TOKENS.put(countKey, JSON.stringify({ count }), { expirationTtl: 2 * 24 * 60 * 60 });
  return count;
}

async function readDailyVideoCount(env: Env, did: string) {
  const day = new Date().toISOString().slice(0, 10);
  const record = await env.PUSH_TOKENS.get<{ count?: number }>(`video:quota:count:${did}:${day}`, 'json').catch(() => null);
  return record?.count || 0;
}

function videoUrl(env: Env, key: string) {
  return `${(env.STORAGE_PUBLIC_URL || 'https://storage.coffeencode.cc').replace(/\/+$/, '')}/${key}`;
}

function r2ObjectUrl(env: Env, key: string) {
  if (!env.R2_ACCOUNT_ID || !env.R2_BUCKET_NAME) return undefined;
  const encodedKey = key.split('/').map(encodeURIComponent).join('/');
  return `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${encodeURIComponent(env.R2_BUCKET_NAME)}/${encodedKey}`;
}

// Prepare a direct browser-to-R2 upload. The Worker authenticates the author
// and signs the URL, but never receives the video bytes itself.
api.post('/video/upload-url', async (c) => {
  const body = await c.req.json().catch(() => null) as { did?: unknown; mimeType?: unknown; size?: unknown } | null;
  const did = typeof body?.did === 'string' ? body.did : '';
  const mimeType = typeof body?.mimeType === 'string' ? body.mimeType.split(';')[0].trim().toLowerCase() : '';
  const size = typeof body?.size === 'number' ? body.size : Number(body?.size);
  const ext = VIDEO_MIME_EXT[mimeType];
  if (!DID_PATTERN.test(did) || !ext || !Number.isSafeInteger(size) || size <= 0 || size > VIDEO_MAX_BYTES) {
    return c.json({ error: 'A valid video type and size up to 1 GB are required.' }, 400, { 'Cache-Control': 'no-store' });
  }
  if (await getSiteCapabilityDid(c) !== did) {
    return c.json({ error: 'Sign in to manage this account.' }, 401, { 'Cache-Control': 'no-store' });
  }
  if (!c.env.STORAGE || !c.env.R2_ACCOUNT_ID || !c.env.R2_BUCKET_NAME || !c.env.R2_ACCESS_KEY_ID || !c.env.R2_SECRET_ACCESS_KEY) {
    return c.json({ error: 'Direct video uploads are not configured.' }, 503, { 'Cache-Control': 'no-store' });
  }
  const key = `video/${did}/${crypto.randomUUID()}${ext}`;
  const objectUrl = r2ObjectUrl(c.env, key);
  if (!objectUrl) return c.json({ error: 'Video storage is not configured.' }, 503, { 'Cache-Control': 'no-store' });
  const presignedUrl = new URL(objectUrl);
  presignedUrl.searchParams.set('X-Amz-Expires', String(VIDEO_PRESIGN_TTL_SECONDS));
  const signer = new AwsClient({
    accessKeyId: c.env.R2_ACCESS_KEY_ID,
    secretAccessKey: c.env.R2_SECRET_ACCESS_KEY,
    service: 's3',
    region: 'auto',
  });
  const signed = await signer.sign(new Request(presignedUrl, {
    method: 'PUT',
    headers: { 'Content-Type': mimeType },
  }), { aws: { signQuery: true } });
  return c.json({ uploadUrl: signed.url.toString(), key, mimeType, size }, 200, { 'Cache-Control': 'no-store' });
});

// Finalize a direct upload after the browser has PUT the object to R2.
api.post('/video/complete', async (c) => {
  const body = await c.req.json().catch(() => null) as { did?: unknown; key?: unknown } | null;
  const did = typeof body?.did === 'string' ? body.did : '';
  const key = typeof body?.key === 'string' ? body.key : '';
  const prefix = `video/${did}/`;
  if (!DID_PATTERN.test(did) || !key.startsWith(prefix) || key.length > 300 || /[^A-Za-z0-9/_.:%-]/.test(key)) {
    return c.json({ error: 'A valid video upload key is required.' }, 400, { 'Cache-Control': 'no-store' });
  }
  if (await getSiteCapabilityDid(c) !== did) {
    return c.json({ error: 'Sign in to manage this account.' }, 401, { 'Cache-Control': 'no-store' });
  }
  if (!c.env.STORAGE) return c.json({ error: 'Video storage is not configured.' }, 503, { 'Cache-Control': 'no-store' });
  const object = await c.env.STORAGE.head(key);
  if (!object || object.size <= 0 || object.size > VIDEO_MAX_BYTES) {
    if (object) await c.env.STORAGE.delete(key);
    return c.json({ error: 'The uploaded video could not be verified.' }, 422, { 'Cache-Control': 'no-store' });
  }
  // Enforce quota only after R2 confirms the object exists — measuring during
  // upload-url preparation would charge abandoned/failed uploads. Because the
  // object is already stored, the strongly consistent bucket listing includes
  // it, so the byte cap is exact no matter how many completions race; the loser
  // of an over-limit race is deleted below rather than silently kept.
  let usage: { usedBytes: number; uploadedToday: number };
  try {
    usage = await measureVideoStorage(c.env.STORAGE, did);
  } catch (error) {
    console.error('Could not measure video storage during upload completion:', error);
    await c.env.STORAGE.delete(key);
    return c.json({ error: 'Video storage usage is temporarily unavailable. Please try again.' }, 502, { 'Cache-Control': 'no-store' });
  }
  // Count this completion attempt even if it is rejected, so deleting the
  // object afterwards cannot reset the daily upload limit.
  const dailyAttempts = await incrementDailyVideoCount(c.env, did).catch(() => 0);
  const overBytes = usage.usedBytes > VIDEO_ACCOUNT_BYTES_LIMIT;
  const overDaily = Math.max(dailyAttempts, usage.uploadedToday) > VIDEO_DAILY_UPLOAD_LIMIT;
  if (overBytes || overDaily) {
    await c.env.STORAGE.delete(key);
    return c.json({ error: 'This account has reached its video upload quota.' }, 429, { 'Cache-Control': 'no-store' });
  }
  return c.json({ url: videoUrl(c.env, key), mimeType: object.httpMetadata?.contentType || 'video/mp4', size: object.size }, 200, { 'Cache-Control': 'no-store' });
});

// Delete a video and its timeline-preview sprite once the editor determines
// the object is no longer referenced by the draft or published story. Keys are
// confined to the signing author's own prefix.
api.post('/video/delete', async (c) => {
  const body = await c.req.json().catch(() => null) as { did?: unknown; key?: unknown } | null;
  const did = typeof body?.did === 'string' ? body.did : '';
  const key = typeof body?.key === 'string' ? body.key : '';
  const prefix = `video/${did}/`;
  if (!DID_PATTERN.test(did) || !key.startsWith(prefix) || key.length > 300 || /[^A-Za-z0-9/_.:%-]/.test(key)) {
    return c.json({ error: 'A valid video upload key is required.' }, 400, { 'Cache-Control': 'no-store' });
  }
  if (await getSiteCapabilityDid(c) !== did) {
    return c.json({ error: 'Sign in to manage this account.' }, 401, { 'Cache-Control': 'no-store' });
  }
  if (!c.env.STORAGE) return c.json({ error: 'Video storage is not configured.' }, 503, { 'Cache-Control': 'no-store' });
  const spriteKey = key.replace(/\.[a-z0-9]+$/i, '') + '.sprite.jpg';
  await Promise.all([
    c.env.STORAGE.delete(key),
    c.env.STORAGE.delete(spriteKey),
  ]);
  return c.json({ ok: true }, 200, { 'Cache-Control': 'no-store' });
});

// Author video storage usage, measured from the bucket itself rather than the
// upload-time counter — the counter never decreases, the listing is the truth.
api.get('/video/quota', async (c) => {
  const did = await getSiteCapabilityDid(c);
  if (!did) {
    return c.json({ error: 'Sign in to view video storage.' }, 401, { 'Cache-Control': 'no-store' });
  }
  let usedBytes = 0;
  let uploadedToday = 0;
  let inventory: { key: string; size: number; uploadedAt: string }[] = [];
  if (c.env.STORAGE) {
    try {
      const usage = await measureVideoStorage(c.env.STORAGE, did);
      usedBytes = usage.usedBytes;
      uploadedToday = usage.uploadedToday;
      inventory = usage.videos;
    } catch (error) {
      console.error('Could not measure video storage usage:', error);
      return c.json({ error: 'Video storage usage is temporarily unavailable.' }, 502, { 'Cache-Control': 'no-store' });
    }
  }
  // Report the higher of the two counters, matching what /video/complete
  // enforces: the inventory count of today's uploads or the monotonic counter
  // that also remembers deleted/rejected attempts.
  const dailyAttempts = await readDailyVideoCount(c.env, did);
  // Newest first, capped — the breakdown is a stats display, not a backup
  // manifest, and a hundred rows covers any realistic author library.
  const videos = inventory
    .sort((a, b) => Date.parse(b.uploadedAt) - Date.parse(a.uploadedAt))
    .slice(0, 100)
    .map((video) => ({
      key: video.key,
      size: video.size,
      uploadedAt: video.uploadedAt,
      url: videoUrl(c.env, video.key),
    }));
  return c.json({
    usedBytes,
    maxBytes: VIDEO_ACCOUNT_BYTES_LIMIT,
    maxVideoBytes: VIDEO_MAX_BYTES,
    dailyUploads: Math.max(dailyAttempts, uploadedToday),
    dailyUploadLimit: VIDEO_DAILY_UPLOAD_LIMIT,
    videoCount: inventory.length,
    videos,
  }, 200, { 'Cache-Control': 'no-store' });
});

// Maps each of the author's videos to the published stories that embed it.
// Usage is a substring scan of serialized document content for the object
// key's unique id — every embed format includes the storage URL, so the uuid
// is a reliable fingerprint regardless of markup. Cached briefly because
// fetching the author's posts is the expensive part, and the answer only
// changes when they publish or edit.
api.get('/video/usage', async (c) => {
  const did = await getSiteCapabilityDid(c);
  if (!did) {
    return c.json({ error: 'Sign in to view video usage.' }, 401, { 'Cache-Control': 'no-store' });
  }
  if (!c.env.STORAGE) return c.json({ error: 'Video storage is not configured.' }, 503, { 'Cache-Control': 'no-store' });
  const cacheKey = `video:usage:${did}`;
  const cached = await c.env.PUSH_TOKENS.get<{ usage?: unknown }>(cacheKey, 'json').catch(() => null);
  if (cached?.usage && typeof cached.usage === 'object') {
    return c.json(cached, 200, { 'Cache-Control': 'no-store' });
  }
  try {
    const usageMeasure = await measureVideoStorage(c.env.STORAGE, did);
    const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
    const all = await fetchArticles(pds, c.env.OWNER_DID);
    const posts = all
      .filter((post) => post.author?.did.toLowerCase() === did.toLowerCase())
      .slice(0, 200);
    // Serialize once per post, then test every key against it — much cheaper
    // than re-walking the document structure per video.
    const serialized = posts.map((post) => ({
      path: post.path,
      title: post.title,
      blob: JSON.stringify({ content: post.content, title: post.title, description: post.description }),
    }));
    const usage: Record<string, { path?: string; title?: string }[]> = {};
    for (const video of usageMeasure.videos) {
      // The uuid filename is the fingerprint: it appears verbatim in the
      // storage URL however the embed is serialized.
      const fingerprint = video.key.split('/').pop() || video.key;
      const matches = serialized
        .filter((post) => post.blob.includes(fingerprint))
        .map((post) => ({ path: post.path, title: post.title }));
      if (matches.length) usage[video.key] = matches;
    }
    const payload = { usage, scannedPosts: posts.length };
    await c.env.PUSH_TOKENS.put(cacheKey, JSON.stringify(payload), { expirationTtl: 5 * 60 }).catch(() => {});
    return c.json(payload, 200, { 'Cache-Control': 'no-store' });
  } catch (error) {
    console.error('Could not scan video usage:', error);
    return c.json({ error: 'Video usage is temporarily unavailable.' }, 502, { 'Cache-Control': 'no-store' });
  }
});

// Store a timeline-preview sprite next to an existing video upload. The sprite
// is generated in the author's browser while the video uploads — small enough
// to pass through the Worker rather than a presigned PUT. The key is derived
// from the video key, never supplied directly, so one video gets one sprite.
const STORYBOARD_SPRITE_MAX_BYTES = 3 * 1024 * 1024;
api.post('/video/storyboard', async (c) => {
  const body = await c.req.json().catch(() => null) as { did?: unknown; videoKey?: unknown; sprite?: unknown } | null;
  const did = typeof body?.did === 'string' ? body.did : '';
  const videoKey = typeof body?.videoKey === 'string' ? body.videoKey : '';
  const spriteBase64 = typeof body?.sprite === 'string' ? body.sprite : '';
  const prefix = `video/${did}/`;
  if (!DID_PATTERN.test(did) || !videoKey.startsWith(prefix) || videoKey.length > 300 || /[^A-Za-z0-9/_.:%-]/.test(videoKey) || !spriteBase64) {
    return c.json({ error: 'A valid video key and sprite are required.' }, 400, { 'Cache-Control': 'no-store' });
  }
  if (await getSiteCapabilityDid(c) !== did) {
    return c.json({ error: 'Sign in to manage this account.' }, 401, { 'Cache-Control': 'no-store' });
  }
  if (!c.env.STORAGE) return c.json({ error: 'Video storage is not configured.' }, 503, { 'Cache-Control': 'no-store' });
  const video = await c.env.STORAGE.head(videoKey);
  if (!video || video.size <= 0) {
    return c.json({ error: 'The video this sprite belongs to could not be found.' }, 422, { 'Cache-Control': 'no-store' });
  }
  let bytes: Uint8Array;
  try {
    const binary = atob(spriteBase64.replace(/^data:image\/jpeg;base64,/, '').replace(/\s/g, ''));
    if (binary.length > STORYBOARD_SPRITE_MAX_BYTES) throw new Error('too large');
    bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return c.json({ error: 'The sprite image could not be decoded.' }, 400, { 'Cache-Control': 'no-store' });
  }
  // JPEG magic bytes — the sprite is always canvas-encoded JPEG.
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return c.json({ error: 'The sprite must be a JPEG image.' }, 400, { 'Cache-Control': 'no-store' });
  }
  const spriteKey = videoKey.replace(/\.[a-z0-9]+$/i, '') + '.sprite.jpg';
  await c.env.STORAGE.put(spriteKey, bytes, { httpMetadata: { contentType: 'image/jpeg' } });
  // Regeneration reuses one object key; the query version busts browser/CDN
  // caches without adding another copy to storage.
  return c.json({ url: `${videoUrl(c.env, spriteKey)}?v=${Date.now()}` }, 200, { 'Cache-Control': 'no-store' });
});

async function countOwnRecords(pds: string, did: string, collection: string) {
  let total = 0;
  let cursor: string | undefined;
  for (let page = 0; page < 100; page += 1) {
    const url = new URL(`${pds}/xrpc/com.atproto.repo.listRecords`);
    url.searchParams.set('repo', did);
    url.searchParams.set('collection', collection);
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetch(url, { redirect: 'manual', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`Record listing returned ${response.status}`);
    const result = await response.json() as { records?: unknown[]; cursor?: unknown };
    total += Array.isArray(result.records) ? result.records.length : 0;
    cursor = typeof result.cursor === 'string' && result.cursor ? result.cursor : undefined;
    if (!cursor) break;
  }
  return total;
}

// Reads and engagement stats across an author's published stories. Engagement
// costs four Constellation calls per story, so keep the result for 30 minutes.
api.get('/author/stats', async (c) => {
  const did = await getSiteCapabilityDid(c);
  if (!did) {
    return c.json({ error: 'Sign in to view author stats.' }, 401, { 'Cache-Control': 'no-store' });
  }
  const cacheKey = `author:stats:${did}`;
  const cached = await c.env.PUSH_TOKENS.get<Record<string, unknown>>(cacheKey, 'json').catch(() => null);
  if (cached && typeof cached.totalViews === 'number' && typeof cached.totalLikes === 'number') {
    return c.json(cached, 200, { 'Cache-Control': 'no-store' });
  }

  let articles;
  let allArticles;
  let pds: string;
  try {
    pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
    allArticles = await fetchArticles(pds, c.env.OWNER_DID);
    articles = allArticles
      .filter((post) => post.author?.did.toLowerCase() === did.toLowerCase())
      .slice(0, 200);
  } catch (error) {
    console.error('Could not load author posts for stats:', error);
    return c.json({ error: 'Author stats are temporarily unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  }

  type PostStats = { views: number; likes: number; saves: number; comments: number };
  const stats: PostStats[] = [];
  // Four Constellation counts per story, with eight stories per batch (32
  // concurrent upstream calls at most) to stay within Worker time limits.
  for (let index = 0; index < articles.length; index += 8) {
    const batch = articles.slice(index, index + 8);
    const counts = await Promise.all(batch.map(async (post) => {
      const [views, likes, saves, comments] = await Promise.all([
        countBacklinks(post.uri, 'view', c.env, c.executionCtx), countBacklinks(post.uri, 'like', c.env, c.executionCtx),
        countBacklinks(post.uri, 'save', c.env, c.executionCtx), countComments(post.uri, c.env, c.executionCtx),
      ].map((request) => request.catch((error) => {
        console.error('Author engagement count failed for', post.uri, error);
        return 0;
      })));
      return { views, likes, saves, comments };
    }));
    stats.push(...counts);
  }

  const tagMap = new Map<string, { posts: number; views: number }>();
  let totalViews = 0;
  let totalLikes = 0;
  let totalSaves = 0;
  let totalComments = 0;
  const perPost = articles.map((post, index) => {
    const postStats = stats[index] || { views: 0, likes: 0, saves: 0, comments: 0 };
    totalViews += postStats.views;
    totalLikes += postStats.likes;
    totalSaves += postStats.saves;
    totalComments += postStats.comments;
    const tags = post.tags?.length ? post.tags : ['Untagged'];
    tags.forEach((tag) => {
      const entry = tagMap.get(tag) || { posts: 0, views: 0 };
      entry.posts += 1;
      entry.views += postStats.views;
      tagMap.set(tag, entry);
    });
    return { path: post.path, title: post.title, ...postStats };
  });

  const publicationUri = allArticles.find((post) => post.publicationUri)?.publicationUri
    || (await fetchConfiguredLists(pds, c.env.OWNER_DID).catch(() => ({ publicationUris: [] }))).publicationUris[0];
  const authorPds = await getPdsEndpoint(did, pds);
  const [forum, publicationSubscribers, profile] = await Promise.all([
    Promise.all([
      countOwnRecords(authorPds, did, 'cc.coffeencode.forum.post'),
      countOwnRecords(authorPds, did, 'cc.coffeencode.forum.reply'),
    ]).then(([posts, replies]) => ({ posts, replies })).catch((error) => {
      console.error('Could not count author forum activity:', error);
      return { posts: 0, replies: 0 };
    }),
    publicationUri ? countBacklinks(publicationUri, 'subscription', c.env, c.executionCtx).catch((error) => {
      console.error('Could not count publication subscribers:', error);
      return 0;
    }) : Promise.resolve(0),
    fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`)
      .then(async (response): Promise<{ followerCount?: unknown }> => response.ok
        ? await response.json() as { followerCount?: unknown }
        : {})
      .catch((): { followerCount?: unknown } => ({})),
  ]);
  const followers = Number(profile.followerCount) || 0;
  const historyKey = `author:stats-history:${did}`;
  const today = new Date().toISOString().slice(0, 10);
  type HistoryEntry = {
    date: string; views: number; likes: number; saves: number; comments: number;
    followers: number; subscribers: number; posts: number; postViews: Record<string, number>;
  };
  let history: HistoryEntry[] = [];
  try {
    const stored = await c.env.PUSH_TOKENS.get<unknown>(historyKey, 'json');
    if (Array.isArray(stored)) {
      history = stored.filter((entry): entry is HistoryEntry => {
        if (!entry || typeof entry !== 'object') return false;
        const value = entry as Partial<HistoryEntry>;
        return typeof value.date === 'string' && /^\\d{4}-\\d{2}-\\d{2}$/.test(value.date)
          && [value.views, value.likes, value.saves, value.comments, value.followers, value.subscribers, value.posts]
            .every((number) => typeof number === 'number' && Number.isFinite(number));
      }).map((entry) => ({ ...entry, postViews: entry.postViews && typeof entry.postViews === 'object' ? entry.postViews : {} }));
    }
    const snapshot: HistoryEntry = {
      date: today, views: totalViews, likes: totalLikes, saves: totalSaves, comments: totalComments,
      followers, subscribers: publicationSubscribers, posts: articles.length,
      postViews: Object.fromEntries(perPost.map((post) => [post.path, post.views])),
    };
    history = [...history.filter((entry) => entry.date !== today), snapshot]
      .sort((a, b) => a.date.localeCompare(b.date)).slice(-120);
    await c.env.PUSH_TOKENS.put(historyKey, JSON.stringify(history));
  } catch (error) {
    console.error('Could not update author stats history:', error);
  }
  const publicHistory = history.map(({ postViews: _postViews, ...entry }) => entry);
  let trendingWindowDays = 0;
  let trending: { path: string; title: string; newViews: number; views: number }[] = [];
  if (history.length >= 2) {
    const latest = history[history.length - 1];
    const latestTime = Date.parse(`${latest.date}T00:00:00Z`);
    const targetTime = latestTime - 7 * 24 * 60 * 60 * 1000;
    const baseline = history.reduce((closest, entry) => {
      const distance = Math.abs(Date.parse(`${entry.date}T00:00:00Z`) - targetTime);
      const closestDistance = Math.abs(Date.parse(`${closest.date}T00:00:00Z`) - targetTime);
      return distance < closestDistance ? entry : closest;
    }, history[0]);
    trendingWindowDays = Math.max(0, Math.round((latestTime - Date.parse(`${baseline.date}T00:00:00Z`)) / (24 * 60 * 60 * 1000)));
    trending = perPost.map((post) => ({
      path: post.path, title: post.title,
      newViews: post.views - (baseline.postViews[post.path] || 0), views: post.views,
    })).filter((post) => post.newViews > 0).sort((a, b) => b.newViews - a.newViews).slice(0, 5);
  }
  const payload = {
    posts: articles.length, totalViews, totalLikes, totalSaves, totalComments,
    topPosts: [...perPost].sort((a, b) => b.views - a.views).slice(0, 5),
    // Engagement weights comments most strongly: likes + saves*2 + comments*3.
    engagement: [...perPost]
      .map((post) => ({ ...post, score: post.likes + post.saves * 2 + post.comments * 3 }))
      .filter((post) => post.score > 0)
      .sort((a, b) => b.score - a.score).slice(0, 5)
      .map(({ path, title, likes, saves, comments, views }) => ({ path, title, likes, saves, comments, views })),
    tags: [...tagMap.entries()]
      .map(([tag, entry]) => ({ tag, posts: entry.posts, views: entry.views, avgViews: Math.round(entry.views / entry.posts) }))
      .sort((a, b) => b.views - a.views),
    forum,
    audience: { publicationSubscribers, blueskyFollowers: followers },
    history: publicHistory,
    trending, trendingWindowDays,
    partial: false,
  };
  await c.env.PUSH_TOKENS.put(cacheKey, JSON.stringify(payload), { expirationTtl: 30 * 60 }).catch(() => {});
  return c.json(payload, 200, { 'Cache-Control': 'no-store' });
});

// Called by the draft editor after publishing or updating a post. Drops the
// Worker's edge-cached copies of the story and the post lists so the next
// request renders the updated record, and — when CF_ZONE_ID/CF_API_TOKEN are
// configured — purges the story URL from the Cloudflare zone cache.
// Copies an image from a web page the author pasted into the draft editor.
// Browsers can't read most cross-origin images, so the editor asks the site to
// fetch the bytes and then uploads them to the author's own PDS as a blob.
// Signed-in authors only; public http(s) hosts only; images up to 20 MB.
const IMAGE_PROXY_MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_PROXY_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);

export async function checkImageProxyTarget(raw: string): Promise<URL | undefined> {
  let target: URL;
  try { target = new URL(raw); } catch { return undefined; }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return undefined;
  if (target.username || target.password) return undefined;
  if (target.port && target.port !== '80' && target.port !== '443') return undefined;
  const host = target.hostname;
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) return undefined;
  if (isPrivateIpLiteral(host) || await resolvesToPrivateIp(host)) return undefined;
  return target;
}

api.post('/author/image-proxy', async (c) => {
  const noStore = { 'Cache-Control': 'no-store' };
  const body = await c.req.json().catch(() => null) as { did?: unknown; url?: unknown } | null;
  const did = typeof body?.did === 'string' ? body.did : '';
  const url = typeof body?.url === 'string' ? body.url : '';
  if (!DID_PATTERN.test(did) || !url || url.length > 4096) {
    return c.json({ error: 'A valid did and image URL are required.' }, 400, noStore);
  }
  if (await getSiteCapabilityDid(c) !== did) {
    return c.json({ error: 'Sign in to manage this account.' }, 401, noStore);
  }
  const first = await checkImageProxyTarget(url);
  if (!first) return c.json({ error: 'That image address is not allowed.' }, 400, noStore);
  let target: URL = first;
  let response: Response | undefined;
  // Follow redirects by hand so every hop gets the same host check.
  for (let hop = 0; hop < 4; hop += 1) {
    response = await fetch(target.toString(), {
      redirect: 'manual',
      headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9', 'user-agent': 'CoffeeAndCode-ImageCopy/1.0' },
      signal: AbortSignal.timeout(15000),
    }).catch(() => undefined);
    if (!response) return c.json({ error: 'The image could not be downloaded.' }, 502, noStore);
    if (response.status < 300 || response.status >= 400) break;
    const location: string | null = response.headers.get('location');
    const next: URL | undefined = location ? await checkImageProxyTarget(new URL(location, target).toString()) : undefined;
    if (!next) return c.json({ error: 'The image redirected somewhere that is not allowed.' }, 400, noStore);
    target = next;
    response = undefined;
  }
  if (!response || !response.ok || !response.body) {
    return c.json({ error: `The image could not be downloaded${response ? ` (${response.status})` : ''}.` }, 502, noStore);
  }
  const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!IMAGE_PROXY_TYPES.has(type)) {
    return c.json({ error: 'That link is not a supported image (PNG, JPEG, GIF, WebP or AVIF).' }, 415, noStore);
  }
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > IMAGE_PROXY_MAX_BYTES) return c.json({ error: 'That image is larger than 20 MB.' }, 413, noStore);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > IMAGE_PROXY_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return c.json({ error: 'That image is larger than 20 MB.' }, 413, noStore);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new Response(bytes, {
    headers: {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

api.post('/author/cache/purge', async (c) => {
  const body = await c.req.json().catch(() => null) as {
    did?: unknown;
    rkey?: unknown;
  } | null;
  const did = typeof body?.did === 'string' ? body.did : '';
  const rkey = typeof body?.rkey === 'string' ? body.rkey : '';
  if (!/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(did) || !/^[a-zA-Z0-9._~:-]+$/.test(rkey)) {
    return c.json({ error: 'A valid did and rkey are required.' }, 400, { 'Cache-Control': 'no-store' });
  }
  if (await getSiteCapabilityDid(c) !== did) {
    return c.json({ error: 'Sign in to manage this account.' }, 401, { 'Cache-Control': 'no-store' });
  }
  // A DID-bound capability proves account control, but it does not make every
  // record key or purge path an authorized resource. Resolve the exact public
  // document from the account's repository and derive all purge targets from
  // that server-side record.
  const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
  const document = await fetchArticleByUri(
    `at://${did}/site.standard.document/${rkey}`,
    pds,
    c.env.OWNER_DID,
  );
  const purgePath = document?.path;
  if (!document || document.repoDid !== did || typeof purgePath !== 'string'
    || !/^\/author\/[^/]+\/[^/]+$/.test(purgePath)) {
    return c.json({ error: 'That published document is not available for cache purge.' }, 403, { 'Cache-Control': 'no-store' });
  }

  try {
    await purgePublishedPostCache(pds, c.env.OWNER_DID, did, rkey, document.publicationUri);
  } catch (error) {
    console.error('Could not purge the post edge cache:', error);
  }

  // Listing pages can already be cached in this colo even after the article
  // list cache has been dropped. Evict those HTML snapshots so a just-published
  // story appears on the archive and author listings immediately.
  if (typeof caches !== 'undefined') {
    try {
      const origin = new URL(c.env.SITE_ORIGIN || c.req.url).origin;
      // The Workers Cache API cannot enumerate its entries, so delete the
      // known listing URLs directly. The home page is rendered on every load
      // and is not stored in this cache.
      const listingPaths = ['/archive', '/authors'];
      await Promise.all(listingPaths.map((listingPath) => (
        caches.default.delete(new Request(`${origin}${listingPath}`))
      )));
    } catch (error) {
      console.error('Could not purge cached listing pages:', error);
    }
  }

  let zonePurged = false;
  if (c.env.CF_ZONE_ID && c.env.CF_API_TOKEN) {
    try {
      const origin = new URL(c.env.SITE_ORIGIN || c.req.url).origin;
      const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${c.env.CF_ZONE_ID}/purge_cache`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${c.env.CF_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ files: [`${origin}/`, `${origin}/archive`, `${origin}/authors`, `${origin}${purgePath}`] }),
        signal: AbortSignal.timeout(10_000),
      });
      zonePurged = response.ok;
      if (!response.ok) {
        response.body?.cancel();
        console.error(`Cloudflare zone purge failed (${response.status}).`);
      }
    } catch (error) {
      console.error('Could not purge the Cloudflare zone cache:', error);
    }
  }
  return c.json({ ok: true, zonePurged }, 200, { 'Cache-Control': 'no-store' });
});

// Owner-only "flush everything" switch: clears the shared Workers KV layer
// (global), the deterministic per-colo edge entries for the site's configured
// lookups, and — when CF_ZONE_ID/CF_API_TOKEN are set — the whole zone cache.
// Gated to the publication owner's DID so the button can only flush this site.
const SITE_ADMIN_DID = 'did:plc:l37td5yhxl2irrzrgvei4qay';
api.post('/author/cache/purge-shared', async (c) => {
  if (await getSiteCapabilityDid(c) !== SITE_ADMIN_DID) {
    return c.json({ error: 'Only the site owner can purge shared caches.' }, 403, { 'Cache-Control': 'no-store' });
  }

  // 1. Every shared KV entry. All site-written keys carry the cc: prefix, so a
  // paginated list+delete covers namespaces whose keys can't be enumerated
  // (serving-path, bsky-* lookups are keyed by subject at-uri).
  let kvDeleted = 0;
  if (c.env.CC_CACHE) {
    try {
      let cursor: string | undefined;
      do {
        const page = await c.env.CC_CACHE.list({ prefix: 'cc:', cursor });
        await Promise.all(page.keys.map(async (entry) => {
          try {
            await c.env.CC_CACHE!.delete(entry.name);
            kvDeleted += 1;
          } catch { /* A missed delete just expires naturally. */ }
        }));
        cursor = page.list_complete ? undefined : page.cursor;
      } while (cursor);
    } catch (error) {
      console.error('Could not flush the shared KV cache:', error);
    }
  }

  // 2. This colo's edge/memory copies of the deterministic shared lookups —
  // the KV flush above does not reach Cache API entries, and pds-endpoint
  // otherwise lingers for an hour in each colo.
  const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
  const ownerKey = `${pds}\n${c.env.OWNER_DID}`;
  const edgeTasks: Promise<void>[] = [
    deleteEdgeCachedValue('configured-handles', ownerKey),
    deleteEdgeCachedValue('configured-lists', ownerKey),
    deleteEdgeCachedValue('pds-endpoint', `${c.env.OWNER_DID}\n${c.env.OWNER_PDS}`),
    deleteEdgeCachedValue('author-profile', `${c.env.OWNER_DID}\n${c.env.OWNER_PDS}`),
    deleteEdgeCachedValue('articles', ownerKey),
    deleteEdgeCachedValue('articles-first-page', `${ownerKey}\n20`),
    deleteEdgeCachedValue('articles-first-page', `${ownerKey}\n30`),
    deleteEdgeCachedValue('articles-first-page', `${ownerKey}\n100`),
  ];
  // Publication records are keyed by their own at-uri, so list them fresh —
  // configured-lists was just evicted, making this call a real reload.
  const lists = await fetchConfiguredLists(pds, c.env.OWNER_DID).catch(() => undefined);
  for (const uri of lists?.publicationUris || []) {
    edgeTasks.push(
      deleteEdgeCachedValue('publication', uri),
      deleteEdgeCachedValue('pubdocs', uri),
    );
  }
  await Promise.all(edgeTasks);

  // 3. Cloudflare zone cache — purge_everything is the reliable fix for stale
  // HTML pages held at the edge.
  let zonePurged = false;
  if (c.env.CF_ZONE_ID && c.env.CF_API_TOKEN) {
    try {
      const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${c.env.CF_ZONE_ID}/purge_cache`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${c.env.CF_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ purge_everything: true }),
        signal: AbortSignal.timeout(10_000),
      });
      zonePurged = response.ok;
      if (!response.ok) {
        response.body?.cancel();
        console.error(`Cloudflare zone purge failed (${response.status}).`);
      }
    } catch (error) {
      console.error('Could not purge the Cloudflare zone cache:', error);
    }
  }
  return c.json({ ok: true, kvDeleted, zonePurged }, 200, { 'Cache-Control': 'no-store' });
});

// Reads the subject's public com.germnetwork.declaration record from their PDS
// and returns just the fields needed to decide whether a Germ DM button
// renders on their profile (see mark-germ.leaflet.pub/3mem22lhe222t).
api.get('/germ/declaration', async (c) => {
  const did = c.req.query('did') || '';
  if (!/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(did)) {
    return c.json({ error: 'A valid did query parameter is required.' }, 400, { 'Cache-Control': 'no-store' });
  }
  const unavailable = () => c.json({ available: false }, 200, { 'Cache-Control': 'public, max-age=300' });
  try {
    const pdsUrl = await getPdsEndpoint(did, c.env.OWNER_PDS);
    const record = await fetchRecord(pdsUrl, did, 'com.germnetwork.declaration', 'self');
    const value = record?.value;
    const messageMe = value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>).messageMe
      : undefined;
    if (!messageMe || typeof messageMe !== 'object' || Array.isArray(messageMe)) return unavailable();
    const messageMeUrl = typeof (messageMe as Record<string, unknown>).messageMeUrl === 'string'
      ? (messageMe as Record<string, unknown>).messageMeUrl as string
      : '';
    const showButtonTo = typeof (messageMe as Record<string, unknown>).showButtonTo === 'string'
      ? (messageMe as Record<string, unknown>).showButtonTo as string
      : '';
    try {
      const parsed = new URL(messageMeUrl);
      if (!/^https?:$/.test(parsed.protocol) || parsed.hash) return unavailable();
    } catch {
      return unavailable();
    }
    if (!['everyone', 'usersIFollow', 'none'].includes(showButtonTo)) return unavailable();
    return c.json({ available: true, showButtonTo, messageMeUrl }, 200, { 'Cache-Control': 'public, max-age=300' });
  } catch (error) {
    console.error(`Could not load the Germ declaration for ${did}:`, error);
    return c.json({ error: 'The Germ declaration is temporarily unavailable.' }, 502, { 'Cache-Control': 'no-store' });
  }
});

api.get('/documents/:rkey', async (c) => {
  const loaded = await loadDocumentsSafely(c);
  if (!loaded) return c.json({ error: 'The publication is temporarily unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  const { pds, documents } = loaded;
  if (!documents.length && !await isPdsAvailable(pds)) {
    return c.json({ error: 'The publication is temporarily unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  }
  const { document, ambiguous } = await findDocumentForRequest(documents, c.req.param('rkey'), c.req.query('uri'), pds, c.env.OWNER_DID);
  if (!document) {
    return c.json({
      error: ambiguous
        ? 'Multiple documents use this record key. Specify the document uri query parameter.'
        : 'Document not found.',
    }, ambiguous ? 409 : 404, { 'Cache-Control': 'no-store' });
  }

  return c.json({
    ...documentSummary(document, pds),
    metadata: await documentMetadata(document, pds),
    record: { uri: document.uri, cid: document.cid, value: document.record },
  }, 200, { 'Cache-Control': 'no-store' });
});

// Privo short links for stories. There's no Privo list endpoint, so each story
// gets a deterministic shortcode derived from its record key: the check-then-
// create flow first reads that code on privo.fyi and reuses it when it already
// points at the story, and only creates a link when it doesn't. A code taken by
// a different destination walks a short suffix chain (cc<rkey>, cc<rkey>2, …).
// Only same-site /post/ paths can be shortened, so the endpoint can't be used
// to mint links to arbitrary URLs under the publication's API key.
const PRIVO_API = 'https://privo.fyi';
const SHORTLINK_PATH_PATTERN = /^\/(?:author|post)\/[a-zA-Z0-9][a-zA-Z0-9.-]{0,253}\/[a-zA-Z0-9._~:-]{1,64}$/;

function shortlinkBaseCode(path: string) {
  const rkey = path.split('/').pop() || '';
  const alnum = rkey.replace(/[^a-zA-Z0-9]/g, '');
  // TID record keys survive verbatim; sanitize anything else and pad short
  // codes so the result always fits Privo's 4–45 alnum rule.
  const core = (alnum.length >= 4 ? alnum : `${alnum}x`.padEnd(4, 'x')).slice(0, 41);
  return `cc${core}`;
}

async function privoReadLink(shortcode: string): Promise<{ status: number; url?: string }> {
  try {
    const response = await fetch(`${PRIVO_API}/api/link/${encodeURIComponent(shortcode)}`);
    if (response.status !== 200) return { status: response.status };
    const data = await response.json() as { url?: string };
    return { status: 200, url: typeof data.url === 'string' ? data.url : undefined };
  } catch {
    return { status: 0 };
  }
}

api.get('/shortlink', async (c) => {
  const path = c.req.query('path') || '';
  if (!SHORTLINK_PATH_PATTERN.test(path)) {
    return c.json({ error: 'Only story paths (/author/<author>/<record>) can be shortened.' }, 400, { 'Cache-Control': 'no-store' });
  }
  if (!c.env.PRIVO_API_KEY) {
    return c.json({ error: 'Short links are not configured on this site yet.' }, 503, { 'Cache-Control': 'no-store' });
  }
  const destination = new URL(path, new URL(c.req.url).origin).toString();
  const base = shortlinkBaseCode(path);

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const shortcode = attempt === 0 ? base : `${base}${attempt + 1}`.slice(0, 45);
    const existing = await privoReadLink(shortcode);
    if (existing.status === 200) {
      if (existing.url === destination) {
        return c.json({ shortcode, shortUrl: `${PRIVO_API}/${shortcode}`, url: destination, created: false }, 200, { 'Cache-Control': 'no-store' });
      }
      continue; // taken by something else — try the next suffix
    }
    if (existing.status !== 404) {
      return c.json({ error: 'The short link service is temporarily unavailable.' }, 502, { 'Cache-Control': 'no-store' });
    }
    try {
      const created = await fetch(`${PRIVO_API}/api/link`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${c.env.PRIVO_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ url: destination, shortcode }),
      });
      if (created.status === 201) {
        const data = await created.json() as { shortUrl?: string };
        return c.json({ shortcode, shortUrl: data.shortUrl || `${PRIVO_API}/${shortcode}`, url: destination, created: true }, 200, { 'Cache-Control': 'no-store' });
      }
      if (created.status === 409) {
        // Created concurrently (or squatted) — re-read it before moving on.
        const raced = await privoReadLink(shortcode);
        if (raced.status === 200 && raced.url === destination) {
          return c.json({ shortcode, shortUrl: `${PRIVO_API}/${shortcode}`, url: destination, created: false }, 200, { 'Cache-Control': 'no-store' });
        }
        continue;
      }
      const detail = await created.text();
      console.error(`Privo link creation failed (${created.status}):`, detail);
      return c.json({ error: 'Could not create the short link.' }, 502, { 'Cache-Control': 'no-store' });
    } catch (error) {
      console.error('Privo link creation request failed:', error);
      return c.json({ error: 'The short link service is temporarily unavailable.' }, 502, { 'Cache-Control': 'no-store' });
    }
  }
  return c.json({ error: 'Could not find a free shortcode for this story.' }, 409, { 'Cache-Control': 'no-store' });
});

export default api;
