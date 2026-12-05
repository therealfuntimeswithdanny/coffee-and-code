import { Hono } from 'hono';
import { Env } from '../types';
import { checkIpRateLimit, rateLimitResponse } from '../lib/rateLimit';
import { getEdgeCachedValue } from '../lib/atproto';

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

type Backlink = { did: string; collection: string; rkey: string };

const backlinkHeaders = {
  Accept: 'application/json',
  'User-Agent': 'CoffeeAndCode (coffeencode.cc; @coffeencode.bsky.social)',
};

async function countSource(subject: string, source: string) {
  const url = new URL(constellationEndpoint);
  url.searchParams.set('subject', subject);
  url.searchParams.set('source', source);
  const response = await fetch(url, { headers: backlinkHeaders, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Constellation returned ${response.status}`);
  const result = await response.json() as { total?: unknown };
  const total = Number(result.total);
  return Number.isFinite(total) && total >= 0 ? total : 0;
}

export async function countBacklinks(subject: string, collection: 'like' | 'view' | 'recommend' | 'save' | 'subscription') {
  // Public totals change continually, but a ten-second edge cache collapses
  // the large fan-out caused by every card on a listing page asking for the
  // same few counts. Post-write client refreshes keep polling beyond this
  // window, so interactions still converge on the fresh total.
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

export async function countComments(subject: string) {
  return getEdgeCachedValue('comment-count', subject, 10, async () => {
    const total = await countSource(subject, 'cc.coffeencode.comment:subject.uri');
    return total;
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

async function loadPublicReactionCounts(subject: string) {
  let partial = false;
  const safe = async <T,>(label: string, request: Promise<T>, fallback: T): Promise<T> => {
    try { return await request; }
    catch (error) {
      partial = true;
      console.error(`Failed to load ${label}:`, error);
      return fallback;
    }
  };
  const [likes, views, comments, savedCount] = await Promise.all([
    safe('like count', countBacklinks(subject, 'like'), 0),
    safe('view count', countBacklinks(subject, 'view'), 0),
    safe('comment count', countComments(subject), 0),
    safe('save count', countBacklinks(subject, 'save'), 0),
  ]);
  return { likes, views, comments, saves: savedCount, partial };
}

const validDocumentSubject = (subject: string) => subject.startsWith('at://')
  && subject.includes('/site.standard.document/')
  && subject.length <= 2048;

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
  const entries: Array<readonly [string, Awaited<ReturnType<typeof loadPublicReactionCounts>>]> = [];
  for (let offset = 0; offset < subjects.length; offset += 10) {
    entries.push(...await Promise.all(subjects.slice(offset, offset + 10).map(async (subject) =>
      [subject, await loadPublicReactionCounts(subject)] as const)));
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
    const [publicCounts, like, recommended, save] = await Promise.all([
      loadPublicReactionCounts(subject),
      did ? safe<Backlink | undefined>('your like state', getPostLikeBacklink(subject, did), undefined) : Promise.resolve(undefined),
      did ? safe('your recommendation state', hasRecommendation(subject, did), false) : Promise.resolve(false),
      did ? safe<Backlink | undefined>('your saved state', getSaveBacklink(subject, did), undefined) : Promise.resolve(undefined),
    ]);
    partial = partial || publicCounts.partial;
    const { likes, views, comments, saves: savedCount } = publicCounts;
    return c.json({
      likes,
      views,
      comments,
      saves: savedCount,
      liked: Boolean(like),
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
