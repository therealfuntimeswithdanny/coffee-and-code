// Markup for the front page. Selection (which story goes where) lives in
// lib/homeSections.ts; the route fetches data and wraps this in the layout.
// Imports carry .ts extensions so node --test can load this module directly.
import type { StandardDocument } from '../types';
import type { HomeAuthor, HomeSections } from '../lib/homeSections.ts';
import { descriptionText, hasAuthoredDescription } from '../lib/contentRenderer.ts';
import { proxyAvatarUrl } from '../lib/imageProxy.ts';
import { storyBlockAttribute } from '../lib/blocking.ts';

/** Builds a CDN URL for a story cover at an image preset. */
export type CoverUrl = (source: string, preset: string) => string;

export type HomePageModel = {
  sections: HomeSections;
  mostRead: Array<{ post: StandardDocument; views: number }>;
  storyCount: number;
  pdsAvailable: boolean;
  coverUrl: CoverUrl;
  /** Link-card screenshot for a hero without a cover. */
  heroScreenshotUrl: string;
  now: number;
};

export function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatDate(date?: string) {
  const time = date ? Date.parse(date) : Number.NaN;
  if (!Number.isFinite(time)) return '';
  return new Date(time).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
}

/**
 * Fresh stories read like a live front page ("3 hours ago"); older ones fall
 * back to the publication-style date. layout.js re-renders these from the
 * datetime attribute, so a page served from the service-worker cache doesn't
 * keep saying "2 hours ago" a day later.
 */
export function relativeOrDate(date: string | undefined, now: number) {
  const time = date ? Date.parse(date) : Number.NaN;
  if (!Number.isFinite(time)) return '';
  const ageMs = now - time;
  if (ageMs < 0) return formatDate(date);
  const minutes = Math.floor(ageMs / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} ${days === 1 ? 'day' : 'days'} ago`;
  return formatDate(date);
}

function publishedTime(post: StandardDocument, now: number) {
  const label = relativeOrDate(post.publishedAt, now);
  if (!label) return '';
  return `<time datetime="${escapeHtml(post.publishedAt)}" title="${escapeHtml(formatDate(post.publishedAt))}" data-relative-time>${label}</time>`;
}

/**
 * A story's dek paragraph. Authored descriptions are cut to `length`
 * characters; text generated from the body is left whole and clamped to two
 * lines by the dek--clamped CSS, which draws the ellipsis at the line end.
 */
export function storyDek(post: StandardDocument, length: number, className: string) {
  const text = descriptionText(post.description, post.content);
  if (!text) return '';
  const authored = hasAuthoredDescription(post.description, post.content);
  const shown = authored && text.length > length ? `${text.substring(0, length).trimEnd()}…` : text;
  return `<p class="${className}${authored ? '' : ' dek--clamped'}">${escapeHtml(shown)}</p>`;
}

const title = (post: StandardDocument) => escapeHtml(post.title || 'Untitled');
const href = (post: StandardDocument) => escapeHtml(post.path);
const readLabel = (post: StandardDocument) => `Read ${title(post)}`;
const arrow = '<i class="fa-solid fa-arrow-right" aria-hidden="true"></i>';

// Icon-only interaction totals, filled from /api/reactions/batch by the shared
// script — the surrounding element must carry data-reaction-subject.
function interactionStats() {
  return `<span class="article-stats">
    <span class="article-stat" title="Likes"><i class="fa-solid fa-heart" aria-hidden="true"></i><span data-reaction-count="like">—</span></span>
    <span class="article-stat" title="Reposts"><i class="fa-solid fa-retweet" aria-hidden="true"></i><span data-repost-count>—</span></span>
    <span class="article-stat" title="Comments"><i class="fa-regular fa-comment" aria-hidden="true"></i><span data-at-comment-count>—</span></span>
    <span class="article-stat" title="Saves"><i class="fa-regular fa-bookmark" aria-hidden="true"></i><span data-save-count>—</span></span>
    <span class="article-stat" title="Reads"><i class="fa-regular fa-eye" aria-hidden="true"></i><span data-at-view-count>—</span></span>
  </span>`;
}

function articleMeta(post: StandardDocument, now: number) {
  return `<span class="article-meta" data-reaction-subject="${escapeHtml(post.uri)}">${publishedTime(post, now)}${interactionStats()}</span>`;
}

function bylineMeta(post: StandardDocument, now: number) {
  if (!post.author) return articleMeta(post, now);
  const name = post.author.displayName || post.author.handle;
  return `<span class="article-meta article-meta--byline" data-reaction-subject="${escapeHtml(post.uri)}"><span>Written by <a href="/author/${encodeURIComponent(post.author.handle)}" data-author-verification-did="${escapeHtml(post.author.did)}">${escapeHtml(name)}</a> ${publishedTime(post, now)}</span>${interactionStats()}</span>`;
}

function authorByline(post: StandardDocument) {
  if (!post.author) return '';
  const { author } = post;
  return `<a class="home-post-author" href="/author/${encodeURIComponent(author.handle)}">
    ${author.avatar ? `<img src="${escapeHtml(proxyAvatarUrl(author.avatar, 'avatar_thumb'))}" alt="" width="24" height="24" loading="lazy" decoding="async">` : '<span class="home-post-author__placeholder" aria-hidden="true"></span>'}
    <span data-author-verification-did="${escapeHtml(author.did)}">${escapeHtml(author.displayName || author.handle)}</span>
  </a>`;
}

export function emptyMessage(pdsAvailable: boolean) {
  return pdsAvailable
    ? 'No stories have been published yet. Please check back soon.'
    : 'We can’t reach the Coffee &amp; Code PDS right now. Please try again shortly.';
}

export function renderLeadStory(post: StandardDocument, coverUrl: CoverUrl, screenshotUrl: string, now: number) {
  // The service worker spots a new lead story by matching class="lead-story"
  // and the lead-image href (media/sw.js); keep both on these elements.
  const image = post.cover
    ? `<img src="${escapeHtml(coverUrl(post.cover, 'wide_card'))}" srcset="${escapeHtml(coverUrl(post.cover, 'wide_small'))} 640w, ${escapeHtml(coverUrl(post.cover, 'wide_card'))} 800w, ${escapeHtml(coverUrl(post.cover, 'wide_medium'))} 1280w" alt="" class="story-image" width="1200" height="686" sizes="(max-width: 760px) 100vw, 700px" fetchpriority="high" decoding="async">`
    : `<img src="${escapeHtml(screenshotUrl)}" alt="" class="story-image" width="1200" height="630" sizes="(max-width: 760px) 100vw, 700px" fetchpriority="high" decoding="async">`;
  return `
        <article class="lead-story"${storyBlockAttribute(post)}>
          <a class="lead-image" href="${href(post)}" aria-label="${readLabel(post)}">
            ${image}
          </a>
          <div class="lead-story__content">
            <h2><a href="${href(post)}">${title(post)}</a></h2>
            ${storyDek(post, 260, 'lead-story__summary')}
            <div class="story-footer">${bylineMeta(post, now)} <a href="${href(post)}" class="read-link">Read story ${arrow}</a></div>
          </div>
        </article>`;
}

export function renderPinFeature(post: StandardDocument, coverUrl: CoverUrl, now: number) {
  return `
      <article class="home-pin-feature"${storyBlockAttribute(post)}>
        ${post.cover ? `<a class="home-pin-feature__image" href="${href(post)}" aria-label="${readLabel(post)}">
          <img src="${escapeHtml(coverUrl(post.cover, 'wide_card'))}" alt="" class="story-image" width="800" height="457" loading="lazy" decoding="async">
        </a>` : ''}
        <div class="home-pin-feature__content">
          <h3><a href="${href(post)}">${title(post)}</a></h3>
          ${storyDek(post, 160, 'story-dek')}
          <div class="story-footer">${bylineMeta(post, now)} <a href="${href(post)}" class="read-link">Read story ${arrow}</a></div>
        </div>
      </article>`;
}

export function renderPinCard(post: StandardDocument, coverUrl: CoverUrl) {
  return `
      <article class="home-pinned__card${post.cover ? '' : ' home-pinned__card--no-cover'}"${storyBlockAttribute(post)}>
        ${post.cover ? `<a class="home-pinned__image" href="${href(post)}" aria-label="${readLabel(post)}">
          <img src="${escapeHtml(coverUrl(post.cover, 'feed_card'))}" alt="" class="story-image" width="600" height="340" loading="lazy" decoding="async">
        </a>` : ''}
        <div class="home-pinned__content"><h3><a href="${href(post)}">${title(post)}</a></h3>${post.cover ? '' : storyDek(post, 100, 'story-dek')}${authorByline(post)}<span class="article-meta" data-reaction-subject="${escapeHtml(post.uri)}">${interactionStats()}</span></div>
      </article>`;
}

export function renderSideStory(post: StandardDocument, coverUrl: CoverUrl, now: number) {
  return `
            <article class="side-story${post.cover ? '' : ' side-story--no-cover'}"${storyBlockAttribute(post)}>
              ${post.cover ? `<a class="side-story__image" href="${href(post)}" aria-label="${readLabel(post)}">
                <img src="${escapeHtml(coverUrl(post.cover, 'feed_thumb'))}" alt="" class="story-image" width="400" height="275" sizes="100px" loading="lazy" decoding="async">
              </a>` : ''}
              <div>
                <h3><a href="${href(post)}">${title(post)}</a></h3>
                ${post.cover ? '' : storyDek(post, 100, 'story-dek')}
                <div class="story-byline">${authorByline(post)}${articleMeta(post, now)}</div>
              </div>
            </article>`;
}

export function renderArchiveStory(post: StandardDocument, coverUrl: CoverUrl, now: number) {
  return `
        <article class="archive-story${post.cover ? '' : ' archive-story--no-cover'}"${storyBlockAttribute(post)}>
          ${post.cover ? `<a class="archive-story__image" href="${href(post)}" aria-label="${readLabel(post)}">
            <img src="${escapeHtml(coverUrl(post.cover, 'feed_small'))}" alt="" class="story-image" width="1200" height="686" sizes="(max-width: 760px) 100vw, 320px" loading="lazy" decoding="async">
          </a>` : ''}
          <div>
            <h3><a href="${href(post)}">${title(post)}</a></h3>
            ${authorByline(post)}
            ${storyDek(post, 100, 'archive-story__dek')}
          </div>
          <div class="archive-story__footer">${articleMeta(post, now)} <a href="${href(post)}" class="read-link">Read ${arrow}</a></div>
        </article>`;
}

export function renderMostRead(entries: HomePageModel['mostRead']) {
  if (!entries.length) return '';
  const items = entries.map(({ post, views }, index) => `<li class="most-read__item"><a href="${href(post)}"><span class="most-read__rank" aria-hidden="true">${index + 1}</span><span class="most-read__body"><span class="most-read__title">${title(post)}</span><span class="most-read__meta">${escapeHtml(post.author?.displayName || post.author?.handle || 'Coffee & Code')} · ${views.toLocaleString('en-US')} ${views === 1 ? 'read' : 'reads'}</span></span></a></li>`).join('');
  return `<section class="most-read" aria-labelledby="most-read-title">
      <div class="section-heading"><span id="most-read-title">Most read this week</span><a href="/archive" class="read-link">All stories ${arrow}</a></div>
      <ol class="most-read__list">${items}</ol>
    </section>`;
}

export function renderAuthors(authors: HomeAuthor[]) {
  if (!authors.length) return '';
  const cards = authors.map(({ author, storyCount }) => `<a class="author-card" href="/author/${encodeURIComponent(author.handle)}">
      ${author.avatar ? `<img src="${escapeHtml(proxyAvatarUrl(author.avatar))}" alt="" class="author-card__avatar" width="64" height="64" loading="lazy" decoding="async">` : '<span class="author-card__avatar author-card__avatar--placeholder" aria-hidden="true"></span>'}
      <span class="author-card__details"><strong data-author-verification-did="${escapeHtml(author.did)}">${escapeHtml(author.displayName || author.handle)}</strong><span>@${escapeHtml(author.handle)}</span><span>${storyCount} ${storyCount === 1 ? 'story' : 'stories'}</span></span>
    </a>`).join('');
  return `<section class="home-authors" aria-labelledby="home-authors-title">
      <div class="section-heading"><span id="home-authors-title">Meet the authors</span><a href="/authors" class="read-link">All authors ${arrow}</a></div>
      <div class="author-grid">${cards}</div>
    </section>`;
}

export function renderHomePage(model: HomePageModel) {
  const { sections, coverUrl, now } = model;
  const empty = emptyMessage(model.pdsAvailable);
  const [pinFeature, ...pinRest] = sections.pins;

  // The first pin gets a featured card beneath the hero; the rest sit
  // side-by-side under it, still inside the lead column.
  const leadColumn = [
    sections.hero ? renderLeadStory(sections.hero, coverUrl, model.heroScreenshotUrl, now) : `<p class="empty-state">${empty}</p>`,
    sections.pins.length ? '<div class="home-pins__heading">Pinned stories</div>' : '',
    pinFeature ? renderPinFeature(pinFeature, coverUrl, now) : '',
    pinRest.length ? `<div class="home-pinned__grid home-pinned__grid--duo">${pinRest.map((post) => renderPinCard(post, coverUrl)).join('')}</div>` : '',
  ].join('');
  const side = sections.side.length
    ? sections.side.map((post) => renderSideStory(post, coverUrl, now)).join('')
    : `<p class="side-empty">${empty}</p>`;
  const storyCount = model.pdsAvailable
    ? `${model.storyCount} ${model.storyCount === 1 ? 'story' : 'stories'}`
    : 'Temporarily unavailable';
  const archive = sections.archive.length
    ? `<section class="archive-section" aria-label="More stories">
            <div class="section-heading"><span>More stories</span></div>
            <div class="archive-grid">${sections.archive.map((post) => renderArchiveStory(post, coverUrl, now)).join('')}</div>
          <div class="archive-section__footer"><a href="/archive" class="read-link">View all stories ${arrow}</a></div>
          </section>`
    : '';

  return `
    <section class="front-page" aria-label="Latest stories">
      <div class="section-heading"><span>Latest</span><span>${storyCount}</span></div>
      <div class="front-page__grid">
        <div class="lead-column">${leadColumn}</div>
        <aside class="recent-stories" aria-label="More recent stories">
          ${side}
        </aside>
      </div>
    </section>
    ${archive}
    ${renderMostRead(model.mostRead)}
    ${renderAuthors(sections.authors)}
  `;
}

/** schema.org WebSite + Organization for the front page. */
export function homeStructuredData(origin: string, name: string, description: string) {
  const data = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': `${origin}/#website`,
        url: `${origin}/`,
        name,
        description,
        inLanguage: 'en',
        publisher: { '@id': `${origin}/#organization` },
      },
      {
        '@type': 'NewsMediaOrganization',
        '@id': `${origin}/#organization`,
        name,
        url: `${origin}/`,
        logo: { '@type': 'ImageObject', url: `${origin}/icons/app-512.png`, width: 512, height: 512 },
      },
    ],
  };
  return `<script type="application/ld+json">${JSON.stringify(data).replace(/</g, '\\u003c')}</script>`;
}
