import { Hono } from 'hono';
import { Env } from '../types';
import { checkIpRateLimit, rateLimitResponse } from '../lib/rateLimit';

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
  const response = await fetch(url, { headers: backlinkHeaders });
  if (!response.ok) throw new Error(`Constellation returned ${response.status}`);
  const result = await response.json() as { total?: unknown };
  const total = Number(result.total);
  return Number.isFinite(total) && total >= 0 ? total : 0;
}

export async function countBacklinks(subject: string, collection: 'like' | 'dislike' | 'view' | 'recommend' | 'save' | 'subscription') {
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
  const source = collection === 'recommend'
    ? 'site.standard.graph.recommend'
    : collection === 'subscription'
      ? 'site.standard.graph.subscription'
      : `cc.coffeencode.interact.${collection}`;
  return countSource(subject, `${source}:${collection === 'subscription' ? 'publication' : 'document'}`);
}

export async function countComments(subject: string) {
  const total = await countSource(subject, 'cc.coffeencode.comment:subject.uri');
  return total;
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
  const response = await fetch(url, { headers: backlinkHeaders });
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

async function hasBacklink(subject: string, collection: 'dislike' | 'recommend', did: string) {
  const source = collection === 'recommend'
    ? 'site.standard.graph.recommend:document'
    : `cc.coffeencode.interact.${collection}:document`;
  const recordCollection = collection === 'recommend'
    ? 'site.standard.graph.recommend'
    : `cc.coffeencode.interact.${collection}`;
  return Boolean(await getBacklink(subject, source, recordCollection, did));
}

reactions.get('/', async (c) => {
  const rate = await checkIpRateLimit(c, { name: 'reactions-read', limit: 60 });
  if (!rate.allowed) return rateLimitResponse(c, rate.retryAfterSeconds);
  const subject = c.req.query('subject') || '';
  const did = c.req.query('did');
  if (!subject.startsWith('at://') || !subject.includes('/site.standard.document/') || subject.length > 2048) {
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
    const [likes, dislikes, views, comments, savedCount, like, disliked, recommended, save] = await Promise.all([
      safe('like count', countBacklinks(subject, 'like'), 0),
      safe('dislike count', countBacklinks(subject, 'dislike'), 0),
      safe('view count', countBacklinks(subject, 'view'), 0),
      safe('comment count', countComments(subject), 0),
      safe('save count', countBacklinks(subject, 'save'), 0),
      did ? safe<Backlink | undefined>('your like state', getPostLikeBacklink(subject, did), undefined) : Promise.resolve(undefined),
      did ? safe('your dislike state', hasBacklink(subject, 'dislike', did), false) : Promise.resolve(false),
      did ? safe('your recommendation state', hasBacklink(subject, 'recommend', did), false) : Promise.resolve(false),
      did ? safe<Backlink | undefined>('your saved state', getSaveBacklink(subject, did), undefined) : Promise.resolve(undefined),
    ]);
    // Reaction writes are immediately followed by a refresh from the client.
    // Shared caching here made those refreshes return the previous totals.
    return c.json({
      likes,
      dislikes,
      views,
      comments,
      saves: savedCount,
      liked: Boolean(like),
      disliked,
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
