import { Hono } from 'hono';
import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';
import { Env } from '../types';
import { fetchAuthorProfile, getEdgeCachedValue, getPdsEndpoint, proxyAvatarUrl, proxyImageUrl, resolveAtprotoIdentifier } from '../lib/atproto';
import { renderLayout, canonicalUrl } from '../templates/layout';
import { renderSearchBar } from '../templates/searchBar';
import { toPlainText } from '../lib/contentRenderer';

const forum = new Hono<{ Bindings: Env }>();
const forumCollection = 'cc.coffeencode.forum.config';
const forumConfigDid = 'did:plc:z7hzwpuv5ytin56wecfxa4mx';
const forumConfigUri = `at://${forumConfigDid}/${forumCollection}/self`;
const postCollection = 'cc.coffeencode.forum.post';
const replyCollection = 'cc.coffeencode.forum.reply';
const voteCollection = 'cc.coffeencode.forum.vote';
const moderationCollection = 'cc.coffeencode.forum.moderation';
const constellationUrl = 'https://constellation.microcosm.blue/xrpc/blue.microcosm.links.getBacklinks';
const pageLimit = 50;
const recordLimit = 500;

type AtRecord = {
  uri?: string;
  cid?: string;
  value?: Record<string, unknown>;
};

type Backlink = { did: string; collection: string; rkey: string };
type BacklinkPage = { records?: Backlink[]; cursor?: string };
type ForumConfig = {
  name: string;
  description?: string;
  moderators: string[];
  rules: Array<{ title: string; description?: string }>;
  tags: string[];
  uri: string;
};
export type ForumPost = {
  uri: string;
  cid: string;
  rkey: string;
  authorDid: string;
  handle: string;
  name: string;
  avatar?: string;
  title: string;
  content: string;
  createdAt: string;
  tags: string[];
  images: Array<{ cid: string; alt: string }>;
  pds: string;
  score: number;
};
export type ForumReply = {
  uri: string;
  cid: string;
  authorDid: string;
  handle: string;
  name: string;
  avatar?: string;
  parentUri: string;
  content: string;
  createdAt: string;
  images: Array<{ cid: string; alt: string }>;
  pds: string;
  score: number;
};
export type ModerationState = { pinned: boolean; locked: boolean; hidden: boolean };
type ModerationRecord = {
  did: string;
  subjectUri: string;
  action: string;
  createdAt: string;
  uri: string;
};

const headers = {
  Accept: 'application/json',
  'User-Agent': 'CoffeeAndCode (coffeencode.cc; @coffeencode.bsky.social)',
};

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function validDid(value: unknown): value is string {
  return typeof value === 'string' && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(value);
}

function validAtUri(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= 2048
    && /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9._:-]+\/[a-zA-Z0-9._~:-]+$/.test(value);
}

function validRkey(value: string) {
  return /^[a-zA-Z0-9._~:-]{1,512}$/.test(value);
}

function stringArray(value: unknown, maximum: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, maximum);
}

const markdownRenderCache = new Map<string, string>();
const MARKDOWN_RENDER_CACHE_LIMIT = 150;
// Long-form posts can be hundreds of kilobytes; caching many of those in a
// reused isolate would trade a small CPU saving for a large memory footprint.
const MARKDOWN_RENDER_CACHE_ENTRY_CHARS = 20_000;

function renderMarkdown(value: string) {
  // Rendering and sanitizing every card on the forum index is pure CPU work
  // with a deterministic result. Keep a small isolate-local LRU-style cache;
  // edited posts naturally use a different key because their markdown changed.
  const cached = markdownRenderCache.get(value);
  if (cached !== undefined) {
    markdownRenderCache.delete(value);
    markdownRenderCache.set(value, cached);
    return cached;
  }
  const html = marked.parse(value);
  if (typeof html !== 'string') throw new Error('Markdown renderer returned an unexpected result.');
  const rendered = sanitizeHtml(html, {
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags,
      'h1', 'h2', 'h3', 'h4', 'img', 'pre', 'code', 'hr', 'del',
    ],
    allowedAttributes: {
      a: ['href', 'name', 'target', 'rel'],
      img: ['src', 'alt', 'title'],
      code: ['class'],
      pre: ['class'],
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', { rel: 'nofollow noopener noreferrer', target: '_blank' }),
    },
  });
  if (value.length <= MARKDOWN_RENDER_CACHE_ENTRY_CHARS && rendered.length <= MARKDOWN_RENDER_CACHE_ENTRY_CHARS * 2) {
    markdownRenderCache.set(value, rendered);
    if (markdownRenderCache.size > MARKDOWN_RENDER_CACHE_LIMIT) {
      markdownRenderCache.delete(markdownRenderCache.keys().next().value!);
    }
  }
  return rendered;
}

async function getRecord(pds: string, did: string, collection: string, rkey: string): Promise<AtRecord | undefined> {
  const url = new URL(`${pds}/xrpc/com.atproto.repo.getRecord`);
  url.searchParams.set('repo', did);
  url.searchParams.set('collection', collection);
  url.searchParams.set('rkey', rkey);
  const response = await fetch(url, { redirect: 'manual', headers, signal: AbortSignal.timeout(5000) });
  if (response.status === 400 || response.status === 404) return undefined;
  if (!response.ok) throw new Error(`AT Protocol record lookup returned ${response.status}`);
  return await response.json() as AtRecord;
}

type CachedAuthor = { pds: string; profile: { handle: string; displayName?: string; avatar?: string } | null };

async function resolveAuthor(did: string, fallbackPds: string): Promise<CachedAuthor> {
  // Both underlying lookups already use the shared edge/memory caches, so
  // adding a second KV read and write around this pair costs latency without
  // meaningfully extending the cache lifetime.
  const [pds, profile] = await Promise.all([
    getPdsEndpoint(did, fallbackPds),
    fetchAuthorProfile(did, fallbackPds),
  ]);
  return { pds, profile: profile || null };
}

export type { ForumConfig };
export async function getForumConfig(fallbackPds: string): Promise<ForumConfig | undefined> {
  return getEdgeCachedValue('forum-config', `${forumConfigUri}\n${fallbackPds}`, 120, () =>
    getForumConfigUncached(fallbackPds));
}

async function getForumConfigUncached(fallbackPds: string): Promise<ForumConfig | undefined> {
  const pds = await getPdsEndpoint(forumConfigDid, fallbackPds);
  const record = await getRecord(pds, forumConfigDid, forumCollection, 'self');
  const value = record?.value;
  if (!value || typeof value.name !== 'string' || !value.name.trim()) return undefined;

  const moderators = stringArray(value.moderators, 50).filter(validDid);
  if (!moderators.some((did) => did.toLowerCase() === forumConfigDid.toLowerCase())) moderators.unshift(forumConfigDid);
  const rules = Array.isArray(value.rules)
    ? value.rules.flatMap((rule) => {
        if (!rule || typeof rule !== 'object' || !('title' in rule) || typeof rule.title !== 'string') return [];
        const description = 'description' in rule && typeof rule.description === 'string' ? rule.description : undefined;
        return [{ title: rule.title, description }];
      }).slice(0, 20)
    : [];
  return {
    name: value.name.trim().slice(0, 64),
    description: typeof value.description === 'string' ? value.description.slice(0, 20000) : undefined,
    moderators,
    rules,
    tags: stringArray(value.tags, 50).map((tag) => tag.slice(0, 32)),
    uri: forumConfigUri,
  };
}

export async function isForumModerator(identifier: string, fallbackPds: string): Promise<boolean> {
  const did = await resolveAtprotoIdentifier(identifier);
  if (!did) return false;
  const config = await getForumConfig(fallbackPds);
  if (!config) throw new Error('The forum configuration is unavailable.');
  return config.moderators.some((moderatorDid) => moderatorDid.toLowerCase() === did.toLowerCase());
}

async function getBacklinks(subject: string, source: string): Promise<Backlink[]> {
  // Forum index pages fan out into one Constellation request per hundred
  // records. A short shared cache collapses simultaneous page views while
  // keeping newly posted threads visible within a few seconds.
  return getEdgeCachedValue('forum-backlinks', `${subject}\n${source}`, 10, () =>
    getBacklinksUncached(subject, source));
}

async function getBacklinksUncached(subject: string, source: string): Promise<Backlink[]> {
  const records: Backlink[] = [];
  let cursor: string | undefined;
  while (records.length < recordLimit) {
    const url = new URL(constellationUrl);
    url.searchParams.set('subject', subject);
    url.searchParams.set('source', source);
    url.searchParams.set('limit', '100');
    if (cursor) url.searchParams.set('cursor', cursor);
    const response = await fetch(url, { redirect: 'manual', headers, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`Forum index lookup returned ${response.status}`);
    const page = await response.json() as BacklinkPage;
    records.push(...(page.records || []).filter((item) =>
      validDid(item.did) && validRkey(item.rkey) && typeof item.collection === 'string'));
    if (!page.cursor || page.cursor === cursor || !page.records?.length) break;
    cursor = page.cursor;
  }
  return records.slice(0, recordLimit);
}

export async function fetchModerations(config: ForumConfig, fallbackPds: string): Promise<ModerationRecord[]> {
  return getEdgeCachedValue('forum-moderations', `${config.uri}\n${fallbackPds}`, 10, () =>
    fetchModerationsUncached(config, fallbackPds));
}

async function fetchModerationsUncached(config: ForumConfig, fallbackPds: string): Promise<ModerationRecord[]> {
  const backlinks = await getBacklinks(config.uri, `${moderationCollection}:forum`);
  const allowed = new Set(config.moderators.map((did) => did.toLowerCase()));
  const records: ModerationRecord[] = [];
  for (let offset = 0; offset < backlinks.length; offset += 8) {
    const batch = backlinks.slice(offset, offset + 8);
    const results = await Promise.all(batch.map(async (item) => {
      if (!allowed.has(item.did.toLowerCase())) return undefined;
      try {
        const pds = await getPdsEndpoint(item.did, fallbackPds);
        const record = await getRecord(pds, item.did, moderationCollection, item.rkey);
        const value = record?.value;
        const subjectUri = value?.subject && typeof value.subject === 'object'
          ? (value.subject as { uri?: unknown }).uri
          : undefined;
        const createdAt = value?.createdAt;
        if (value?.forum !== config.uri || !validAtUri(subjectUri)
          || typeof value.action !== 'string' || typeof createdAt !== 'string'
          || !Number.isFinite(Date.parse(createdAt))) return undefined;
        return {
          did: item.did,
          subjectUri,
          action: value.action,
          createdAt,
          uri: record?.uri || `at://${item.did}/${moderationCollection}/${item.rkey}`,
        };
      } catch (error) {
        console.error(`Could not read forum moderation record ${item.did}/${item.rkey}:`, error);
        return undefined;
      }
    }));
    records.push(...results.filter((item): item is ModerationRecord => !!item));
  }
  return records.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.uri.localeCompare(b.uri));
}

export function moderationStates(records: ModerationRecord[]) {
  const states = new Map<string, ModerationState>();
  const removed = new Set<string>();
  for (const record of records) {
    const state = states.get(record.subjectUri) || { pinned: false, locked: false, hidden: false };
    if (record.action === 'pin') state.pinned = true;
    if (record.action === 'unpin') state.pinned = false;
    if (record.action === 'lock') state.locked = true;
    if (record.action === 'unlock') state.locked = false;
    if (record.action === 'hide') state.hidden = true;
    if (record.action === 'unhide') state.hidden = false;
    if (record.action === 'remove') removed.add(record.subjectUri);
    if (removed.has(record.subjectUri)) state.hidden = true;
    states.set(record.subjectUri, state);
  }
  return states;
}

export async function readPost(
  did: string,
  rkey: string,
  fallbackPds: string,
  expectedForum: string,
  includeScore = false,
  env?: Env,
): Promise<ForumPost | undefined> {
  // Most forum page loads reread the same immutable-ish post records from many
  // independent PDSes. Cache each record briefly; new posts are unaffected
  // because they are not yet in this cache, while edits/deletes converge within
  // a minute.
  const post = await getEdgeCachedValue('forum-post', `${did}\n${rkey}\n${expectedForum}\n${includeScore ? 'score' : 'plain'}`, 60, () =>
    readPostUncached(did, rkey, fallbackPds, expectedForum, includeScore, env));
  // List handlers replace `score` after sorting. Never mutate the object held
  // by the isolate memory cache or one page's score can leak into another view.
  return post ? { ...post } : post;
}

async function readPostUncached(
  did: string,
  rkey: string,
  fallbackPds: string,
  expectedForum: string,
  includeScore = false,
  env?: Env,
): Promise<ForumPost | undefined> {
  const { pds, profile } = await resolveAuthor(did, fallbackPds);
  const record = await getRecord(pds, did, postCollection, rkey);
  const value = record?.value;
  const uri = record?.uri || `at://${did}/${postCollection}/${rkey}`;
  if (!value || value.forum !== expectedForum || !validAtUri(uri) || !record?.cid || typeof value.title !== 'string'
    || !value.title.trim() || typeof value.content !== 'string'
    || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) return undefined;

  const score = includeScore ? await getVoteScore(uri, fallbackPds, env) : 0;
  if (!profile) return undefined;
  const images = Array.isArray(value.images)
    ? value.images.flatMap((image) => {
        if (!image || typeof image !== 'object' || !('image' in image)) return [];
        const blob = (image as { image?: { ref?: { $link?: unknown } }; alt?: unknown });
        return typeof blob.image?.ref?.$link === 'string' && typeof blob.alt === 'string'
          ? [{ cid: blob.image.ref.$link, alt: blob.alt }]
          : [];
      }).slice(0, 10)
    : [];
  return {
    uri,
    cid: record.cid,
    rkey,
    authorDid: did,
    handle: profile.handle,
    name: profile.displayName || profile.handle,
    avatar: profile.avatar ? proxyAvatarUrl(profile.avatar, 'avatar_thumb') : undefined,
    title: value.title.trim().slice(0, 300),
    content: value.content.slice(0, 300000),
    createdAt: value.createdAt,
    tags: stringArray(value.tags, 8).map((tag) => tag.slice(0, 32)),
    images,
    pds,
    score,
  };
}

export async function getVoteScore(uri: string, fallbackPds: string, env?: Env): Promise<number> {
  const cacheKey = `forum:vote-score:${uri}`;
  if (env) {
    const cached = await env.PUSH_TOKENS.get<number>(cacheKey, 'json').catch(() => null);
    if (typeof cached === 'number') return cached;
  }
  const backlinks = await getBacklinks(uri, `${voteCollection}:subject.uri`);
  const byAuthor = new Map<string, { direction: string; createdAt: string }>();
  for (let offset = 0; offset < backlinks.length; offset += 8) {
    const batch = backlinks.slice(offset, offset + 8);
    const results = await Promise.all(batch.map(async (item) => {
      try {
        const pds = await getPdsEndpoint(item.did, fallbackPds);
        const record = await getRecord(pds, item.did, voteCollection, item.rkey);
        const value = record?.value;
        const subject = value?.subject && typeof value.subject === 'object'
          ? (value.subject as { uri?: unknown }).uri
          : undefined;
        if (subject !== uri || (value?.direction !== 'up' && value?.direction !== 'down')
          || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) return undefined;
        return { did: item.did, direction: value.direction, createdAt: value.createdAt };
      } catch (error) {
        console.error(`Could not read forum vote record ${item.did}/${item.rkey}:`, error);
        return undefined;
      }
    }));
    for (const result of results) {
      if (!result) continue;
      const current = byAuthor.get(result.did);
      if (!current || current.createdAt <= result.createdAt) {
        byAuthor.set(result.did, { direction: result.direction, createdAt: result.createdAt });
      }
    }
  }
  const score = [...byAuthor.values()].reduce((total, vote) => total + (vote.direction === 'up' ? 1 : -1), 0);
  // Vote records are immutable, but a new vote can arrive; the short TTL bounds staleness.
  if (env) await env.PUSH_TOKENS.put(cacheKey, JSON.stringify(score), { expirationTtl: 2 * 60 }).catch(() => {});
  return score;
}

export async function listForumPosts(config: ForumConfig, fallbackPds: string, env?: Env): Promise<ForumPost[]> {
  const backlinks = await getBacklinks(config.uri, `${postCollection}:forum`);
  const posts: ForumPost[] = [];
  for (let offset = 0; offset < backlinks.length; offset += 8) {
    const batch = backlinks.slice(offset, offset + 8);
    const results = await Promise.all(batch.map((item) => readPost(item.did, item.rkey, fallbackPds, config.uri, false, env)));
    posts.push(...results.filter((item): item is ForumPost => !!item));
  }
  return posts;
}

export async function listReplies(postUri: string, fallbackPds: string, env?: Env): Promise<ForumReply[]> {
  const backlinks = await getBacklinks(postUri, `${replyCollection}:root.uri`);
  const replies: ForumReply[] = [];
  for (let offset = 0; offset < backlinks.length; offset += 8) {
    const batch = backlinks.slice(offset, offset + 8);
    const results = await Promise.all(batch.map(async (item): Promise<ForumReply | undefined> => {
      try {
        const { pds, profile } = await resolveAuthor(item.did, fallbackPds);
        const record = await getRecord(pds, item.did, replyCollection, item.rkey);
        const value = record?.value;
        const uri = record?.uri || `at://${item.did}/${replyCollection}/${item.rkey}`;
        const root = value?.root && typeof value.root === 'object' ? (value.root as { uri?: unknown }).uri : undefined;
        const parent = value?.parent && typeof value.parent === 'object' ? (value.parent as { uri?: unknown }).uri : undefined;
        if (!record?.cid || !validAtUri(uri) || root !== postUri || !validAtUri(parent)
          || typeof value?.content !== 'string' || typeof value.createdAt !== 'string'
          || !Number.isFinite(Date.parse(value.createdAt))) return undefined;
        if (!profile) return undefined;
        const images = Array.isArray(value.images)
          ? value.images.flatMap((image) => {
              if (!image || typeof image !== 'object' || !('image' in image)) return [];
              const blob = image as { image?: { ref?: { $link?: unknown } }; alt?: unknown };
              return typeof blob.image?.ref?.$link === 'string' && typeof blob.alt === 'string'
                ? [{ cid: blob.image.ref.$link, alt: blob.alt }]
                : [];
            }).slice(0, 4)
          : [];
        return {
          uri,
          cid: record.cid,
          authorDid: item.did,
          handle: profile.handle,
          name: profile.displayName || profile.handle,
          avatar: profile.avatar ? proxyAvatarUrl(profile.avatar, 'avatar_thumb') : undefined,
          parentUri: parent,
          content: value.content.slice(0, 100000),
          createdAt: value.createdAt,
          images,
          pds,
          score: await getVoteScore(uri, fallbackPds, env),
        };
      } catch (error) {
        console.error(`Could not read forum reply record ${item.did}/${item.rkey}:`, error);
        return undefined;
      }
    }));
    replies.push(...results.filter((item): item is ForumReply => !!item));
  }
  return replies.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.uri.localeCompare(b.uri));
}

function imageMarkup(images: Array<{ cid: string; alt: string }>, did: string, pds: string) {
  if (!images.length) return '';
  return `<div class="forum-images">${images.map(({ cid, alt }) => {
    const source = proxyImageUrl(`${pds}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${encodeURIComponent(cid)}`, pds, 'feed_medium');
    return `<figure><img src="${escapeHtml(source)}" alt="${escapeHtml(alt)}" loading="lazy"><figcaption>${escapeHtml(alt)}</figcaption></figure>`;
  }).join('')}</div>`;
}

function voteControls(subject: { uri: string; cid: string }, score: number) {
  return `<div class="forum-votes" data-forum-vote data-subject-uri="${escapeHtml(subject.uri)}" data-subject-cid="${escapeHtml(subject.cid)}">
    <button type="button" data-vote="up" aria-label="Upvote"><i class="fa-solid fa-arrow-up" aria-hidden="true"></i></button>
    <span data-vote-score>${score}</span>
    <button type="button" data-vote="down" aria-label="Downvote"><i class="fa-solid fa-arrow-down" aria-hidden="true"></i></button>
  </div>`;
}

function moderatorControls(uri: string, cid: string, forumUri: string, state: ModerationState, moderators: string[]) {
  const options = [
    ['pin', state.pinned ? 'Unpin' : 'Pin'],
    ['lock', state.locked ? 'Unlock replies' : 'Lock replies'],
    ['hide', state.hidden ? 'Unhide' : 'Hide'],
    ['remove', 'Remove'],
  ] as const;
  return `<div class="forum-moderation" data-forum-moderation data-forum-uri="${escapeHtml(forumUri)}" data-subject-uri="${escapeHtml(uri)}" data-subject-cid="${escapeHtml(cid)}" data-moderators="${escapeHtml(moderators.join(','))}" data-pinned="${state.pinned}" data-locked="${state.locked}" data-hidden="${state.hidden}">
    ${options.map(([action, label]) => `<button type="button" data-moderation-action="${action}">${label}</button>`).join('')}
  </div>`;
}

function formatDate(value: string) {
  return new Date(value).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

function errorPage(c: Parameters<typeof renderLayout>[0], title: string, message: string, status: 404 | 502 | 503) {
  return c.html(renderLayout(c, title, `
    <section class="not-found"><h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p><a class="read-link" href="/">Back to Coffee &amp; Code</a></section>
  `), status);
}

async function configOrResponse(c: Parameters<typeof renderLayout>[0]) {
  try {
    const config = await getForumConfig(c.env.OWNER_PDS);
    if (!config) {
      return {
        response: errorPage(c, 'Forum unavailable', 'The forum configuration could not be found. Please try again later.', 503),
      };
    }
    return { config };
  } catch (error) {
    console.error('Could not load the forum configuration:', error);
    return { response: errorPage(c, 'Forum unavailable', 'The forum configuration could not be loaded. Please try again later.', 502) };
  }
}

forum.get('/', async (c) => {
  const setup = await configOrResponse(c);
  if (setup.response) return setup.response;
  const config = setup.config;
  if (!config) return errorPage(c, 'Forum unavailable', 'Forum configuration is missing.', 503);

  const queryTag = (c.req.query('tag') || '').trim().slice(0, 32);
  const query = (c.req.query('q') || '').trim().slice(0, 200);
  const sort = c.req.query('sort') === 'top' ? 'top' : 'new';
  const page = Math.max(1, Number(c.req.query('page')) || 1);
  let posts: ForumPost[];
  let states: Map<string, ModerationState>;
  try {
    const [allPosts, moderations] = await Promise.all([
      listForumPosts(config, c.env.OWNER_PDS, c.env),
      fetchModerations(config, c.env.OWNER_PDS),
    ]);
    states = moderationStates(moderations);
    posts = allPosts.filter((post) => {
      const state = states.get(post.uri);
      const matchesTag = !queryTag || post.tags.some((tag) => tag.toLowerCase() === queryTag.toLowerCase());
      const searchText = `${post.title}\n${post.content}\n${post.tags.join(' ')}`.toLowerCase();
      return !state?.hidden && matchesTag && (!query || searchText.includes(query.toLowerCase()));
    });
    posts.sort((a, b) => Number(Boolean(states.get(b.uri)?.pinned)) - Number(Boolean(states.get(a.uri)?.pinned))
      || b.createdAt.localeCompare(a.createdAt));
    const toScore = sort === 'top' ? posts : posts.slice((page - 1) * pageLimit, page * pageLimit);
    for (let offset = 0; offset < toScore.length; offset += 8) {
      const batch = toScore.slice(offset, offset + 8);
      const scores = await Promise.all(batch.map((post) => getVoteScore(post.uri, c.env.OWNER_PDS, c.env)));
      batch.forEach((post, index) => { post.score = scores[index]; });
    }
  } catch (error) {
    console.error('Could not load forum posts:', error);
    return errorPage(c, 'Forum unavailable', 'Forum posts could not be loaded right now. Please try again later.', 502);
  }

  posts.sort((a, b) => {
    const aPinned = states.get(a.uri)?.pinned ? 1 : 0;
    const bPinned = states.get(b.uri)?.pinned ? 1 : 0;
    return bPinned - aPinned
      || (sort === 'top' ? b.score - a.score : 0)
      || b.createdAt.localeCompare(a.createdAt);
  });
  const pagePosts = posts.slice((page - 1) * pageLimit, page * pageLimit);
  const postCards = pagePosts.map((post) => {
    const state = states.get(post.uri) || { pinned: false, locked: false, hidden: false };
    const tags = post.tags.map((tag) => `<a href="/forum?tag=${encodeURIComponent(tag)}">${escapeHtml(tag)}</a>`).join('');
    return `<article class="forum-post-card" data-block-author-did="${escapeHtml(post.authorDid)}">
      <div class="forum-post-card__byline">${post.avatar ? `<img src="${escapeHtml(post.avatar)}" alt="" width="34" height="34">` : ''}
        <a href="/user/${encodeURIComponent(post.handle)}">${escapeHtml(post.name)}</a><time datetime="${escapeHtml(post.createdAt)}">${escapeHtml(formatDate(post.createdAt))}</time>
        ${state.pinned ? '<span class="forum-badge">Pinned</span>' : ''}</div>
      <h2><a href="/forum/${encodeURIComponent(post.handle)}/${encodeURIComponent(post.rkey)}">${escapeHtml(post.title)}</a></h2>
      <div class="prose forum-post-card__excerpt">${renderMarkdown(post.content.slice(0, 520))}</div>
      <div class="forum-post-card__footer">${voteControls(post, post.score)}<span>${tags}</span></div>
      ${moderatorControls(post.uri, post.cid, config.uri, state, config.moderators)}
    </article>`;
  }).join('');
  const requestUrl = new URL(c.req.url);
  const body = `
    <section class="forum-page">
      <header class="forum-header">
        <h1>${escapeHtml(config.name)}</h1>
        ${config.description ? `<div class="prose forum-description">${renderMarkdown(config.description)}</div>` : ''}
      </header>
      ${config.rules.length ? `<aside class="forum-rules"><h2>Community rules</h2><ol>${config.rules.map((rule) => `<li><strong>${escapeHtml(rule.title)}</strong>${rule.description ? `<p>${escapeHtml(rule.description)}</p>` : ''}</li>`).join('')}</ol></aside>` : ''}
      <div class="forum-index-actions"><a class="login-button" href="/forum/create">Start a discussion</a></div>
      ${renderSearchBar({
        action: '/forum',
        label: 'Search discussions',
        placeholder: 'Search discussions by title, text, or topic',
        query,
        className: 'forum-search-bar',
        selects: [
          {
            name: 'tag',
            label: 'Topic',
            value: queryTag,
            options: [{ value: '', label: 'All' }, ...config.tags.map((tag) => ({ value: tag, label: tag }))],
          },
          {
            name: 'sort',
            label: 'Order',
            value: sort,
            defaultValue: 'new',
            options: [{ value: 'new', label: 'Newest' }, { value: 'top', label: 'Top' }],
          },
        ],
      })}
      <div class="section-heading"><span>Discussions</span><span>${posts.length}</span></div>
      ${postCards ? `<div class="forum-post-list">${postCards}</div>` : '<p class="empty-state">No discussions yet. Be the first to post.</p>'}
      ${posts.length > page * pageLimit ? `<a class="read-link forum-next-page" href="${escapeHtml(`${requestUrl.pathname}?${new URLSearchParams({ ...(query ? { q: query } : {}), ...(queryTag ? { tag: queryTag } : {}), sort, page: String(page + 1) })}`)}">Older discussions <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>` : ''}
    </section>`;
  const pageUrl = new URL('/forum', c.req.url).toString();
  const ogImage = new URL('/og/forum/og.png', c.req.url).toString();
  const description = config.description || `Community discussions at ${config.name}.`;
  const metaTags = `<meta name="description" content="${escapeHtml(description)}"><meta property="og:title" content="${escapeHtml(config.name)} — Forum"><meta property="og:description" content="${escapeHtml(description)}"><meta property="og:type" content="website"><meta property="og:url" content="${escapeHtml(pageUrl)}"><meta property="og:image" content="${escapeHtml(ogImage)}"><meta property="og:image:type" content="image/png"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${escapeHtml(config.name)} — Forum"><meta name="twitter:description" content="${escapeHtml(description)}"><meta name="twitter:image" content="${escapeHtml(ogImage)}"><link rel="canonical" href="${escapeHtml(pageUrl)}">`;
  return c.html(renderLayout(c, `${config.name} Forum`, body, metaTags, undefined, false, { forum: true }));
});

forum.get('/create', async (c) => {
  const setup = await configOrResponse(c);
  if (setup.response) return setup.response;
  const config = setup.config;
  if (!config) return errorPage(c, 'Forum unavailable', 'Forum configuration is missing.', 503);
  const body = `
    <section class="forum-page forum-create-page" aria-labelledby="forum-create-title">
      <a class="read-link forum-back-link" href="/forum"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i> Back to forum</a>
      <header class="forum-header">
        <h1 id="forum-create-title">Start a discussion</h1>
        <p class="forum-create-intro">Share a project, ask a question, or start a conversation with the community.</p>
      </header>
      <form class="archive-search forum-editor forum-composer-ui" data-forum-post data-forum-uri="${escapeHtml(config.uri)}">
        <p class="forum-status" data-forum-status role="status"></p>
        <div class="forum-composer-ui__card">
          <span class="forum-composer-ui__avatar"><img data-composer-avatar alt="" hidden><i class="fa-solid fa-user" data-composer-avatar-icon aria-hidden="true"></i></span>
          <div class="forum-composer-ui__body">
            <input class="forum-composer-ui__title" type="text" name="title" maxlength="300" placeholder="Title your discussion" required aria-label="Title">
            <textarea name="content" rows="5" maxlength="100000" placeholder="Share a project, ask a question, or start a conversation…" required aria-label="Your post" data-autogrow></textarea>
            <div class="forum-composer-ui__attachments" data-attachments hidden></div>
            <label class="forum-composer-ui__alts" data-alt-field hidden>Alt text — one line per image
              <textarea name="imageAlts" rows="2" placeholder="Describe each image for readers using assistive technology"></textarea>
            </label>
          </div>
        </div>
        <div class="forum-composer-ui__toolbar">
          <label class="forum-composer-ui__tool" title="Add images" aria-label="Add images">
            <i class="fa-regular fa-image" aria-hidden="true"></i>
            <input type="file" name="images" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>
            <span class="forum-composer-ui__count" data-image-count hidden></span>
          </label>
          <label class="forum-composer-ui__tags">
            <i class="fa-solid fa-tag" aria-hidden="true"></i>
            <input type="text" name="tags" list="forum-create-tags" maxlength="256" placeholder="Topics" aria-label="Topics (comma-separated)">
            <datalist id="forum-create-tags">${config.tags.map((tag) => `<option value="${escapeHtml(tag)}">`).join('')}</datalist>
          </label>
          <span class="forum-composer-ui__hint">Markdown supported</span>
          <button type="submit" class="forum-composer-ui__post">Post</button>
        </div>
      </form>
    </section>`;
  const metaTags = `<meta name="description" content="Start a discussion in ${escapeHtml(config.name)}."><meta property="og:title" content="Start a discussion — ${escapeHtml(config.name)}"><meta property="og:type" content="website">`;
  return c.html(renderLayout(c, 'Start a Discussion', body, metaTags, undefined, false, { forum: true }));
});

forum.get('/:handle/:rkey', async (c) => {
  const handle = c.req.param('handle');
  const rkey = c.req.param('rkey');
  if (!validRkey(rkey)) return errorPage(c, 'Post not found', 'That forum post does not exist.', 404);
  const setup = await configOrResponse(c);
  if (setup.response) return setup.response;
  const config = setup.config;
  if (!config) return errorPage(c, 'Forum unavailable', 'Forum configuration is missing.', 503);

  let authorDid: string | undefined;
  try {
    authorDid = await resolveAtprotoIdentifier(handle);
  } catch (error) {
    console.error('Could not resolve forum post author:', error);
    return errorPage(c, 'Forum unavailable', 'The post author could not be reached. Please try again later.', 502);
  }
  if (!authorDid) return errorPage(c, 'Post not found', 'That forum post does not exist.', 404);

  let post: ForumPost | undefined;
  let replies: ForumReply[] = [];
  let states: Map<string, ModerationState>;
  try {
    const [candidate, moderations] = await Promise.all([
      readPost(authorDid, rkey, c.env.OWNER_PDS, config.uri, true, c.env),
      fetchModerations(config, c.env.OWNER_PDS),
    ]);
    if (candidate) post = candidate;
    states = moderationStates(moderations);
    if (post) replies = await listReplies(post.uri, c.env.OWNER_PDS, c.env);
  } catch (error) {
    console.error(`Could not load forum thread ${authorDid}/${rkey}:`, error);
    return errorPage(c, 'Forum unavailable', 'This discussion could not be loaded. Please try again later.', 502);
  }
  if (!post) return errorPage(c, 'Post not found', 'That forum post does not exist.', 404);
  const rootState = states.get(post.uri) || { pinned: false, locked: false, hidden: false };
  if (rootState.hidden) return errorPage(c, 'Post unavailable', 'This discussion is no longer available.', 404);
  const canonicalHandle = post.handle;
  if (handle !== canonicalHandle) return c.redirect(`/forum/${encodeURIComponent(canonicalHandle)}/${encodeURIComponent(rkey)}`, 301);

  const replyByParent = new Map<string, ForumReply[]>();
  const visibleReplyCount = replies.filter((reply) => !states.get(reply.uri)?.hidden).length;
  for (const reply of replies) {
    const parentState = states.get(reply.uri);
    if (parentState?.hidden) continue;
    const children = replyByParent.get(reply.parentUri) || [];
    children.push(reply);
    replyByParent.set(reply.parentUri, children);
  }
  const renderReplies = (parentUri: string, depth: number, ancestors: Set<string>): string => {
    if (depth > 12) return '';
    return (replyByParent.get(parentUri) || []).map((reply) => {
      if (ancestors.has(reply.uri)) return '';
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(reply.uri);
      const children = renderReplies(reply.uri, depth + 1, nextAncestors);
      const replyState = states.get(reply.uri) || { pinned: false, locked: false, hidden: false };
      return `<article class="forum-reply" id="reply-${encodeURIComponent(reply.uri)}" data-block-author-did="${escapeHtml(reply.authorDid)}" style="--reply-depth:${Math.min(depth, 5)}">
        <header><a href="/user/${encodeURIComponent(reply.handle)}">${escapeHtml(reply.name)}</a><time datetime="${escapeHtml(reply.createdAt)}">${escapeHtml(formatDate(reply.createdAt))}</time></header>
        <div class="prose">${renderMarkdown(reply.content)}</div>${imageMarkup(reply.images, reply.authorDid, reply.pds)}
        ${voteControls(reply, reply.score)}${moderatorControls(reply.uri, reply.cid, config.uri, replyState, config.moderators)}
        ${!rootState.locked ? `<button type="button" class="forum-reply-link" data-reply-to="${escapeHtml(reply.uri)}" data-reply-cid="${escapeHtml(reply.cid)}">Reply</button>` : ''}
        ${children ? `<div class="forum-replies">${children}</div>` : ''}
      </article>`;
    }).join('');
  };
  const postPds = await getPdsEndpoint(post.authorDid, c.env.OWNER_PDS);
  const postContent = `<article class="forum-thread" data-forum-thread data-block-author-did="${escapeHtml(post.authorDid)}" data-forum-uri="${escapeHtml(config.uri)}" data-root-uri="${escapeHtml(post.uri)}" data-root-cid="${escapeHtml(post.cid)}" data-locked="${rootState.locked}">
    <a class="read-link" href="/forum"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i> All discussions</a>
    ${rootState.pinned ? '<p class="eyebrow">Pinned discussion</p>' : ''}
    <h1>${escapeHtml(post.title)}</h1>
    <div class="forum-post-card__byline">${post.avatar ? `<img src="${escapeHtml(post.avatar)}" alt="" width="40" height="40">` : ''}
      <a href="/user/${encodeURIComponent(post.handle)}">${escapeHtml(post.name)}</a><time datetime="${escapeHtml(post.createdAt)}">${escapeHtml(formatDate(post.createdAt))}</time></div>
    <div class="prose forum-thread__content">${renderMarkdown(post.content)}</div>
    ${imageMarkup(post.images, post.authorDid, postPds)}
    <div class="forum-post-card__footer">${voteControls(post, post.score)}<span>${post.tags.map((tag) => `<a href="/forum?tag=${encodeURIComponent(tag)}">${escapeHtml(tag)}</a>`).join('')}</span></div>
    ${moderatorControls(post.uri, post.cid, config.uri, rootState, config.moderators)}
    <section class="forum-thread__replies" aria-labelledby="forum-replies-title">
      <div class="section-heading"><span id="forum-replies-title">Replies</span><span>${visibleReplyCount}</span></div>
      ${!rootState.locked ? `<form data-forum-reply class="forum-reply-form forum-composer-ui">
        <p class="forum-status" data-forum-status role="status"></p>
        <div class="forum-composer-ui__card">
          <span class="forum-composer-ui__avatar"><img data-composer-avatar alt="" hidden><i class="fa-solid fa-user" data-composer-avatar-icon aria-hidden="true"></i></span>
          <div class="forum-composer-ui__body">
            <textarea name="content" rows="3" maxlength="30000" placeholder="Write a reply…" required aria-label="Reply" data-autogrow></textarea>
            <div class="forum-composer-ui__attachments" data-attachments hidden></div>
            <label class="forum-composer-ui__alts" data-alt-field hidden>Alt text — one line per image
              <textarea name="imageAlts" rows="2" placeholder="Describe each image for readers using assistive technology"></textarea>
            </label>
          </div>
        </div>
        <div class="forum-composer-ui__toolbar">
          <label class="forum-composer-ui__tool" title="Add images" aria-label="Add images">
            <i class="fa-regular fa-image" aria-hidden="true"></i>
            <input type="file" name="images" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>
            <span class="forum-composer-ui__count" data-image-count hidden></span>
          </label>
          <button type="submit" class="forum-composer-ui__post">Reply</button>
        </div>
      </form>` : '<p class="forum-locked">Replies are locked by a forum moderator.</p>'}
      <div class="forum-replies">${renderReplies(post.uri, 1, new Set([post.uri]))}</div>
    </section>
  </article>`;
  const pageUrl = canonicalUrl(c.req.url);
  // Posts are Markdown; link cards and search snippets want the text, not
  // the syntax (**bold**, image links). The first attached image, if any,
  // becomes the card image, else the forum's own card.
  const plain = toPlainText(post.content, 'text/markdown');
  const threadDescription = plain.length > 160 ? `${plain.slice(0, 160).trimEnd()}…` : plain || `A discussion on the ${config.name} forum.`;
  const firstImage = post.images[0];
  const threadImage = firstImage
    ? proxyImageUrl(`${postPds}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(post.authorDid)}&cid=${encodeURIComponent(firstImage.cid)}`, postPds, 'feed_fullsize')
    : new URL('/og/forum/og.png', c.req.url).toString();
  const metaTags = `<meta name="description" content="${escapeHtml(threadDescription)}"><meta property="og:title" content="${escapeHtml(post.title)}"><meta property="og:description" content="${escapeHtml(threadDescription)}"><meta property="og:type" content="article"><meta property="og:url" content="${escapeHtml(pageUrl)}"><meta property="og:image" content="${escapeHtml(threadImage)}"><meta property="article:published_time" content="${escapeHtml(post.createdAt)}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${escapeHtml(post.title)}"><meta name="twitter:description" content="${escapeHtml(threadDescription)}"><meta name="twitter:image" content="${escapeHtml(threadImage)}"><link rel="canonical" href="${escapeHtml(pageUrl)}">`;
  return c.html(renderLayout(c, post.title, postContent, metaTags, undefined, false, { forum: true }));
});

export async function fetchAuthorForumPosts(
  identifier: string,
  fallbackPds: string,
): Promise<Array<{ uri: string; rkey: string; title: string; content: string; createdAt: string; handle: string }>> {
  const did = await resolveAtprotoIdentifier(identifier);
  if (!did) return [];
  const config = await getForumConfig(fallbackPds);
  if (!config) return [];
  const pds = await getPdsEndpoint(did, fallbackPds);
  const url = new URL(`${pds}/xrpc/com.atproto.repo.listRecords`);
  url.searchParams.set('repo', did);
  url.searchParams.set('collection', postCollection);
  url.searchParams.set('limit', '100');
  const response = await fetch(url, { redirect: 'manual', headers, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Forum profile posts returned ${response.status}`);
  const data = await response.json() as { records?: Array<{ uri?: string; cid?: string; value?: Record<string, unknown> }> };
  const [moderations, candidates] = await Promise.all([
    fetchModerations(config, fallbackPds),
    Promise.all((data.records || []).map(async (record) => {
      const value = record.value;
      if (value?.forum !== config.uri || !validAtUri(record.uri) || !record.cid
        || typeof value.title !== 'string' || typeof value.content !== 'string'
        || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) return undefined;
      return {
        uri: record.uri,
        cid: record.cid,
        rkey: record.uri.split('/').pop() || '',
        title: value.title.trim(),
        content: value.content.slice(0, 300000),
        createdAt: value.createdAt,
        handle: identifier,
      };
    })),
  ]);
  const states = moderationStates(moderations);
  return candidates.filter((post): post is NonNullable<typeof post> => !!post && !states.get(post.uri)?.hidden)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 100);
}

export default forum;
