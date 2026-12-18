import { Hono, type Context } from 'hono';
import { storyAuthorDid, storyBlockAttribute } from '../lib/blocking';
import { Env, StandardDocument } from '../types';
import { renderSearchBar } from '../templates/searchBar';
import { fetchArticles, getPdsEndpoint, isPdsAvailable, fetchAuthorProfile, fetchConfiguredLists, resolveAtprotoIdentifier, proxyImageUrl, proxyAvatarUrl, type ArticlePagination } from '../lib/atproto';
import { searchArticles } from '../lib/search';
import { renderLayout, browserRenderOgImage, browserRunScreenshotUrl, canonicalUrl } from '../templates/layout';
import { toPlainText, descriptionText, hasAuthoredDescription, renderMarkdown, processImages, enhanceHtmlStructure, hydrateBskyPostEmbeds } from '../lib/contentRenderer';
import { checkIpRateLimit } from '../lib/rateLimit';
import { getKvCachedValue } from '../lib/atproto';
import { listDocs, getDoc, renderDocIcons, type DocEntry } from '../lib/docs';
import { routeExternalLinks } from '../lib/externalLinks';
import { externalLinkUrl } from '../lib/externalLinks';
import { renderLegalDocument } from '../lib/legal';
import changelogMarkdown from '../../CHANGELOG.md';
import { isForumModerator } from './forum';
import { USER_PROFILE_COLLECTION, buildUserProfileRecord, validateUserProfileFields } from '../lib/userProfile';

const pages = new Hono<{ Bindings: Env }>();

// The signup and invite endpoints are consumed cross-origin by the app at
// app.coffeencode.cc (web) — the /auth page on this origin never needed CORS,
// so browsers blocked every fetch the app made. These endpoints are already
// public, take no cookies, and authenticate with tickets/tokens in the request
// body, so an open allow-origin exposes nothing extra. invite-code and
// invite-ticket live outside /api/auth/, hence the second pattern.
const socialSignupCors = async (c: Context<{ Bindings: Env }>, next: () => Promise<void>) => {
  if (c.req.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
      },
    });
  }
  await next();
  c.header('Access-Control-Allow-Origin', '*');
};
pages.use('/api/auth/*', socialSignupCors);
pages.use('/api/invite-ticket', socialSignupCors);
pages.use('/api/invite-code', socialSignupCors);

function safeReturnPath(value: unknown) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  try {
    const target = new URL(value, 'https://coffeencode.cc');
    if (target.origin !== 'https://coffeencode.cc' || target.pathname === '/auth') return '/';
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return '/';
  }
}

function safeDriveReturnPath(value: unknown) {
  const fallback = '/docs/app';
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return fallback;
  try {
    const target = new URL(value, 'https://drive.coffeencode.cc');
    if (target.origin !== 'https://drive.coffeencode.cc') return fallback;
    if (target.pathname !== '/docs/app' && !target.pathname.startsWith('/docs/app/')) return fallback;
    return target.pathname;
  } catch {
    return fallback;
  }
}

async function inviteRequestAllowed(c: Context<{ Bindings: Env }>) {
  const ip = c.req.header('CF-Connecting-IP') || 'unknown';
  const bucket = Math.floor(Date.now() / 60_000);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${ip}:${bucket}`));
  const key = `invite-rate:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  const current = await c.env.PUSH_TOKENS.get<{ count?: number }>(key, 'json');
  if ((current?.count || 0) >= 5) return false;
  await c.env.PUSH_TOKENS.put(key, JSON.stringify({ count: (current?.count || 0) + 1 }), { expirationTtl: 120 });
  return true;
}

// Invite tickets are single-use, short-lived tokens that authorize one invite
// code redemption. People creating an account have no sign-in yet, so they
// cannot authenticate with a DID — the ticket is what proves the requester
// went through the signup flow rather than harvesting codes in bulk. Minting
// is strictly rate limited per IP, so the maximum harvest rate drops from
// 300 codes/hour/IP (the old open endpoint) to 30/hour/IP, and hoarded tickets
// expire within minutes.
const INVITE_TICKET_TTL_SECONDS = 15 * 60;
const INVITE_TICKET_RATE_LIMIT = 5;
const INVITE_TICKET_RATE_WINDOW_SECONDS = 10 * 60;

async function inviteTicketMintAllowed(c: Context<{ Bindings: Env }>) {
  const ip = c.req.header('CF-Connecting-IP') || 'unknown';
  const bucket = Math.floor(Date.now() / (INVITE_TICKET_RATE_WINDOW_SECONDS * 1000));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`invite-ticket:${ip}:${bucket}`));
  const key = `invite-ticket-rate:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  const current = await c.env.PUSH_TOKENS.get<{ count?: number }>(key, 'json');
  if ((current?.count || 0) >= INVITE_TICKET_RATE_LIMIT) return false;
  await c.env.PUSH_TOKENS.put(key, JSON.stringify({ count: (current?.count || 0) + 1 }), {
    expirationTtl: INVITE_TICKET_RATE_WINDOW_SECONDS * 2,
  });
  return true;
}

pages.post('/api/invite-ticket', async (c) => {
  if (!(await inviteTicketMintAllowed(c))) {
    return c.json({ error: 'Too many invite requests. Please try again in a few minutes.' }, 429, {
      'Cache-Control': 'no-store',
      'Retry-After': String(INVITE_TICKET_RATE_WINDOW_SECONDS),
    });
  }
  const ticket = crypto.randomUUID();
  await c.env.PUSH_TOKENS.put(`invite-ticket:${ticket}`, JSON.stringify({ createdAt: Date.now() }), {
    expirationTtl: INVITE_TICKET_TTL_SECONDS,
  });
  return c.json({ ticket, expiresInSeconds: INVITE_TICKET_TTL_SECONDS }, 201, { 'Cache-Control': 'no-store' });
});

// Redeem a single-use ticket for one invite code. The ticket is deleted before
// the upstream call so it cannot be replayed even when the invite service is
// down; a failed redemption simply means minting a fresh ticket.
async function redeemInviteTicket(env: Env, ticket: string) {
  const key = `invite-ticket:${ticket}`;
  const record = await env.PUSH_TOKENS.get(key, 'json');
  if (!record) return false;
  await env.PUSH_TOKENS.delete(key);
  return true;
}

pages.get('/notifications', (c) => {
  const body = `
    <section class="notifications-page" data-notifications-page aria-labelledby="notifications-title">
        <h1 id="notifications-title">Notifications</h1>
      <p class="notifications-page__intro">Keep up with new posts from authors and tags you follow, along with activity on your stories.</p>
      <p class="notifications-page__status" data-notifications-status role="status" aria-live="polite">Loading notifications…</p>
      <div class="notifications-page__inbox" data-notifications-inbox hidden>
        <div class="notifications-page__actions"><p data-notifications-read-status></p><div class="notifications-page__action-buttons"><button type="button" class="auth-signout" data-notifications-refresh>Refresh</button></div></div>
        <section aria-labelledby="notifications-unread-title">
          <div class="section-heading"><h2 id="notifications-unread-title">Unread</h2><span data-notifications-unread-count></span></div>
          <ul class="notifications-list" data-notifications-unread></ul>
          <p class="notifications-page__empty" data-notifications-unread-empty hidden>No unread notifications.</p>
        </section>
        <section aria-labelledby="notifications-read-title">
          <div class="section-heading"><h2 id="notifications-read-title">Read</h2><span data-notifications-read-count></span></div>
          <ul class="notifications-list" data-notifications-read></ul>
          <p class="notifications-page__empty" data-notifications-read-empty hidden>No read notifications yet.</p>
        </section>
      </div>
    </section>
    <style>
      .notifications-page { margin: 0 auto; max-width: 860px; }
      .notifications-page h1 { font-family: Lora, serif; font-size: clamp(2.8rem, 7vw, 5rem); letter-spacing: -.04em; line-height: 1.04; margin: 0; }
      .notifications-page__intro { color: var(--muted); font-size: 19px; line-height: 1.55; margin: 20px 0 34px; max-width: 680px; }
      .notifications-page__status, .notifications-page__empty { color: var(--muted); }
      .notifications-page__actions { align-items: center; display: flex; justify-content: space-between; gap: 16px; margin: 0 0 20px; }
      .notifications-page__action-buttons { display: flex; flex-wrap: wrap; gap: 10px; }
      .notifications-page__actions p { color: var(--muted); font-size: 14px; margin: 0; }
      .notifications-page .section-heading { align-items: baseline; }
      .notifications-page .section-heading h2 { font: inherit; font-size: 16px; letter-spacing: .1em; margin: 0; text-transform: uppercase; }
      .notifications-list { list-style: none; margin: 0; padding: 0; width: 100%; }
      .notification-item { align-items: start; border-bottom: 1px solid var(--line); display: grid; gap: 12px; grid-template-columns: 20px 40px minmax(0, 1fr); padding: 18px 4px; width: 100%; }
      .notification-item__icon { color: var(--muted); font-size: 17px; padding-top: 2px; text-align: center; }
      .notification-item__icon--like { color: #ed6b79; }
      .notification-item__avatar { background: var(--paper-deep); border-radius: 50%; height: 40px; object-fit: cover; width: 40px; }
      .notification-item__avatars { display: inline-flex; flex-shrink: 0; }
      .notification-item__avatars .notification-item__avatar { border: 2px solid var(--paper); height: 32px; width: 32px; }
      .notification-item__avatars .notification-item__avatar + .notification-item__avatar { margin-left: -10px; }
      .notification-item__avatar--placeholder { align-items: center; color: var(--muted); display: inline-flex; justify-content: center; }
      .notification-item__content { min-width: 0; }
      .notification-item__summary { line-height: 1.5; margin: 0; }
      .notification-item__actor { color: var(--ink) !important; font-weight: 700; text-decoration: none !important; }
      .notification-item__story { color: var(--accent); text-decoration: underline; text-underline-offset: 3px; }
      .notification-item__text { background: transparent; border: 0; color: var(--muted); margin: 2px 0 0; padding: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
      .notification-item time { color: var(--muted); display: block; font-size: 12px; margin-top: 3px; }
      .notifications-page__inbox > section { margin-top: 36px; }
      @media (max-width: 600px) { .notifications-page h1 { font-size: clamp(2.6rem, 12vw, 4rem); }.notifications-page__actions { align-items: flex-start; flex-direction: column; } }
    </style>`;
  const metaTags = `
    <meta name="description" content="Comments on your Coffee &amp; Code stories and likes on those comments.">
    <meta property="og:title" content="Notifications | Coffee &amp; Code">
    <meta property="og:description" content="Comments and likes on your Coffee &amp; Code stories.">
    <meta property="og:type" content="website">
    <meta property="og:url" content="${new URL(c.req.url).origin}/notifications">
    <link rel="canonical" href="${new URL(c.req.url).origin}/notifications">
  `;
  return c.html(renderLayout(c, 'Notifications', body, metaTags));
});

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Return targets for the social signup bridges: the native app's custom
// scheme, or the web app's root. Exact matches only — these URLs receive
// access tokens, so no open redirects.
const SOCIAL_RETURN_URI_PATTERN = /^(?:(?:witchsky|app\.witchsky|bluesky):\/auth\/social|https:\/\/app\.coffeencode\.cc\/)$/;

type ArchiveStory = Pick<StandardDocument, 'uri' | 'path' | 'title' | 'publishedAt' | 'cover' | 'description' | 'author'>
  & { content?: string; authorDid?: string };
type ArchiveFilters = { q: string; author: string; year: string; sort: 'newest' | 'oldest'; image: boolean };
type ArchivePaginationState = {
  cursors: Record<string, string | null>;
  pending: ArchiveStory[];
  filterKey: string;
};

function renderArchiveStories(posts: ArchiveStory[], pds: string, origin: string) {
  return posts.map((post) => `
    <article class="archive-story${post.cover ? '' : ' archive-story--no-cover'}"${storyBlockAttribute(post)}>
      ${post.cover ? `<a class="archive-story__image" href="${escapeHtml(post.path)}" aria-label="Read ${escapeHtml(post.title || 'Untitled')}">
        <img src="${escapeHtml(proxyImageUrl(post.cover, pds || origin, 'feed_small'))}" alt="" class="story-image" loading="lazy" decoding="async">
      </a>` : ''}
      <div>
        <p class="eyebrow">${escapeHtml(formatDate(post.publishedAt))}</p>
        <h3><a href="${escapeHtml(post.path)}">${escapeHtml(post.title || 'Untitled')}</a></h3>
        ${excerpt(post) ? `<p class="archive-story__dek${dekClass(post)}">${escapeHtml(excerpt(post))}</p>` : ''}
        <span class="article-stats" data-reaction-subject="${escapeHtml(post.uri)}">
          <span class="article-stat" title="Likes"><i class="fa-solid fa-heart" aria-hidden="true"></i><span data-reaction-count="like">—</span></span>
          <span class="article-stat" title="Reposts"><i class="fa-solid fa-retweet" aria-hidden="true"></i><span data-repost-count>—</span></span>
          <span class="article-stat" title="Comments"><i class="fa-regular fa-comment" aria-hidden="true"></i><span data-at-comment-count>—</span></span>
          <span class="article-stat" title="Saves"><i class="fa-regular fa-bookmark" aria-hidden="true"></i><span data-save-count>—</span></span>
          <span class="article-stat" title="Reads"><i class="fa-regular fa-eye" aria-hidden="true"></i><span data-at-view-count>—</span></span>
        </span>
      </div>
      <a href="${escapeHtml(post.path)}" class="read-link">Read story <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>
    </article>`).join('');
}

function archiveFilterKey(filters: ArchiveFilters) {
  return JSON.stringify(filters);
}

function readArchivePagination(value: unknown): ArchivePaginationState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const state = value as Record<string, unknown>;
  if (!state.cursors || typeof state.cursors !== 'object' || Array.isArray(state.cursors)
    || !Array.isArray(state.pending) || state.pending.length > 1000
    || typeof state.filterKey !== 'string' || state.filterKey.length > 2048) return undefined;
  const cursors = state.cursors as Record<string, unknown>;
  if (Object.keys(cursors).length > 32
    || Object.entries(cursors).some(([key, cursor]) => key.length > 512
      || (cursor !== null && (typeof cursor !== 'string' || cursor.length > 2048)))) return undefined;

  const pending: ArchiveStory[] = [];
  for (const value of state.pending) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const story = value as Record<string, unknown>;
    if (typeof story.uri !== 'string' || story.uri.length > 2048
      || !/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/site\.standard\.document\/[a-zA-Z0-9._~:-]+$/.test(story.uri)
      || typeof story.path !== 'string' || !/^\/author\/[^/?#]+\/[^/?#]+$/.test(story.path)
      || typeof story.title !== 'string' || story.title.length > 2000
      || typeof story.publishedAt !== 'string' || !Number.isFinite(Date.parse(story.publishedAt))
      || (story.description !== undefined && (typeof story.description !== 'string' || story.description.length > 180))
      || (story.content !== undefined && (typeof story.content !== 'string' || story.content.length > 800))
      || (story.cover !== undefined && (typeof story.cover !== 'string' || story.cover.length > 4096))
      || (story.authorDid !== undefined && (typeof story.authorDid !== 'string' || story.authorDid.length > 2048 || !/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(story.authorDid)))) return undefined;
    if (typeof story.cover === 'string') {
      try {
        const url = new URL(story.cover, 'https://coffeencode.cc');
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
      } catch {
        return undefined;
      }
    }
    pending.push({
      uri: story.uri,
      path: story.path,
      title: story.title,
      publishedAt: story.publishedAt,
      ...(typeof story.description === 'string' ? { description: story.description } : {}),
      ...(typeof story.content === 'string' ? { content: story.content } : {}),
      ...(typeof story.cover === 'string' ? { cover: story.cover } : {}),
      ...(typeof story.authorDid === 'string' ? { authorDid: story.authorDid } : {}),
    });
  }
  return { cursors: cursors as Record<string, string | null>, pending, filterKey: state.filterKey };
}

pages.post('/api/archive/more', async (c) => {
  let payload: unknown;
  try {
    payload = await c.req.json();
  } catch {
    return c.json({ error: 'The archive continuation is invalid. Reload the page and try again.' }, 400);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return c.json({ error: 'The archive continuation is invalid. Reload the page and try again.' }, 400);
  }
  const request = payload as Record<string, unknown>;
  const state = readArchivePagination(request.state);
  const rawFilters = request.filters;
  if (!state || !rawFilters || typeof rawFilters !== 'object' || Array.isArray(rawFilters)) {
    return c.json({ error: 'The archive continuation is invalid. Reload the page and try again.' }, 400);
  }
  const filterValues = rawFilters as Record<string, unknown>;
  const filters: ArchiveFilters = {
    q: typeof filterValues.q === 'string' ? filterValues.q.trim() : '',
    author: typeof filterValues.author === 'string' ? filterValues.author : '',
    year: typeof filterValues.year === 'string' ? filterValues.year : '',
    sort: filterValues.sort === 'oldest' ? 'oldest' : 'newest',
    image: filterValues.image === true,
  };
  if (filters.q.length > 200
    || (filters.author && !/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(filters.author))
    || (filters.year && !/^\d{4}$/.test(filters.year))) {
    return c.json({ error: 'The archive filters are invalid.' }, 400);
  }
  if (state.filterKey !== archiveFilterKey(filters)) {
    return c.json({ error: 'Apply your updated filters before loading more stories.' }, 409);
  }

  const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
  const nextCursors: NonNullable<ArticlePagination['nextCursors']> = {};
  const allPosts = await fetchArticles(pds, c.env.OWNER_DID, {
    pageSize: 30,
    cursors: state.cursors,
    nextCursors,
  });
  const searchedPosts = filters.q ? searchArticles(allPosts, filters.q) : allPosts;
  const filteredPosts = searchedPosts.filter((post) => {
    if (filters.author && post.author?.did !== filters.author) return false;
    if (filters.year && String(new Date(post.publishedAt).getFullYear()) !== filters.year) return false;
    return !filters.image || Boolean(post.cover);
  });
  const sortStories = (a: ArchiveStory, b: ArchiveStory) => {
    const difference = (Date.parse(a.publishedAt) || 0) - (Date.parse(b.publishedAt) || 0);
    return filters.sort === 'oldest' ? difference : -difference;
  };
  const candidateStories: ArchiveStory[] = [...state.pending, ...filteredPosts.map((post) => ({
    uri: post.uri,
    path: post.path,
    title: post.title,
    publishedAt: post.publishedAt,
    ...(storyAuthorDid(post) ? { authorDid: storyAuthorDid(post) } : {}),
    ...(post.description ? { description: excerpt(post) } : {}),
    ...(post.content ? { content: toPlainText(post.content).slice(0, 600) } : {}),
    ...(post.cover ? { cover: post.cover } : {}),
  }))];
  const uniqueStories = [...new Map(candidateStories.map((post) => [post.uri, post])).values()].sort(sortStories);
  const pageStories = uniqueStories.slice(0, 30);
  const pending = uniqueStories.slice(30);
  const nextState: ArchivePaginationState = {
    cursors: nextCursors,
    pending,
    filterKey: state.filterKey,
  };
  const hasMore = pending.length > 0
    || Object.values(nextCursors).some((cursor) => typeof cursor === 'string' && cursor.length > 0);

  return c.json({
    html: renderArchiveStories(pageStories, pds, new URL(c.req.url).origin),
    count: pageStories.length,
    state: hasMore ? nextState : null,
    hasMore,
  }, 200, { 'Cache-Control': 'no-store' });
});

type GoogleTokenInfo = {
  aud?: unknown;
  iss?: unknown;
  exp?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
  picture?: unknown;
  id?: unknown;
  login?: unknown;
  sub?: unknown;
};

type SignupImage = { bytes: Uint8Array; mimeType: string };

function validSignupEmail(value: string) {
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function normalizeSignupHandle(value: string, domain: string) {
  const suffix = domain.startsWith('.') ? domain : `.${domain}`;
  let handle = value.trim().toLowerCase().replace(/\.$/, '');
  if (handle.endsWith(suffix)) handle = handle.slice(0, -suffix.length);
  // Coffee handles resolve through the handle service, which allows 2–20
  // characters per handle label.
  if (!/^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])$/.test(handle)) return undefined;
  return { local: handle, full: `${handle}${suffix}` };
}

function numberedSignupHandle(baseHandle: string, domain: string, suffixNumber: number) {
  if (suffixNumber === 0) return normalizeSignupHandle(baseHandle, domain);
  const suffix = String(suffixNumber).padStart(2, '0');
  const trimmedBase = baseHandle.slice(0, Math.max(1, 20 - suffix.length)).replace(/-+$/g, '');
  return normalizeSignupHandle(`${trimmedBase}${suffix}`, domain);
}

function googleSignupMappingKey(email: string) {
  return `google-signup:${email.trim().toLowerCase()}`;
}

async function readGoogleSignupMapping(env: Env, email: string) {
  const stored = await env.PUSH_TOKENS.get(googleSignupMappingKey(email));
  if (!stored) return undefined;
  try {
    const parsed = JSON.parse(stored) as { did?: unknown; handle?: unknown };
    if (typeof parsed.did === 'string' && parsed.did.startsWith('did:') && typeof parsed.handle === 'string' && parsed.handle) {
      return { did: parsed.did, handle: parsed.handle };
    }
  } catch {}
  return undefined;
}

function githubSignupMappingKey(githubId: string) {
  return `github-signup:${githubId}`;
}

async function readGithubSignupMapping(env: Env, githubId: string) {
  const stored = await env.PUSH_TOKENS.get(githubSignupMappingKey(githubId));
  if (!stored) return undefined;
  try {
    const parsed = JSON.parse(stored) as { did?: unknown; handle?: unknown };
    if (typeof parsed.did === 'string' && parsed.did.startsWith('did:') && typeof parsed.handle === 'string' && parsed.handle) {
      return { did: parsed.did, handle: parsed.handle };
    }
  } catch {}
  return undefined;
}

function githubTicketKey(ticket: string) {
  return `github-signup-ticket:${ticket}`;
}

function githubOauthStateKey(state: string) {
  return `github-oauth-state:${state}`;
}

function decodeSignupAvatar(value: unknown): SignupImage | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const match = /^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/=]+)$/.exec(value);
  if (!match) throw new Error('Profile photos must be PNG, JPEG, or WebP images.');
  if (value.length > 1_450_000) throw new Error('Profile photos must be smaller than 1 MB.');
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  if (bytes.byteLength > 1_000_000) throw new Error('Profile photos must be smaller than 1 MB.');
  return { bytes, mimeType: `image/${match[1]}` };
}

async function writeAccountRecord(pds: string, accessJwt: string, repo: string, collection: string, record: Record<string, unknown>) {
  const response = await fetch(`${pds}/xrpc/com.atproto.repo.putRecord`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessJwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo, collection, rkey: 'self', record }),
  });
  if (!response.ok) throw new Error(`Could not write ${collection} (${response.status}).`);
}

async function verifyGoogleSignupToken(accessToken: string, clientId: string): Promise<GoogleTokenInfo> {
  const tokenUrl = new URL('https://oauth2.googleapis.com/tokeninfo');
  tokenUrl.searchParams.set('access_token', accessToken);
  const tokenResponse = await fetch(tokenUrl, { headers: { Accept: 'application/json' } });
  if (!tokenResponse.ok) throw new Error('Google sign-in could not be verified. Please try again.');
  const tokenInfo = await tokenResponse.json() as {
    aud?: unknown; scope?: unknown; expires_in?: unknown; email_verified?: unknown;
  };
  const expiresIn = typeof tokenInfo.expires_in === 'string' || typeof tokenInfo.expires_in === 'number'
    ? Number(tokenInfo.expires_in)
    : 0;
  const scopes = new Set(typeof tokenInfo.scope === 'string' ? tokenInfo.scope.split(/\s+/) : []);
  const hasEmailScope = scopes.has('email') || scopes.has('https://www.googleapis.com/auth/userinfo.email');
  const hasProfileScope = scopes.has('profile') || scopes.has('https://www.googleapis.com/auth/userinfo.profile');
  if (tokenInfo.aud !== clientId || !expiresIn || expiresIn <= 0 || !hasEmailScope || !hasProfileScope) {
    throw new Error('Google sign-in could not be verified. Please try again.');
  }

  const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}` },
  });
  if (!profileResponse.ok) throw new Error('Google did not return that account’s profile. Please try again.');
  const info = await profileResponse.json() as GoogleTokenInfo;
  const emailVerified = info.email_verified === true || info.email_verified === 'true' || tokenInfo.email_verified === true || tokenInfo.email_verified === 'true';
  if (typeof info.email !== 'string' || !validSignupEmail(info.email) || !emailVerified) {
    throw new Error('Google did not return a verified email address for that account.');
  }
  return info;
}

// Returns the verified Google profile used to prefill the signup form. The
// access token is re-verified before account creation as well.
pages.post('/api/auth/google-profile', async (c) => {
  if (!c.env.GOOGLE_CLIENT_ID) {
    return c.json({ error: 'Google sign-up is not configured yet.' }, 503, { 'Cache-Control': 'no-store' });
  }
  let body: Record<string, unknown>;
  try {
    const parsed = await c.req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad body');
    body = parsed as Record<string, unknown>;
  } catch {
    return c.json({ error: 'A JSON body is required.' }, 400, { 'Cache-Control': 'no-store' });
  }
  const accessToken = typeof body.accessToken === 'string' ? body.accessToken : '';
  if (!accessToken || accessToken.length > 4096) {
    return c.json({ error: 'Google sign-in is missing or invalid.' }, 400, { 'Cache-Control': 'no-store' });
  }
  try {
    const profile = await verifyGoogleSignupToken(accessToken, c.env.GOOGLE_CLIENT_ID);
    const email = String(profile.email || '').toLowerCase();
    const existingAccount = await readGoogleSignupMapping(c.env, email).catch(() => undefined);
    return c.json({
      email: profile.email,
      ...(typeof profile.name === 'string' ? { name: profile.name } : {}),
      ...(typeof profile.picture === 'string' ? { picture: profile.picture } : {}),
      ...(existingAccount ? { existingAccount } : {}),
    }, 200, { 'Cache-Control': 'no-store' });
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Google sign-in could not be verified.' }, 401, { 'Cache-Control': 'no-store' });
  }
});

// Creates a Coffee & Code PDS account after a Google Identity Services sign-in.
// The Google client ID is public; the invite code comes from the invite worker,
// so the PDS admin password never touches this worker or the browser.
// Account creation burns invite codes and PDS resources, and before this limit
// it was only gated by owning a valid Google/GitHub token — cheap for an
// attacker to script. 8 signups per hour per IP is generous for real people
// (one account, occasional retries on taken handles) but caps mass creation.
async function signupRequestAllowed(c: Context<{ Bindings: Env }>) {
  const ip = c.req.header('CF-Connecting-IP') || 'unknown';
  const bucket = Math.floor(Date.now() / (60 * 60 * 1000));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`signup-rate:${ip}:${bucket}`));
  const key = `signup-rate:${[...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  const current = await c.env.PUSH_TOKENS.get<{ count?: number }>(key, 'json');
  if ((current?.count || 0) >= 8) return false;
  await c.env.PUSH_TOKENS.put(key, JSON.stringify({ count: (current?.count || 0) + 1 }), { expirationTtl: 2 * 60 * 60 });
  return true;
}

pages.post('/api/auth/google-signup', async (c) => {
  if (!c.env.GOOGLE_CLIENT_ID && !(c.env.GITHUB_CLIENT_ID && c.env.GITHUB_CLIENT_SECRET)) {
    return c.json({ error: 'Social sign-up is not configured yet.' }, 503, { 'Cache-Control': 'no-store' });
  }
  if (!(await signupRequestAllowed(c))) {
    return c.json({ error: 'Too many signup attempts from this network. Please try again in about an hour.' }, 429, {
      'Cache-Control': 'no-store',
      'Retry-After': '3600',
    });
  }

  let body: Record<string, unknown>;
  try {
    const parsed = await c.req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad body');
    body = parsed as Record<string, unknown>;
  } catch {
    return c.json({ error: 'A JSON body is required.' }, 400, { 'Cache-Control': 'no-store' });
  }

  const provider = body.provider === 'github' ? 'github' : 'google';
  const accessToken = typeof body.accessToken === 'string' ? body.accessToken : '';
  const ticket = typeof body.ticket === 'string' ? body.ticket : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const requestedHandle = typeof body.handle === 'string' ? body.handle : '';
  // Drive provisioning uses the credentials only inside this worker to
  // initialize the new account; returning bearer tokens to the central-origin
  // browser would give that origin a session it does not need.
  const includeSession = body.session !== false;
  if (provider === 'google' && (!accessToken || accessToken.length > 4096)) return c.json({ error: 'Google sign-in is missing or invalid.' }, 400, { 'Cache-Control': 'no-store' });
  if (provider === 'github' && !/^[0-9a-f-]{36}$/i.test(ticket)) return c.json({ error: 'GitHub sign-in is missing or invalid.' }, 400, { 'Cache-Control': 'no-store' });
  if (password.length < 8 || password.length > 256) return c.json({ error: 'Choose a password between 8 and 256 characters.' }, 400, { 'Cache-Control': 'no-store' });
  const invalidProfileFields = validateUserProfileFields({ displayName });
  if (!displayName || invalidProfileFields) return c.json({ error: invalidProfileFields || 'Choose a display name.' }, 400, { 'Cache-Control': 'no-store' });
  if (!validSignupEmail(email)) return c.json({ error: 'Enter a valid email address.' }, 400, { 'Cache-Control': 'no-store' });

  let customAvatar: SignupImage | undefined;
  try {
    customAvatar = decodeSignupAvatar(body.avatarData);
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'That profile photo could not be used.' }, 400, { 'Cache-Control': 'no-store' });
  }

  const pds = c.env.OWNER_PDS.replace(/\/$/, '');
  let signupDomain = '.coffeencode.cc';
  try {
    const describeResponse = await fetch(`${pds}/xrpc/com.atproto.server.describeServer`, { headers: { Accept: 'application/json' } });
    if (!describeResponse.ok) throw new Error(`describeServer returned ${describeResponse.status}`);
    const description = await describeResponse.json() as { availableUserDomains?: unknown };
    const domains = Array.isArray(description.availableUserDomains)
      ? description.availableUserDomains.filter((domain): domain is string => typeof domain === 'string')
      : [];
    signupDomain = domains.find((domain) => domain === '.coffeencode.cc') || domains[0] || signupDomain;
  } catch (error) {
    console.error('Could not describe the account PDS:', error);
    return c.json({ error: 'The Coffee & Code account service is temporarily unavailable.' }, 502, { 'Cache-Control': 'no-store' });
  }

  const handle = normalizeSignupHandle(requestedHandle, signupDomain);
  if (!handle) {
    return c.json({ error: `Choose a handle of 2–20 characters using letters, numbers, and hyphens. It will end in ${signupDomain}.` }, 400, { 'Cache-Control': 'no-store' });
  }

  let providerProfile: GoogleTokenInfo;
  try {
    if (provider === 'github') {
      const storedTicket = await c.env.PUSH_TOKENS.get(githubTicketKey(ticket));
      if (!storedTicket) throw new Error('That GitHub sign-in expired. Please try again.');
      const ticketProfile = JSON.parse(storedTicket) as GoogleTokenInfo;
      if ((typeof ticketProfile.id !== 'string' && typeof ticketProfile.id !== 'number')
        || typeof ticketProfile.email !== 'string' || !validSignupEmail(ticketProfile.email)) {
        throw new Error('That GitHub sign-in could not be verified. Please try again.');
      }
      providerProfile = ticketProfile;
    } else {
      if (!c.env.GOOGLE_CLIENT_ID) throw new Error('Google sign-up is not configured yet.');
      providerProfile = await verifyGoogleSignupToken(accessToken, c.env.GOOGLE_CLIENT_ID);
    }
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : 'Social sign-in could not be verified.' }, 401, { 'Cache-Control': 'no-store' });
  }

  const providerEmail = String(providerProfile.email || '').trim().toLowerCase();
  // The social provider proves control of providerEmail, not of an arbitrary
  // address supplied by the browser. Requiring the account email to match
  // prevents a caller from creating a new PDS account under another person's
  // address (or blocking that person from using it later).
  if (email !== providerEmail) {
    return c.json({ error: 'Use the verified email address from your social account.' }, 400, { 'Cache-Control': 'no-store' });
  }
  const githubId = provider === 'github' ? String(providerProfile.id || '') : '';
  const existingAccount = provider === 'github'
    ? await readGithubSignupMapping(c.env, githubId).catch(() => undefined)
    : await readGoogleSignupMapping(c.env, providerEmail).catch(() => undefined);
  if (existingAccount) {
    const providerName = provider === 'github' ? 'GitHub' : 'Google';
    return c.json({
      error: `This ${providerName} account already has a Coffee & Code account. Use AT Protocol sign-in with ${existingAccount.handle}.`,
      existingAccount,
    }, 409, { 'Cache-Control': 'no-store' });
  }

  let inviteCode = '';
  try {
    const inviteResponse = await fetch('https://invite-code.coffeencode.cc/', {
      headers: { Accept: 'application/json', 'User-Agent': 'CoffeeAndCode (coffeencode.cc)' },
    });
    if (!inviteResponse.ok) throw new Error(`Invite service returned ${inviteResponse.status}`);
    const invite = await inviteResponse.json() as { code?: unknown };
    if (typeof invite.code !== 'string' || !/^[a-zA-Z0-9-]{8,128}$/.test(invite.code)) throw new Error('Invite service returned an invalid code');
    inviteCode = invite.code;
  } catch (error) {
    console.error('Could not retrieve PDS invite code for Google signup:', error);
    return c.json({ error: 'Could not get a signup invite code. Please try again shortly.' }, 502, { 'Cache-Control': 'no-store' });
  }

  let created: {
    did?: unknown; handle?: unknown; accessJwt?: unknown; refreshJwt?: unknown; error?: unknown; message?: unknown;
  } = {};
  let createdHandle = handle.full;
  let createSucceeded = false;
  for (let suffixNumber = 0; suffixNumber <= 20; suffixNumber += 1) {
    const candidate = numberedSignupHandle(handle.local, signupDomain, suffixNumber);
    if (!candidate) continue;
    const createResponse = await fetch(`${pds}/xrpc/com.atproto.server.createAccount`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, handle: candidate.full, inviteCode, password }),
    });
    const attempt = await createResponse.json().catch(() => ({})) as typeof created;
    if (createResponse.ok) {
      created = attempt;
      createdHandle = typeof attempt.handle === 'string' ? attempt.handle : candidate.full;
      createSucceeded = true;
      break;
    }

    const errorName = typeof attempt.error === 'string' ? attempt.error : '';
    if (errorName === 'HandleNotAvailable') continue;
    const detail = typeof attempt.message === 'string' ? attempt.message : '';
    let message = detail || 'The account service could not create that account.';
    let status: 400 | 409 | 502 = 502;
    if (errorName === 'InvalidHandle' || errorName === 'UnsupportedDomain') {
      message = 'That handle cannot be used on Coffee & Code.';
      status = 400;
    } else if (errorName === 'InvalidInviteCode') {
      message = 'The signup invite was not accepted. Please try again.';
      status = 502;
    }
    return c.json({ error: message }, status, { 'Cache-Control': 'no-store' });
  }
  if (!createSucceeded) {
    return c.json({ error: 'That handle and its numbered variations are already taken. Choose another one.' }, 409, { 'Cache-Control': 'no-store' });
  }

  let accessJwt = typeof created.accessJwt === 'string' ? created.accessJwt : '';
  let refreshJwt = typeof created.refreshJwt === 'string' ? created.refreshJwt : '';
  const did = typeof created.did === 'string' ? created.did : '';
  const finalHandle = typeof created.handle === 'string' ? created.handle : createdHandle;
  if (!did.startsWith('did:')) {
    return c.json({ error: 'The account service returned an invalid account.' }, 502, { 'Cache-Control': 'no-store' });
  }

  if (!accessJwt || !refreshJwt) {
    const sessionResponse = await fetch(`${pds}/xrpc/com.atproto.server.createSession`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: finalHandle, password }),
    });
    const session = await sessionResponse.json().catch(() => ({})) as { accessJwt?: unknown; refreshJwt?: unknown };
    if (sessionResponse.ok && typeof session.accessJwt === 'string' && typeof session.refreshJwt === 'string') {
      accessJwt = session.accessJwt;
      refreshJwt = session.refreshJwt;
    }
  }
  if (!accessJwt || !refreshJwt) {
    return c.json({ error: 'Your account was created, but sign-in could not be started. Try signing in with your new password.' }, 502, { 'Cache-Control': 'no-store' });
  }

  try {
    const mappingKey = provider === 'github' ? githubSignupMappingKey(githubId) : googleSignupMappingKey(providerEmail);
    await c.env.PUSH_TOKENS.put(mappingKey, JSON.stringify({ did, handle: finalHandle }));
    if (provider === 'github') await c.env.PUSH_TOKENS.delete(githubTicketKey(ticket));
  } catch (error) {
    console.error('Could not store the social signup account mapping:', error);
  }

  const warnings: string[] = [];
  let avatarBlob: unknown;
  let avatarCid: string | undefined;
  try {
    let image = customAvatar;
    const pictureUrl = typeof providerProfile.picture === 'string' ? providerProfile.picture : '';
    const trustedPictureUrl = /^https:\/\/lh3\.googleusercontent\.com\//.test(pictureUrl)
      || /^https:\/\/avatars\.githubusercontent\.com\//.test(pictureUrl);
    if (!image && pictureUrl && trustedPictureUrl) {
      const pictureResponse = await fetch(pictureUrl, { headers: { Accept: 'image/avif,image/webp,image/png,image/jpeg,*/*' } });
      const contentType = pictureResponse.headers.get('content-type')?.split(';')[0].toLowerCase() || '';
      const bytes = pictureResponse.ok ? new Uint8Array(await pictureResponse.arrayBuffer()) : new Uint8Array();
      if (pictureResponse.ok && ['image/png', 'image/jpeg', 'image/webp'].includes(contentType) && bytes.byteLength > 0 && bytes.byteLength <= 1_000_000) {
        image = { bytes, mimeType: contentType };
      }
    }
    if (image) {
      const uploadResponse = await fetch(`${pds}/xrpc/com.atproto.repo.uploadBlob`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessJwt}`, 'Content-Type': image.mimeType },
        body: image.bytes,
      });
      if (!uploadResponse.ok) throw new Error(`Image upload returned ${uploadResponse.status}`);
      const uploaded = await uploadResponse.json() as { blob?: unknown };
      if (!uploaded.blob || typeof uploaded.blob !== 'object') throw new Error('Image upload returned no blob');
      avatarBlob = uploaded.blob;
      const avatarLink = (uploaded.blob as { ref?: { $link?: unknown } }).ref?.$link;
      if (typeof avatarLink === 'string' && avatarLink) avatarCid = avatarLink;
    }
  } catch (error) {
    console.error('Could not import social profile photo:', error);
    warnings.push('Your account was created, but the social profile photo could not be imported.');
  }

  try {
    const actorProfile: Record<string, unknown> = {
      $type: 'app.bsky.actor.profile',
      displayName,
    };
    if (avatarBlob) actorProfile.avatar = avatarBlob;
    await writeAccountRecord(pds, accessJwt, did, 'app.bsky.actor.profile', actorProfile);
    await writeAccountRecord(pds, accessJwt, did, USER_PROFILE_COLLECTION, buildUserProfileRecord(undefined, { displayName }));
  } catch (error) {
    console.error('Could not initialize social signup profile:', error);
    warnings.push('Your account was created, but its profile details could not be saved yet.');
  }

  return c.json({
    did,
    handle: finalHandle,
    pds,
    ...(includeSession ? { accessJwt, refreshJwt } : {}),
    displayName,
    email,
    emailIsProviderAddress: email === providerEmail,
    provider,
    ...(avatarCid ? { avatarCid } : {}),
    warnings,
  }, 201, { 'Cache-Control': 'no-store' });
});

// Invite codes are only released in exchange for a single-use ticket from
// /api/invite-ticket. The old open GET endpoint let anyone harvest codes at
// the IP rate limit and redistribute or burn them, defeating invite gating.
pages.post('/api/invite-code', async (c) => {
  const body = await c.req.json().catch(() => null) as { ticket?: unknown } | null;
  const ticket = typeof body?.ticket === 'string' ? body.ticket : '';
  if (!/^[0-9a-f-]{36}$/i.test(ticket)) {
    return c.json({ error: 'An invite ticket is required. Start the signup flow again to get one.' }, 401, { 'Cache-Control': 'no-store' });
  }
  if (!(await inviteRequestAllowed(c))) {
    return c.json({ error: 'Too many invite-code requests. Please try again shortly.' }, 429, {
      'Cache-Control': 'no-store',
      'Retry-After': '60',
    });
  }
  // Redeemed only after the rate-limit check passes, so a throttled user can
  // retry with the same ticket instead of minting another one.
  if (!(await redeemInviteTicket(c.env, ticket))) {
    return c.json({ error: 'That invite ticket was already used or has expired. Please request a fresh one.' }, 403, { 'Cache-Control': 'no-store' });
  }
  try {
    const response = await fetch('https://invite-code.coffeencode.cc/', {
      headers: { Accept: 'application/json', 'User-Agent': 'CoffeeAndCode (coffeencode.cc)' },
    });
    if (!response.ok) throw new Error(`Invite service returned ${response.status}`);
    const payload = await response.json() as { code?: unknown };
    if (typeof payload.code !== 'string' || !/^[a-zA-Z0-9-]{8,128}$/.test(payload.code)) {
      throw new Error('Invite service returned an invalid code');
    }
    return c.json({ code: payload.code }, 200, { 'Cache-Control': 'no-store' });
  } catch (error) {
    console.error('Could not retrieve PDS invite code:', error);
    return c.json({ error: 'invite-code.coffeencode.cc retured an error, please check our Status page or reach out to support.' }, 502, { 'Cache-Control': 'no-store' });
  }
});

pages.get('/api/account/posts', async (c) => {
  const authorDid = c.req.query('author');
  if (authorDid && !/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(authorDid)) {
    return c.json({ error: 'A valid author DID is required.' }, 400);
  }
  let allArticles: StandardDocument[];
  let pds: string;
  try {
    pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
    allArticles = await fetchArticles(pds, c.env.OWNER_DID);
  } catch (error) {
    console.error('Could not load account posts:', error);
    return c.json({ error: 'Published posts are temporarily unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  }
  if (!allArticles.length && !await isPdsAvailable(pds)) {
    return c.json({ error: 'Published posts are temporarily unavailable.' }, 503, { 'Cache-Control': 'no-store' });
  }
  const articles = authorDid
    ? allArticles.filter((post) => post.author?.did.toLowerCase() === authorDid.toLowerCase())
    : allArticles;
  return c.json(articles.map(({ uri, path, title, description, publishedAt, cover, author }) => ({
    uri,
    path,
    title,
    description: description || '',
    publishedAt,
    cover: cover ? proxyImageUrl(cover, pds, 'feed_small') : undefined,
    author: author
      ? {
          did: author.did,
          handle: author.handle,
          displayName: author.displayName || author.handle,
          avatar: author.avatar ? proxyAvatarUrl(author.avatar, 'avatar_thumb') : undefined,
        }
      : undefined,
  })), 200, {
    'Cache-Control': 'public, max-age=60',
  });
});

pages.get('/api/authors/check', async (c) => {
  const identifier = (c.req.query('handle') || '').trim();
  const isDid = /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(identifier);
  const isHandle = /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(identifier);
  if (!isDid && !isHandle) return c.json({ error: 'A valid account handle is required.' }, 400);

  const authorDid = await resolveAtprotoIdentifier(identifier);
  if (!authorDid) return c.json({ isAuthor: false }, 200, { 'Cache-Control': 'public, max-age=60' });

  const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
  const allArticles = await fetchArticles(pds, c.env.OWNER_DID);
  let isAuthor = allArticles.some((post) => post.author?.did.toLowerCase() === authorDid.toLowerCase());
  if (!isAuthor) {
    // A registered publication's owner is an author even before their first
    // story is indexed — otherwise they could never reach the draft editor to
    // write it.
    const { publicationUris } = await fetchConfiguredLists(pds, c.env.OWNER_DID);
    isAuthor = publicationUris.some((uri) => uri.toLowerCase().startsWith(`at://${authorDid.toLowerCase()}/`));
  }
  return c.json({ isAuthor }, 200, { 'Cache-Control': 'public, max-age=60' });
});

pages.get('/api/forum/moderators/check', async (c) => {
  const identifier = (c.req.query('handle') || '').trim();
  const isDid = /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(identifier);
  const isHandle = /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(identifier);
  if (!isDid && !isHandle) return c.json({ error: 'A valid account handle is required.' }, 400);

  try {
    const isModerator = await isForumModerator(identifier, c.env.OWNER_PDS);
    return c.json({ isModerator }, 200, { 'Cache-Control': 'no-store' });
  } catch (error) {
    console.error('Could not check forum moderator status:', error);
    return c.json({ error: 'Forum moderator status is temporarily unavailable.' }, 502, { 'Cache-Control': 'no-store' });
  }
});

// Live status of the account providers offered on /auth, plus this site's own
// PDS. Each host is probed at /xrpc/_health; results are CDN-cached so logins
// don't stampede the providers.
const PDS_STATUS_HOSTS = ['account.coffeencode.cc', 'bsky.social', 'eurosky.social', 'blacksky.app'];
async function probePdsHost(host: string): Promise<'operational' | 'down'> {
  try {
    const res = await fetch(`https://${host}/xrpc/_health`, {
      signal: AbortSignal.timeout(5000),
      headers: { accept: 'application/json' },
    });
    return res.ok ? 'operational' : 'down';
  } catch {
    return 'down';
  }
}
pages.get('/api/pds-status', async (c) => {
  const cacheHeaders = { 'Cache-Control': 'public, max-age=30, stale-while-revalidate=60' };
  let ownerHost = 'account.coffeencode.cc';
  try { ownerHost = new URL(c.env.OWNER_PDS).hostname || ownerHost; } catch { /* keep fallback */ }

  // ?state=down|operational forces every host to that state for testing the
  // /auth page UI (visit /auth?state=down). Never cached.
  const forced = c.req.query('state');
  const hosts = Array.from(new Set([ownerHost, ...PDS_STATUS_HOSTS]));
  if (forced && ['operational', 'down'].includes(forced)) {
    const states = Object.fromEntries(hosts.map((h) => [h, forced]));
    return c.json({ host: ownerHost, states, forced: true }, 200, { 'Cache-Control': 'no-store' });
  }

  const probes = await Promise.all(hosts.map(async (h) => [h, await probePdsHost(h)] as const));
  const states = Object.fromEntries(probes);
  const ownerState = states[ownerHost] || 'unknown';
  return c.json({ host: ownerHost, state: ownerState, states }, 200, cacheHeaders);
});

// Public client configuration for the native app's social signup. The Google
// client ID is not a secret — it is already embedded in the /auth page HTML
// for the web signup flow — so exposing it here only saves the app from
// scraping markup. The app uses it to open the provider authorization pages
// directly instead of loading a coffeencode.cc page first.
pages.get('/api/auth/social-config', (c) => {
  return c.json({
    googleClientId: c.env.GOOGLE_CLIENT_ID || null,
    githubEnabled: !!(c.env.GITHUB_CLIENT_ID && c.env.GITHUB_CLIENT_SECRET),
  }, 200, { 'Cache-Control': 'public, max-age=300' });
});

pages.get('/auth/google/bridge', (c) => {
  const returnUri = c.req.query('return_uri') || '';
  const appState = c.req.query('state') || '';
  // This page serves two legs of the same flow. The FIRST leg arrives with
  // return_uri + state query params and redirects out to Google. The RETURN
  // leg arrives from Google with no query params at all — the token is in the
  // URL fragment, which never reaches the server — and the client-side script
  // recovers everything it needs from the fragment's round-tripped OAuth
  // state. Rejecting missing params here would break every completed sign-in.
  const hasParams = Boolean(returnUri || appState);
  if (hasParams) {
    if (!SOCIAL_RETURN_URI_PATTERN.test(returnUri)) return c.text('Invalid return_uri.', 400);
    if (!appState || appState.length > 256) return c.text('Invalid state.', 400);
  }

  // Escape '<' in the JSON so attacker-controlled state cannot terminate the
  // script element. JSON parsing in the browser turns the unicode escape back
  // into the original character.
  const config = JSON.stringify({ returnUri, appState, clientId: c.env.GOOGLE_CLIENT_ID || '' })
    .replace(/</g, '\\u003c');
  const body = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connecting…</title>
<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#fff;color:#222;font:16px system-ui,sans-serif}main{text-align:center}p{margin:.5rem 0}</style></head>
<body><main><p id="message">Connecting…</p><noscript><p>JavaScript is required to continue.</p></noscript></main>
<script>
  const config = ${config};
  const allowedReturnUri = /^(?:(?:witchsky|app\\.witchsky|bluesky):\\/auth\\/social|https:\\/\\/app\\.coffeencode\\.cc\\/)$/;
  const message = document.getElementById('message');
  const showError = (text) => { message.textContent = text; };
  const encodeBase64Url = (value) => {
    const bytes = new TextEncoder().encode(value);
    let binary = '';
    bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
    return btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  };
  const decodeBase64Url = (value) => {
    const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  };
  const hash = window.location.hash;
  if (!(hash.includes('access_token=') || hash.includes('error'))) {
    // First leg only — requires the config the server embeds from validated
    // query params. The return leg carries no query params but always has a
    // fragment, so it never reaches this branch.
    if (!config.returnUri || !config.appState || !config.clientId) {
      showError('This sign-in link is incomplete. Please start again from the app.');
    } else {
    const oauthState = encodeBase64Url(JSON.stringify({ r: config.returnUri, s: config.appState }));
    const authorizeUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    authorizeUrl.searchParams.set('client_id', config.clientId);
    authorizeUrl.searchParams.set('redirect_uri', window.location.origin + '/auth/google/bridge');
    authorizeUrl.searchParams.set('response_type', 'token');
    authorizeUrl.searchParams.set('scope', 'openid email profile');
    authorizeUrl.searchParams.set('state', oauthState);
    authorizeUrl.searchParams.set('prompt', 'select_account');
    window.location.replace(authorizeUrl.toString());
    }
  } else {
    try {
      const params = new URLSearchParams(hash.slice(1));
      const decodedState = decodeBase64Url(params.get('state') || '');
      if (!decodedState || typeof decodedState.r !== 'string' || typeof decodedState.s !== 'string' || !allowedReturnUri.test(decodedState.r)) throw new Error('invalid state');
      const destination = decodedState.r;
      if (params.has('error')) {
        const error = params.get('error_description') || params.get('error') || 'Google sign-in failed.';
        window.location.replace(destination + '?error=' + encodeURIComponent(error) + '&state=' + encodeURIComponent(decodedState.s));
      } else {
        const token = params.get('access_token');
        if (!token) throw new Error('missing token');
        window.location.replace(destination + '?access_token=' + encodeURIComponent(token) + '&state=' + encodeURIComponent(decodedState.s));
      }
    } catch {
      showError('Unable to complete sign-in. Please return to the app and try again.');
    }
  }
</script></body></html>`;
  return c.html(body, 200, { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
});

// GitHub uses the standard OAuth authorization-code flow. The signup ticket
// stored in KV proves that the profile details came from GitHub without
// exposing the access token or client secret to the browser.
pages.get('/auth/github/start', async (c) => {
  const service = c.req.query('service') === 'drive' ? 'drive' : undefined;
  const driveReturnTo = safeDriveReturnPath(c.req.query('driveReturnTo'));
  if (!c.env.GITHUB_CLIENT_ID || !c.env.GITHUB_CLIENT_SECRET) {
    const query = new URLSearchParams({ githubError: 'GitHub sign-up is not configured yet.' });
    if (service) {
      query.set('service', service);
      query.set('driveReturnTo', driveReturnTo);
    }
    return c.redirect(`/auth?${query.toString()}`);
  }
  const state = crypto.randomUUID();
  const returnTo = safeReturnPath(c.req.query('returnTo'));
  const requestedNativeRedirect = c.req.query('native_redirect');
  const nativeRedirect = requestedNativeRedirect && SOCIAL_RETURN_URI_PATTERN.test(requestedNativeRedirect)
    ? requestedNativeRedirect
    : undefined;
  // The app passes its own random state so it can verify the redirect back is
  // the attempt it started; echoed back with the ticket on completion.
  const appState = (c.req.query('state') || '').slice(0, 256) || undefined;
  await c.env.PUSH_TOKENS.put(githubOauthStateKey(state), JSON.stringify({
    returnTo,
    ...(service ? { service } : {}),
    ...(service ? { driveReturnTo } : {}),
    ...(nativeRedirect ? { nativeRedirect } : {}),
    ...(appState ? { appState } : {}),
  }), { expirationTtl: 10 * 60 });
  const origin = new URL(c.req.url).origin;
  const authorizeUrl = new URL('https://github.com/login/oauth/authorize');
  authorizeUrl.searchParams.set('client_id', c.env.GITHUB_CLIENT_ID);
  authorizeUrl.searchParams.set('redirect_uri', `${origin}/auth/github/callback`);
  authorizeUrl.searchParams.set('scope', 'read:user user:email');
  authorizeUrl.searchParams.set('state', state);
  return c.redirect(authorizeUrl.toString());
});

pages.get('/auth/github/callback', async (c) => {
  let nativeRedirect: string | undefined;
  let appState: string | undefined;
  let service: string | undefined;
  let driveReturnTo = '/docs/app';
  const nativeRedirectWith = (params: Record<string, string>) => {
    const query = new URLSearchParams(params);
    if (appState) query.set('state', appState);
    return `${nativeRedirect}?${query.toString()}`;
  };
  const authRedirect = (params: Record<string, string>) => {
    const query = new URLSearchParams(params);
    if (service === 'drive') {
      query.set('service', 'drive');
      query.set('driveReturnTo', driveReturnTo);
    }
    return `/auth?${query.toString()}`;
  };
  const fail = (message: string, returnTo = '/') => nativeRedirect
    ? c.redirect(nativeRedirectWith({ error: message }))
    : c.redirect(authRedirect({ githubError: message, returnTo }));
  if (!c.env.GITHUB_CLIENT_ID || !c.env.GITHUB_CLIENT_SECRET) return fail('GitHub sign-up is not configured yet.');
  const code = c.req.query('code') || '';
  const state = c.req.query('state') || '';
  if (!state) return fail('GitHub sign-in did not complete. Please try again.');

  const stateKey = githubOauthStateKey(state);
  const storedState = await c.env.PUSH_TOKENS.get(stateKey);
  await c.env.PUSH_TOKENS.delete(stateKey);
  if (!storedState) return fail('That GitHub sign-in expired. Please try again.');
  let returnTo = '/';
  try {
    const parsed = JSON.parse(storedState) as {
      returnTo?: unknown;
      nativeRedirect?: unknown;
      appState?: unknown;
      service?: unknown;
      driveReturnTo?: unknown;
    };
    if (typeof parsed.returnTo === 'string') returnTo = safeReturnPath(parsed.returnTo);
    if (typeof parsed.nativeRedirect === 'string' && SOCIAL_RETURN_URI_PATTERN.test(parsed.nativeRedirect)) {
      nativeRedirect = parsed.nativeRedirect;
    }
    if (typeof parsed.appState === 'string' && parsed.appState) appState = parsed.appState;
    if (parsed.service === 'drive') {
      service = 'drive';
      driveReturnTo = safeDriveReturnPath(parsed.driveReturnTo);
    }
  } catch {}
  if (!code) return fail('GitHub sign-in did not complete. Please try again.', returnTo);

  try {
    const origin = new URL(c.req.url).origin;
    const redirectUri = `${origin}/auth/github/callback`;
    const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'CoffeeAndCode (coffeencode.cc)',
      },
      body: JSON.stringify({
        client_id: c.env.GITHUB_CLIENT_ID,
        client_secret: c.env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri,
      }),
    });
    const tokenPayload = await tokenResponse.json().catch(() => ({})) as { access_token?: unknown; error?: unknown; error_description?: unknown };
    if (!tokenResponse.ok || typeof tokenPayload.access_token !== 'string' || !tokenPayload.access_token) {
      throw new Error(typeof tokenPayload.error_description === 'string' ? tokenPayload.error_description : 'GitHub did not return an access token.');
    }
    const githubToken = tokenPayload.access_token;
    const githubHeaders = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${githubToken}`,
      'User-Agent': 'CoffeeAndCode (coffeencode.cc)',
    };
    const [userResponse, emailsResponse] = await Promise.all([
      fetch('https://api.github.com/user', { headers: githubHeaders }),
      fetch('https://api.github.com/user/emails', { headers: githubHeaders }),
    ]);
    if (!userResponse.ok) throw new Error(`GitHub profile request returned ${userResponse.status}.`);
    const user = await userResponse.json() as {
      id?: unknown; login?: unknown; name?: unknown; email?: unknown; avatar_url?: unknown;
    };
    const githubId = typeof user.id === 'number' || typeof user.id === 'string' ? String(user.id) : '';
    const login = typeof user.login === 'string' ? user.login : '';
    if (!githubId || !login) throw new Error('GitHub returned an invalid profile.');

    let email = typeof user.email === 'string' ? user.email.toLowerCase() : '';
    if (emailsResponse.ok) {
      const emails = await emailsResponse.json() as Array<{ email?: unknown; primary?: unknown; verified?: unknown }>;
      const validEmails = emails.filter((entry): entry is { email: string; primary?: unknown; verified?: unknown } =>
        typeof entry.email === 'string' && validSignupEmail(entry.email));
      const verified = validEmails.filter((entry) => entry.verified === true);
      const primary = verified.find((entry) => entry.primary === true) || verified[0];
      if (primary) email = primary.email.toLowerCase();
    }
    if (!validSignupEmail(email)) throw new Error('GitHub did not return a verified email address for that account.');

    const ticket = crypto.randomUUID();
    await c.env.PUSH_TOKENS.put(githubTicketKey(ticket), JSON.stringify({
      id: githubId,
      login,
      email,
      ...(typeof user.name === 'string' && user.name.trim() ? { name: user.name.trim() } : {}),
      ...(typeof user.avatar_url === 'string' && user.avatar_url ? { picture: user.avatar_url } : {}),
    }), { expirationTtl: 15 * 60 });
    return nativeRedirect
      ? c.redirect(nativeRedirectWith({ ticket }))
      : c.redirect(authRedirect({ github: 'signup', ticket, returnTo }));
  } catch (error) {
    console.error('GitHub signup callback failed:', error);
    return fail(error instanceof Error ? error.message : 'GitHub sign-in could not be verified. Please try again.', returnTo);
  }
});

// Returns the GitHub profile associated with a short-lived OAuth ticket.
pages.post('/api/auth/github-profile', async (c) => {
  let body: Record<string, unknown>;
  try {
    const parsed = await c.req.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad body');
    body = parsed as Record<string, unknown>;
  } catch {
    return c.json({ error: 'A JSON body is required.' }, 400, { 'Cache-Control': 'no-store' });
  }
  const ticket = typeof body.ticket === 'string' ? body.ticket : '';
  if (!/^[0-9a-f-]{36}$/i.test(ticket)) return c.json({ error: 'GitHub sign-in is missing or invalid.' }, 400, { 'Cache-Control': 'no-store' });
  const stored = await c.env.PUSH_TOKENS.get(githubTicketKey(ticket));
  if (!stored) return c.json({ error: 'That GitHub sign-in expired. Please try again.' }, 401, { 'Cache-Control': 'no-store' });
  try {
    const profile = JSON.parse(stored) as {
      id?: unknown; login?: unknown; email?: unknown; name?: unknown; picture?: unknown;
    };
    if ((typeof profile.id !== 'string' && typeof profile.id !== 'number') || typeof profile.email !== 'string' || !validSignupEmail(profile.email)) {
      throw new Error('invalid ticket');
    }
    const githubId = String(profile.id);
    const existingAccount = await readGithubSignupMapping(c.env, githubId).catch(() => undefined);
    return c.json({
      email: profile.email,
      ...(typeof profile.login === 'string' ? { login: profile.login } : {}),
      ...(typeof profile.name === 'string' ? { name: profile.name } : {}),
      ...(typeof profile.picture === 'string' ? { picture: profile.picture } : {}),
      ...(existingAccount ? { existingAccount } : {}),
    }, 200, { 'Cache-Control': 'no-store' });
  } catch {
    return c.json({ error: 'That GitHub sign-in could not be verified. Please try again.' }, 401, { 'Cache-Control': 'no-store' });
  }
});

pages.get('/auth', (c) => {
  const driveService = c.req.query('service') === 'drive';
  const authBenefits = driveService ? `<ul class="auth-benefits">
    <li><i class="fa-solid fa-lock" aria-hidden="true"></i><div><strong>Private by default</strong><span>Your notes live in your own AT Protocol drive Space.</span></div></li>
    <li><i class="fa-solid fa-pen-nib" aria-hidden="true"></i><div><strong>Markdown writing</strong><span>A calm editor saves clean, portable Markdown documents.</span></div></li>
    <li><i class="fa-solid fa-cloud" aria-hidden="true"></i><div><strong>Portable identity</strong><span>Use a Coffee &amp; Code account or another AT Protocol provider.</span></div></li>
  </ul>` : `<ul class="auth-benefits">
    <li><i class="fa-solid fa-bookmark" aria-hidden="true"></i><div><strong>Build a reading list</strong><span>Save stories to your list and pick them back up on any device.</span></div></li>
    <li><i class="fa-solid fa-heart" aria-hidden="true"></i><div><strong>Like the work you enjoy</strong><span>Likes and reading history travel with your account.</span></div></li>
    <li><i class="fa-solid fa-comments" aria-hidden="true"></i><div><strong>Join the community</strong><span>Comment on stories, reply to other readers, and post in the forum.</span></div></li>
    <li><i class="fa-solid fa-bell" aria-hidden="true"></i><div><strong>Stay in the loop</strong><span>Follow authors and tags, and get notified about new matching stories.</span></div></li>
    <li><i class="fa-solid fa-feather" aria-hidden="true"></i><div><strong>Write with us</strong><span>Author accounts get a profile, drafts, and publishing tools.</span></div></li>
  </ul>`;
  const body = `
    <section class="auth-page" aria-labelledby="auth-title">
      <div class="auth-hero">
        <div class="auth-hero__intro">
          <h1 id="auth-title">${driveService ? 'Sign in to C&amp;C Notes' : 'Log in to Coffee &amp; Code'}</h1>
          <p class="auth-page__intro">${driveService
            ? 'Choose or create the AT Protocol account that will hold your private drive Space. Coffee &amp; Code verifies the account here, then hands you to C&amp;C Notes for the final permission screen.'
            : 'Use the same identity you use for Bluesky, Blacksky, Eurosky, Pckt, Margin, Tangled. This app is built on the AT Protocol, an open social network. Where you\'re in full control of your data.'}</p>
          ${authBenefits}
        </div>
        <div class="auth-card" data-auth-options data-google-client-id="${escapeHtml(c.env.GOOGLE_CLIENT_ID || '')}" data-github-enabled="${c.env.GITHUB_CLIENT_ID && c.env.GITHUB_CLIENT_SECRET ? 'true' : ''}">
          <div class="auth-welcome" data-auth-welcome hidden>
            <img class="auth-welcome__avatar" data-welcome-avatar alt="" hidden>
            <span class="auth-welcome__avatar auth-welcome__avatar--placeholder" data-welcome-placeholder><i class="fa-solid fa-user" aria-hidden="true"></i></span>
            <h2 class="auth-welcome__title">Welcome, <span data-welcome-name></span></h2>
            <p class="auth-welcome__handle">@<span data-welcome-handle></span><span data-welcome-pronouns hidden> · <span data-welcome-pronouns-value></span></span></p>
            <p class="auth-welcome__next" data-welcome-next-time hidden></p>
            <a class="login-button auth-option__button" data-welcome-continue href="/">Continue to Coffee &amp; Code</a>
          </div>
          <div class="auth-welcome" data-auth-signedout hidden>
            <span class="auth-welcome__avatar auth-welcome__avatar--placeholder"><i class="fa-solid fa-right-from-bracket" aria-hidden="true"></i></span>
            <h2 class="auth-welcome__title">You've signed out</h2>
            <p class="auth-welcome__handle">Your identity and data stay on your own server — nothing is held here.</p>
            <a class="login-button auth-option__button" data-signedout-continue href="/auth">Sign back in</a>
          </div>
          <div class="auth-waiting" data-auth-waiting hidden role="status" aria-live="polite">
            <span class="auth-waiting__spinner" aria-hidden="true"><i class="fa-solid fa-circle-notch fa-spin"></i></span>
            <h2 class="auth-waiting__title">Connecting…</h2>
            <p class="auth-waiting__detail" data-auth-waiting-detail></p>
            <button type="button" class="auth-signout" data-auth-waiting-cancel>Cancel</button>
          </div>
          <div class="google-signup" data-google-signup hidden>
            <div data-google-step-details>
              <h2 class="google-signup__title">Let’s create your Coffee &amp; Code account</h2>
              <p class="google-signup__intro"><span data-signup-provider-name>Google</span> confirmed these details. Choose a password for your new AT Protocol account.</p>
              <div class="google-signup__summary">
                <img data-google-summary-avatar alt="" hidden>
                <span data-google-summary-placeholder aria-hidden="true"><i class="fa-solid fa-user"></i></span>
                <span class="google-signup__summary-copy"><strong data-google-summary-name></strong><span data-google-summary-email></span><span data-google-summary-handle></span></span>
              </div>
              <form class="auth-form" data-google-password-form>
                <label for="google-signup-password">Password</label>
                <input id="google-signup-password" name="password" type="password" autocomplete="new-password" minlength="8" required>
                <label for="google-signup-confirm">Confirm password</label>
                <input id="google-signup-confirm" name="confirm" type="password" autocomplete="new-password" minlength="8" required>
                <button type="submit" class="login-button auth-option__button">Continue</button>
                <button type="button" class="auth-signout" data-google-cancel>Cancel</button>
              </form>
            </div>
            <div data-google-step-review hidden>
              <h2 class="google-signup__title">Let’s double check</h2>
              <p class="google-signup__intro">Make any last-minute changes before the account is created.</p>
              <form class="auth-form" data-google-review-form>
                <div class="google-signup__photo-row">
                  <img data-google-review-avatar alt="" hidden>
                  <span data-google-review-placeholder aria-hidden="true"><i class="fa-solid fa-user"></i></span>
                  <label class="google-signup__photo-picker">Profile photo
                    <input name="avatar" type="file" accept="image/png,image/jpeg,image/webp">
                  </label>
                </div>
                <label for="google-signup-name">Name</label>
                <input id="google-signup-name" name="displayName" autocomplete="name" maxlength="64" required>
                <label for="google-signup-email">Email</label>
                <input id="google-signup-email" name="email" type="email" autocomplete="email" required>
                <label for="google-signup-handle">Handle</label>
                <div class="google-signup__handle-input"><input id="google-signup-handle" name="handle" autocapitalize="none" spellcheck="false" minlength="2" maxlength="20" required><span>.coffeencode.cc</span></div>
                <p class="auth-handle-form__hint">Your Google email is used for account recovery unless you change it here.</p>
                <button type="submit" class="login-button auth-option__button">Create my account</button>
                <button type="button" class="auth-signout" data-google-back>Back</button>
              </form>
            </div>
            <div data-google-step-existing hidden>
              <h2 class="google-signup__title">You already have a Coffee &amp; Code account</h2>
              <p class="google-signup__intro">This <span data-google-existing-provider>Google</span> account is already connected to <strong data-google-existing-handle></strong>. Use AT Protocol sign-in instead.</p>
              <div class="google-signup__existing-actions">
                <button type="button" class="login-button auth-option__button" data-google-existing-coffee>Continue with Coffee &amp; Code</button>
                <button type="button" class="auth-signout" data-google-existing-handle-signin>Use a handle</button>
                <button type="button" class="auth-signout" data-google-existing-cancel>Cancel</button>
              </div>
            </div>
          </div>
          <p class="auth-card__heading">${driveService ? 'Continue to your private notes drive' : 'Continue with your AT Protocol account'}</p>
          <div class="auth-providers" data-auth-providers>
            <button type="button" class="auth-provider" aria-expanded="false" data-provider="account.coffeencode.cc"><i class="fa-solid fa-mug-hot" aria-hidden="true"></i><span class="auth-provider__copy"><strong>Continue with Coffee &amp; Code</strong><small>account.coffeencode.cc</small></span><i class="fa-solid fa-chevron-right auth-provider__chevron" aria-hidden="true"></i></button>
            <button type="button" class="auth-provider" aria-expanded="false" data-provider=""><i class="fa-solid fa-at" aria-hidden="true"></i><span class="auth-provider__copy"><strong>Use a handle</strong><small>any AT Protocol account, bsky.social, blacksky.app, eurosky.social, etc</small></span><i class="fa-solid fa-chevron-right auth-provider__chevron" aria-hidden="true"></i></button>
          </div>
          <form class="auth-form auth-handle-form" data-auth-form hidden>
            <label for="auth-handle" data-handle-label>Your handle</label>
            <input id="auth-handle" name="handle" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="you.bsky.social" data-handle-typeahead data-typeahead-limit="5" data-1p-ignore data-lpignore="true" required>
            <p class="auth-handle-form__hint" data-handle-hint hidden></p>
            <button type="submit" class="login-button auth-option__button" data-handle-submit>Continue</button>
          </form>
          <button type="button" class="auth-provider auth-provider--google" data-google-button hidden><i class="fa-brands fa-google" aria-hidden="true"></i><span class="auth-provider__copy"><strong>Continue with Google</strong><small>Create a Coffee &amp; Code Account using your Google Account info</small></span><i class="fa-solid fa-chevron-right auth-provider__chevron" aria-hidden="true"></i></button>
          <button type="button" class="auth-provider auth-provider--github" data-github-button hidden><i class="fa-brands fa-github" aria-hidden="true"></i><span class="auth-provider__copy"><strong>Continue with GitHub</strong><small>Create a Coffee &amp; Code Account using your GitHub Account info</small></span><i class="fa-solid fa-chevron-right auth-provider__chevron" aria-hidden="true"></i></button>
          <div class="auth-card__divider"><span>${driveService ? 'Create an account' : 'Other ways to sign in'}</span></div>
          <details class="auth-row"${driveService ? ' hidden' : ''}>
            <summary><i class="fa-solid fa-key" aria-hidden="true"></i> Use an app password</summary>
            <form class="auth-form" data-app-password-form>
              <label for="auth-app-identifier">Handle</label>
              <input id="auth-app-identifier" name="identifier" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="you.bsky.social" data-handle-typeahead data-typeahead-limit="5" required>
              <label for="auth-app-password">App password</label>
              <input id="auth-app-password" name="password" type="password" autocomplete="current-password" placeholder="xxxx-xxxx-xxxx-xxxx" required>
              <button type="submit" class="login-button auth-option__button">Sign in</button>
            </form>
            <p class="auth-page__resolution">Create an app password in your account provider’s settings (on Bluesky: Settings → App passwords). Signing in this way skips the permissions screen, so only use it on a device you trust.</p>
          </details>
          ${driveService ? '<p class="auth-page__resolution">App passwords are not available for C&amp;C Notes because they cannot authorize access to your private drive Space.</p>' : ''}
          <button type="button" class="auth-provider auth-provider--create" data-create-coffee-account><i class="fa-solid fa-user-plus" aria-hidden="true"></i><span class="auth-provider__copy"><strong>Create a Coffee &amp; Code account</strong><small>Hosted on our own infrastructure, works with thousands of apps</small></span><i class="fa-solid fa-chevron-right auth-provider__chevron" aria-hidden="true"></i></button>
          <p class="auth-page__resolution" data-invite-status aria-live="polite"></p>
          <div class="auth-invite" data-invite-panel hidden><code data-invite-code></code><button type="button" class="auth-signout" data-copy-invite>Copy invite code</button></div>
        </div>
      </div>
      <div class="auth-account" data-auth-account hidden>
        <p class="auth-account__status">Signed in as <strong data-auth-name></strong></p>
        <button type="button" class="auth-signout" data-auth-signout>Log out</button>
      </div>
      <p class="auth-page__error" data-auth-error role="alert" hidden></p>
    </section>
    <script type="module" src="/components/typeahead.js"></script>
    <script type="module">
      (async () => {
        try {
          const forced = new URLSearchParams(location.search).get('state');
          const res = await fetch('/api/pds-status' + (forced ? '?state=' + encodeURIComponent(forced) : ''), { headers: { accept: 'application/json' } });
          if (!res.ok) return;
          const data = await res.json();
          const states = data.states || {};
          const disable = (btn) => {
            btn.disabled = true;
            btn.setAttribute('aria-disabled', 'true');
            btn.classList.add('auth-provider--down');
            const sub = btn.querySelector('.auth-provider__copy small');
            if (sub) sub.textContent = 'Account host is currently down';
            btn.title = 'This account host is down — see status.coffeencode.cc';
          };
          for (const [host, state] of Object.entries(states)) {
            if (state !== 'down') continue;
            document.querySelectorAll('[data-provider="' + CSS.escape(host) + '"]').forEach(disable);
          }
          const createBtn = document.querySelector('[data-create-coffee-account]');
          if (createBtn && data.host && states[data.host] === 'down') disable(createBtn);
        } catch { /* leave buttons enabled if the status check itself fails */ }
      })();
    </script>
  `;

  return c.html(renderLayout(c, driveService ? 'Sign in to C&C Notes' : 'Log in', body));
});

pages.get('/account', (c) => {
  const main = `
          <section class="account-card account-page__viewed" aria-labelledby="saved-posts-title"><div class="account-card__header"><h2 id="saved-posts-title"><i class="fa-solid fa-bookmark" aria-hidden="true"></i> Reading list</h2><span class="account-card__count" data-saved-count></span></div><p class="account-page__viewed-status" data-saved-status role="status" aria-live="polite">Loading your saved posts…</p><ul data-saved-posts></ul></section>
          <section class="account-card account-page__viewed" aria-labelledby="viewed-posts-title"><div class="account-card__header"><h2 id="viewed-posts-title"><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i> Recently viewed</h2></div><p class="account-page__viewed-status" data-viewed-status>Loading your viewed posts…</p><ul data-viewed-posts></ul></section>`;
  const secondary = `
          <section class="account-card account-page__viewed" aria-labelledby="followed-tags-title">
            <h2 id="followed-tags-title"><i class="fa-solid fa-users" aria-hidden="true"></i> Following</h2>
            <p class="account-page__viewed-status" data-tag-follows-status role="status" aria-live="polite">Loading who you follow…</p>
            <ul class="account-follows-list" data-tag-follows-list></ul>
            <h3 class="account-page__subheading"><i class="fa-solid fa-newspaper" aria-hidden="true"></i> Latest from your tags</h3>
            <ul class="account-page__tag-posts" data-tag-follows-posts></ul>
            <p class="account-page__blocks-note">Follow authors on their pages and tags from the <a href="/tags">tag directory</a> to see new matching stories here and get notified.</p>
          </section>
          <section class="account-card account-page__viewed account-page__preferences" aria-labelledby="appearance-title">
            <h2 id="appearance-title"><i class="fa-solid fa-palette" aria-hidden="true"></i> Appearance</h2>
            <div class="account-preferences" data-preferences>
              <fieldset>
                <legend>Theme</legend>
                <div class="account-preferences__options" role="radiogroup" aria-label="Theme">
                  <label><input type="radio" name="pref-theme" value="system"> System</label>
                  <label><input type="radio" name="pref-theme" value="dark"> Dark</label>
                  <label><input type="radio" name="pref-theme" value="light"> Light</label>
                </div>
              </fieldset>
              <fieldset>
                <legend>Site font</legend>
                <div class="account-preferences__options" role="radiogroup" aria-label="Site font">
                  <label><input type="radio" name="pref-ui-font" value="sans"> Sans</label>
                  <label><input type="radio" name="pref-ui-font" value="serif"> Serif</label>
                  <label><input type="radio" name="pref-ui-font" value="monospace"> Mono</label>
                  <label><input type="radio" name="pref-ui-font" value="system"> System</label>
                  <label><input type="radio" name="pref-ui-font" value="inter"> Inter</label>
                  <label><input type="radio" name="pref-ui-font" value="atkinson"> Atkinson</label>
                  <label><input type="radio" name="pref-ui-font" value="merriweather"> Merriweather</label>
                  <label><input type="radio" name="pref-ui-font" value="fraunces"> Fraunces</label>
                </div>
              </fieldset>
              <fieldset>
                <legend>Story font</legend>
                <div class="account-preferences__options" role="radiogroup" aria-label="Story font">
                  <label><input type="radio" name="pref-font" value="sans"> Sans</label>
                  <label><input type="radio" name="pref-font" value="serif"> Serif</label>
                  <label><input type="radio" name="pref-font" value="monospace"> Mono</label>
                  <label><input type="radio" name="pref-font" value="system"> System</label>
                  <label><input type="radio" name="pref-font" value="inter"> Inter</label>
                  <label><input type="radio" name="pref-font" value="atkinson"> Atkinson</label>
                  <label><input type="radio" name="pref-font" value="merriweather"> Merriweather</label>
                  <label><input type="radio" name="pref-font" value="fraunces"> Fraunces</label>
                </div>
              </fieldset>
              <label>Story text size
                <span class="account-preferences__size">
                  <input type="range" name="pref-font-size" min="14" max="26" step="1" value="19" data-pref-font-size>
                  <output data-pref-font-size-output for="pref-font-size">19px</output>
                </span>
              </label>
              <p class="account-preferences__status" data-preferences-status role="status" aria-live="polite"></p>
              <p class="account-preferences__note">Saved to your AT Protocol account and synced anywhere you sign in.</p>
            </div>
          </section>
          <section class="account-card account-page__viewed account-page__notifications" aria-labelledby="notification-settings-title">
            <h2 id="notification-settings-title"><i class="fa-solid fa-bell" aria-hidden="true"></i> Notifications</h2>
            <div class="account-preferences" data-notification-settings>
              <fieldset>
                <legend>Notify me about</legend>
                <div class="account-preferences__options">
                  <label><input type="checkbox" data-notification-topic="comments" checked> Comments on my stories</label>
                  <label><input type="checkbox" data-notification-topic="replies" checked> Replies to my comments</label>
                  <label><input type="checkbox" data-notification-topic="likes" checked> Likes</label>
                  <label><input type="checkbox" data-notification-topic="saves" checked> Saves of my stories</label>
                  <label><input type="checkbox" data-notification-topic="reads" checked> Reads of my stories</label>
                  <label><input type="checkbox" data-notification-topic="newPosts" checked> New stories and forum posts from people and tags I follow</label>
                  <label><input type="checkbox" data-notification-topic="follows" checked> New followers</label>
                </div>
              </fieldset>
              <p class="account-preferences__status" data-notification-settings-status role="status" aria-live="polite"></p>
              <p class="account-preferences__note">Saved to your AT Protocol account and synced anywhere you sign in. Choose where they arrive below — in this browser or by email — and in the mobile app.</p>
            </div>
          </section>
          <section class="account-card account-page__viewed account-page__push" aria-labelledby="push-settings-title">
            <h2 id="push-settings-title"><i class="fa-solid fa-display" aria-hidden="true"></i> Browser notifications</h2>
            <p class="account-page__viewed-status" data-push-status role="status" aria-live="polite">Checking this browser…</p>
            <div data-push-settings hidden>
              <label class="account-email__toggle"><input type="checkbox" data-push-enabled> Notify me in this browser</label>
              <p class="account-page__blocks-note">Notifications reach this browser even when the site is closed. Turn them on in each browser you use, and choose what they cover under <a href="/account#notification-settings-title">Notifications</a>.</p>
            </div>
          </section>
          <section class="account-card account-page__viewed" aria-labelledby="storage-settings-title">
            <h2 id="storage-settings-title"><i class="fa-solid fa-database" aria-hidden="true"></i> Browser storage</h2>
            <p class="account-page__viewed-status" data-clear-cache-status role="status" aria-live="polite">Stories and images you have opened are cached in this browser so revisits load instantly.</p>
            <p class="account-page__viewed-status" data-storage-stats></p>
            <div>
              <button type="button" class="comment-action" data-clear-site-cache>Clear cached pages and images</button>
              <p class="account-page__blocks-note">This only removes the page and image copies this browser keeps for speed. Your sign-in and saved settings are not affected.</p>
            </div>
          </section>
          ${accountEmailCard}
          <section class="account-card account-page__viewed account-page__blocks" aria-labelledby="blocked-accounts-title">
            <h2 id="blocked-accounts-title"><i class="fa-solid fa-ban" aria-hidden="true"></i> Blocked accounts</h2>
            <p class="account-page__viewed-status" data-blocks-status role="status" aria-live="polite">Loading your blocked accounts…</p>
            <ul data-blocks-list></ul>
            <p class="account-page__blocks-note">Coffee &amp; Code blocks hide this account’s stories, comments, forum posts and replies for you. Replies other people left under their comments stay visible. Bluesky blocks are managed separately in Bluesky settings.</p>
          </section>`;
  const body = accountPageShell('Your account', main, {
    secondary,
    signedOutMessage: 'Sign in to view your account and manage your interactions.',
  });
  return c.html(renderLayout(c, 'Your account', body));
});

const accountEmailCard = `
  <section class="account-card account-page__viewed account-page__email" aria-labelledby="email-settings-title">
    <h2 id="email-settings-title"><i class="fa-solid fa-envelope" aria-hidden="true"></i> Email notifications</h2>
    <p class="account-page__viewed-status" data-email-status role="status" aria-live="polite">Loading your email settings…</p>
    <div data-email-settings hidden>
      <label class="account-email__toggle"><input type="checkbox" data-email-enabled> Email me when people or tags I follow publish a story</label>
      <fieldset class="account-email__frequency" data-email-frequency>
        <legend>Delivery</legend>
        <div class="account-preferences__options" role="radiogroup" aria-label="Delivery frequency">
          <label><input type="radio" name="email-frequency" value="instant"> As they publish</label>
          <label><input type="radio" name="email-frequency" value="daily"> Daily brief</label>
          <label><input type="radio" name="email-frequency" value="weekly"> Weekly brief</label>
        </div>
      </fieldset>
      <ul class="account-email__list" data-email-list></ul>
      <p class="account-page__blocks-note">Choose where each tag and author is delivered on the <a href="/account/email">email routing page</a>, or use “Filters” on an address here.</p>
      <form class="account-email__form" data-email-form>
        <label>Email address<input name="email" type="email" maxlength="254" required autocomplete="email" placeholder="you@example.com"></label>
        <div class="account-profile-form__actions">
          <button class="auth-signout" type="submit"><i class="fa-solid fa-plus" aria-hidden="true"></i> Add email</button>
          <button type="button" class="auth-signout" data-email-account-button hidden><i class="fa-solid fa-at" aria-hidden="true"></i> Use my account email</button>
        </div>
      </form>
      <p class="account-page__blocks-note">Your account email is ready right away. Any other address gets a confirmation link before it receives stories.</p>
    </div>
  </section>`;

function accountPageShell(
  title: string,
  main: string,
  options: { secondary?: string; signedOutMessage?: string; mainClass?: string; hideSidebar?: boolean } = {},
) {
  const secondary = options.secondary
    ? `<div class="account-layout__column account-layout__secondary">${options.secondary}</div>`
    : '';
  return `
    <section class="auth-page account-page" aria-labelledby="account-title" data-account-page>
      <h1 id="account-title">${title}</h1>
      <div class="auth-account" data-auth-account hidden>
        <div class="account-layout${options.hideSidebar ? ' account-layout--solo' : ''}">
        ${options.hideSidebar ? '' : accountProfileSidebar}
        <div class="account-layout__column account-layout__main${options.mainClass ? ` ${options.mainClass}` : ''}">
        ${main}
        </div>
        ${secondary}
        </div>
      </div>
      <div data-account-signed-out hidden><p class="auth-page__intro">${options.signedOutMessage || 'Sign in to view this page.'}</p><a class="login-button" href="/auth" data-login-link>Log in</a></div>
    </section>
  `;
}

const accountProfileSidebar = `
  <aside class="account-layout__column account-layout__sidebar" aria-label="Your profile">
    <section class="account-card" aria-labelledby="profile-card-title">
      <div class="account-page__profile"><img data-profile-avatar alt="" hidden><span data-profile-placeholder aria-hidden="true"><i class="fa-solid fa-user"></i></span><div><h2 id="profile-card-title" data-profile-name>Loading account…</h2><p data-profile-handle></p><p class="account-page__profile-meta" data-profile-pronouns hidden></p><p data-profile-bio></p></div></div>
      <form class="account-profile-form" data-user-profile-form hidden aria-labelledby="profile-form-title">
        <h3 id="profile-form-title" class="visually-hidden">Edit your Coffee &amp; Code profile</h3>
        <label>Display name<input name="displayName" maxlength="64" autocomplete="nickname"></label>
        <label>Pronouns<input name="pronouns" maxlength="40" placeholder="Optional"></label>
        <label>Bio<textarea name="description" maxlength="256" rows="4"></textarea></label>
        <div class="account-profile-form__actions"><button class="auth-signout" type="submit"><i class="fa-solid fa-check" aria-hidden="true"></i> Save profile</button><button class="account-author-form__cancel" type="button" data-cancel-user-profile>Cancel</button></div>
      </form>
      <p class="account-profile-form__status" data-user-profile-status role="status" aria-live="polite"></p>
      <div class="account-page__actions">
        <button type="button" class="auth-signout" data-edit-user-profile disabled><i class="fa-solid fa-pen" aria-hidden="true"></i> Edit profile</button>
        <button type="button" class="auth-signout" data-auth-signout><i class="fa-solid fa-right-from-bracket" aria-hidden="true"></i> Log out</button>
      </div>
      <nav class="account-page__section-nav" aria-label="Account sections">
        <a href="/account"><i class="fa-solid fa-house" aria-hidden="true"></i> Overview</a>
        <a href="/account/saves"><i class="fa-solid fa-bookmark" aria-hidden="true"></i> Reading list</a>
        <a href="/account/reads"><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i> Recently viewed</a>
        <a href="/account/list"><i class="fa-solid fa-list" aria-hidden="true"></i> Your lists</a>
        <a href="/account/feed"><i class="fa-solid fa-rss" aria-hidden="true"></i> Your feed</a>
        <a href="/account#followed-tags-title"><i class="fa-solid fa-users" aria-hidden="true"></i> Following</a>
        <a href="/account#appearance-title"><i class="fa-solid fa-palette" aria-hidden="true"></i> Appearance</a>
        <a href="/account#notification-settings-title"><i class="fa-solid fa-bell" aria-hidden="true"></i> Notifications</a>
        <a href="/account#push-settings-title"><i class="fa-solid fa-display" aria-hidden="true"></i> Browser notifications</a>
        <a href="/account#email-settings-title"><i class="fa-solid fa-envelope" aria-hidden="true"></i> Email notifications</a>
        <a href="/account/email"><i class="fa-solid fa-route" aria-hidden="true"></i> Email routing</a>
        <a href="/account#blocked-accounts-title"><i class="fa-solid fa-ban" aria-hidden="true"></i> Blocked accounts</a>
        <a href="/account/author" data-author-settings-link hidden><i class="fa-solid fa-feather" aria-hidden="true"></i> Author profile</a>
        <a href="/account/author/draft" data-author-settings-link hidden><i class="fa-solid fa-pen-to-square" aria-hidden="true"></i> Drafts</a>
        <a href="/account/app/settings"><i class="fa-solid fa-gear" aria-hidden="true"></i> App settings</a>
      </nav>
    </section>
  </aside>`;

pages.get('/account/app/settings', (c) => {
  const main = `
    <section class="account-card account-page__viewed" aria-labelledby="local-caches-title">
      <h2 id="local-caches-title"><i class="fa-solid fa-broom" aria-hidden="true"></i> Local caches</h2>
      <p class="account-page__viewed-status" data-local-caches-status role="status" aria-live="polite">This browser keeps interaction counts and reading positions locally so listing pages show real numbers instantly instead of placeholders.</p>
      <div>
        <p class="account-page__viewed-status" data-local-caches-size></p>
        <button type="button" class="comment-action" data-clear-local-caches>Clear local caches</button>
        <p class="account-page__blocks-note">Only this browser's stored copies are removed — interaction counts reload fresh on the next page view. Your sign-in and settings are not affected.</p>
      </div>
    </section>
    <script>
    (() => {
      const status = document.querySelector('[data-local-caches-status]');
      const size = document.querySelector('[data-local-caches-size]');
      const button = document.querySelector('[data-clear-local-caches]');
      if (!button) return;
      const cacheKeys = () => {
        const keys = [];
        for (const store of [localStorage, sessionStorage]) {
          for (let i = 0; i < store.length; i += 1) {
            const key = store.key(i);
            if (key && key.startsWith('cc.')) keys.push([store, key]);
          }
        }
        return keys;
      };
      const describe = () => {
        const total = cacheKeys().length;
        if (size) size.textContent = total
          ? total + ' local cache ' + (total === 1 ? 'entry' : 'entries') + ' stored in this browser.'
          : 'No local caches are stored in this browser.';
      };
      describe();
      button.addEventListener('click', () => {
        const keys = cacheKeys();
        keys.forEach(([store, key]) => store.removeItem(key));
        if (status) status.textContent = keys.length
          ? 'Cleared ' + keys.length + ' local cache ' + (keys.length === 1 ? 'entry' : 'entries') + '. Fresh counts load on the next page view.'
          : 'There was nothing stored to clear.';
        describe();
      });
    })();
    </script>`;
  const body = accountPageShell('App settings', main, { signedOutMessage: 'Sign in to manage this browser’s local caches.' });
  return c.html(renderLayout(c, 'App settings', body));
});

pages.get('/account/saves', (c) => {
  const main = `
    <section class="account-card account-page__viewed" aria-labelledby="saved-posts-title">
      <div class="account-card__header"><h2 id="saved-posts-title"><i class="fa-solid fa-bookmark" aria-hidden="true"></i> Reading list</h2><span class="account-card__count" data-saved-count></span></div>
      <p class="account-page__viewed-status" data-saved-status role="status" aria-live="polite">Loading your saved posts…</p>
      <ul data-saved-posts></ul>
    </section>`;
  const body = accountPageShell('Reading list', main, { signedOutMessage: 'Sign in to see the stories you saved.' });
  return c.html(renderLayout(c, 'Reading list', body));
});

pages.get('/account/reads', (c) => {
  const main = `
    <section class="account-card account-page__viewed" aria-labelledby="viewed-posts-title">
      <div class="account-card__header"><h2 id="viewed-posts-title"><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i> Recently viewed</h2></div>
      <p class="account-page__viewed-status" data-viewed-status role="status" aria-live="polite">Loading your viewed posts…</p>
      <ul data-viewed-posts></ul>
    </section>`;
  const body = accountPageShell('Recently viewed', main, { signedOutMessage: 'Sign in to see the stories you read.' });
  return c.html(renderLayout(c, 'Recently viewed', body));
});

pages.get('/account/list', (c) => {
  const main = `
      <section class="account-card account-page__viewed" aria-labelledby="account-lists-title" data-account-lists>
        <div class="account-card__header"><h2 id="account-lists-title"><i class="fa-solid fa-list" aria-hidden="true"></i> Your lists</h2><span class="account-card__count" data-lists-count></span></div>
        <p class="account-page__viewed-status" data-lists-status role="status" aria-live="polite">Loading your lists…</p>
        <ul data-lists-list></ul>
      </section>`;
  const secondary = `
      <section class="account-card account-page__viewed" aria-labelledby="list-form-title">
        <h2 id="list-form-title" data-list-form-title><i class="fa-solid fa-plus" aria-hidden="true"></i> Create a list</h2>
        <form class="account-profile-form account-list-form" data-list-form aria-labelledby="list-form-title">
          <label>Title<input name="title" maxlength="120" required placeholder="Required"></label>
          <label>About<textarea name="about" maxlength="2000" rows="3" placeholder="Optional — what belongs on this list?"></textarea></label>
          <label>Icon<input name="icon" maxlength="2048" placeholder="Optional — emoji or https image URL"></label>
          <div class="account-profile-form__actions">
            <button class="auth-signout" type="submit" data-list-submit>Create list</button>
            <button class="account-author-form__cancel" type="button" data-list-cancel hidden>Cancel</button>
          </div>
          <p class="account-profile-form__status" data-list-form-status role="status" aria-live="polite"></p>
        </form>
        <p class="account-page__blocks-note">Lists are saved to your AT Protocol account and are public. Add stories to a list from the story page, or share a list link with anyone.</p>
      </section>`;
  const body = accountPageShell('Your lists', main, { secondary, signedOutMessage: 'Sign in to create and manage your lists.' });
  return c.html(renderLayout(c, 'Your lists', body));
});

pages.get('/account/email', (c) => {
  const main = `
      <section class="account-card account-page__viewed account-page__email-routing" aria-labelledby="email-routing-title">
        <h2 id="email-routing-title"><i class="fa-solid fa-route" aria-hidden="true"></i> Email routing</h2>
        <p class="account-page__blocks-note">Choose which of your addresses receives stories about each tag and author you follow. An address set to “All stories” gets everything; one set to “Only selected” gets just its checked sources.</p>
        <p class="account-page__viewed-status" data-email-routing-status role="status" aria-live="polite">Loading your email routing…</p>
        <div class="email-routing" data-email-routing hidden></div>
        <div class="account-profile-form__actions"><button class="auth-signout" data-email-routing-save hidden><i class="fa-solid fa-check" aria-hidden="true"></i> Save routing</button></div>
      </section>`;
  const body = accountPageShell('Email routing', main, { secondary: accountEmailCard, signedOutMessage: 'Sign in to route story emails to your addresses.' });
  return c.html(renderLayout(c, 'Email routing', body));
});

pages.get('/account/feed', (c) => {
  const main = `
    <section class="account-card account-page__viewed" aria-labelledby="account-feed-title">
      <div class="account-card__header"><h2 id="account-feed-title"><i class="fa-solid fa-rss" aria-hidden="true"></i> Your feed</h2></div>
      <p class="account-page__viewed-status">Your personal feed is coming soon.</p>
    </section>`;
  const body = accountPageShell('Your feed', main, { signedOutMessage: 'Sign in to see your feed.' });
  return c.html(renderLayout(c, 'Your feed', body));
});

pages.get('/account/author', (c) => {
  const main = `
    <style>
      .account-author-stats__grid { display: grid; gap: 26px; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); }
      .account-author-stats h3 { color: var(--muted); font-size: 12px; letter-spacing: .08em; margin: 0 0 10px; text-transform: uppercase; }
      .account-author-stats__meter { background: var(--paper-deep); border: 1px solid var(--line); border-radius: 4px; height: 8px; margin-bottom: 8px; overflow: hidden; }
      .account-author-stats__meter span { background: var(--accent); display: block; height: 100%; transition: width .4s; width: 0; }
      .account-author-stats__note { color: var(--muted); font-size: 13px; margin: 4px 0 0; }
      .account-author-stats__insight { color: var(--muted); font-size: 13px; margin: 12px 0 0; }
      .account-author-stats__insight strong { color: var(--ink); font-weight: 600; }
      .account-author-stats__total { color: var(--ink); font-family: Lora, serif; font-size: 30px; font-weight: 600; margin: 0; }
      .account-author-stats__total small { color: var(--muted); font-family: inherit; font-size: 13px; font-weight: 400; }
      .account-author-stats__table { border-collapse: collapse; font-size: 14px; margin-top: 14px; width: 100%; }
      .account-author-stats__table th { color: var(--muted); font-size: 11px; letter-spacing: .06em; text-align: left; text-transform: uppercase; }
      .account-author-stats__table th, .account-author-stats__table td { border-bottom: 1px solid var(--line); padding: 6px 8px 6px 0; }
      .account-author-stats__table td:last-child, .account-author-stats__table th:last-child { text-align: right; }
      .account-author-stats__top { font-size: 14px; list-style: none; margin: 6px 0 0; padding: 0; }
      .account-author-stats__top li { align-items: baseline; border-bottom: 1px solid var(--line); display: flex; gap: 10px; justify-content: space-between; padding: 6px 0; }
      .account-author-stats__top a { color: var(--accent); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .account-author-stats__top a:hover { color: var(--ink); }
      .account-author-stats__top span { color: var(--muted); flex-shrink: 0; font-variant-numeric: tabular-nums; }
      .account-author-stats__video-summary { color: var(--muted); font-size: 13px; margin: 12px 0 0; }
      .account-author-stats__video-table { border-collapse: collapse; font-size: 13px; margin-top: 8px; width: 100%; }
      .account-author-stats__video-table th { color: var(--muted); font-size: 11px; letter-spacing: .06em; text-align: left; text-transform: uppercase; }
      .account-author-stats__video-table th, .account-author-stats__video-table td { border-bottom: 1px solid var(--line); padding: 5px 8px 5px 0; }
      .account-author-stats__video-table td:last-child, .account-author-stats__video-table th:last-child { text-align: right; }
      .account-author-stats__video-link { color: var(--accent); }
      .account-author-stats__video-link:hover { color: var(--ink); }
      .account-author-stats__video-copy { background: none; border: none; color: var(--muted); cursor: pointer; font-size: 12px; padding: 2px 4px; }
      .account-author-stats__video-copy:hover { color: var(--ink); }
      .account-author-stats__video-used { color: var(--muted); font-size: 12px; }
      .account-author-stats__video-used a { color: var(--accent); display: block; max-width: 180px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .account-author-stats__video-used a:hover { color: var(--ink); }
      .account-author-stats__video-delete:hover { color: #d16a5c; }
      .account-author-stats__chart { margin-top: 18px; position: relative; }
      .account-author-stats__chart h3 { align-items: baseline; display: flex; justify-content: space-between; }
      .account-author-stats__chart-delta { color: var(--muted); font-size: 11px; font-weight: 400; letter-spacing: 0; text-transform: none; }
      .account-author-stats__chart-wrap { position: relative; }
      .account-author-stats__chart svg { display: block; height: 144px; overflow: visible; width: 100%; }
      .account-author-stats__chart-grid { stroke: var(--line); stroke-width: 1; opacity: .55; }
      .account-author-stats__chart-line { fill: none; stroke: var(--accent); stroke-linecap: round; stroke-linejoin: round; stroke-width: 2; }
      .account-author-stats__chart-crosshair { stroke: var(--line); stroke-dasharray: 3 3; stroke-width: 1; }
      .account-author-stats__chart-area { fill: var(--accent); opacity: .15; }
      .account-author-stats__chart-label { fill: var(--muted); font-size: 10px; }
      .account-author-stats__chart-tooltip { background: var(--paper); border: 1px solid var(--line); border-radius: 4px; box-shadow: 0 3px 12px rgba(0,0,0,.14); color: var(--ink); font-size: 12px; padding: 5px 7px; pointer-events: none; position: absolute; transform: translate(-50%, calc(-100% - 8px)); white-space: nowrap; }
      .account-author-stats__chart-note { color: var(--muted); font-size: 13px; margin: 6px 0 0; }
      .video-preview-dialog { background: var(--paper); border: 1px solid var(--line); border-radius: 8px; max-width: min(720px, 92vw); padding: 16px; }
      .video-preview-dialog::backdrop { background: rgba(0, 0, 0, .55); }
      .video-preview-dialog video { display: block; max-height: 70vh; max-width: 100%; }
      .video-preview-dialog__title { color: var(--ink); font-size: 14px; margin: 0 0 10px; word-break: break-all; }
      .video-preview-dialog__actions { display: flex; justify-content: flex-end; margin-top: 12px; }
      .account-author-sitecache { border-top: 1px solid var(--line); margin-top: 18px; padding-top: 16px; }
      .account-author-sitecache h3 { color: var(--muted); font-size: 12px; letter-spacing: .08em; margin: 0 0 8px; text-transform: uppercase; }
      .account-author-sitecache p { color: var(--muted); font-size: 13px; margin: 0 0 12px; }
    </style>
    <section class="account-card account-author-stats account-page__wide" data-author-stats hidden aria-labelledby="author-stats-title">
      <h2 id="author-stats-title"><i class="fa-solid fa-chart-simple" aria-hidden="true"></i> Your stats</h2>
      <div class="account-author-stats__grid">
        <div>
          <h3>Video storage</h3>
          <div class="account-author-stats__meter" role="presentation"><span data-author-video-quota-meter></span></div>
          <p class="account-author-stats__note" data-author-video-quota>Loading video storage…</p>
          <div data-author-video-detail></div>
          <div data-author-views-chart></div>
          <div data-author-stats-secondary></div>
        </div>
        <div>
          <h3>Reads</h3>
          <p class="account-author-stats__total" data-author-views-total></p>
          <p class="account-author-stats__note" data-author-views-summary>Loading reads…</p>
          <div data-author-views-detail></div>
        </div>
      </div>
    </section>
    <section class="account-card account-author-settings account-page__wide" data-author-settings hidden aria-labelledby="author-settings-title">
      <h2 id="author-settings-title"><i class="fa-solid fa-feather" aria-hidden="true"></i> Author profile</h2>
      <p class="account-author-settings__intro">Manage the profile shown on your Coffee &amp; Code author page.</p>
      <button type="button" class="auth-signout" data-edit-author-profile hidden><i class="fa-solid fa-pen" aria-hidden="true"></i> Edit author profile</button>
      <form class="account-author-form" data-author-profile-form hidden>
        <div class="account-author-form__workspace">
          <div class="account-author-form__fields">
            <button type="button" class="account-author-form__sync" data-sync-bluesky-profile><i class="fa-solid fa-arrows-rotate" aria-hidden="true"></i> Sync from Bluesky profile</button>
            <p class="account-author-form__sync-note">Review synced details and save them to your Coffee &amp; Code author profile.</p>
            <label>Display name<input name="displayName" maxlength="100"></label>
            <label>Pronouns<input name="pronouns" maxlength="50" placeholder="Optional"></label>
            <label class="account-author-form__wide">Bio<textarea name="description" maxlength="1000" rows="5"></textarea></label>
            <label>Profile photo<input name="avatar" type="file" accept="image/*"></label>
            <label class="account-author-form__check"><input name="removeAvatar" type="checkbox"> Remove current photo</label>
            <label>Profile banner<input name="banner" type="file" accept="image/*"></label>
            <label class="account-author-form__check"><input name="removeBanner" type="checkbox"> Remove current banner</label>
            <fieldset class="account-author-form__pins account-author-form__wide"><legend><i class="fa-solid fa-thumbtack" aria-hidden="true"></i> Pinned posts</legend><p>Choose the stories to feature on your author page.</p><input type="search" class="account-search-input" data-author-posts-search placeholder="Search your stories…" aria-label="Search your stories"><p data-author-posts-status>Stories will load when you open the editor.</p><div data-author-post-picker></div></fieldset>
            <div class="account-author-form__actions account-author-form__wide"><button class="auth-signout" type="submit"><i class="fa-solid fa-check" aria-hidden="true"></i> Save profile</button><button class="account-author-form__cancel" type="button" data-cancel-author-edit>Cancel</button></div>
            <p class="account-author-form__status account-author-form__wide" data-author-profile-status role="status" aria-live="polite"></p>
          </div>
          <aside class="account-author-preview" aria-label="Author profile preview">
            <div class="account-author-preview__banner"><img data-author-preview-banner alt="" hidden><span data-author-preview-banner-placeholder>Author profile</span></div>
            <div class="account-author-preview__identity">
              <img class="account-author-preview__avatar" data-author-preview-avatar alt="" hidden>
              <span class="account-author-preview__avatar account-author-preview__avatar--placeholder" data-author-preview-avatar-placeholder aria-hidden="true"><i class="fa-solid fa-user"></i></span>
              <div><h3 data-author-preview-name></h3><p data-author-preview-handle></p></div>
            </div>
            <p class="account-author-preview__pronouns" data-author-preview-pronouns></p>
            <p class="account-author-preview__bio" data-author-preview-bio></p>
            <p class="account-author-preview__footnote">This is how your author profile will appear to readers.</p>
          </aside>
        </div>
      </form>
      <div class="account-author-sitecache" data-site-cache-purge hidden>
        <h3><i class="fa-solid fa-broom" aria-hidden="true"></i> Site caches</h3>
        <p>Flush the shared Workers KV cache, this edge location&rsquo;s cached lookups, and the Cloudflare zone cache. Use after changing records (pins, lists, publication details) that have not shown up on the site yet.</p>
        <button type="button" class="auth-signout" data-purge-site-cache><i class="fa-solid fa-broom" aria-hidden="true"></i> Purge site caches</button>
        <p class="account-author-form__status" data-site-cache-status role="status" aria-live="polite"></p>
      </div>
    </section>
    <section class="account-card account-page__viewed" data-author-gate hidden aria-labelledby="author-gate-title">
      <h2 id="author-gate-title">Author profile</h2>
      <p class="account-page__viewed-status">Author tools appear here once your publication is linked on Coffee &amp; Code or you have published a story. <a href="/become-an-author">Learn how to become an author</a>.</p>
    </section>`;
  const body = accountPageShell('Author profile', main, { signedOutMessage: 'Sign in to manage your author profile.' });
  return c.html(renderLayout(c, 'Author profile', body));
});

const draftEditorStyles = `
  <style>
    .draft-publish-dialog__schedule { display: flex; flex-direction: column; font-size: 14px; font-weight: 600; gap: 6px; margin: 16px 0 4px; }
    .draft-publish-dialog__schedule-optional { color: var(--muted); font-size: 12px; font-weight: 400; }
    .draft-publish-dialog__schedule input { background: var(--paper-deep); border: 1px solid var(--line); color: var(--ink); font: inherit; padding: 8px 10px; }
    .draft-publish-dialog__hint { color: var(--muted); font-size: 13px; line-height: 1.5; margin: 6px 0 0; }
    .draft-preview h1.draft-preview__title { font-family: Lora, serif; font-size: 34px; line-height: 1.15; margin: 0 0 8px; overflow-wrap: anywhere; }
    .draft-preview__description { color: var(--muted); margin: 0 0 18px; }
    .draft-preview__cover { display: block; margin-bottom: 18px; max-width: 100%; }
    .draft-preview p { line-height: 1.65; margin: 0 0 14px; overflow-wrap: anywhere; white-space: pre-wrap; }
    .draft-preview h1, .draft-preview h2, .draft-preview h3 { font-family: Lora, serif; line-height: 1.25; margin: 20px 0 10px; overflow-wrap: anywhere; }
    .draft-preview blockquote { border-left: 3px solid var(--accent); color: var(--muted); margin: 0 0 14px; padding-left: 14px; white-space: pre-wrap; }
    .draft-preview pre { background: var(--paper-deep); font-size: 14px; overflow-x: auto; padding: 12px; white-space: pre-wrap; }
    .draft-preview code { font-family: ui-monospace, monospace; }
    .draft-preview ul, .draft-preview ol { margin: 0 0 14px; padding-left: 24px; }
    .draft-preview li { line-height: 1.6; margin: 4px 0; white-space: pre-wrap; }
    .draft-preview img, .draft-preview video { max-width: 100%; }
    .draft-preview figure { margin: 0 0 14px; }
    .draft-preview figcaption { color: var(--muted); font-size: 13px; margin-top: 6px; }
    .draft-preview__button { background: var(--accent); color: var(--paper); display: inline-block; font-weight: 700; margin-bottom: 14px; padding: 10px 18px; }
    .draft-preview__card { border: 1px solid var(--line); display: block; margin-bottom: 14px; padding: 12px 14px; }
    .draft-preview__card span { color: var(--muted); display: block; font-size: 13px; }
    .draft-preview__embed { border: 1px solid var(--line); color: var(--muted); font-size: 14px; margin-bottom: 14px; padding: 12px 14px; }
    .draft-preview__math { font-family: ui-monospace, monospace; margin-bottom: 14px; text-align: center; }
    .draft-preview__embed-frame { border: 1px solid var(--line); display: block; margin-bottom: 14px; }
    .draft-preview__empty { color: var(--muted); }
    .draft-preview__sources { border-top: 1px solid var(--line); margin-top: 20px; padding-top: 14px; }
    .draft-preview__sources h2 { font-size: 15px; margin: 0 0 8px; }
    .draft-preview__sources ul { margin: 0; }
    .draft-preview__sources a { color: var(--accent); overflow-wrap: anywhere; }
    .draft-preview__sources span { color: var(--muted); font-size: 13px; }
    .draft-list__item { align-items: center; display: flex; gap: 12px; }
    .draft-list__item > a { flex: 1; min-width: 0; }
    .draft-list__title { display: block; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .draft-list__meta { color: var(--muted); display: block; font-size: 13px; }
    .draft-list__badge { border: 1px solid var(--line-strong); border-radius: 3px; color: var(--accent); display: inline-block; font-size: 10px; font-weight: 700; letter-spacing: .06em; padding: 1px 5px; text-transform: uppercase; }
    .draft-spell-pop { background: var(--paper); border: 1px solid var(--line-strong); border-radius: 8px; box-shadow: 0 12px 32px rgba(0, 0, 0, .5); display: grid; font-size: 14px; gap: 2px; max-width: 300px; padding: 8px; position: fixed; z-index: 400; }
    .draft-spell-pop[hidden] { display: none; }
    .draft-spell-pop__kind { color: var(--muted); font-size: 10px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
    .draft-spell-pop__message { color: var(--muted); font-size: 12px; line-height: 1.4; margin: 0 0 4px; }
    .draft-spell-pop__suggestion { background: transparent; border: 0; border-radius: 4px; color: var(--accent); cursor: pointer; font: inherit; font-weight: 700; padding: 5px 8px; text-align: left; }
    .draft-spell-pop__suggestion:hover { background: var(--paper-deep); color: var(--ink); }
    .draft-spell-pop__actions { border-top: 1px solid var(--line); display: flex; gap: 4px; margin-top: 4px; padding-top: 6px; }
    .draft-spell-pop__minor { background: transparent; border: 0; border-radius: 4px; color: var(--muted); cursor: pointer; font: inherit; font-size: 12px; padding: 4px 6px; }
    .draft-spell-pop__minor:hover { color: var(--ink); }
    .draft-publish-dialog { background: transparent; border: 0; max-width: min(520px, calc(100vw - 32px)); padding: 0; }
    .draft-publish-dialog::backdrop { background: rgba(10, 6, 4, .72); }
    .draft-publish-dialog__card { background: var(--paper); border: 1px solid var(--line-strong); border-radius: 10px; box-shadow: 0 24px 60px rgba(0, 0, 0, .55); padding: 26px; }
    .draft-publish-dialog__card h1 { font-family: Lora, serif; font-size: 27px; line-height: 1.15; margin: 0 0 10px; }
    .draft-publish-dialog__intro { color: var(--muted); font-size: 14px; line-height: 1.55; margin: 0 0 18px; }
    .draft-share-card { border: 1px solid var(--line-strong); border-radius: 8px; overflow: hidden; }
    .draft-share-card__image { aspect-ratio: 1.91 / 1; background: var(--paper-deep); display: block; object-fit: cover; width: 100%; }
    .draft-share-card__body { display: grid; gap: 4px; padding: 12px 14px; }
    .draft-share-card__title { font-weight: 700; line-height: 1.3; overflow-wrap: anywhere; }
    .draft-share-card__description { -webkit-box-orient: vertical; -webkit-line-clamp: 2; color: var(--muted); display: -webkit-box; font-size: 13px; line-height: 1.45; margin: 0; overflow: hidden; }
    .draft-share-card__meta { color: var(--muted); font-size: 11px; font-weight: 700; letter-spacing: .06em; margin-top: 4px; text-transform: uppercase; }
    .draft-publish-dialog__actions { display: flex; gap: 10px; justify-content: flex-end; margin-top: 22px; }
    .draft-slash-menu { background: var(--paper); border: 1px solid var(--line-strong); border-radius: 8px; box-shadow: 0 12px 32px rgba(0, 0, 0, .5); display: grid; gap: 1px; max-height: 300px; overflow-y: auto; padding: 6px; position: fixed; width: 250px; z-index: 400; }
    .draft-slash-menu[hidden] { display: none; }
    .draft-slash-menu__item { align-items: center; background: transparent; border: 0; border-radius: 5px; color: var(--ink); cursor: pointer; display: flex; font: inherit; font-size: 14px; gap: 10px; padding: 7px 10px; text-align: left; }
    .draft-slash-menu__item i { color: var(--accent); font-size: 13px; text-align: center; width: 16px; }
    .draft-slash-menu__item:hover, .draft-slash-menu__item[aria-selected="true"] { background: var(--paper-deep); }
    .draft-slash-menu__empty { color: var(--muted); font-size: 13px; margin: 0; padding: 8px 10px; }
    .draft-select-menu { align-items: center; background: var(--paper); border: 1px solid var(--line-strong); border-radius: 8px; box-shadow: 0 12px 32px rgba(0, 0, 0, .5); display: flex; gap: 1px; padding: 4px; position: fixed; z-index: 400; }
    .draft-select-menu[hidden] { display: none; }
    .draft-select-menu button { background: transparent; border: 0; border-radius: 5px; color: var(--ink); cursor: pointer; font: inherit; font-size: 13px; min-height: 30px; min-width: 30px; padding: 3px 7px; }
    .draft-select-menu button:hover { background: var(--paper-deep); }
    .draft-select-menu button[aria-pressed="true"] { background: var(--paper-deep); color: var(--accent); }
    .draft-select-menu__sep { border-left: 1px solid var(--line); height: 20px; margin: 0 3px; }
    .draft-shortcuts-dialog__list { display: grid; gap: 4px; margin: 0; }
    .draft-shortcuts-dialog__list > div { align-items: baseline; border-bottom: 1px solid var(--line); display: flex; gap: 12px; justify-content: space-between; padding: 7px 0; }
    .draft-shortcuts-dialog__list > div:last-child { border-bottom: 0; }
    .draft-shortcuts-dialog__list dt { font-weight: 700; }
    .draft-shortcuts-dialog__list dd { color: var(--muted); margin: 0; text-align: right; }
    .draft-shortcuts-dialog__list kbd { background: var(--paper-deep); border: 1px solid var(--line); border-radius: 4px; color: var(--ink); font: 600 11px ui-monospace, monospace; padding: 1px 5px; }
    /* Editor page chrome: the site header, tab bar and footer give way to a slim fixed bar. */
    body.layout--editor { --doc-bar-h: 58px; --doc-tools-h: 46px; --doc-top: calc(var(--doc-bar-h) + var(--doc-tools-h)); --doc-side-w: 360px; --doc-outline-w: 230px; --doc-canvas: #1c110c; padding-bottom: 0 !important; }
    html[data-theme="light"] body.layout--editor { --doc-canvas: #ebe5d9; }
    body.layout--editor .site-header, body.layout--editor .mobile-tab-bar, body.layout--editor .site-footer, body.layout--editor #backToTop { display: none !important; }
    body.layout--editor .page-content { max-width: none; padding: 0; width: 100%; }
    body.layout--editor .account-page { margin: 0; max-width: none; padding: 0; }
    body.layout--editor .account-page > h1 { clip: rect(0 0 0 0); height: 1px; overflow: hidden; position: absolute; width: 1px; }
    body.layout--editor .account-layout, body.layout--editor .account-layout__main { display: block; margin: 0; max-width: none; padding: 0; }
    body.layout--editor [data-account-signed-out]:not([hidden]) { padding: 60px 24px; text-align: center; }
    .doc-editor [hidden] { display: none !important; }
    .doc-bar { align-items: center; background: var(--paper); border-bottom: 1px solid var(--line); display: flex; gap: 12px; height: var(--doc-bar-h); left: 0; padding: 0 14px; position: fixed; right: 0; top: 0; z-index: 300; }
    .doc-bar__home { align-items: center; color: var(--accent); display: flex; flex: none; font-size: 24px; height: 40px; justify-content: center; text-decoration: none; width: 36px; }
    .doc-bar__home:hover { color: var(--ink); }
    .doc-bar__main { display: flex; flex: 1; flex-direction: column; min-width: 0; }
    .doc-bar__title-row { align-items: baseline; display: flex; gap: 12px; min-width: 0; }
    .doc-bar__title { background: transparent; border: 1px solid transparent; border-radius: 4px; color: var(--ink); cursor: text; font: 600 17px Lora, serif; max-width: 50vw; overflow: hidden; padding: 0 5px; text-align: left; text-overflow: ellipsis; white-space: nowrap; }
    .doc-bar__title:hover { border-color: var(--line); }
    .doc-bar__status { color: var(--muted); flex: 1; font-size: 12px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .doc-menubar { display: flex; gap: 0; margin-left: 0; }
    .doc-menubar__item { background: transparent; border: 0; border-radius: 4px; color: var(--ink); cursor: pointer; font: 14px 'Source Sans 3', sans-serif; line-height: 1; padding: 4px 7px; }
    .doc-menubar__item:hover, .doc-menubar__item[aria-expanded="true"] { background: var(--paper-deep); }
    .doc-bar__actions { align-items: center; display: flex; flex: none; gap: 6px; }
    .doc-bar__icon { align-items: center; background: transparent; border: 0; border-radius: 50%; color: var(--ink); cursor: pointer; display: inline-flex; font-size: 16px; height: 36px; justify-content: center; width: 36px; }
    .doc-bar__icon:hover { background: var(--paper-deep); }
    .doc-bar__icon[aria-pressed="true"] { background: var(--paper-deep); color: var(--accent); }
    .doc-bar__link { color: var(--accent); font-size: 13px; font-weight: 600; padding: 0 6px; text-decoration: none; }
    .doc-bar__link:hover { color: var(--ink); }
    .doc-bar__publish { align-items: center; background: var(--accent); border: 0; border-radius: 999px; color: var(--paper); cursor: pointer; display: inline-flex; font: 700 14px 'Source Sans 3', sans-serif; gap: 8px; padding: 9px 18px; }
    .doc-bar__publish:hover { filter: brightness(1.08); }
    .doc-bar__publish:disabled { cursor: progress; opacity: .6; }
    .doc-bar__avatar { align-items: center; color: var(--muted); display: flex; font-size: 30px; height: 36px; justify-content: center; text-decoration: none; width: 36px; }
    .doc-bar__avatar img { border-radius: 50%; height: 32px; object-fit: cover; width: 32px; }
    .doc-toolbar-wrap { background: var(--paper); left: 0; padding: 6px 14px; position: fixed; right: 0; top: var(--doc-bar-h); z-index: 290; }
    .doc-toolbar { align-items: center; background: var(--paper-deep); border-radius: 999px; display: flex; gap: 1px; height: 34px; overflow-x: auto; padding: 0 10px; scrollbar-width: none; }
    .doc-toolbar::-webkit-scrollbar { display: none; }
    .doc-toolbar button { align-items: center; background: transparent; border: 0; border-radius: 4px; color: var(--ink); cursor: pointer; display: inline-flex; flex: none; font: inherit; font-size: 14px; height: 28px; justify-content: center; min-width: 28px; padding: 0 6px; position: relative; }
    .doc-toolbar button:hover { background: rgba(178, 172, 136, .18); }
    .doc-toolbar button[aria-pressed="true"] { background: rgba(178, 172, 136, .3); color: var(--accent); }
    .doc-toolbar button:disabled { cursor: default; opacity: .38; }
    .doc-toolbar button:disabled:hover { background: transparent; }
    .doc-toolbar__group { align-items: center; display: inline-flex; flex: none; gap: 1px; }
    .doc-toolbar__badge { bottom: 2px; font-size: 8px; position: absolute; right: 2px; }
    .doc-toolbar__sep { border-left: 1px solid var(--line); flex: none; height: 20px; margin: 0 6px; }
    .doc-toolbar__spacer { flex: 1; }
    .doc-toolbar__select { background: transparent; border: 0; border-radius: 4px; color: var(--ink); cursor: pointer; flex: none; font: 14px 'Source Sans 3', sans-serif; height: 28px; padding: 0 4px; width: 128px; }
    .doc-toolbar__select:hover { background: rgba(178, 172, 136, .18); }
    .doc-toolbar__select option { background: var(--paper); color: var(--ink); }
    .doc-toolbar__select:disabled { opacity: .45; }
    .doc-find { background: var(--paper); border: 1px solid var(--line-strong); border-radius: 8px; box-shadow: 0 12px 32px rgba(0, 0, 0, .5); display: grid; gap: 6px; padding: 10px; position: fixed; right: 24px; top: calc(var(--doc-top) + 8px); width: 340px; z-index: 280; }
    .doc-find__row { align-items: center; display: flex; gap: 4px; }
    .doc-find input[type="search"], .doc-find input[type="text"] { background: var(--paper-deep); border: 1px solid var(--line); border-radius: 4px; color: var(--ink); flex: 1; font: inherit; font-size: 14px; min-width: 0; padding: 6px 8px; }
    .doc-find input:focus { border-color: var(--accent); outline: none; }
    .doc-find button { background: transparent; border: 0; border-radius: 4px; color: var(--ink); cursor: pointer; height: 28px; min-width: 28px; }
    .doc-find button:hover { background: var(--paper-deep); }
    .doc-find__text { font: 600 13px 'Source Sans 3', sans-serif; padding: 0 8px; }
    .doc-find__count { color: var(--muted); font-size: 12px; min-width: 56px; text-align: right; }
    .doc-find__case { align-items: center; color: var(--muted); display: flex; font-size: 12px; gap: 6px; }
    .doc-find-match { background: rgba(217, 164, 65, .35); border-radius: 2px; }
    .doc-find-match.is-current { background: rgba(217, 164, 65, .75); color: #1c110c; }
    .doc-workspace { background: var(--doc-canvas); min-height: 100vh; padding: calc(var(--doc-top) + 22px) 24px 90px; }
    .doc-canvas { margin: 0 auto; max-width: 860px; transition: margin .15s ease; }
    .doc-workspace.has-outline .doc-canvas { margin-left: max(var(--doc-outline-w), calc((100% - 860px) / 2)); }
    .doc-workspace:has(> .doc-side:not([hidden])) .doc-canvas { margin-right: max(var(--doc-side-w), calc((100% - 860px) / 2)); }
    .doc-workspace.has-outline:has(> .doc-side:not([hidden])) .doc-canvas { margin-left: var(--doc-outline-w); margin-right: var(--doc-side-w); }
    .doc-workspace.is-previewing { display: grid; gap: 24px; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
    .doc-workspace.is-previewing .doc-canvas { margin: 0 !important; max-width: none; }
    .doc-workspace.is-previewing .doc-page { padding: 48px 44px 72px; }
    .doc-workspace.is-previewing.has-outline { padding-left: calc(var(--doc-outline-w) + 12px); }
    .doc-workspace.is-previewing:has(> .doc-side:not([hidden])) { padding-right: calc(var(--doc-side-w) + 12px); }
    .doc-workspace.is-viewing-version .doc-canvas, .doc-workspace.is-viewing-version .doc-preview { visibility: hidden; }
    .doc-page { background: var(--paper); border: 1px solid var(--line); border-radius: 4px; box-shadow: 0 10px 30px rgba(0, 0, 0, .45); min-height: calc(100vh - var(--doc-top) - 80px); padding: 64px 80px 96px; }
    @media (max-width: 900px) { .doc-page { padding: 32px 22px 64px; } .doc-workspace { padding-left: 8px; padding-right: 8px; } .doc-workspace.is-previewing { grid-template-columns: 1fr; } .doc-bar__status, .doc-bar__link { display: none; } }
    .doc-page__editor { color: var(--ink); font-family: var(--reader-font, 'Source Sans 3', sans-serif); font-size: 18px; line-height: 1.7; outline: none; position: relative; white-space: pre-wrap; word-wrap: break-word; font-variant-ligatures: none; font-feature-settings: "liga" 0; }
    .doc-page__editor > * + * { margin-top: .75em; }
    .doc-page__editor p { margin: 0; }
    .doc-page__editor .editor-title { font: 700 36px/1.2 Lora, serif; letter-spacing: -.02em; margin: 0 0 6px; }
    .doc-page__editor .editor-description { border-bottom: 1px solid var(--line); color: var(--muted); font-size: 18px; margin: 0 0 26px; padding-bottom: 18px; }
    .doc-page__editor h1, .doc-page__editor h2, .doc-page__editor h3 { font-family: Lora, serif; line-height: 1.25; margin-bottom: 0; }
    .doc-page__editor h1:not(.editor-title) { font-size: 30px; margin-top: 1.1em; }
    .doc-page__editor h2 { font-size: 25px; margin-top: 1em; }
    .doc-page__editor h3 { font-size: 21px; margin-top: .9em; }
    .doc-page__editor blockquote { border-left: 3px solid var(--accent); color: var(--muted); margin-left: 0; margin-right: 0; padding-left: 16px; }
    .doc-page__editor pre { background: var(--paper-deep); border-radius: 4px; font: 14px/1.55 ui-monospace, 'SF Mono', Menlo, monospace; overflow-x: auto; padding: 12px 14px; white-space: pre-wrap; }
    .doc-page__editor code { background: var(--paper-deep); border-radius: 3px; font: .88em ui-monospace, 'SF Mono', Menlo, monospace; padding: 1px 4px; }
    .doc-page__editor pre code { background: none; padding: 0; }
    .doc-page__editor ul, .doc-page__editor ol { padding-left: 28px; }
    .doc-page__editor li > p { margin: 0; }
    .doc-page__editor li + li { margin-top: .25em; }
    .doc-page__editor a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
    .doc-page__editor mark { background: rgba(217, 164, 65, .45); color: inherit; }
    .doc-page__editor hr { border: 0; border-top: 1px solid var(--line-strong); margin: 1.4em 0; }
    .doc-page__editor hr.ProseMirror-selectednode { outline: 2px solid var(--accent); outline-offset: 4px; }
    .doc-page__editor .draft-mention { color: var(--accent); font-weight: 600; }
    .doc-page__editor .is-empty::before { color: var(--muted); content: attr(data-placeholder); float: left; height: 0; opacity: .55; pointer-events: none; }
    .doc-page__editor .ProseMirror-gapcursor { display: none; pointer-events: none; position: absolute; }
    .doc-page__editor .ProseMirror-gapcursor:after { border-top: 1px solid var(--ink); content: ""; display: block; position: absolute; top: -2px; width: 20px; animation: doc-cursor-blink 1.1s steps(2, start) infinite; }
    .doc-page__editor.ProseMirror-focused .ProseMirror-gapcursor { display: block; }
    @keyframes doc-cursor-blink { to { visibility: hidden; } }
    .ProseMirror-hideselection *::selection { background: transparent; }
    .ProseMirror-hideselection { caret-color: transparent; }
    .doc-lint { text-decoration-line: underline; text-decoration-skip-ink: none; text-decoration-style: wavy; text-decoration-thickness: 1.5px; }
    .doc-lint--spelling { text-decoration-color: #e5484d; }
    .doc-lint--grammar { text-decoration-color: #d9a441; }
    .doc-page__editor .tableWrapper { margin: 1em 0; overflow-x: auto; }
    .doc-page__editor table { border-collapse: collapse; table-layout: fixed; width: 100%; }
    .doc-page__editor td, .doc-page__editor th { border: 1px dashed rgba(178, 172, 136, .3); box-sizing: border-box; min-width: 60px; padding: 6px 10px; position: relative; vertical-align: top; }
    .doc-page__editor table.editor-table--borders td, .doc-page__editor table.editor-table--borders th { border: 1px solid var(--line-strong); }
    .doc-page__editor table.editor-table--header tr:first-child > * { background: var(--paper-deep); font-weight: 700; }
    .doc-page__editor table.editor-table--striped tr:nth-child(even) > * { background: rgba(178, 172, 136, .1); }
    .doc-page__editor .selectedCell::after { background: rgba(178, 172, 136, .28); bottom: 0; content: ""; left: 0; pointer-events: none; position: absolute; right: 0; top: 0; z-index: 2; }
    .doc-atom { background: var(--paper-deep); border: 1px solid var(--line); border-radius: 6px; margin: 1em 0; padding: 0; position: relative; white-space: normal; }
    .doc-atom.is-selected, .doc-atom.ProseMirror-selectednode { border-color: var(--accent); box-shadow: 0 0 0 2px rgba(178, 172, 136, .45); }
    .doc-atom__header { align-items: center; border-bottom: 1px solid var(--line); color: var(--muted); cursor: grab; display: flex; font-size: 12px; font-weight: 700; gap: 8px; letter-spacing: .06em; padding: 5px 8px 5px 12px; text-transform: uppercase; }
    .doc-atom__label { align-items: center; display: inline-flex; gap: 7px; }
    .doc-atom__status { color: var(--accent); flex: 1; font-weight: 600; letter-spacing: normal; text-transform: none; }
    .doc-atom__status[data-tone="error"] { color: #e5484d; }
    .doc-atom__actions { display: inline-flex; gap: 2px; margin-left: auto; }
    .doc-atom__action { background: transparent; border: 0; border-radius: 4px; color: var(--muted); cursor: pointer; font-size: 13px; height: 26px; width: 26px; }
    .doc-atom__action:hover { background: var(--paper); color: var(--ink); }
    .doc-atom__body { padding: 10px 12px 0; }
    .doc-atom__body:empty { display: none; }
    .doc-atom__figure { margin: 0; position: relative; }
    .doc-atom__figure img, .doc-atom__figure video { background: var(--paper); border-radius: 3px; display: block; height: auto; margin: 0 auto; max-height: 70vh; max-width: 100%; }
    .doc-atom__overlay { align-items: center; background: rgba(20, 12, 9, .72); border-radius: 3px; display: flex; flex-wrap: wrap; font-size: 14px; gap: 8px; inset: 0; justify-content: center; position: absolute; }
    .doc-atom__overlay[data-tone="error"] { color: #ffb4b4; }
    .doc-atom__empty { align-items: center; border: 1px dashed var(--line); border-radius: 4px; color: var(--muted); display: flex; flex-direction: column; font-size: 14px; gap: 8px; padding: 26px 12px; }
    .doc-atom__empty i { font-size: 22px; }
    .doc-atom__fields { display: grid; gap: 8px 12px; grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 10px 12px 12px; }
    .doc-atom__fields:empty { display: none; }
    .doc-atom__field { display: grid; gap: 3px; }
    .doc-atom__field--wide { grid-column: 1 / -1; }
    .doc-atom__field-label { color: var(--muted); font-size: 11px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; }
    .doc-atom__field input, .doc-atom__field select, .doc-atom__field textarea { background: var(--paper); border: 1px solid var(--line); border-radius: 3px; color: var(--ink); font: inherit; font-size: 14px; padding: 6px 9px; width: 100%; }
    .doc-atom__field input:focus, .doc-atom__field select:focus, .doc-atom__field textarea:focus { border-color: var(--accent); outline: none; }
    .doc-atom__frame { background: var(--paper); border: 1px solid var(--line); border-radius: 3px; display: block; width: 100%; }
    .doc-atom__card { border: 1px solid var(--line); border-radius: 4px; display: grid; gap: 2px; padding: 10px 12px; }
    .doc-atom__card-url { color: var(--muted); font-size: 13px; overflow-wrap: anywhere; }
    .doc-atom__button-preview { background: var(--accent); border-radius: 4px; color: var(--paper); display: inline-block; font-weight: 700; padding: 8px 16px; }
    .doc-atom__math { font-family: ui-monospace, monospace; text-align: center; }
    .doc-atom__note { color: var(--muted); font-size: 13px; margin: 0; }
    .doc-atom__regen { margin-top: 8px; }
    .doc-outline { bottom: 0; left: 0; overflow-y: auto; padding: calc(var(--doc-top) + 22px) 12px 24px 18px; position: fixed; top: 0; width: var(--doc-outline-w); z-index: 10; }
    .doc-outline__header { align-items: center; display: flex; justify-content: space-between; margin-bottom: 8px; }
    .doc-outline__header h2 { color: var(--muted); font: 700 12px 'Source Sans 3', sans-serif; letter-spacing: .08em; margin: 0; text-transform: uppercase; }
    .doc-outline__header button { background: transparent; border: 0; border-radius: 4px; color: var(--muted); cursor: pointer; height: 26px; width: 26px; }
    .doc-outline__header button:hover { background: var(--paper-deep); color: var(--ink); }
    .doc-outline__list { display: grid; gap: 1px; }
    .doc-outline__item { background: transparent; border: 0; border-left: 2px solid transparent; color: var(--ink); cursor: pointer; font: 14px/1.35 'Source Sans 3', sans-serif; overflow: hidden; padding: 5px 8px; text-align: left; text-overflow: ellipsis; white-space: nowrap; }
    .doc-outline__item:hover { background: rgba(178, 172, 136, .12); }
    .doc-outline__item[aria-current="true"] { border-left-color: var(--accent); color: var(--accent); }
    .doc-outline__item--2 { padding-left: 20px; }
    .doc-outline__item--3 { font-size: 13px; padding-left: 32px; }
    .doc-outline__empty { color: var(--muted); font-size: 13px; margin: 0; padding: 0 8px; }
    .doc-side { background: var(--paper); border-left: 1px solid var(--line); bottom: 0; display: flex; flex-direction: column; gap: 10px; overflow-y: auto; padding: 16px 18px 24px; position: fixed; right: 0; top: var(--doc-top); width: var(--doc-side-w); z-index: 200; }
    .doc-side__header { align-items: center; display: flex; justify-content: space-between; }
    .doc-side__header h2 { font: 700 18px Lora, serif; margin: 0; }
    .doc-side__hint { color: var(--muted); font-size: 13px; line-height: 1.45; margin: 0; }
    .doc-side__hint:empty { display: none; }
    .doc-side h3 { font-size: 15px; margin: 10px 0 0; }
    .doc-settings label { color: var(--muted); display: grid; font-size: 11px; font-weight: 700; gap: 4px; letter-spacing: .06em; text-transform: uppercase; }
    .doc-settings input, .doc-settings select, .doc-settings textarea { background: var(--paper-deep); border: 1px solid var(--line); border-radius: 3px; color: var(--ink); font: inherit; font-size: 14px; font-weight: 400; letter-spacing: normal; padding: 7px 10px; text-transform: none; }
    .doc-settings input:focus, .doc-settings select:focus, .doc-settings textarea:focus { border-color: var(--accent); outline: none; }
    .doc-settings textarea { resize: vertical; }
    .doc-settings input[type="file"] { font-size: 13px; padding: 5px; }
    .doc-settings label.doc-settings__check { align-items: center; display: flex; gap: 8px; letter-spacing: normal; text-transform: none; }
    .doc-settings__cover { border: 1px solid var(--line); border-radius: 4px; max-height: 140px; object-fit: cover; width: 100%; }
    .doc-versions__save { justify-content: center; }
    .doc-versions__list { display: grid; gap: 2px; }
    .doc-versions__day { color: var(--muted); font: 700 11px 'Source Sans 3', sans-serif; letter-spacing: .08em; margin: 12px 0 4px; text-transform: uppercase; }
    .doc-versions__item { background: transparent; border: 0; border-left: 3px solid transparent; border-radius: 4px; color: var(--ink); cursor: pointer; display: grid; font: inherit; gap: 1px; padding: 7px 10px; text-align: left; }
    .doc-versions__item:hover { background: var(--paper-deep); }
    .doc-versions__item[aria-pressed="true"] { background: var(--paper-deep); border-left-color: var(--accent); }
    .doc-versions__time { font-weight: 700; }
    .doc-versions__name { color: var(--accent); font-size: 14px; }
    .doc-versions__kind { color: var(--muted); font-size: 12px; }
    .doc-versions__more { justify-content: center; margin-top: 8px; }
    .doc-version-viewer { left: 0; position: absolute; right: 0; top: calc(var(--doc-top) + 12px); padding: 0 24px 90px; }
    .doc-workspace:has(> .doc-side:not([hidden])) .doc-version-viewer { right: var(--doc-side-w); }
    .doc-version-viewer__bar { align-items: center; background: var(--paper-deep); border: 1px solid var(--line-strong); border-radius: 8px; display: flex; gap: 12px; margin: 0 auto 12px; max-width: 860px; padding: 8px 8px 8px 16px; }
    .doc-version-viewer__title { flex: 1; font-weight: 700; }
    .doc-version-viewer__page { margin: 0 auto; max-width: 860px; }
    .doc-wordcount { background: var(--paper); border: 1px solid var(--line); border-radius: 999px; bottom: 16px; box-shadow: 0 6px 18px rgba(0, 0, 0, .35); color: var(--muted); cursor: pointer; font: 600 12px 'Source Sans 3', sans-serif; left: 16px; padding: 6px 12px; position: fixed; z-index: 150; }
    .doc-wordcount:hover { color: var(--ink); }
    .doc-workspace.has-outline .doc-wordcount { left: 18px; }
    .doc-gate { margin: calc(var(--doc-top) + 40px) auto 0; max-width: 640px; }
    .doc-menu { background: var(--paper); border: 1px solid var(--line-strong); border-radius: 8px; box-shadow: 0 12px 32px rgba(0, 0, 0, .5); display: grid; max-height: calc(100vh - 80px); min-width: 250px; overflow-y: auto; padding: 6px 0; position: fixed; z-index: 500; }
    .doc-menu__item { align-items: center; background: transparent; border: 0; color: var(--ink); cursor: pointer; display: grid; font: 14px 'Source Sans 3', sans-serif; gap: 10px; grid-template-columns: 18px 1fr auto 14px; padding: 6px 14px; text-align: left; }
    .doc-menu__item > i:first-child { color: var(--muted); font-size: 13px; text-align: center; }
    .doc-menu__item:hover:not(:disabled), .doc-menu__item:focus-visible { background: var(--paper-deep); outline: none; }
    .doc-menu__item:disabled { cursor: default; opacity: .4; }
    .doc-menu__item[aria-checked="true"]::after { color: var(--accent); content: '\\f00c'; font: 900 11px 'Font Awesome 6 Free'; }
    .doc-menu__shortcut { color: var(--muted); font: 12px 'Source Sans 3', sans-serif; }
    .doc-menu__separator { border-top: 1px solid var(--line); margin: 5px 0; }
    .doc-table-picker { background: var(--paper); border: 1px solid var(--line-strong); border-radius: 8px; box-shadow: 0 12px 32px rgba(0, 0, 0, .5); padding: 10px; position: fixed; z-index: 500; }
    .doc-table-picker__grid { display: grid; gap: 3px; grid-template-columns: repeat(10, 18px); }
    .doc-table-picker__cell { background: var(--paper-deep); border: 1px solid var(--line); border-radius: 2px; cursor: pointer; height: 18px; padding: 0; width: 18px; }
    .doc-table-picker__cell.is-active { background: rgba(178, 172, 136, .5); border-color: var(--accent); }
    .doc-table-picker__label { color: var(--muted); font-size: 13px; margin-top: 8px; text-align: center; }
    .mention-picker--editor { position: fixed; }
    .draft-preview { background: var(--paper); border: 1px solid var(--line); border-radius: 4px; box-shadow: 0 10px 30px rgba(0, 0, 0, .45); min-width: 0; padding: 40px; }
  </style>`;

pages.get('/account/author/draft', (c) => {
  const main = `
    <section class="account-card account-page__viewed" aria-labelledby="drafts-title" data-draft-list>
      <div class="account-card__header"><h2 id="drafts-title"><i class="fa-solid fa-pen-to-square" aria-hidden="true"></i> Drafts</h2><button type="button" class="auth-signout" data-draft-new><i class="fa-solid fa-plus" aria-hidden="true"></i> New draft</button></div>
      <p class="account-page__viewed-status" data-drafts-status role="status" aria-live="polite">Loading your drafts…</p>
      <ul data-drafts-list></ul>
      <p class="account-page__blocks-note">Drafts are stored in your AT Protocol account as <code>cc.coffeencode.author.draft</code> records and sync automatically while you write. Published posts appear too — editing one creates a draft copy of it.</p>
    </section>
    <section class="account-card account-page__viewed" data-draft-gate hidden aria-labelledby="draft-gate-title">
      <h2 id="draft-gate-title">Drafts</h2>
      <p class="account-page__viewed-status">Author tools appear here once your publication is linked on Coffee &amp; Code or you have published a story. <a href="/become-an-author">Learn how to become an author</a>.</p>
    </section>`;
  const body = accountPageShell('Drafts', main, { signedOutMessage: 'Sign in to write and manage your drafts.' });
  return c.html(renderLayout(c, 'Drafts', `${draftEditorStyles}${body}`, '<meta name="robots" content="noindex">'));
});

pages.get('/account/author/draft/:rkey', (c) => {
  const rkey = c.req.param('rkey');
  if (!/^[a-zA-Z0-9._~:-]{1,512}$/.test(rkey)) {
    return c.html(renderLayout(c, 'Draft not found', '<section class="not-found"><h1>Draft not found</h1><p>This draft link is invalid.</p><a href="/account/author/draft" class="read-link">Back to drafts <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a></section>'), 404);
  }
  const inner = `
    <section class="doc-editor" data-draft-editor data-draft-rkey="${escapeHtml(rkey)}" aria-labelledby="draft-editor-title">
      <h1 id="draft-editor-title" class="visually-hidden">Edit draft</h1>
      <header class="doc-bar">
        <a class="doc-bar__home" href="/account/author/draft" title="All drafts" aria-label="All drafts"><i class="fa-solid fa-mug-hot" aria-hidden="true"></i></a>
        <div class="doc-bar__main">
          <div class="doc-bar__title-row">
            <button type="button" class="doc-bar__title" data-doc-bar-title title="Edit the title">Untitled story</button>
            <span class="doc-bar__status" data-draft-status role="status" aria-live="polite">Loading draft…</span>
          </div>
          <nav class="doc-menubar" data-doc-menubar aria-label="Editor menus"></nav>
        </div>
        <div class="doc-bar__actions">
          <button type="button" class="doc-bar__icon" data-action="versionHistory" aria-pressed="false" title="Version history" aria-label="Version history"><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i></button>
          <button type="button" class="doc-bar__icon" data-action="preview" aria-pressed="false" title="Preview" aria-label="Preview"><i class="fa-solid fa-eye" aria-hidden="true"></i></button>
          <button type="button" class="doc-bar__icon" data-action="settings" aria-pressed="false" title="Story settings — tags, cover, sources" aria-label="Story settings"><i class="fa-solid fa-gear" aria-hidden="true"></i></button>
          <a class="doc-bar__link" data-draft-published-link hidden target="_blank" rel="noopener"><i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i> View story</a>
          <button type="button" class="doc-bar__publish" data-draft-publish><i class="fa-solid fa-paper-plane" aria-hidden="true"></i> Publish</button>
          <a class="doc-bar__avatar" href="/account" title="Your account" aria-label="Your account"><img data-doc-avatar alt="" hidden><i class="fa-solid fa-circle-user" data-doc-avatar-placeholder aria-hidden="true"></i></a>
        </div>
      </header>
      <div class="doc-toolbar-wrap">
        <div class="doc-toolbar" role="toolbar" aria-label="Formatting" data-draft-toolbar>
          <button type="button" data-action="undo" data-shortcut="Mod+Z" title="Undo" aria-label="Undo"><i class="fa-solid fa-rotate-left" aria-hidden="true"></i></button>
          <button type="button" data-action="redo" data-shortcut="Mod+Y" title="Redo" aria-label="Redo"><i class="fa-solid fa-rotate-right" aria-hidden="true"></i></button>
          <span class="doc-toolbar__sep" aria-hidden="true"></span>
          <select class="doc-toolbar__select" data-block-style aria-label="Text style" title="Text style">
            <option value="paragraph">Normal text</option>
            <option value="heading1">Heading 1</option>
            <option value="heading2">Heading 2</option>
            <option value="heading3">Heading 3</option>
            <option value="blockquote">Quote</option>
            <option value="code_block">Code block</option>
          </select>
          <span class="doc-toolbar__sep" aria-hidden="true"></span>
          <button type="button" data-action="bold" data-shortcut="Mod+B" aria-pressed="false" title="Bold" aria-label="Bold"><i class="fa-solid fa-bold" aria-hidden="true"></i></button>
          <button type="button" data-action="italic" data-shortcut="Mod+I" aria-pressed="false" title="Italic" aria-label="Italic"><i class="fa-solid fa-italic" aria-hidden="true"></i></button>
          <button type="button" data-action="underline" data-shortcut="Mod+U" aria-pressed="false" title="Underline" aria-label="Underline"><i class="fa-solid fa-underline" aria-hidden="true"></i></button>
          <button type="button" data-action="strike" data-shortcut="Mod+Shift+X" aria-pressed="false" title="Strikethrough" aria-label="Strikethrough"><i class="fa-solid fa-strikethrough" aria-hidden="true"></i></button>
          <button type="button" data-action="highlight" aria-pressed="false" title="Highlight" aria-label="Highlight"><i class="fa-solid fa-highlighter" aria-hidden="true"></i></button>
          <button type="button" data-action="code" data-shortcut="Mod+Shift+M" aria-pressed="false" title="Inline code" aria-label="Inline code"><i class="fa-solid fa-code" aria-hidden="true"></i></button>
          <button type="button" data-action="link" data-shortcut="Mod+K" aria-pressed="false" title="Link" aria-label="Link"><i class="fa-solid fa-link" aria-hidden="true"></i></button>
          <span class="doc-toolbar__sep" aria-hidden="true"></span>
          <button type="button" data-action="alignLeft" data-shortcut="Mod+Shift+L" aria-pressed="false" title="Align left" aria-label="Align left"><i class="fa-solid fa-align-left" aria-hidden="true"></i></button>
          <button type="button" data-action="alignCenter" data-shortcut="Mod+Shift+E" aria-pressed="false" title="Align center" aria-label="Align center"><i class="fa-solid fa-align-center" aria-hidden="true"></i></button>
          <button type="button" data-action="alignRight" data-shortcut="Mod+Shift+R" aria-pressed="false" title="Align right" aria-label="Align right"><i class="fa-solid fa-align-right" aria-hidden="true"></i></button>
          <button type="button" data-action="alignJustify" data-shortcut="Mod+Shift+J" aria-pressed="false" title="Justify" aria-label="Justify"><i class="fa-solid fa-align-justify" aria-hidden="true"></i></button>
          <span class="doc-toolbar__sep" aria-hidden="true"></span>
          <button type="button" data-action="bulletList" data-shortcut="Mod+Shift+8" aria-pressed="false" title="Bulleted list" aria-label="Bulleted list"><i class="fa-solid fa-list-ul" aria-hidden="true"></i></button>
          <button type="button" data-action="orderedList" data-shortcut="Mod+Shift+7" aria-pressed="false" title="Numbered list" aria-label="Numbered list"><i class="fa-solid fa-list-ol" aria-hidden="true"></i></button>
          <button type="button" data-action="outdent" data-shortcut="Shift+Tab" title="Decrease indent" aria-label="Decrease indent"><i class="fa-solid fa-outdent" aria-hidden="true"></i></button>
          <button type="button" data-action="indent" data-shortcut="Tab" title="Increase indent" aria-label="Increase indent"><i class="fa-solid fa-indent" aria-hidden="true"></i></button>
          <span class="doc-toolbar__sep" aria-hidden="true"></span>
          <button type="button" data-action="image" title="Insert image" aria-label="Insert image"><i class="fa-solid fa-image" aria-hidden="true"></i></button>
          <button type="button" data-action="video" title="Insert video" aria-label="Insert video"><i class="fa-solid fa-film" aria-hidden="true"></i></button>
          <button type="button" data-action="table" title="Insert table" aria-label="Insert table"><i class="fa-solid fa-table" aria-hidden="true"></i></button>
          <button type="button" data-action="divider" title="Divider" aria-label="Divider"><i class="fa-solid fa-minus" aria-hidden="true"></i></button>
          <button type="button" data-action="embed" title="Website embed" aria-label="Website embed"><i class="fa-solid fa-window-restore" aria-hidden="true"></i></button>
          <button type="button" data-action="linkCard" title="Link card" aria-label="Link card"><i class="fa-solid fa-globe" aria-hidden="true"></i></button>
          <button type="button" data-action="button" title="Button" aria-label="Button"><i class="fa-solid fa-square-check" aria-hidden="true"></i></button>
          <button type="button" data-action="bskyPost" title="Bluesky post" aria-label="Bluesky post"><i class="fa-brands fa-bluesky" aria-hidden="true"></i></button>
          <button type="button" data-action="math" title="Math" aria-label="Math"><i class="fa-solid fa-square-root-variable" aria-hidden="true"></i></button>
          <span class="doc-toolbar__sep" aria-hidden="true"></span>
          <button type="button" data-action="clear" data-shortcut="Mod+\\" title="Clear formatting" aria-label="Clear formatting"><i class="fa-solid fa-text-slash" aria-hidden="true"></i></button>
          <button type="button" data-action="spellcheck" aria-pressed="true" title="Spelling and grammar" aria-label="Spelling and grammar"><i class="fa-solid fa-spell-check" aria-hidden="true"></i></button>
          <span class="doc-toolbar__group" data-table-only hidden>
            <span class="doc-toolbar__sep" aria-hidden="true"></span>
            <button type="button" data-action="rowAbove" title="Insert row above" aria-label="Insert row above"><i class="fa-solid fa-arrow-up" aria-hidden="true"></i></button>
            <button type="button" data-action="rowBelow" title="Insert row below" aria-label="Insert row below"><i class="fa-solid fa-arrow-down" aria-hidden="true"></i></button>
            <button type="button" data-action="colLeft" title="Insert column left" aria-label="Insert column left"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i></button>
            <button type="button" data-action="colRight" title="Insert column right" aria-label="Insert column right"><i class="fa-solid fa-arrow-right" aria-hidden="true"></i></button>
            <button type="button" data-action="deleteRow" title="Delete row" aria-label="Delete row"><i class="fa-solid fa-grip-lines" aria-hidden="true"></i><i class="fa-solid fa-xmark doc-toolbar__badge" aria-hidden="true"></i></button>
            <button type="button" data-action="deleteCol" title="Delete column" aria-label="Delete column"><i class="fa-solid fa-grip-lines-vertical" aria-hidden="true"></i><i class="fa-solid fa-xmark doc-toolbar__badge" aria-hidden="true"></i></button>
            <button type="button" data-action="deleteTable" title="Delete table" aria-label="Delete table"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>
          </span>
          <span class="doc-toolbar__spacer" aria-hidden="true"></span>
          <button type="button" data-action="outline" title="Outline" aria-label="Show outline"><i class="fa-solid fa-list" aria-hidden="true"></i></button>
          <button type="button" data-action="shortcuts" data-shortcut="Mod+/" title="Keyboard shortcuts" aria-label="Keyboard shortcuts"><i class="fa-regular fa-keyboard" aria-hidden="true"></i></button>
        </div>
      </div>
      <div class="doc-find" data-find-bar hidden role="search" aria-label="Find and replace">
        <div class="doc-find__row">
          <input type="search" data-find-input placeholder="Find in story" aria-label="Find" autocomplete="off">
          <span class="doc-find__count" data-find-count aria-live="polite"></span>
          <button type="button" data-find-prev title="Previous match" aria-label="Previous match"><i class="fa-solid fa-chevron-up" aria-hidden="true"></i></button>
          <button type="button" data-find-next title="Next match" aria-label="Next match"><i class="fa-solid fa-chevron-down" aria-hidden="true"></i></button>
          <button type="button" data-find-close title="Close" aria-label="Close find"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
        </div>
        <div class="doc-find__row" data-replace-row hidden>
          <input type="text" data-replace-input placeholder="Replace with" aria-label="Replace with" autocomplete="off">
          <button type="button" class="doc-find__text" data-replace-one>Replace</button>
          <button type="button" class="doc-find__text" data-replace-all>All</button>
        </div>
        <label class="doc-find__case"><input type="checkbox" data-find-case> Match case</label>
      </div>
      <div class="doc-workspace" data-draft-workspace hidden>
        <aside class="doc-outline" data-doc-outline hidden aria-label="Outline">
          <div class="doc-outline__header"><h2>Outline</h2><button type="button" data-action="outline" title="Hide outline" aria-label="Hide outline"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button></div>
          <div class="doc-outline__list" data-outline-list></div>
        </aside>
        <div class="doc-canvas">
          <div class="doc-page" data-editor-mount></div>
        </div>
        <article class="doc-preview draft-preview" data-draft-preview hidden aria-label="Story preview"></article>
        <div class="doc-version-viewer" data-version-viewer hidden>
          <div class="doc-version-viewer__bar">
            <span class="doc-version-viewer__title" data-version-viewer-title></span>
            <button type="button" class="doc-bar__publish" data-version-restore><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i> Restore this version</button>
            <button type="button" class="doc-bar__icon" data-version-viewer-close title="Back to editing" aria-label="Back to editing"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
          </div>
          <article class="doc-page doc-version-viewer__page draft-preview" data-version-viewer-body></article>
        </div>
        <aside class="doc-side doc-versions" data-doc-versions hidden aria-labelledby="doc-versions-title">
          <div class="doc-side__header"><h2 id="doc-versions-title">Version history</h2><button type="button" class="doc-bar__icon" data-version-close title="Close" aria-label="Close version history"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button></div>
          <button type="button" class="auth-signout doc-versions__save" data-action="saveVersion"><i class="fa-solid fa-floppy-disk" aria-hidden="true"></i> Save a named version</button>
          <p class="doc-side__hint">A version is saved about every minute while you write, and whenever you publish. Versions are public records on your account.</p>
          <p class="doc-side__hint" data-version-status role="status" aria-live="polite"></p>
          <div class="doc-versions__list" data-version-list></div>
        </aside>
        <aside class="doc-side doc-settings" data-draft-settings-panel hidden aria-labelledby="doc-settings-title">
          <div class="doc-side__header"><h2 id="doc-settings-title">Story settings</h2><button type="button" class="doc-bar__icon" data-settings-close title="Close" aria-label="Close story settings"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button></div>
          <p class="doc-side__hint">Settings aren't part of undo. They save with the draft.</p>
          <label>Publication<select name="draft-publication" data-draft-field="publication"><option value="" disabled selected>Loading publications…</option></select></label>
          <label>Tags — comma separated<textarea name="draft-tags" rows="2" placeholder="coffee, code, …" data-draft-field="tags"></textarea></label>
          <label>Co-authors — comma separated handles<input name="draft-coauthors" type="text" placeholder="friend.bsky.social, did:plc:…" autocomplete="off" autocapitalize="none" spellcheck="false" data-draft-field="coauthors" data-handle-typeahead data-typeahead-multiple data-typeahead-limit="6"></label>
          <label>Cover image<input name="draft-cover" type="file" accept="image/*" data-draft-field="cover"></label>
          <img class="doc-settings__cover" data-draft-cover-preview alt="" hidden>
          <label class="doc-settings__check"><input name="draft-cover-remove" type="checkbox" data-draft-field="coverRemove"> Remove current cover</label>
          <h3><i class="fa-solid fa-book-open" aria-hidden="true"></i> Sources</h3>
          <p class="doc-side__hint">These become the sources card shown alongside your published story.</p>
          <label>Source links — one URL per line<textarea name="draft-sources" rows="3" placeholder="https://example.com/article" data-draft-field="sources"></textarea></label>
          <label>Source document — URL or at:// URI (optional)<input name="draft-backlink" type="text" placeholder="https://docs.google.com/… or at://did:plc:…" data-draft-field="backlink"></label>
        </aside>
        <button type="button" class="doc-wordcount" data-doc-wordcount title="Word count" aria-label="Word count">0 words</button>
      </div>
      <input type="file" data-draft-import-file accept=".md,.markdown,.mdx,.docx,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document" hidden>
      <section class="account-card account-page__viewed doc-gate" data-draft-gate hidden aria-labelledby="draft-gate-title">
        <h2 id="draft-gate-title">Drafts</h2>
        <p class="account-page__viewed-status">Author tools appear here once your publication is linked on Coffee &amp; Code or you have published a story. <a href="/become-an-author">Learn how to become an author</a>.</p>
      </section>
      <dialog class="draft-publish-dialog" data-draft-publish-dialog aria-labelledby="draft-publish-dialog-title">
        <div class="draft-publish-dialog__card">
          <h1 id="draft-publish-dialog-title">Publish post</h1>
          <p class="draft-publish-dialog__intro">Publishing this post will publish it as a record on your account, and it will be shown on the Coffee &amp; Code home page.</p>
          <div class="draft-share-card" data-draft-publish-preview></div>
          <label class="draft-publish-dialog__schedule">Publish at <span class="draft-publish-dialog__schedule-optional">optional — leave blank for right now</span>
            <input type="datetime-local" data-draft-schedule>
          </label>
          <p class="draft-publish-dialog__hint">A future time schedules the story: it stays off the home page until then, and its story link works as a preview right away. To publish a scheduled story early, republish with this field cleared.</p>
          <label class="draft-publish-dialog__schedule" data-draft-update-note-row hidden>Update note <span class="draft-publish-dialog__schedule-optional">optional — shown to readers under the headline</span>
            <input type="text" data-draft-update-note maxlength="500" placeholder="What changed? For example: corrected the benchmark numbers">
          </label>
          <div class="draft-publish-dialog__actions">
            <button type="button" class="account-author-form__cancel" data-draft-publish-cancel>Cancel</button>
            <button type="button" class="auth-signout" data-draft-publish-confirm><i class="fa-solid fa-paper-plane" aria-hidden="true"></i> Publish</button>
          </div>
        </div>
      </dialog>
      <dialog class="draft-publish-dialog draft-shortcuts-dialog" data-draft-shortcuts-dialog aria-labelledby="draft-shortcuts-title">
        <div class="draft-publish-dialog__card">
          <h1 id="draft-shortcuts-title">Keyboard shortcuts</h1>
          <dl class="draft-shortcuts-dialog__list" data-shortcut-list></dl>
          <div class="draft-publish-dialog__actions"><button type="button" class="auth-signout" data-dialog-close>Close</button></div>
        </div>
      </dialog>
      <dialog class="draft-publish-dialog draft-shortcuts-dialog" data-wordcount-dialog aria-labelledby="draft-wordcount-title">
        <div class="draft-publish-dialog__card">
          <h1 id="draft-wordcount-title">Word count</h1>
          <dl class="draft-shortcuts-dialog__list" data-wordcount-body></dl>
          <div class="draft-publish-dialog__actions"><button type="button" class="auth-signout" data-dialog-close>Close</button></div>
        </div>
      </dialog>
      <script type="module" src="/components/typeahead.js"></script>
    </section>`;
  const body = accountPageShell('Edit draft', inner, { signedOutMessage: 'Sign in to edit this draft.', hideSidebar: true });
  return c.html(renderLayout(c, 'Edit draft', `${draftEditorStyles}${body}`, '<meta name="robots" content="noindex">', undefined, false, { bodyClass: 'layout--editor' }));
});

// Hidden author tool — creates a site.standard.publication record in the
// visitor's own repository. Deliberately unlinked; uses its own minimal-scope
// OAuth client (oauth-client-metadata-create.json) rather than the site
// session so the permission never lands in normal sign-ins.
pages.get('/account/author/create', (c) => {
  const styles = `<style>
    .pub-create { max-width: 680px; margin: 0 auto; }
    .pub-create h1 { margin-top: 0; }
    .pub-create__intro { color: var(--muted); line-height: 1.6; }
    .pub-create__steps { color: var(--muted); line-height: 1.6; margin: 18px 0 24px; padding-left: 24px; }
    .pub-create__steps li + li { margin-top: 8px; }
    .pub-create__steps a { color: var(--accent); }
    .pub-create__field { display: flex; flex-direction: column; font-size: 14px; font-weight: 600; gap: 6px; margin-bottom: 14px; }
    .pub-create__field input[type="text"], .pub-create__field input[type="number"], .pub-create__field textarea { background: var(--paper-deep); border: 1px solid var(--line); color: var(--ink); font: inherit; font-weight: 400; padding: 9px 12px; }
    .pub-create__colors { display: grid; gap: 10px; grid-template-columns: repeat(2, 1fr); margin-bottom: 14px; }
    @media (min-width: 560px) { .pub-create__colors { grid-template-columns: repeat(4, 1fr); } }
    .pub-create__colors label { align-items: center; display: flex; font-size: 13px; gap: 8px; }
    .pub-create__colors input { block-size: 32px; border: 1px solid var(--line); inline-size: 100%; padding: 2px; }
    .pub-create__actions { align-items: center; display: flex; gap: 12px; margin-top: 18px; }
    .pub-create__switch { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: 13px; text-decoration: underline; }
    .pub-create__status { color: var(--muted); font-size: 14px; margin: 16px 0 0; min-height: 1.2em; }
    .pub-create__result { background: var(--paper-deep); border: 1px solid var(--accent); font-size: 14px; line-height: 1.6; margin-top: 16px; overflow-wrap: anywhere; padding: 14px 16px; }
    .pub-create__result code { color: var(--accent); }
    .pub-create__registered { border-top: 1px solid var(--line); margin-top: 28px; padding-top: 20px; }
    .pub-create__registered h2 { font-size: 18px; margin-top: 0; }
    .pub-create__registered ul { list-style: none; margin: 12px 0 18px; padding: 0; }
    .pub-create__registered li { align-items: center; border-bottom: 1px solid var(--line); display: flex; gap: 12px; padding: 8px 0; }
    .pub-create__registered li code { overflow-wrap: anywhere; }
    .pub-create__registered li button { background: none; border: 0; color: var(--muted); cursor: pointer; font-size: 13px; margin-left: auto; text-decoration: underline; white-space: nowrap; }
    .pub-create__registered li button:hover { color: var(--ink); }
  </style>`;
  const body = `
    ${styles}
    <section class="account-card pub-create" data-publication-create aria-labelledby="pub-create-title">
      <h1 id="pub-create-title">Create a publication</h1>
      <p class="pub-create__intro">Create a publication under your own account, write a post for it, and send me the post’s view link so I can review it for Coffee &amp; Code. You keep ownership of your account and your work.</p>
      <ol class="pub-create__steps">
        <li>Sign in and create your publication below. Its URL will be <code>coffeencode.cc/author/&lt;your-handle&gt;</code>.</li>
        <li>Open your <a href="/account/author/draft">drafts</a>, choose the new publication, and write the post you want to share.</li>
        <li>Send me the post’s <strong>view link</strong> in a <a href="${externalLinkUrl('https://bsky.app/profile/did:plc:l37td5yhxl2irrzrgvei4qay')}" target="_blank" rel="noopener noreferrer">Bluesky DM</a>.</li>
      </ol>
      <div data-pub-signin hidden>
        <label class="pub-create__field">Your handle or DID<input type="text" data-pub-identifier placeholder="you.bsky.social or did:plc:…" autocomplete="off" autocapitalize="none" spellcheck="false" data-handle-typeahead data-typeahead-limit="5"></label>
        <div class="pub-create__actions"><button type="button" class="auth-signout" data-pub-signin-button><i class="fa-solid fa-arrow-right" aria-hidden="true"></i> Sign in</button></div>
      </div>
      <form data-pub-form hidden>
        <label class="pub-create__field">Name<input type="text" data-pub-name required maxlength="280" placeholder="My publication"></label>
        <label class="pub-create__field">Description<textarea data-pub-description rows="3" maxlength="3000" placeholder="What the publication covers"></textarea></label>
        <label class="pub-create__field">Icon — optional<input type="file" data-pub-icon accept="image/*"></label>
        <div class="pub-create__colors">
          <label>Accent<input type="color" data-pub-color="accent" value="#b2ac88"></label>
          <label>Accent text<input type="color" data-pub-color="accentForeground" value="#28190e"></label>
          <label>Background<input type="color" data-pub-color="background" value="#28190e"></label>
          <label>Text<input type="color" data-pub-color="foreground" value="#ffffff"></label>
        </div>
        <label class="pub-create__field">Page width (px)<input type="number" data-pub-width value="768" min="320" max="2000" step="1"></label>
        <div class="pub-create__actions">
          <button type="submit" class="auth-signout" data-pub-submit><i class="fa-solid fa-plus" aria-hidden="true"></i> Create publication</button>
          <button type="button" class="pub-create__switch" data-pub-switch>Use a different account</button>
        </div>
      </form>
      <p class="pub-create__status" data-pub-status role="status" aria-live="polite">Loading…</p>
      <div class="pub-create__result" data-pub-result hidden></div>
      <section class="pub-create__registered" data-pub-registered hidden aria-labelledby="pub-registered-title">
        <h2 id="pub-registered-title">Publications on Coffee &amp; Code</h2>
        <p class="pub-create__intro">This list reads the site's registration record — <code>at://did:plc:l37td5yhxl2irrzrgvei4qay/cc.coffeencode.publications/self</code>. Publications created by the site owner are also discovered automatically; a publication in your own repository shows on the site once its URI is registered here — ask the site owner.</p>
        <ul data-pub-registered-list></ul>
        <div data-pub-admin hidden>
          <label class="pub-create__field">Add a publication URI<input type="text" data-pub-add-uri placeholder="at://did:plc:…/site.standard.publication/…" autocomplete="off" spellcheck="false"></label>
          <div class="pub-create__actions"><button type="button" class="auth-signout" data-pub-add-button><i class="fa-solid fa-plus" aria-hidden="true"></i> Add to Coffee &amp; Code</button></div>
        </div>
      </section>
    </section>
    <script type="module" src="/components/typeahead.js"></script>`;
  return c.html(renderLayout(c, 'Create a publication', body, '<meta name="robots" content="noindex">'));
});

pages.get('/become-an-author', (c) => {
  const body = `
    <section class="author-invitation" aria-labelledby="author-invitation-title">
      <h1 id="author-invitation-title">Become an author</h1>
      <p class="author-invitation__intro">Have something you’d like to publish? Create a publication, write a post you want to share, and send me its view link. I’ll review it and let you know if it’s a good fit for Coffee &amp; Code.</p>
      <ol class="author-invitation__steps">
        <li>
          <h2>Create your publication</h2>
          <p>Go to <a href="${externalLinkUrl('https://coffeencode.cc/account/author/create')}">https://coffeencode.cc/account/author/create</a> and sign in with your Bluesky account. Create a publication under your own account so you keep control of your stories and attribution.</p>
        </li>
        <li>
          <h2>Write a post to share</h2>
          <p>Open your <a href="/account/author/draft">drafts</a>, select the publication you just created, and write the post you’d like me to review.</p>
        </li>
        <li>
          <h2>Send me the view link</h2>
          <p><a href="${externalLinkUrl('https://bsky.app/profile/did:plc:l37td5yhxl2irrzrgvei4qay')}" target="_blank" rel="noopener noreferrer">DM me on Bluesky</a> with the post’s <strong>view link</strong>. I’ll review it and let you know if it’s a good fit for Coffee &amp; Code.</p>
        </li>
      </ol>
    </section>
  `;

  const metaTags = `
    <meta name="description" content="Submit your work to Coffee &amp; Code by DMing your document and publication link for review.">
  `;
  return c.html(renderLayout(c, 'Become an Author', body, metaTags));
});

function formatDate(date?: string) {
  if (typeof date !== 'string' || !date) return '';
  const parsed = new Date(date);
  if (!Number.isFinite(parsed.getTime())) return '';
  return parsed.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

function excerpt(post: Pick<StandardDocument, 'description'> & { content?: string }) {
  const description = typeof post.description === 'string' ? post.description : '';
  const content = typeof post.content === 'string' ? post.content : '';
  const text = descriptionText(description, content);
  if (!text) return '';
  // Generated openings are constrained visually to two lines instead; only
  // intentionally written deks receive a character-length excerpt here.
  if (!hasAuthoredDescription(description, content)) return text;
  return text.length > 150 ? `${text.substring(0, 150).trimEnd()}…` : text;
}

function dekClass(post: Pick<StandardDocument, 'description'> & { content?: string }) {
  return hasAuthoredDescription(
    typeof post.description === 'string' ? post.description : '',
    typeof post.content === 'string' ? post.content : '',
  ) ? '' : ' dek--clamped';
}

pages.get('/authors', async (c) => {
  const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
  const allPosts = await fetchArticles(pds, c.env.OWNER_DID);
  const authors = new Map<string, { author: NonNullable<StandardDocument['author']>; postCount: number }>();

  allPosts.forEach((post) => {
    if (!post.author) return;
    const key = post.author.handle.toLowerCase();
    const existing = authors.get(key);
    if (existing) {
      existing.postCount += 1;
    } else {
      authors.set(key, { author: post.author, postCount: 1 });
    }
  });

  const escapeHtml = (value: string) => value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const authorItems = [...authors.values()]
    .sort((a, b) => (a.author.displayName || a.author.handle).localeCompare(b.author.displayName || b.author.handle))
    .map(({ author, postCount }) => {
      const name = author.displayName || author.handle;
      const avatar = author.avatar ? proxyAvatarUrl(author.avatar) : '';
      return `<a class="author-card" href="/author/${encodeURIComponent(author.handle)}">
        ${avatar ? `<img src="${escapeHtml(avatar)}" alt="" class="author-card__avatar" width="64" height="64" loading="lazy" decoding="async">` : '<span class="author-card__avatar author-card__avatar--placeholder" aria-hidden="true"></span>'}
        <span class="author-card__details"><strong data-author-verification-did="${escapeHtml(author.did)}">${escapeHtml(name)}</strong><span>@${escapeHtml(author.handle)}</span><span>${postCount} ${postCount === 1 ? 'story' : 'stories'}</span></span>
      </a>`;
    })
    .join('');

  const body = `
    <section class="authors-page" aria-labelledby="authors-title">
      <header class="authors-page__header">
        <h1 id="authors-title">Authors</h1>
      </header>
      ${authorItems ? `<div class="author-grid">${authorItems}</div>` : '<p class="empty-state">No authors have published stories yet.</p>'}
      <p class="authors-page__invitation"><a class="read-link" href="/become-an-author">Become an author <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a></p>
    </section>
  `;

  const authorsUrl = canonicalUrl(c.req.url);
  const authorsMeta = `
    <meta name="description" content="${escapeHtml(`Meet the writers behind ${c.env.PUB_NAME}.`)}">
    <meta property="og:title" content="Authors | Coffee and Code.">
    <meta property="og:url" content="${escapeHtml(authorsUrl)}">
    <link rel="canonical" href="${escapeHtml(authorsUrl)}">
  `;
  return c.html(renderLayout(c, 'Authors', body, authorsMeta));
});

pages.get('/tags', async (c) => {
  const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
  const allPosts = await fetchArticles(pds, c.env.OWNER_DID);
  const selectedTag = (c.req.query('tag') || '').trim();
  const tagQuery = (c.req.query('q') || '').trim().toLocaleLowerCase();
  const escapeHtml = (value: string) => value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const tagCounts = new Map<string, { label: string; count: number }>();
  allPosts.forEach((post) => {
    const postTags = new Set((post.tags || []).map((tag) => tag.toLocaleLowerCase()));
    postTags.forEach((key) => {
      const label = (post.tags || []).find((tag) => tag.toLocaleLowerCase() === key) || key;
      const existing = tagCounts.get(key);
      tagCounts.set(key, { label: existing?.label || label, count: (existing?.count || 0) + 1 });
    });
  });
  const tags = [...tagCounts.entries()]
    .map(([key, value]) => ({ key, ...value }))
    .filter(({ label }) => !tagQuery || label.toLocaleLowerCase().includes(tagQuery))
    .sort((a, b) => a.label.localeCompare(b.label));
  const selectedTagKey = selectedTag.toLocaleLowerCase();
  // Show the tag as stories spell it ("Apple"), not as typed in the URL.
  const selectedLabel = tagCounts.get(selectedTagKey)?.label || selectedTag;
  const matchingPosts = selectedTag
    ? allPosts.filter((post) => post.tags?.some((tag) => tag.toLocaleLowerCase() === selectedTagKey))
    : [];
  const tagLinks = tags.map(({ label, count }) => `
    <a class="tag-directory__item${selectedTagKey === label.toLocaleLowerCase() ? ' is-selected' : ''}" href="/tags?tag=${encodeURIComponent(label)}">
      <span>${escapeHtml(label)}</span><span>${count} ${count === 1 ? 'post' : 'posts'}</span>
    </a>`).join('');
  const postItems = renderArchiveStories(matchingPosts, pds, new URL(c.req.url).origin);
  const body = `
    <section class="tags-page" aria-labelledby="tags-title">
      <h1 id="tags-title">Browse by tag</h1>
      <p class="tags-page__intro">Find stories by the topics they cover.</p>
      <form class="tags-search" action="/tags" method="get">
        ${selectedTag ? `<input type="hidden" name="tag" value="${escapeHtml(selectedTag)}">` : ''}
        <label for="tag-search">Search tags</label>
        <input id="tag-search" type="search" name="q" value="${escapeHtml(c.req.query('q') || '')}" placeholder="For example, Apple or MacBook">
        <button type="submit" class="search-button">Search tags</button>
      </form>
      ${tagLinks ? `<nav class="tag-directory" aria-label="Available tags">${tagLinks}</nav>` : '<p class="empty-state">No tags match your search.</p>'}
      ${selectedTag ? `<section class="tag-results" aria-labelledby="tag-results-title"><div class="section-heading"><span id="tag-results-title">Posts tagged “${escapeHtml(selectedLabel)}”</span><span>${matchingPosts.length}</span></div><div class="tag-follow" data-tag-follow data-tag="${escapeHtml(selectedTagKey)}"><button type="button" class="author-follow__button" data-tag-follow-button>Follow tag</button><span class="author-follow__status" data-tag-follow-status role="status" aria-live="polite"></span></div>${postItems ? `<div class="archive-grid">${postItems}</div>` : '<p class="empty-state">No posts use this tag.</p>'}</section>` : ''}
    </section>
  `;
  // Each tag is its own page (?tag= is part of its identity); the tag-name
  // filter (?q=) is not.
  const tagsOrigin = new URL(c.req.url).origin;
  const tagPageUrl = selectedTag ? `${tagsOrigin}/tags?tag=${encodeURIComponent(selectedLabel)}` : `${tagsOrigin}/tags`;
  const tagDescription = selectedTag
    ? `${matchingPosts.length} ${matchingPosts.length === 1 ? 'story' : 'stories'} tagged ${selectedLabel} on ${c.env.PUB_NAME}.`
    : `Browse ${c.env.PUB_NAME} stories by topic.`;
  const tagMetaTags = `
    <meta name="description" content="${escapeHtml(tagDescription)}">
    <meta property="og:title" content="${escapeHtml(selectedTag ? `Stories tagged ${selectedLabel}` : 'Browse by tag')} | Coffee and Code.">
    <meta property="og:description" content="${escapeHtml(tagDescription)}">
    <meta property="og:type" content="website">
    <meta property="og:url" content="${escapeHtml(tagPageUrl)}">
    <link rel="canonical" href="${escapeHtml(tagPageUrl)}">
    ${selectedTag ? `<link rel="alternate" type="application/rss+xml" title="${escapeHtml(`Posts tagged ${selectedLabel} on ${c.env.PUB_NAME}`)}" href="/tag/${encodeURIComponent(selectedLabel)}/rss.xml">` : ''}
  `;
  const tagDocumentTitle = selectedTag ? `Stories tagged ${selectedLabel} | Coffee & Code` : 'Browse by Tag | Coffee & Code';
  return c.html(renderLayout(c, 'Browse by Tag', body, tagMetaTags, tagDocumentTitle));
});

pages.get('/author/:handle', async (c) => {
  const identifier = c.req.param('handle');
  const pdsPromise = getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
  const allPostsPromise = pdsPromise.then((pds) => fetchArticles(pds, c.env.OWNER_DID));
  // Resolve the identifier so co-authored stories (matched by DID) list here
  // too. Handle resolution is independent of the publication repository read,
  // so do not serialize it behind the article list.
  const resolvedDidPromise = /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(identifier)
    ? Promise.resolve(identifier)
    : resolveAtprotoIdentifier(identifier).catch(() => undefined);
  const [pds, allPosts, resolvedDid] = await Promise.all([pdsPromise, allPostsPromise, resolvedDidPromise]);
  const authorPosts = allPosts.filter((post) => post.author?.did.toLowerCase() === identifier.toLowerCase()
    || post.author?.handle.toLowerCase() === identifier.toLowerCase()
    || (resolvedDid ? post.author?.did === resolvedDid || post.coAuthorDids?.includes(resolvedDid) : false));
  const author = authorPosts.find((post) => post.author?.did === resolvedDid)?.author
    || authorPosts[0]?.author
    || (resolvedDid ? await fetchAuthorProfile(resolvedDid, pds) : undefined);
  const publicationUri = authorPosts.find((post) => post.publicationUri)?.publicationUri;

  if (!author) {
    return c.html(renderLayout(c, 'Author Not Found', '<section class="not-found"><h1>Author not found</h1><p>This author has not published in this publication.</p><a href="/archive" class="read-link">Browse archive <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a></section>'), 404);
  }

  const authorCanonicalPath = `/author/${encodeURIComponent(author.handle)}`;
  const currentUrl = new URL(c.req.url);
  if (currentUrl.pathname !== authorCanonicalPath) {
    return c.redirect(`${authorCanonicalPath}${currentUrl.search}`, 301);
  }

  const escapeHtml = (value: string) => value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const authorName = author.displayName || author.handle;
  const authorAvatar = author.avatar ? proxyAvatarUrl(author.avatar) : '';
  const authorBanner = author.banner ? proxyImageUrl(author.banner, pds, 'banner_large') : '';
  const archiveItems = renderArchiveStories(authorPosts, pds, new URL(c.req.url).origin);
  const pinnedPosts = new Set(author.pinnedPosts || []);
  const pinnedArticles = authorPosts.filter((post) => pinnedPosts.has(post.uri));
  const pinnedItems = pinnedArticles
    .map((post) => `
      <article class="author-pinned-card${post.cover ? '' : ' author-pinned-card--no-cover'}"${storyBlockAttribute(post)}>
        ${post.cover ? `<a class="author-pinned-card__image" href="${escapeHtml(post.path)}" aria-label="Read ${escapeHtml(post.title || 'Untitled')}">
          <img src="${escapeHtml(proxyImageUrl(post.cover, pds, 'feed_small'))}" alt="" width="800" height="450" loading="lazy" decoding="async">
        </a>` : ''}
        <div class="author-pinned-card__content">
          <p class="eyebrow">${formatDate(post.publishedAt)}</p>
          <h3><a href="${escapeHtml(post.path)}">${escapeHtml(post.title || 'Untitled')}</a></h3>
          ${excerpt(post) ? `<p class="author-pinned-card__dek${dekClass(post)}">${escapeHtml(excerpt(post))}</p>` : ''}
        </div>
      </article>`)
    .join('');
  const body = `
    <section class="author-page" aria-labelledby="author-title">
      ${authorBanner ? `<img src="${escapeHtml(authorBanner)}" alt="" class="author-page__banner" width="1200" height="400" decoding="async">` : ''}
      <header class="author-page__header">
        ${authorAvatar ? `<img src="${escapeHtml(authorAvatar)}" alt="" class="author-page__avatar" width="88" height="88" decoding="async">` : ''}
        <div><h1 id="author-title" data-author-verification-did="${escapeHtml(author.did)}">${escapeHtml(authorName)}</h1><p>@${escapeHtml(author.handle)}${author.pronouns ? ` · ${escapeHtml(author.pronouns)}` : ''}</p></div>
      </header>
      <div class="author-follow" ${publicationUri ? `data-author-follow data-author-did="${escapeHtml(author.did)}" data-author-name="${escapeHtml(authorName)}" data-publication-uri="${escapeHtml(publicationUri)}"` : ''}>
        <a class="author-page__profile-link" href="${escapeHtml(externalLinkUrl(`https://bsky.app/profile/${encodeURIComponent(author.handle)}`))}" target="_blank" rel="noopener noreferrer">View on Bluesky <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a>
        <button type="button" class="author-follow__button" data-block-user-did="${escapeHtml(author.did)}" data-block-user-name="${escapeHtml(authorName)}" hidden disabled>Block user</button>
        ${publicationUri ? `<button type="button" class="author-follow__button" data-author-follow-button>Follow</button>
        <span class="publication-subscribe" data-publication-subscribe data-publication-uri="${escapeHtml(publicationUri)}"><button type="button" class="author-follow__button publication-subscribe__button" data-publication-subscribe-button>Subscribe</button><span class="author-follow__status" data-publication-subscribe-status role="status" aria-live="polite"></span></span>` : ''}
        <a class="author-germ" data-germ-dm data-germ-did="${escapeHtml(author.did)}" href="#" target="_blank" rel="noopener noreferrer" hidden><img src="/logomarks/germ.png" alt="" width="18" height="18" aria-hidden="true">Message on Germ</a>
        <span class="author-follow__status" data-author-follow-status role="status" aria-live="polite"></span>
      </div>
      ${author.description ? `<p class="author-page__description">${escapeHtml(author.description)}</p>` : ''}
      ${pinnedItems ? `<section class="author-page__pinned" aria-labelledby="author-pinned-title"><div class="section-heading"><span id="author-pinned-title">Pinned posts</span><span>${pinnedArticles.length}</span></div><div class="author-page__pinned-grid">${pinnedItems}</div></section>` : ''}
      <div class="section-heading"><span>Stories</span><span>${authorPosts.length}</span></div>
      <div class="archive-grid">${archiveItems}</div>
    </section>
  `;

  const pageUrl = canonicalUrl(c.req.url);
  // The author's own bio describes their page better than the publication's
  // tagline; fall back to a plain summary when they haven't written one.
  const bio = (author.description || '').replace(/\s+/g, ' ').trim();
  const authorDescription = bio
    ? (bio.length > 200 ? `${bio.slice(0, 200).trimEnd()}…` : bio)
    : `${authorPosts.length} ${authorPosts.length === 1 ? 'story' : 'stories'} by ${authorName} on ${c.env.PUB_NAME}.`;
  const metaTags = `
    <meta name="description" content="${escapeHtml(authorDescription)}">
    <meta property="og:title" content="${escapeHtml(authorName)} | Coffee and Code.">
    <meta property="og:description" content="${escapeHtml(authorDescription)}">
    <meta property="og:type" content="profile">
    <meta property="og:url" content="${escapeHtml(pageUrl)}">
    <meta property="og:image" content="${escapeHtml(browserRenderOgImage(c))}">
    <meta property="og:image:type" content="image/png">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${escapeHtml(authorName)} | Coffee and Code.">
    <meta name="twitter:description" content="${escapeHtml(authorDescription)}">
    <meta name="twitter:image" content="${escapeHtml(browserRenderOgImage(c))}">
    <link rel="canonical" href="${escapeHtml(pageUrl)}">
    <link rel="alternate" type="application/rss+xml" title="${escapeHtml(`${authorName} on ${c.env.PUB_NAME}`)}" href="/author/${encodeURIComponent(author.handle)}/rss.xml">
  `;

  return c.html(renderLayout(c, authorName, body, metaTags));
});

pages.get('/archive', async (c) => {
  const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
  const nextCursors: NonNullable<ArticlePagination['nextCursors']> = {};
  const allPosts = await fetchArticles(pds, c.env.OWNER_DID, { nextCursors });
  // /api/archive/more rejects queries over 200 characters, so a longer one
  // here would render a first page whose "Load more" could never succeed.
  const query = (c.req.query('q') || '').trim().slice(0, 200);
  const authorFilter = c.req.query('author') || '';
  const yearFilter = c.req.query('year') || '';
  const sort = c.req.query('sort') === 'oldest' ? 'oldest' : 'newest';
  const imageOnly = c.req.query('image') === '1';
  const aiSearchRequested = c.req.query('ai') === '1' && query.length > 0;
  const filters: ArchiveFilters = {
    q: query,
    author: authorFilter,
    year: yearFilter,
    sort,
    image: imageOnly,
  };
  const authorOptions = [...new Map(allPosts
    .filter((post) => post.author && typeof post.author.did === 'string')
    .map((post): [string, string] => [post.author!.did, String(post.author!.displayName || post.author!.handle || post.author!.did)]))]
    .map(([did, label]) => ({ did, label }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const yearOptions = [...new Set(allPosts
    .map((post) => typeof post.publishedAt === 'string' ? new Date(post.publishedAt).getFullYear() : NaN)
    .filter(Number.isFinite))]
    .sort((a, b) => b - a);
  const searchedPosts = query ? searchArticles(allPosts, query) : allPosts;
  const filteredPosts = searchedPosts.filter((post) => {
    if (authorFilter && post.author?.did !== authorFilter) return false;
    if (yearFilter && String(new Date(post.publishedAt).getFullYear()) !== yearFilter) return false;
    if (imageOnly && !post.cover) return false;
    return true;
  });
  const posts = [...filteredPosts].sort((a, b) => {
    const difference = (Date.parse(a.publishedAt) || 0) - (Date.parse(b.publishedAt) || 0);
    return sort === 'oldest' ? difference : -difference;
  });
  const archiveBaseUrl = new URL(c.req.url).origin;

  const archiveItems = renderArchiveStories(posts.map((post) => ({
    ...post,
  })), pds, archiveBaseUrl);
  const hasMore = Object.values(nextCursors).some((cursor) => typeof cursor === 'string' && cursor.length > 0);

  const searchForm = renderSearchBar({
    action: '/archive',
    label: 'Search stories',
    placeholder: 'Search stories by title, author, or keyword',
    query,
    className: 'archive-search-bar',
    selects: [
      {
        name: 'author',
        label: 'Author',
        value: authorFilter,
        options: [{ value: '', label: 'All' }, ...authorOptions.map(({ did, label }) => ({ value: did, label }))],
      },
      {
        name: 'year',
        label: 'Year',
        value: yearFilter,
        options: [{ value: '', label: 'Any' }, ...yearOptions.map((year) => ({ value: String(year), label: String(year) }))],
      },
      {
        name: 'sort',
        label: 'Order',
        value: sort,
        defaultValue: 'newest',
        options: [{ value: 'newest', label: 'Newest' }, { value: 'oldest', label: 'Oldest' }],
      },
    ],
    toggles: [{ name: 'image', label: 'With images', value: '1', checked: imageOnly }],
    extraButtons: c.env.CC_AI_SEARCH
      ? [{ name: 'ai', value: '1', label: 'AI search', title: 'Search semantically with Cloudflare AI Search' }]
      : undefined,
  });

  const emptyMessage = allPosts.length ? 'No stories match these search filters.' : 'No stories have been published yet.';
  const gridOrEmpty = `<div class="archive-grid" data-archive-grid>${archiveItems}</div><p class="empty-state"${archiveItems ? ' hidden' : ''} data-archive-empty>${emptyMessage}</p>`;

  let aiSearchHtml = '';
  if (aiSearchRequested) {
    let aiNote = '';
    let aiItems: Array<{ url: string; title: string; description: string; image: string; score: number }> | undefined;
    const rate = await checkIpRateLimit(c, { name: 'ai-search', limit: 20 });
    if (!rate.allowed) {
      aiNote = 'AI search is rate-limited — try again in a minute.';
    } else if (!c.env.CC_AI_SEARCH) {
      aiNote = 'AI search is not configured on this deployment.';
    } else {
      const origin = new URL(c.req.url).hostname;
      aiItems = await getKvCachedValue(c.env, c.executionCtx, 'ai-search-v2', query.toLowerCase(), 600, async () => {
        const response = await c.env.CC_AI_SEARCH!.get('coffeencode').search({
          query,
          ai_search_options: { retrieval: { max_num_results: 15, metadata_only: true } },
        });
        const seen = new Set<string>();
        const items: Array<{ url: string; title: string; description: string; image: string; score: number }> = [];
        for (const chunk of (response as { chunks?: Array<Record<string, unknown>> }).chunks || []) {
          const item = chunk.item as { key?: unknown; metadata?: Record<string, unknown> } | undefined;
          const key = typeof item?.key === 'string' ? item.key : '';
          if (!key || seen.has(key)) continue;
          seen.add(key);
          const meta = item?.metadata || {};
          let url = key;
          try {
            const parsed = new URL(key);
            if (parsed.hostname === origin || parsed.hostname.endsWith('coffeencode.cc')) url = `${parsed.pathname}${parsed.search}`;
          } catch { /* keep the raw key */ }
          // Crawler metadata ships raw entities like "&nbsp;" — normalize before display.
          const clean = (value: unknown) => typeof value === 'string'
            ? value.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim()
            : '';
          const title = clean(meta.title) || url;
          items.push({
            url,
            title,
            description: clean(meta.description),
            image: typeof meta.image === 'string' && /^https:\/\//.test(meta.image) ? meta.image : '',
            score: typeof chunk.score === 'number' ? chunk.score : 0,
          });
          if (items.length >= 10) break;
        }
        return items;
      }).catch((error) => {
        console.error('archive ai-search failed:', error instanceof Error ? `${error.name}: ${error.message}` : error);
        return undefined;
      });
      if (!aiItems) aiNote = 'Cloudflare AI Search is unavailable right now — try the keyword search instead.';
      else if (!aiItems.length) aiNote = 'No AI matches — try rephrasing, or use the keyword search instead.';
    }
    aiSearchHtml = `
      <section class="archive-ai-results" aria-labelledby="archive-ai-title">
        <div class="section-heading"><span id="archive-ai-title"><i class="fa-solid fa-wand-magic-sparkles" aria-hidden="true"></i> AI results for “${escapeHtml(query)}”</span><span>Cloudflare AI Search</span></div>
        ${aiItems && aiItems.length ? `<div class="archive-ai-results__list">${aiItems.map((item) => `
          <a class="archive-ai-result" href="${escapeHtml(item.url)}">
            ${item.image ? `<img class="archive-ai-result__thumb" src="${escapeHtml(item.image)}" alt="" width="72" height="48" loading="lazy">` : ''}
            <span class="archive-ai-result__body"><strong>${escapeHtml(item.title)}</strong>${item.description ? `<span class="archive-ai-result__dek">${escapeHtml(item.description)}</span>` : ''}</span>
            <span class="archive-ai-result__score" title="Relevance score">${Math.round(item.score * 100)}%</span>
          </a>`).join('')}</div>` : `<p class="empty-state">${escapeHtml(aiNote)}</p>`}
      </section>`;
  }

  const body = `
    <style>
      .archive-ai-results { margin: 0 0 1.75rem; }
      .archive-ai-results__list { display: flex; flex-direction: column; gap: 2px; }
      .archive-ai-result { align-items: center; border: 1px solid var(--rule, rgba(128,128,128,.25)); border-radius: 10px; display: flex; gap: 14px; padding: 10px 14px; text-decoration: none; transition: background .15s ease, border-color .15s ease; }
      .archive-ai-result:hover { background: var(--wash, rgba(128,128,128,.08)); border-color: var(--rule, rgba(128,128,128,.4)); }
      .archive-ai-result__thumb { border-radius: 6px; flex: 0 0 auto; height: 48px; object-fit: cover; width: 72px; }
      .archive-ai-result__body { display: flex; flex: 1; flex-direction: column; gap: 3px; min-width: 0; }
      .archive-ai-result__body strong { font-size: .98rem; }
      .archive-ai-result__dek { -webkit-box-orient: vertical; -webkit-line-clamp: 2; color: var(--muted, #777); display: -webkit-box; font-size: .85rem; overflow: hidden; }
      .archive-ai-result__score { color: var(--muted, #777); flex: 0 0 auto; font-size: .78rem; font-variant-numeric: tabular-nums; }
    </style>
    <section class="archive-page" aria-labelledby="archive-title" data-archive-pagination data-archive-cursor="${escapeHtml(JSON.stringify({ cursors: nextCursors, pending: [], filterKey: archiveFilterKey(filters) }))}">
      ${searchForm}
      ${aiSearchHtml}
      <div class="section-heading"><span id="archive-title">Archive</span><span data-archive-count data-loaded-count="${posts.length}">${posts.length} ${posts.length === 1 ? 'story' : 'stories'} loaded</span></div>
      ${gridOrEmpty}
      <div class="archive-load-more"${hasMore ? '' : ' hidden'}>
        <button type="button" class="search-button archive-load-more__button" data-archive-load-more>Load 30 more stories</button>
        <p data-archive-load-status role="status" aria-live="polite"></p>
      </div>
    </section>
  `;

  const pageUrl = canonicalUrl(c.req.url);
  const metaTags = `
    <meta property="og:title" content="Coffee and Code.">
    <meta property="og:description" content="${escapeHtml(c.env.PUB_DESCRIPTION)}">
    <meta property="og:type" content="website">
    <meta property="og:url" content="${escapeHtml(pageUrl)}">
    <meta name="twitter:card" content="summary">
    <meta name="twitter:title" content="Coffee and Code.">
    <meta name="twitter:description" content="${escapeHtml(c.env.PUB_DESCRIPTION)}">
    <link rel="canonical" href="${escapeHtml(pageUrl)}">
  `;

  return c.html(renderLayout(c, query ? `“${query}” in the archive` : 'Archive', body, metaTags));
});

const COFFEE_FEED_URI = 'at://did:plc:z7hzwpuv5ytin56wecfxa4mx/app.bsky.feed.generator/following';
const isFeedPostUri = (uri: unknown): uri is string => typeof uri === 'string'
  && /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/app\.bsky\.feed\.post\/[a-zA-Z0-9._~:-]+$/.test(uri);

async function hydrateFeedPosts(uris: string[], pinnedUris = new Set<string>()) {
  if (!uris.length) return [];
  const postsUrl = new URL('https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts');
  uris.forEach((uri) => postsUrl.searchParams.append('uris', uri));
  const postsResponse = await fetch(postsUrl, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
  if (!postsResponse.ok) throw new Error(`Bluesky AppView returned ${postsResponse.status}`);
  const postPayload = await postsResponse.json() as { posts?: Array<Record<string, any>> };
  const postsByUri = new Map<string, Record<string, any>>((postPayload.posts || []).map((post) => [String(post.uri), post] as const));
  return uris.flatMap((uri) => {
    const post = postsByUri.get(uri);
    if (!post || typeof post.record?.text !== 'string') return [];
    const embed = post.embed;
    const images = Array.isArray(embed?.images) ? embed.images : Array.isArray(embed?.media?.images) ? embed.media.images : [];
    return [{
      uri,
      url: `https://bsky.app/profile/${encodeURIComponent(post.author?.handle || post.author?.did || '')}/post/${encodeURIComponent(uri.split('/').pop() || '')}`,
      author: {
        name: typeof post.author?.displayName === 'string' && post.author.displayName ? post.author.displayName : String(post.author?.handle || 'Bluesky user'),
        handle: String(post.author?.handle || ''),
        avatar: typeof post.author?.avatar === 'string' && post.author.avatar.startsWith('https://')
          ? proxyAvatarUrl(post.author.avatar, 'avatar_thumb')
          : '',
      },
      text: post.record.text.slice(0, 10000),
      createdAt: typeof post.record.createdAt === 'string' ? post.record.createdAt : '',
      reason: pinnedUris.has(uri) ? 'Pinned by Coffee & Code' : '',
      images: images.slice(0, 4).flatMap((image: Record<string, any>) => {
        const url = typeof image.thumb === 'string' ? image.thumb : typeof image.fullsize === 'string' ? image.fullsize : '';
        return url.startsWith('https://') ? [{ url, alt: typeof image.alt === 'string' ? image.alt.slice(0, 500) : '' }] : [];
      }),
    }];
  });
}

// Renders a single Bluesky post embed card for the draft editor preview, so
// what the author sees matches the published rendering exactly.
pages.get('/api/bsky-post-embed', async (c) => {
  const uri = c.req.query('uri') || '';
  if (!isFeedPostUri(uri)) return c.json({ error: 'A valid at:// post URI is required.' }, 400);
  const html = await hydrateBskyPostEmbeds(`<div data-bsky-post-uri="${uri}"></div>`);
  return c.json({ html }, 200, { 'Cache-Control': 'public, max-age=300' });
});

pages.post('/api/feed/posts', async (c) => {
  let payload: unknown;
  try {
    payload = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid feed request.' }, 400);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return c.json({ error: 'Invalid feed request.' }, 400);
  const request = payload as Record<string, unknown>;
  if (!Array.isArray(request.uris) || request.uris.length > 20 || !request.uris.every(isFeedPostUri)) {
    return c.json({ error: 'Invalid feed post list.' }, 400);
  }
  const uris = [...new Set(request.uris as string[])];
  const pinnedUris = Array.isArray(request.pinnedUris) && request.pinnedUris.length <= 20
    ? new Set(request.pinnedUris.filter(isFeedPostUri))
    : new Set<string>();
  try {
    const posts = await hydrateFeedPosts(uris, pinnedUris);
    return c.json({ posts }, 200, { 'Cache-Control': 'no-store' });
  } catch (error) {
    console.error('Could not hydrate the Coffee & Code feed:', error);
    return c.json({ error: 'The feed is temporarily unavailable. Please try again shortly.' }, 502, { 'Cache-Control': 'no-store' });
  }
});

pages.get('/api/feed/posts', async (c) => {
  const cursor = c.req.query('cursor');
  if (cursor && (cursor.length > 512 || /[\r\n]/.test(cursor))) {
    return c.json({ error: 'Invalid feed cursor.' }, 400);
  }

  try {
    const skeletonUrl = new URL('https://feed.coffeencode.cc/xrpc/app.bsky.feed.getFeedSkeleton');
    skeletonUrl.searchParams.set('feed', COFFEE_FEED_URI);
    skeletonUrl.searchParams.set('limit', '20');
    if (cursor) skeletonUrl.searchParams.set('cursor', cursor);
    const skeletonResponse = await fetch(skeletonUrl, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
    if (!skeletonResponse.ok) throw new Error(`Feed service returned ${skeletonResponse.status}`);
    const skeleton = await skeletonResponse.json() as { cursor?: unknown; feed?: Array<{ post?: unknown; reason?: unknown }> };
    const items = Array.isArray(skeleton.feed) ? skeleton.feed : [];
    const uris = items.map((item) => item?.post).filter(isFeedPostUri).slice(0, 20);
    const pinnedUris = new Set(items.filter((item) => item?.reason).map((item) => item.post).filter(isFeedPostUri));
    const posts = await hydrateFeedPosts(uris, pinnedUris);
    return c.json({ posts, cursor: typeof skeleton.cursor === 'string' ? skeleton.cursor : null }, 200, { 'Cache-Control': 'public, max-age=30' });
  } catch (error) {
    console.error('Could not load the Coffee & Code feed:', error);
    return c.json({ error: 'The feed is temporarily unavailable. Please try again shortly.' }, 502, { 'Cache-Control': 'no-store' });
  }
});

pages.get('/feed', (c) => {
  const feedUrl = 'https://bsky.app/profile/did:plc:z7hzwpuv5ytin56wecfxa4mx/feed/following';
  const managerUrl = 'https://feed.coffeencode.cc/';
  const body = `
    <section class="feed-page" aria-labelledby="feed-title">
      <header class="feed-page__header">
        <h1 id="feed-title">A feed shaped by you.</h1>
        <p class="feed-page__intro">Keep up with the writers and people you choose. The Coffee &amp; Code feed brings their Bluesky posts together in one place, with controls for what appears in your timeline.</p>
        <div class="feed-page__actions">
          <a class="feed-page__primary" href="${feedUrl}" target="_blank" rel="noopener">Open the feed on Bluesky <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a>
          <a class="read-link" href="${managerUrl}" target="_blank" rel="noopener">Manage your feed <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>
        </div>
      </header>
      <div class="section-heading"><span>Latest posts</span><span>From your Coffee &amp; Code feed</span></div>
      <p class="feed-page__status" data-feed-status role="status" aria-live="polite">Loading posts…</p>
      <div class="feed-page__posts" data-feed-posts></div>
      <button class="feed-page__more" type="button" data-feed-more hidden>Load more posts</button>
      <aside class="feed-page__note"><p>Your author list is stored in your AT Protocol account. Coffee &amp; Code reads it to build the feed you see.</p></aside>
    </section>
    <style>
      .feed-page { margin: 0 auto; max-width: 920px; }
      .feed-page__header { border-bottom: 1px solid var(--line); padding: 16px 0 42px; }
      .feed-page__header h1 { font-family: Lora, serif; font-size: clamp(2.7rem, 7vw, 5rem); letter-spacing: -.055em; line-height: 1.04; margin: 0; max-width: 760px; }
      .feed-page__intro { color: #e0d9c8; font-size: 20px; line-height: 1.65; margin: 20px 0 0; max-width: 720px; }
      .feed-page__actions { align-items: center; display: flex; flex-wrap: wrap; gap: 22px; margin-top: 28px; }
      .feed-page__primary { align-items: center; background: var(--accent); color: var(--paper); display: inline-flex; font-weight: 700; gap: 10px; min-height: 48px; padding: 11px 18px; text-decoration: none; }
      .feed-page__primary:hover { background: #d2cbb9; }
      .feed-page .section-heading { margin-top: 38px; }
      .feed-page__status { color: var(--muted); font-size: 16px; }
      .feed-page__post { border-bottom: 1px solid var(--line); padding: 23px 0; }
      .feed-page__post-header { align-items: center; display: flex; gap: 12px; }
      .feed-page__avatar { background: var(--paper-deep); border-radius: 50%; flex: 0 0 44px; height: 44px; object-fit: cover; width: 44px; }
      .feed-page__byline { display: grid; line-height: 1.3; min-width: 0; }
      .feed-page__byline strong { color: var(--ink); }
      .feed-page__byline span, .feed-page__byline time { color: var(--muted); font-size: 13px; }
      .feed-page__post-link { color: var(--muted); font-size: 13px; margin-left: auto; }
      .feed-page__post-text { color: #e0d9c8; font-size: 17px; line-height: 1.65; margin: 16px 0 0 56px; overflow-wrap: anywhere; white-space: pre-wrap; }
      .feed-page__images { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); margin: 14px 0 0 56px; }
      .feed-page__images img { aspect-ratio: 1.5; background: var(--paper-deep); height: 100%; max-height: 320px; object-fit: cover; width: 100%; }
      .feed-page__more { background: transparent; border: 1px solid var(--line-strong); color: var(--accent); cursor: pointer; font: inherit; font-weight: 700; margin-top: 22px; min-height: 46px; padding: 8px 16px; }
      .feed-page__more:hover { background: var(--paper-deep); }
      .feed-page__note p:last-child { color: var(--muted); font-size: 17px; line-height: 1.65; margin: 0; max-width: 700px; }
      .feed-page__note { background: var(--paper-deep); margin-top: 34px; padding: 22px 26px; }
      @media (max-width: 520px) { .feed-page__intro { font-size: 18px; }.feed-page__post-text, .feed-page__images { margin-left: 0; }.feed-page__note { padding: 18px; } }
    </style>
    <script type="module">
      (() => {
        const list = document.querySelector('[data-feed-posts]');
        const status = document.querySelector('[data-feed-status]');
        const more = document.querySelector('[data-feed-more]');
        if (!list || !status || !more) return;
        let cursor = null;
        let loading = false;
        const make = (tag, className, text) => {
          const element = document.createElement(tag);
          if (className) element.className = className;
          if (text) element.textContent = text;
          return element;
        };
        const load = async (append = false) => {
          if (loading) return;
          loading = true;
          more.disabled = true;
          status.textContent = append ? 'Loading more posts…' : 'Loading posts…';
          try {
            const auth = window.coffeeAndCodeAuth || await new Promise((resolve) => {
              window.addEventListener('coffee-and-code-auth-ready', () => resolve(window.coffeeAndCodeAuth), { once: true });
            });
            const viewerDid = await auth?.getDid();
            let response;
            let data;
            if (viewerDid) {
              const skeleton = await auth.getFeedSkeleton(append ? cursor : null);
              const items = Array.isArray(skeleton?.feed) ? skeleton.feed : [];
              response = await fetch('/api/feed/posts', {
                method: 'POST',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  uris: items.map((item) => item.post),
                  pinnedUris: items.filter((item) => item.reason).map((item) => item.post),
                }),
              });
              data = { ...await response.json(), cursor: skeleton?.cursor || null };
            } else {
              const url = new URL('/api/feed/posts', window.location.origin);
              if (append && cursor) url.searchParams.set('cursor', cursor);
              response = await fetch(url, { headers: { Accept: 'application/json' } });
              data = await response.json();
            }
            if (!response.ok) throw new Error(data.error || 'The feed could not be loaded.');
            if (!append) list.replaceChildren();
            for (const post of data.posts || []) {
              const article = make('article', 'feed-page__post');
              const header = make('div', 'feed-page__post-header');
              if (post.author?.avatar) {
                const avatar = make('img', 'feed-page__avatar');
                avatar.src = post.author.avatar;
                avatar.alt = '';
                avatar.loading = 'lazy';
                header.append(avatar);
              }
              const byline = make('div', 'feed-page__byline');
              byline.append(make('strong', '', post.author?.name || 'Bluesky user'));
              if (post.author?.handle) byline.append(make('span', '', '@' + post.author.handle));
              if (post.createdAt && !Number.isNaN(Date.parse(post.createdAt))) {
                const time = make('time', '', new Date(post.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
                time.dateTime = post.createdAt;
                byline.append(time);
              }
              header.append(byline);
              const postLink = make('a', 'feed-page__post-link', 'View on Bluesky ↗');
              postLink.href = post.url;
              postLink.target = '_blank';
              postLink.rel = 'noopener';
              header.append(postLink);
              if (post.reason) article.append(make('p', 'eyebrow', post.reason));
              article.append(header);
              article.append(make('p', 'feed-page__post-text', post.text || ''));
              if (Array.isArray(post.images) && post.images.length) {
                const images = make('div', 'feed-page__images');
                for (const item of post.images) {
                  const image = make('img', '');
                  image.src = item.url;
                  image.alt = item.alt || '';
                  image.loading = 'lazy';
                  images.append(image);
                }
                article.append(images);
              }
              list.append(article);
            }
            cursor = data.cursor || null;
            more.hidden = !cursor || !(data.posts || []).length;
            status.textContent = list.children.length ? '' : viewerDid ? 'Your Coffee & Code feed has no posts yet. Add authors in the feed manager to get started.' : 'There are no public posts in the feed right now. Sign in to see your personalized feed.';
          } catch (error) {
            status.textContent = error instanceof Error ? error.message : 'The feed could not be loaded. Please try again.';
          } finally {
            loading = false;
            more.disabled = false;
          }
        };
        more.addEventListener('click', () => load(true));
        load();
      })();
    </script>
  `;
  const metaTags = '<meta name="description" content="Follow the writers and people you choose with the Coffee &amp; Code custom Bluesky feed.">';
  return c.html(renderLayout(c, 'Coffee & Code Feed', body, metaTags));
});

pages.get('/privacy', (c) => {
  const body = renderLegalDocument('privacy');

  const pageUrl = canonicalUrl(c.req.url);
  const escapeHtml = (str: string) => str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const metaTags = `
    <meta property="og:title" content="Coffee and Code.">
    <meta property="og:description" content="${escapeHtml(c.env.PUB_DESCRIPTION)}">
    <meta property="og:type" content="website">
    <meta property="og:url" content="${escapeHtml(pageUrl)}">
    <meta name="twitter:card" content="summary">
    <meta name="twitter:title" content="Coffee and Code.">
    <meta name="twitter:description" content="${escapeHtml(c.env.PUB_DESCRIPTION)}">
    <link rel="canonical" href="${escapeHtml(pageUrl)}">
  `;

  return c.html(renderLayout(c, 'Privacy policy', body, metaTags));
});

pages.get('/terms', (c) => {
  const body = renderLegalDocument('terms');

  const pageUrl = canonicalUrl(c.req.url);
  const escapeHtml = (str: string) => str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const metaTags = `
    <meta name="description" content="Terms for using Coffee &amp; Code and the Coffee &amp; Code Personal Data Server.">
    <meta property="og:title" content="Terms of service | Coffee and Code">
    <meta property="og:description" content="Terms for using Coffee &amp; Code and its hosted PDS.">
    <meta property="og:type" content="website">
    <meta property="og:url" content="${escapeHtml(pageUrl)}">
    <link rel="canonical" href="${escapeHtml(pageUrl)}">
  `;

  return c.html(renderLayout(c, 'Terms of service', body, metaTags));
});

// What's-new page: renders the repo's CHANGELOG.md, so every deploy ships its
// own release notes. Linked from the footer legal nav.
pages.get('/changelog', async (c) => {
  const rendered = await renderMarkdown(changelogMarkdown);
  // Show the running deploy the same way the footer does, so readers can map
  // changelog entries to the version currently serving them.
  const workerMeta = (c.env as { CF_VERSION_METADATA?: { id?: string; tag?: string; timestamp?: string | number } }).CF_VERSION_METADATA;
  const deployedLabel = workerMeta?.timestamp
    ? new Date(workerMeta.timestamp).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' })
    : '';
  const currentVersion = workerMeta?.id
    ? `<p class="changelog-current"><strong>Currently deployed:</strong> ${deployedLabel ? `${deployedLabel} · ` : ''}<code>${workerMeta.id.slice(0, 8)}</code></p>`
    : '';
  const body = `<article class="prose changelog-page" aria-labelledby="changelog-title">${currentVersion}${rendered}<p class="changelog-credit"><em>Generated using Claude.</em></p></article>`;
  const pageUrl = canonicalUrl(c.req.url);
  const escapeHtml = (str: string) => str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const metaTags = `
    <meta name="description" content="What changed on Coffee &amp; Code, grouped by deploy date.">
    <meta property="og:title" content="Changelog | Coffee and Code">
    <meta property="og:description" content="What changed on Coffee &amp; Code, grouped by deploy date.">
    <meta property="og:type" content="website">
    <meta property="og:url" content="${escapeHtml(pageUrl)}">
    <link rel="canonical" href="${escapeHtml(pageUrl)}">
  `;
  return c.html(renderLayout(c, 'Changelog', body, metaTags));
});

// Unlinked landing page for the Android test build. Not in any nav or sitemap.
pages.get('/install', (c) => {
  const body = `
    <section class="install-guide" aria-labelledby="install-guide-title">
      <p class="eyebrow">Coffee &amp; Code on your home screen</p>
      <h1 id="install-guide-title">Use Coffee &amp; Code like an app</h1>
      <p class="install-guide__intro">Add the site to your device for a full-screen reading experience. Previously opened stories may be available offline.</p>
      <section class="install-guide__platform">
        <h2>iPhone or iPad</h2>
        <ol><li>Open this page in <strong>Safari</strong>.</li><li>Tap <strong>Share</strong>, then <strong>Add to Home Screen</strong>.</li><li>Turn on <strong>Open as Web App</strong>, then tap <strong>Add</strong>.</li></ol>
        <p><a href="https://support.apple.com/en-az/guide/iphone/iphea86e5236/26/ios/26" rel="noopener">Apple’s instructions for adding a website to the Home Screen</a></p>
      </section>
      <section class="install-guide__platform">
        <h2>Android</h2>
        <ol><li>Open this page in Chrome or another supported browser.</li><li>Tap the browser menu, then choose <strong>Install app</strong> or <strong>Add to Home screen</strong>.</li><li>Confirm the browser’s install prompt.</li></ol>
      </section>
      <p class="install-guide__note">On desktop Chromium browsers, Coffee &amp; Code also supports the browser-managed install control where available. <a href="https://blogs.windows.com/msedgedev/2026/12/10/making-the-web-a-better-place-to-discover-and-install-apps/" rel="noopener">Read about the Web Install API</a>.</p>
    </section>
    <style>
      .install-guide { margin: 0 auto; max-width: 680px; padding: 32px 0 60px; }
      .install-guide h1 { font-family: Lora, serif; font-size: clamp(2.4rem, 8vw, 4rem); line-height: 1.06; margin: 0; }
      .install-guide__intro { color: var(--muted); font-size: 18px; line-height: 1.55; }
      .install-guide__platform { border-top: 1px solid var(--line); margin-top: 30px; padding-top: 20px; }
      .install-guide__platform h2 { font: 600 1.45rem Lora, Georgia, serif; margin: 0; }
      .install-guide__platform ol { color: var(--muted); line-height: 1.7; padding-left: 24px; }
      .install-guide__platform li { margin: 7px 0; }
      .install-guide a { color: var(--accent); text-decoration: underline; text-underline-offset: 3px; }
      .install-guide__note { border-top: 1px solid var(--line); color: var(--muted); font-size: 14px; margin-top: 30px; padding-top: 18px; }
    </style>
  `;
  const metaTags = '<meta name="description" content="Add Coffee &amp; Code to your iPhone, iPad, or Android home screen."><link rel="canonical" href="https://coffeencode.cc/install">';
  return c.html(renderLayout(c, 'Install Coffee & Code', body, metaTags));
});

// Unlinked landing page for the Android test build. Not in any nav or sitemap.
pages.get('/download', (c) => {
  const appVersion = '0.1';
  const apkUrl = 'https://storage.coffeencode.cc/download/mobile/CoffeeAndCode-android.apk';
  const body = `
    <section class="download-page" aria-labelledby="download-title">
      <p class="eyebrow">Coffee &amp; Code for Android</p>
      <h1 id="download-title">Get the app</h1>
      <p class="download-page__intro">The Coffee &amp; Code Android app is in testing. Download it to your device to try it out.</p>
      <a class="download-page__button" href="${apkUrl}">Download for Android</a>
      <p class="download-page__meta">Version ${appVersion} · This download takes you to storage.coffeencode.cc</p>
      <details class="download-page__help">
        <summary>How to install</summary>
        <ol>
          <li>Tap <strong>Download for Android</strong> above on your Android device. If the file ends up in Downloads without opening, find it in the Files app and tap it.</li>
          <li>Android will warn that installs from this source aren't allowed. Tap <strong>Settings</strong> in the prompt and enable <strong>Allow from this source</strong> for your browser or Files app, then go back.</li>
          <li>Tap <strong>Install</strong> on the package installer screen, then <strong>Open</strong>.</li>
          <li>If Google Play Protect shows a warning about an unrecognized app, choose <strong>More details → Install anyway</strong>. This is expected for test builds installed outside the Play Store — the app is signed by us.</li>
          <li>The app works without an account for reading; sign in with your AT Protocol (Bluesky-compatible) handle for likes, comments, and notifications.</li>
        </ol>
        <p><strong>Updating:</strong> there's no auto-updater yet — when a new version is announced, download the latest build here and install it over the top. Your data and sign-in carry over.</p>
        <p><strong>Transferring from a computer:</strong> if you downloaded on a desktop, move the file to your phone with a USB cable, Nearby Share, or by emailing it to yourself, then open it from Files.</p>
        <p>Spotted a bug? <a href="https://userinput.app/s/did:plc:l37td5yhxl2irrzrgvei4qay/3mxrdfzksld24" target="_blank" rel="noopener">Leave feedback</a>.</p>
      </details>
    </section>
    <style>
      .download-page { margin: 0 auto; max-width: 640px; padding-top: 48px; text-align: center; }
      .download-page .eyebrow { color: var(--accent); font-size: 13px; font-weight: 700; letter-spacing: .1em; margin: 0 0 14px; text-transform: uppercase; }
      .download-page h1 { font-family: Lora, serif; font-size: clamp(2.6rem, 7vw, 4.4rem); letter-spacing: -.045em; line-height: 1.05; margin: 0; }
      .download-page__intro { color: var(--muted); font-size: 18px; line-height: 1.55; margin: 22px auto 34px; max-width: 480px; }
      .download-page__button { background: var(--accent); border-radius: 6px; color: var(--paper); display: inline-block; font-size: 15px; font-weight: 700; letter-spacing: .06em; padding: 16px 36px; text-transform: uppercase; }
      .download-page__button:hover { color: var(--paper); filter: brightness(1.1); }
      .download-page__meta { color: var(--muted); font-size: 13px; margin: 14px 0 40px; }
      .download-page__help { border-top: 1px solid var(--line); color: var(--muted); font-size: 15px; line-height: 1.6; padding-top: 24px; text-align: left; }
      .download-page__help summary { color: var(--ink); cursor: pointer; font-weight: 600; }
      .download-page__help ol { margin: 14px 0; padding-left: 22px; }
      .download-page__help li { margin: 6px 0; }
      .download-page__help a { color: var(--accent); }
    </style>
  `;
  const pageUrl = canonicalUrl(c.req.url);
  const metaTags = `
    <meta name="description" content="Download the Coffee &amp; Code Android app.">
    <meta name="robots" content="noindex">
    <meta property="og:title" content="Coffee &amp; Code for Android">
    <meta property="og:description" content="Download the Coffee &amp; Code Android app.">
    <meta property="og:type" content="website">
    <meta property="og:url" content="${pageUrl}">
    <meta name="twitter:card" content="summary">
    <meta name="twitter:title" content="Coffee &amp; Code for Android">
    <meta name="twitter:description" content="Download the Coffee &amp; Code Android app.">
    <link rel="canonical" href="${pageUrl}">
  `;
  return c.html(renderLayout(c, 'Coffee & Code for Android', body, metaTags));
});

type DocsSection = { key: string; label: string; icon: string; docs: DocEntry[] };

/** Groups docs by their frontmatter `section` (defaulting to the parent folder). */
function groupDocsBySection(docs: DocEntry[]): DocsSection[] {
  const sections = new Map<string, DocsSection>();
  for (const doc of docs) {
    const key = doc.section.toLocaleLowerCase();
    const section = sections.get(key) || { key, label: doc.section, icon: '', docs: [] };
    section.docs.push(doc);
    if (!section.icon && doc.sectionIcon) section.icon = doc.sectionIcon;
    sections.set(key, section);
  }
  for (const section of sections.values()) {
    if (!section.icon) section.icon = docsSectionIcon(section.label);
  }
  return [...sections.values()].sort((a, b) => a.label.localeCompare(b.label));
}

/** Picks a sidebar icon for a docs section, atproto.com-style. */
function docsSectionIcon(label: string): string {
  const key = label.toLocaleLowerCase();
  if (key.includes('service') || key.includes('api')) return 'fa-solid fa-server';
  if (key.includes('guide') || key.includes('start')) return 'fa-solid fa-rocket';
  if (key.includes('deploy') || key.includes('host')) return 'fa-solid fa-cloud-arrow-up';
  if (key.includes('reference')) return 'fa-solid fa-book';
  if (key.includes('sdk')) return 'fa-solid fa-code';
  return 'fa-solid fa-folder-open';
}

function renderDocsSidebar(sections: DocsSection[], activeSlug?: string): string {
  const groups = sections.map((section) => {
    const hasActive = section.docs.some((doc) => doc.slug === activeSlug);
    return `
    <details class="docs-nav__section"${hasActive || !activeSlug ? ' open' : ''}>
      <summary><i class="${escapeHtml(section.icon)} docs-nav__icon" aria-hidden="true"></i><span>${escapeHtml(section.label)}</span><i class="fa-solid fa-chevron-right docs-nav__chevron" aria-hidden="true"></i></summary>
      <ul>${section.docs.map((doc) => `
        <li><a href="/docs/${encodeURIComponent(doc.slug)}"${doc.slug === activeSlug ? ' class="is-active" aria-current="page"' : ''}>${doc.icon ? `<i class="${escapeHtml(doc.icon)} docs-nav__item-icon" aria-hidden="true"></i>` : ''}${escapeHtml(doc.title)}</a></li>`).join('')}
      </ul>
    </details>`;
  }).join('');
  return `
    <nav class="docs-nav" aria-label="Documentation sections">
      <a class="docs-nav__home" href="/docs"${!activeSlug ? ' class="is-active" aria-current="page"' : ''}><i class="fa-solid fa-book-open" aria-hidden="true"></i> Docs home</a>
      ${groups}
    </nav>`;
}

const docsPageStyles = `
  <style>
    .page-content:has(.docs-layout) { width: calc(100% - 48px); max-width: none; }
    .docs-layout { display: grid; gap: clamp(28px, 4vw, 64px); grid-template-columns: 260px minmax(0, 1fr) 220px; width: 100%; }
    .docs-layout--landing { grid-template-columns: 260px minmax(0, 1fr); }

    /* Sidebar — collapsible sections, atproto.com-style */
    .docs-nav { align-self: start; font-size: 14px; position: sticky; top: 96px; }
    .docs-nav__home { align-items: center; border-radius: 8px; color: var(--ink); display: flex; font-weight: 700; gap: 10px; margin-bottom: 14px; padding: 8px 10px; text-decoration: none; }
    .docs-nav__home:hover { background: color-mix(in srgb, var(--ink) 7%, transparent); }
    .docs-nav__home.is-active { background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent); }
    .docs-nav__home i { color: var(--accent); }
    .docs-nav__section { border-top: 1px solid var(--line); padding: 8px 0; }
    .docs-nav__section summary { align-items: center; border-radius: 8px; color: var(--ink); cursor: pointer; display: flex; font-weight: 700; gap: 10px; list-style: none; padding: 8px 10px; user-select: none; }
    .docs-nav__section summary::-webkit-details-marker { display: none; }
    .docs-nav__section summary:hover { background: color-mix(in srgb, var(--ink) 7%, transparent); }
    .docs-nav__icon { color: var(--muted); font-size: 13px; width: 16px; }
    .docs-nav__chevron { color: var(--muted); font-size: 11px; margin-left: auto; transition: transform .15s ease; }
    .docs-nav__section[open] .docs-nav__chevron { transform: rotate(90deg); }
    .docs-nav__section ul { list-style: none; margin: 4px 0 6px; padding: 0 0 0 12px; }
    .docs-nav__section li { margin: 1px 0; }
    .docs-nav__section ul a { border-radius: 6px; color: var(--muted); display: block; font-size: 14px; line-height: 1.35; padding: 6px 10px; text-decoration: none; }
    .docs-nav__item-icon { font-size: 12px; margin-right: 7px; opacity: .75; }
    .docs-nav__section ul a:hover { background: color-mix(in srgb, var(--ink) 7%, transparent); color: var(--ink); }
    .docs-nav__section ul a.is-active { background: color-mix(in srgb, var(--accent) 14%, transparent); color: var(--accent); font-weight: 600; }

    /* Article column */
    .docs-article { min-width: 0; }
    .docs-article .prose, .docs-article .prose p, .docs-article .prose li,
    .docs-article .prose figure, .docs-article .prose-image-figure,
    .docs-article .prose pre, .docs-article .prose table { max-width: none; }
    .docs-article .prose img, .docs-article .prose-image, .docs-article .prose-image-figure img { max-width: 100% !important; }
    .docs-article__back { color: var(--accent); display: inline-block; font-size: 13px; font-weight: 700; letter-spacing: .05em; margin-bottom: 26px; text-transform: uppercase; }
    .docs-article__header { border-bottom: 1px solid var(--line); margin-bottom: 30px; padding-bottom: 22px; }
    .docs-article__header .eyebrow { color: var(--accent); font-size: 13px; letter-spacing: .1em; margin: 0 0 8px; }
    .docs-article__header h1 { font-family: Lora, serif; font-size: clamp(2rem, 4vw, 2.9rem); letter-spacing: -.035em; line-height: 1.1; margin: 0; }
    .docs-article__dek { color: var(--muted); font-size: 17px; line-height: 1.5; margin: 12px 0 0; }
    .docs-article__date { color: var(--muted); font-size: 13px; margin: 12px 0 0; }
    .docs-article .prose h2, .docs-article .prose h3 { scroll-margin-top: 96px; }
    .docs-article__footer { border-top: 1px solid var(--line); font-size: 14px; margin-top: 44px; padding-top: 18px; text-align: right; }
    .docs-article__footer a { color: var(--accent); }
    .docs-pagenav { display: grid; gap: 14px; grid-template-columns: 1fr 1fr; margin-top: 40px; }
    .docs-pagenav a { border: 1px solid var(--line); border-radius: 10px; color: var(--ink); display: block; padding: 14px 16px; text-decoration: none; }
    .docs-pagenav a:hover { border-color: var(--accent); }
    .docs-pagenav span { color: var(--muted); display: block; font-size: 12px; letter-spacing: .1em; margin-bottom: 4px; text-transform: uppercase; }
    .docs-pagenav strong { font-size: 15px; }
    .docs-pagenav .docs-pagenav__next { text-align: right; }
    .docs-pagenav .docs-pagenav__next:hover strong, .docs-pagenav .docs-pagenav__prev:hover strong { color: var(--accent); }

    /* Right column — on this page */
    .docs-notes { align-self: start; font-size: 13px; position: sticky; top: 96px; }
    .docs-notes h2 { border-left: 2px solid var(--line); color: var(--muted); font-size: 12px; letter-spacing: .12em; margin: 0 0 4px; padding-left: 12px; text-transform: uppercase; }
    .docs-notes ol { border-left: 2px solid var(--line); list-style: none; margin: 0; padding: 0; }
    .docs-notes li { line-height: 1.4; margin: 0; }
    .docs-notes a { color: var(--muted); display: block; padding: 5px 0 5px 12px; text-decoration: none; }
    .docs-notes a:hover { color: var(--ink); }

    /* Landing */
    .docs-landing__hero { border-bottom: 2px solid var(--ink); margin-bottom: 8px; padding-bottom: 24px; }
    .docs-landing__hero h1 { font-family: Lora, serif; font-size: clamp(2.4rem, 5vw, 3.6rem); letter-spacing: -.045em; line-height: 1.05; margin: 0; }
    .docs-landing__intro { color: var(--muted); font-size: clamp(1.05rem, 2vw, 1.25rem); line-height: 1.6; margin: 16px 0 0; max-width: 660px; }
    .docs-section { border-bottom: 1px solid var(--line); padding: 26px 0; }
    .docs-section > h2 { align-items: center; display: flex; font-family: Lora, serif; font-size: clamp(1.3rem, 3vw, 1.7rem); gap: 10px; letter-spacing: -.02em; margin: 0 0 6px; }
    .docs-section > h2 i { color: var(--accent); font-size: 18px; }
    .docs-section ul { list-style: none; margin: 0; padding: 0; }
    .docs-section li { border-top: 1px solid var(--line); padding: 16px 0; }
    .docs-section li:first-of-type { border-top: 0; }
    .docs-section__link { align-items: baseline; display: flex; gap: 14px; justify-content: space-between; }
    .docs-section__link > a { color: var(--ink); font-size: 18px; font-weight: 700; line-height: 1.3; text-decoration: none; }
    .docs-section__link > a:hover { color: var(--accent); }
    .docs-section__link time { color: var(--muted); flex: 0 0 auto; font-size: 13px; }
    .docs-section__link > a i { color: var(--accent); font-size: 12px; margin-left: 8px; }
    .docs-section p { color: var(--muted); line-height: 1.6; margin: 6px 0 0; max-width: 640px; }

    @media (max-width: 1080px) {
      .docs-layout, .docs-layout--landing { grid-template-columns: 1fr; }
      .docs-nav { border: 1px solid var(--line); border-radius: 12px; padding: 10px; position: static; }
      .docs-nav__home { margin-bottom: 4px; }
      .docs-notes { display: none; }
      .docs-pagenav { grid-template-columns: 1fr; }
      .docs-pagenav .docs-pagenav__next { text-align: left; }
    }
  </style>`;

pages.get('/docs', async (c) => {
  const docs = listDocs();
  const title = 'Developer Docs';
  const sections = groupDocsBySection(docs);
  const sectionHtml = sections.map((section) => `
    <section class="docs-section" aria-labelledby="docs-section-${escapeHtml(section.key || 'guides')}">
      <h2 id="docs-section-${escapeHtml(section.key || 'guides')}"><i class="${escapeHtml(section.icon)}" aria-hidden="true"></i>${escapeHtml(section.label)}</h2>
      <ul>${section.docs.map((doc) => `
        <li>
          <div class="docs-section__link"><a href="/docs/${encodeURIComponent(doc.slug)}">${doc.icon ? `<i class="${escapeHtml(doc.icon)}" aria-hidden="true"></i> ` : ''}${escapeHtml(doc.title)} <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>${doc.updated ? `<time datetime="${escapeHtml(doc.updated)}">${escapeHtml(formatDate(doc.updated))}</time>` : ''}</div>
          ${doc.description ? `<p>${escapeHtml(doc.description)}</p>` : ''}
        </li>`).join('')}
      </ul>
    </section>`).join('');
  const body = `
    <div class="docs-layout docs-layout--landing">
      ${renderDocsSidebar(sections)}
      <div class="docs-landing">
        <header class="docs-landing__hero">
          <h1>${escapeHtml(title)}</h1>
          <p class="docs-landing__intro">Guides and references for building on and with Coffee &amp; Code.</p>
        </header>
        ${sectionHtml || '<p class="empty-state">Documentation is on the way — check back soon.</p>'}
      </div>
    </div>
    ${docsPageStyles}
  `;
  const pageUrl = canonicalUrl(c.req.url);
  const ogImage = await browserRunScreenshotUrl(c, new URL(pageUrl).pathname);
  const metaTags = `
    <meta name="description" content="Developer documentation for Coffee & Code.">
    <meta property="og:title" content="${escapeHtml(title)} | Coffee and Code">
    <meta property="og:description" content="Developer documentation for Coffee & Code.">
    <meta property="og:type" content="website">
    <meta property="og:url" content="${escapeHtml(pageUrl)}">
    <meta property="og:image" content="${escapeHtml(ogImage)}">
    <meta property="og:image:type" content="image/png">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:image" content="${escapeHtml(ogImage)}">
    <link rel="canonical" href="${escapeHtml(pageUrl)}">
  `;
  return c.html(renderLayout(c, title, body, metaTags, `${title} | Coffee & Code`));
});

pages.get('/docs/:slug', async (c) => {
  const slug = c.req.param('slug');
  const doc = getDoc(slug);
  if (!doc) {
    return c.html(renderLayout(c, 'Doc Not Found', `
      <section class="not-found">
        <h1>Doc not found</h1>
        <p>The requested page could not be located in the developer docs.</p>
        <div class="not-found__actions">
          <a href="/docs" class="read-link">All docs <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>
        </div>
      </section>
    `), 404);
  }

  const rawHtml = await renderMarkdown(renderDocIcons(doc.markdown));
  // Build an "On this page" TOC from ## / ### headings and tag the rendered
  // headings with matching ids (marked emits them in source order).
  const tocItems = [...doc.markdown.matchAll(/^(#{2,3})\s+(.+?)\s*#*$/gm)].map((m) => {
    const clean = m[2].replace(/:fa-[a-z0-9:-]+:/gi, '').replace(/[`*]/g, '').trim();
    return {
      level: m[1].length,
      text: clean,
      id: clean.toLocaleLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
    };
  });
  let headingIndex = 0;
  const html = rawHtml.replace(/<h([23])>/g, (match, level) => {
    const item = tocItems[headingIndex++];
    return item && item.level === Number(level) ? `<h${level} id="${item.id}">` : match;
  });
  const requestOrigin = new URL(c.req.url).origin;
  const processed = processImages(html, (source) => proxyImageUrl(source, requestOrigin));
  const content = routeExternalLinks(enhanceHtmlStructure(processed));
  const tocHtml = tocItems.length ? `
    <aside class="docs-notes" aria-label="On this page">
      <h2>On this page</h2>
      <ol>${tocItems.map((item) => `<li${item.level === 3 ? ' style="padding-left:14px"' : ''}><a href="#${escapeHtml(item.id)}">${escapeHtml(item.text)}</a></li>`).join('')}</ol>
    </aside>` : '';
  const allDocs = listDocs();
  const docIndex = allDocs.findIndex((item) => item.slug === doc.slug);
  const prevDoc = docIndex > 0 ? allDocs[docIndex - 1] : undefined;
  const nextDoc = docIndex >= 0 && docIndex < allDocs.length - 1 ? allDocs[docIndex + 1] : undefined;
  const pageNavHtml = (prevDoc || nextDoc) ? `
    <nav class="docs-pagenav" aria-label="More docs">
      ${prevDoc ? `<a class="docs-pagenav__prev" href="/docs/${encodeURIComponent(prevDoc.slug)}"><span>← Previous</span><strong>${escapeHtml(prevDoc.title)}</strong></a>` : '<span></span>'}
      ${nextDoc ? `<a class="docs-pagenav__next" href="/docs/${encodeURIComponent(nextDoc.slug)}"><span>Next →</span><strong>${escapeHtml(nextDoc.title)}</strong></a>` : '<span></span>'}
    </nav>` : '';
  const pageUrl = canonicalUrl(c.req.url);
  const body = `
    <div class="docs-layout">
      ${renderDocsSidebar(groupDocsBySection(listDocs()), doc.slug)}
      <article class="docs-article">
        <a class="docs-article__back" href="/docs"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i> All docs</a>
        <header class="docs-article__header">
          <h1>${escapeHtml(doc.title)}</h1>
          ${doc.description ? `<p class="docs-article__dek">${escapeHtml(doc.description)}</p>` : ''}
          ${formatDate(doc.updated) ? `<p class="docs-article__date">Updated ${escapeHtml(formatDate(doc.updated))}</p>` : ''}
        </header>
        <div class="prose">${content}</div>
        ${pageNavHtml}
      </article>
      ${tocHtml}
    </div>
    ${docsPageStyles}
  `;
  const ogImage = await browserRunScreenshotUrl(c, new URL(pageUrl).pathname, doc.updated || '');
  const metaTags = `
    <meta name="description" content="${escapeHtml(doc.description || doc.title)}">
    <meta property="og:title" content="${escapeHtml(doc.title)} | Coffee and Code Docs">
    <meta property="og:description" content="${escapeHtml(doc.description || 'Developer documentation for Coffee & Code.')}">
    <meta property="og:type" content="article">
    <meta property="og:url" content="${escapeHtml(pageUrl)}">
    <meta property="og:image" content="${escapeHtml(ogImage)}">
    <meta property="og:image:type" content="image/png">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:image" content="${escapeHtml(ogImage)}">
    <link rel="canonical" href="${escapeHtml(pageUrl)}">
  `;
  return c.html(renderLayout(c, doc.title, body, metaTags, `${doc.title} | Coffee & Code Docs`));
});

export default pages;
