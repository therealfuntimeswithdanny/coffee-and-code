import { Hono, type Context } from 'hono';
import { Env, StandardDocument } from '../types';
import { fetchArticleByUri, fetchArticles, fetchPostMetadata, fetchRecord, getPdsEndpoint, isPdsAvailable, proxyAvatarUrl, proxyImageUrl, purgePublishedPostCache } from '../lib/atproto';
import { toPlainText } from '../lib/contentRenderer';
import { loadNotificationsForUser } from '../lib/notifications';
import legal from '../legal.json';
import { getSiteCapabilityDid } from '../lib/siteAuth';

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

  const loaded = await loadDocumentsSafely(c);
  if (!loaded) return c.json({ error: 'The publication is temporarily unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  const { pds, documents } = loaded;
  if (!documents.length && !await isPdsAvailable(pds)) {
    return c.json({ error: 'The publication is temporarily unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  }
  return c.json({
    documents: documents.slice(0, limit).map((document) => documentSummary(document, pds)),
    totalAvailable: documents.length,
    limit,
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
    return c.json({ notifications: notifications.slice(0, limit), limit }, 200, {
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
// 100 MB — Cloudflare's request-body proxy limit caps uploads above this.
const VIDEO_MAX_BYTES = 100 * 1024 * 1024;
const VIDEO_DAILY_UPLOAD_LIMIT = 20;
const VIDEO_ACCOUNT_BYTES_LIMIT = 1 * 1024 * 1024 * 1024;

async function reserveVideoQuota(env: Env, did: string, declared: number) {
  const estimate = Number.isFinite(declared) && declared > 0 ? declared : VIDEO_MAX_BYTES;
  const day = new Date().toISOString().slice(0, 10);
  const countKey = `video:quota:count:${did}:${day}`;
  const bytesKey = `video:quota:bytes:${did}`;
  const [countRecord, bytesRecord] = await Promise.all([
    env.PUSH_TOKENS.get<{ count?: number }>(countKey, 'json'),
    env.PUSH_TOKENS.get<{ bytes?: number }>(bytesKey, 'json'),
  ]);
  const count = countRecord?.count || 0;
  const bytes = bytesRecord?.bytes || 0;
  if (count >= VIDEO_DAILY_UPLOAD_LIMIT || bytes + estimate > VIDEO_ACCOUNT_BYTES_LIMIT) return false;
  await Promise.all([
    env.PUSH_TOKENS.put(countKey, JSON.stringify({ count: count + 1 }), { expirationTtl: 2 * 24 * 60 * 60 }),
    env.PUSH_TOKENS.put(bytesKey, JSON.stringify({ bytes: bytes + estimate }), { expirationTtl: 365 * 24 * 60 * 60 }),
  ]);
  return true;
}

// Stores author videos in the public R2 bucket served at
// storage.coffeencode.cc/video/. Two modes:
//   - JSON {did, cid}: copies a blob the author already uploaded to their PDS;
//     the blob's presence in their repository is the proof of ownership.
//   - Raw body with a video/* Content-Type and a ?did= query param: direct
//     upload, used when the PDS rejects the file (e.g. over its blob limit).
api.post('/video', async (c) => {
  if (!c.env.STORAGE) {
    return c.json({ error: 'Video storage is not configured.' }, 503, { 'Cache-Control': 'no-store' });
  }
  const storageBase = (c.env.STORAGE_PUBLIC_URL || 'https://storage.coffeencode.cc').replace(/\/+$/, '');
  const tooLarge = () => c.json({ error: 'Video exceeds the 100 MB limit.' }, 413, { 'Cache-Control': 'no-store' });
  const store = async (key: string, body: ReadableStream | null, mimeType: string, declared: number) => {
    if (Number.isFinite(declared) && declared > VIDEO_MAX_BYTES) {
      body?.cancel();
      return tooLarge();
    }
    const written = await c.env.STORAGE!.put(key, body, {
      httpMetadata: { contentType: mimeType, cacheControl: 'public, max-age=31536000, immutable' },
    });
    if (written.size > VIDEO_MAX_BYTES) {
      await c.env.STORAGE!.delete(key);
      return tooLarge();
    }
    return c.json({ url: `${storageBase}/${key}`, mimeType, size: written.size }, 200, { 'Cache-Control': 'no-store' });
  };

  const contentType = (c.req.header('content-type') || '').split(';')[0].trim().toLowerCase();

  // Raw upload: POST /api/video?did=... with the video file as the body.
  const directExt = VIDEO_MIME_EXT[contentType];
  if (directExt) {
    const did = c.req.query('did') || '';
    if (!/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(did)) {
      return c.json({ error: 'A valid did query parameter is required.' }, 400, { 'Cache-Control': 'no-store' });
    }
    if (await getSiteCapabilityDid(c) !== did) {
      return c.json({ error: 'Sign in to manage this account.' }, 401, { 'Cache-Control': 'no-store' });
    }
    const declared = Number(c.req.header('content-length'));
    if (!Number.isFinite(declared) || declared <= 0) {
      return c.json({ error: 'A Content-Length header is required for direct video uploads.' }, 411, { 'Cache-Control': 'no-store' });
    }
    if (!(await reserveVideoQuota(c.env, did, declared))) {
      return c.json({ error: 'This account has reached its video upload quota.' }, 429, { 'Cache-Control': 'no-store' });
    }
    const key = `video/${did}/${crypto.randomUUID()}${directExt}`;
    try {
      return await store(key, c.req.raw.body, contentType, Number(c.req.header('content-length')));
    } catch (error) {
      console.error('Video storage failed:', error);
      return c.json({ error: 'The video could not be stored. Try again in a moment.' }, 502, { 'Cache-Control': 'no-store' });
    }
  }

  if (contentType !== 'application/json') {
    return c.json({ error: 'Send the video file bytes or a JSON {did, cid} blob reference.' }, 415, { 'Cache-Control': 'no-store' });
  }
  const body = await c.req.json().catch(() => null) as { did?: unknown; cid?: unknown } | null;
  const did = typeof body?.did === 'string' ? body.did : '';
  const cid = typeof body?.cid === 'string' ? body.cid : '';
  if (!/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(did) || !/^[A-Za-z0-9]{10,128}$/.test(cid)) {
    return c.json({ error: 'A valid did and blob cid are required.' }, 400, { 'Cache-Control': 'no-store' });
  }
  if (await getSiteCapabilityDid(c) !== did) {
    return c.json({ error: 'Sign in to manage this account.' }, 401, { 'Cache-Control': 'no-store' });
  }
  try {
    const pds = await getPdsEndpoint(did, c.env.OWNER_PDS);
    const blobUrl = `${pds}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`;
    // Workers do not implement redirect:"error"; a manual redirect is not
    // followed and is rejected below because it is not an OK response.
    const res = await fetch(blobUrl, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    if (!res.ok) {
      res.body?.cancel();
      return c.json({ error: `Could not fetch the video from the account provider (${res.status}).` }, 502, { 'Cache-Control': 'no-store' });
    }
    const type = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = VIDEO_MIME_EXT[type];
    if (!ext) {
      res.body?.cancel();
      return c.json({ error: `The blob is not a supported video (${type || 'unknown type'}).` }, 415, { 'Cache-Control': 'no-store' });
    }
    const declared = Number(res.headers.get('content-length'));
    if (!(await reserveVideoQuota(c.env, did, declared))) {
      res.body?.cancel();
      return c.json({ error: 'This account has reached its video upload quota.' }, 429, { 'Cache-Control': 'no-store' });
    }
    return await store(`video/${did}/${cid}${ext}`, res.body, type, declared);
  } catch (error) {
    console.error('Video storage failed:', error);
    return c.json({ error: 'The video could not be stored. Try again in a moment.' }, 502, { 'Cache-Control': 'no-store' });
  }
});

// Called by the draft editor after publishing or updating a post. Drops the
// Worker's edge-cached copies of the story and the post lists so the next
// request renders the updated record, and — when CF_ZONE_ID/CF_API_TOKEN are
// configured — purges the story URL from the Cloudflare zone cache.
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

  let zonePurged = false;
  if (c.env.CF_ZONE_ID && c.env.CF_API_TOKEN) {
    try {
      const origin = new URL(c.req.url).origin;
      const response = await fetch(`https://api.cloudflare.com/client/v4/zones/${c.env.CF_ZONE_ID}/purge_cache`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${c.env.CF_API_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ files: [`${origin}${purgePath}`] }),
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
