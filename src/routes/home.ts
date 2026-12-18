import { Hono } from 'hono';
import { Env, StandardDocument } from '../types';
import { fetchArticles, getPdsEndpoint, isPdsAvailable, proxyImageUrl, proxyAvatarUrl, getEdgeCachedValue } from '../lib/atproto';
import { countBacklinks } from './reactions';
import { descriptionText, hasAuthoredDescription } from '../lib/contentRenderer';
import { renderLayout, browserRunScreenshotUrl, canonicalUrl } from '../templates/layout';
import { storyBlockAttribute } from '../lib/blocking';

const home = new Hono<{ Bindings: Env }>();

// Entrance choreography for the front page: the lead column, pins, and the
// recent rail rise in sequence on load (mirroring the post page hero), while
// sections below the fold reveal on scroll. Reduced-motion readers get the
// static page and no-JS readers never lose content — the hidden state is
// applied by the script, not shipped in the markup.
const homeAnimationStyles = `
    <style>
      @keyframes home-hero-rise { from { opacity: 0; transform: translateY(16px); } to { opacity: 1; transform: none; } }
      .front-page > .section-heading { animation: home-hero-rise .5s cubic-bezier(.2,.6,.3,1) both; }
      .lead-story { animation: home-hero-rise .55s cubic-bezier(.2,.6,.3,1) .08s both; }
      .home-pins__heading { animation: home-hero-rise .5s cubic-bezier(.2,.6,.3,1) .18s both; }
      .home-pin-feature { animation: home-hero-rise .55s cubic-bezier(.2,.6,.3,1) .24s both; }
      .home-pinned__grid--duo { animation: home-hero-rise .55s cubic-bezier(.2,.6,.3,1) .32s both; }
      .recent-stories > * { animation: home-hero-rise .5s cubic-bezier(.2,.6,.3,1) both; }
      .recent-stories > *:nth-child(1) { animation-delay: .14s; }
      .recent-stories > *:nth-child(2) { animation-delay: .2s; }
      .recent-stories > *:nth-child(3) { animation-delay: .26s; }
      .recent-stories > *:nth-child(4) { animation-delay: .32s; }
      .recent-stories > *:nth-child(5) { animation-delay: .38s; }
      .recent-stories > *:nth-child(6) { animation-delay: .44s; }
      .home-reveal { opacity: 0; transform: translateY(14px); transition: opacity .5s ease, transform .55s cubic-bezier(.2,.6,.3,1); }
      .home-reveal.home-reveal-in { opacity: 1; transform: none; }
      @media (prefers-reduced-motion: reduce) { .front-page > .section-heading, .lead-story, .home-pins__heading, .home-pin-feature, .home-pinned__grid--duo, .recent-stories > *, .home-reveal { animation: none; opacity: 1; transform: none; transition: none; } }
    </style>`;

// Reveal below-the-fold sections (and their grid cards) as they scroll in.
const homeRevealScript = `
<script>
(() => {
  // The service worker answers with the cached front page instantly, then
  // posts HOME_NEW_POST when the network copy has a newer lead story. A
  // reader who hasn't started on the page yet gets the fresh copy swapped in;
  // one who is already scrolling or clicking is offered it instead of having
  // the page reload under them.
  const loadedAt = Date.now();
  let interacted = false;
  ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((type) => {
    window.addEventListener(type, () => { interacted = true; }, { once: true, passive: true });
  });
  let newStoriesToast;
  const offerNewStories = () => {
    if (newStoriesToast || !document.body) return;
    newStoriesToast = document.createElement('div');
    newStoriesToast.className = 'reading-resume';
    newStoriesToast.setAttribute('role', 'status');
    const text = document.createElement('span');
    text.textContent = 'New stories have been published.';
    const actions = document.createElement('span');
    actions.className = 'reading-resume__actions';
    const show = document.createElement('button');
    show.type = 'button';
    show.dataset.resumeGo = '';
    show.textContent = 'Show';
    show.addEventListener('click', () => window.location.reload());
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.setAttribute('aria-label', 'Dismiss');
    dismiss.textContent = '×';
    dismiss.addEventListener('click', () => { newStoriesToast?.remove(); });
    actions.append(show, dismiss);
    newStoriesToast.append(text, actions);
    document.body.append(newStoriesToast);
  };
  navigator.serviceWorker?.addEventListener('message', (event) => {
    if (event.data?.type !== 'HOME_NEW_POST') return;
    const untouched = !interacted && window.scrollY < 40 && Date.now() - loadedAt < 8000;
    if (untouched && document.visibilityState === 'visible') window.location.reload();
    else offerNewStories();
  });
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (!('IntersectionObserver' in window)) return;
  const blocks = document.querySelectorAll('.archive-section, .most-read, .home-authors');
  const cards = document.querySelectorAll('.archive-story, .most-read__item, .author-card');
  const viewport = window.innerHeight;
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add('home-reveal-in');
      io.unobserve(entry.target);
    }
  }, { rootMargin: '0px 0px -10% 0px', threshold: 0.01 });
  blocks.forEach((el) => {
    if (el.getBoundingClientRect().top < viewport * 0.9) return;
    el.classList.add('home-reveal');
    io.observe(el);
  });
  // Grid cards cascade column-by-column instead of popping as one block.
  cards.forEach((el, index) => {
    if (el.getBoundingClientRect().top < viewport * 0.9) return;
    el.classList.add('home-reveal');
    el.style.transitionDelay = ((index % 3) * 70) + 'ms';
    io.observe(el);
  });
})();
</script>`;

function formatDate(date?: string) {
  if (!date) return '';
  return new Date(date).toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

// Fresh stories read like a live front page ("3 hours ago"); anything older
// falls back to the full publication-style date. The absolute date stays in
// the title attribute for hover and for precise reference.
function relativeOrDate(date?: string) {
  if (!date) return '';
  const time = Date.parse(date);
  if (!Number.isFinite(time)) return '';
  const ageMs = Date.now() - time;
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

function excerpt(post: StandardDocument, length = 180) {
  const text = descriptionText(post.description, post.content);
  if (!text) return '';
  // Posts without an authored description aren't char-truncated — the
  // dek--clamped CSS clamps them to two lines and renders the ellipsis at the
  // line's end.
  if (!hasAuthoredDescription(post.description, post.content)) return text;
  return text.length > length ? `${text.substring(0, length).trimEnd()}…` : text;
}

// Fallback excerpts are clamped to exactly two lines with an ellipsis.
function dekClass(post: StandardDocument) {
  return hasAuthoredDescription(post.description, post.content) ? '' : ' dek--clamped';
}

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

function articleMeta(post: StandardDocument) {
  return `<span class="article-meta" data-reaction-subject="${escapeHtml(post.uri)}"><span title="${escapeHtml(formatDate(post.publishedAt))}">${relativeOrDate(post.publishedAt)}</span>${interactionStats()}</span>`;
}

function authorByline(post: StandardDocument) {
  if (!post.author) return '';
  const author = post.author;
  const name = author.displayName || author.handle;
  return `<a class="home-post-author" href="/author/${encodeURIComponent(author.handle)}">
    ${author.avatar ? `<img src="${escapeHtml(proxyAvatarUrl(author.avatar, 'avatar_thumb'))}" alt="" width="24" height="24" loading="lazy" decoding="async">` : '<span class="home-post-author__placeholder" aria-hidden="true"></span>'}
    <span data-author-verification-did="${escapeHtml(author.did)}">${escapeHtml(name)}</span>
  </a>`;
}

function heroArticleMeta(post: StandardDocument) {
  if (!post.author) return articleMeta(post);
  const authorName = post.author.displayName || post.author.handle;
  const authorLink = `/author/${encodeURIComponent(post.author.handle)}`;
  return `<span class="article-meta article-meta--byline" data-reaction-subject="${escapeHtml(post.uri)}"><span>Written by <a href="${authorLink}" data-author-verification-did="${escapeHtml(post.author.did)}">${escapeHtml(authorName)}</a> <span title="${escapeHtml(formatDate(post.publishedAt))}">${relativeOrDate(post.publishedAt)}</span></span>${interactionStats()}</span>`;
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

home.get('/', async (c) => {
  const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
  const posts = await fetchArticles(pds, c.env.OWNER_DID);
  const pdsAvailable = posts.length > 0 || await isPdsAvailable(pds);
  const pinnedPosts = posts
    .filter((post) => post.pinnedOrder !== undefined)
    .sort((a, b) => a.pinnedOrder! - b.pinnedOrder!);
  const heroPost = posts[0];
  const pinnedForHome = pinnedPosts.filter((post) => post.uri !== heroPost?.uri).slice(0, 3);
  // Pinned stories get their own featured slots in the lead column, so they
  // are excluded from the chronological lists — as is the hero — and nothing
  // on the page is shown twice.
  const excludedUris = new Set([heroPost?.uri, ...pinnedForHome.map((post) => post.uri)]);
  const sidePosts = posts.filter((post) => !excludedUris.has(post.uri)).slice(0, 6);
  sidePosts.forEach((post) => excludedUris.add(post.uri));
  const archivePosts = posts.filter((post) => !excludedUris.has(post.uri)).slice(0, 3);
  const displayedPosts = [...new Set([heroPost, ...sidePosts, ...pinnedForHome, ...archivePosts]
    .filter((post): post is StandardDocument => Boolean(post)))];
  const homeBaseUrl = new URL(c.req.url).origin;

  const proxiedCover = (source?: string, preset = 'feed_small') => (source ? proxyImageUrl(source, pds || homeBaseUrl, preset) : source);

  const emptyMessage = pdsAvailable
    ? 'No stories have been published yet. Please check back soon.'
    : 'We can’t reach the Coffee &amp; Code PDS right now. Please try again shortly.';
  const heroScreenshot = heroPost && !heroPost.cover
    ? await browserRunScreenshotUrl(c, heroPost.path, heroPost.cid)
    : '';
  const heroHtml = heroPost
    ? `
        <article class="lead-story"${storyBlockAttribute(heroPost)}>
          <a class="lead-image" href="${escapeHtml(heroPost.path)}" aria-label="Read ${escapeHtml(heroPost.title || 'Untitled')}">
            ${heroPost.cover ? `<img src="${escapeHtml(proxiedCover(heroPost.cover, 'wide_card') || '')}" srcset="${escapeHtml(proxiedCover(heroPost.cover, 'wide_small') || '')} 640w, ${escapeHtml(proxiedCover(heroPost.cover, 'wide_card') || '')} 800w, ${escapeHtml(proxiedCover(heroPost.cover, 'wide_medium') || '')} 1280w" alt="" class="story-image" width="1200" height="686" sizes="(max-width: 760px) 100vw, 700px" fetchpriority="high" decoding="async">` : `<img src="${escapeHtml(heroScreenshot)}" alt="" class="story-image" width="1200" height="630" sizes="(max-width: 760px) 100vw, 700px" fetchpriority="high" decoding="async">`}
          </a>
          <div class="lead-story__content">
            <h2><a href="${escapeHtml(heroPost.path)}">${escapeHtml(heroPost.title || 'Untitled')}</a></h2>
            ${excerpt(heroPost, 260) ? `<p class="lead-story__summary${dekClass(heroPost)}">${escapeHtml(excerpt(heroPost, 260))}</p>` : ''}
            <div class="story-footer">${heroArticleMeta(heroPost)} <a href="${escapeHtml(heroPost.path)}" class="read-link">Read story <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a></div>
          </div>
        </article>`
    : `<p class="empty-state">${emptyMessage}</p>`;

  // The first pinned post gets a featured card beneath the hero; any remaining
  // pins sit side-by-side under it inside the lead column.
  const [pinFeature, ...pinRest] = pinnedForHome;
  const pinFeatureHtml = pinFeature
    ? `
      <article class="home-pin-feature"${storyBlockAttribute(pinFeature)}>
        ${pinFeature.cover ? `<a class="home-pin-feature__image" href="${escapeHtml(pinFeature.path)}" aria-label="Read ${escapeHtml(pinFeature.title || 'Untitled')}">
          <img src="${escapeHtml(proxiedCover(pinFeature.cover, 'wide_card') || '')}" alt="" class="story-image" width="800" height="457" loading="lazy" decoding="async">
        </a>` : ''}
        <div class="home-pin-feature__content">
          <h3><a href="${escapeHtml(pinFeature.path)}">${escapeHtml(pinFeature.title || 'Untitled')}</a></h3>
          ${excerpt(pinFeature, 160) ? `<p class="story-dek${dekClass(pinFeature)}">${escapeHtml(excerpt(pinFeature, 160))}</p>` : ''}
          <div class="story-footer">${heroArticleMeta(pinFeature)} <a href="${escapeHtml(pinFeature.path)}" class="read-link">Read story <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a></div>
        </div>
      </article>`
    : '';
  const pinDuoHtml = pinRest.length
    ? `<div class="home-pinned__grid home-pinned__grid--duo">${pinRest.map((post) => {
      const pinnedDek = post.cover ? '' : excerpt(post, 100);
      return `
      <article class="home-pinned__card${post.cover ? '' : ' home-pinned__card--no-cover'}"${storyBlockAttribute(post)}>
        ${post.cover ? `<a class="home-pinned__image" href="${escapeHtml(post.path)}" aria-label="Read ${escapeHtml(post.title || 'Untitled')}">
          <img src="${escapeHtml(proxiedCover(post.cover, 'feed_card') || '')}" alt="" class="story-image" width="600" height="340" loading="lazy" decoding="async">
        </a>` : ''}
        <div class="home-pinned__content"><h3><a href="${escapeHtml(post.path)}">${escapeHtml(post.title || 'Untitled')}</a></h3>${pinnedDek ? `<p class="story-dek${dekClass(post)}">${escapeHtml(pinnedDek)}</p>` : ''}${authorByline(post)}<span class="article-meta" data-reaction-subject="${escapeHtml(post.uri)}">${interactionStats()}</span></div>
      </article>`;
    }).join('')}</div>`
    : '';
  const pinsHeadingHtml = pinnedForHome.length ? '<div class="home-pins__heading">Pinned stories</div>' : '';
  const leadColumnHtml = `<div class="lead-column">${heroHtml}${pinsHeadingHtml}${pinFeatureHtml}${pinDuoHtml}</div>`;

  const sideHtml = sidePosts.length
    ? sidePosts
        .map(
          (post) => {
            const sideDek = post.cover ? '' : excerpt(post, 100);
            return `
            <article class="side-story${post.cover ? '' : ' side-story--no-cover'}"${storyBlockAttribute(post)}>
              ${post.cover ? `<a class="side-story__image" href="${escapeHtml(post.path)}" aria-label="Read ${escapeHtml(post.title || 'Untitled')}">
                <img src="${escapeHtml(proxiedCover(post.cover, 'feed_thumb') || '')}" alt="" class="story-image" width="400" height="275" sizes="100px" loading="lazy" decoding="async">
              </a>` : ''}
              <div>
                <h3><a href="${escapeHtml(post.path)}">${escapeHtml(post.title || 'Untitled')}</a></h3>
                ${sideDek ? `<p class="story-dek${dekClass(post)}">${escapeHtml(sideDek)}</p>` : ''}
                <div class="story-byline">${authorByline(post)}${articleMeta(post)}</div>
              </div>
            </article>`;
          }
        )
        .join('')
    : `<p class="side-empty">${emptyMessage}</p>`;

  const archiveHtml = archivePosts
    .map(
      (post) => `
        <article class="archive-story${post.cover ? '' : ' archive-story--no-cover'}"${storyBlockAttribute(post)}>
          ${post.cover ? `<a class="archive-story__image" href="${escapeHtml(post.path)}" aria-label="Read ${escapeHtml(post.title || 'Untitled')}">
            <img src="${escapeHtml(proxiedCover(post.cover, 'feed_small') || '')}" alt="" class="story-image" width="1200" height="686" sizes="(max-width: 760px) 100vw, 320px" loading="lazy" decoding="async">
          </a>` : ''}
          <div>
            <h3><a href="${escapeHtml(post.path)}">${escapeHtml(post.title || 'Untitled')}</a></h3>
            ${authorByline(post)}
            ${excerpt(post, 100) ? `<p class="archive-story__dek${dekClass(post)}">${escapeHtml(excerpt(post, 100))}</p>` : ''}
          </div>
          <div class="archive-story__footer">${articleMeta(post)} <a href="${escapeHtml(post.path)}" class="read-link">Read <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a></div>
        </article>`
    )
    .join('');

  // "Most read this week": rank recent stories by their public view-record
  // count. Falls back to the last 30 days when the week has too few stories.
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  let mostReadCandidates = posts.filter((post) => now - Date.parse(post.publishedAt) <= 7 * dayMs);
  if (mostReadCandidates.length < 3) {
    mostReadCandidates = posts.filter((post) => now - Date.parse(post.publishedAt) <= 30 * dayMs);
  }
  mostReadCandidates = mostReadCandidates.slice(0, 16);
  let mostRead: Array<{ post: StandardDocument; views: number }> = [];
  if (mostReadCandidates.length) {
    try {
      mostRead = await getEdgeCachedValue(
        'most-read-week',
        mostReadCandidates.map((post) => post.uri).join('\n'),
        600,
        async () => {
          // Sixteen candidates are the bounded worst case and this whole ranked
          // result is edge-cached for ten minutes. Starting them together avoids
          // turning one cold cache fill into two serial Constellation waves.
          const ranked = await Promise.all(mostReadCandidates.map(async (post) => ({
            post,
            views: await countBacklinks(post.uri, 'view', c.env, c.executionCtx).catch(() => 0),
          })));
          return ranked.sort((a, b) => b.views - a.views || b.post.publishedAt.localeCompare(a.post.publishedAt));
        },
      ).then((ranked) => ranked.filter((entry) => entry.views > 0).slice(0, 6));
    } catch (error) {
      console.error('Could not load the most-read ranking:', error);
    }
  }
  const mostReadHtml = mostRead.length ? `<section class="most-read" aria-labelledby="most-read-title">
      <div class="section-heading"><span id="most-read-title">Most read this week</span><a href="/archive" class="read-link">All stories <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a></div>
      <ol class="most-read__list">${mostRead.map(({ post, views }, index) => `<li class="most-read__item"><a href="${escapeHtml(post.path)}"><span class="most-read__rank" aria-hidden="true">${index + 1}</span><span class="most-read__body"><span class="most-read__title">${escapeHtml(post.title || 'Untitled')}</span><span class="most-read__meta">${escapeHtml(post.author?.displayName || post.author?.handle || 'Coffee & Code')} · ${views.toLocaleString()} ${views === 1 ? 'read' : 'reads'}</span></span></a></li>`).join('')}</ol>
    </section>` : '';

  const authorsByDid = new Map<string, { author: NonNullable<StandardDocument['author']>; postCount: number }>();
  displayedPosts.forEach((post) => {
    if (!post.author) return;
    const existing = authorsByDid.get(post.author.did);
    authorsByDid.set(post.author.did, {
      author: post.author,
      postCount: (existing?.postCount || 0) + 1,
    });
  });
  const authorsHtml = [...authorsByDid.values()].map(({ author, postCount }) => {
    const name = author.displayName || author.handle;
    return `<a class="author-card" href="/author/${encodeURIComponent(author.handle)}">
      ${author.avatar ? `<img src="${escapeHtml(proxyAvatarUrl(author.avatar))}" alt="" class="author-card__avatar" width="64" height="64" loading="lazy" decoding="async">` : '<span class="author-card__avatar author-card__avatar--placeholder" aria-hidden="true"></span>'}
      <span class="author-card__details"><strong data-author-verification-did="${escapeHtml(author.did)}">${escapeHtml(name)}</strong><span>@${escapeHtml(author.handle)}</span><span>${postCount} ${postCount === 1 ? 'story' : 'stories'}</span></span>
    </a>`;
  }).join('');

  const body = `
    ${homeAnimationStyles}
    <section class="front-page" aria-label="Latest stories">
      <div class="section-heading"><span>Latest</span><span>${pdsAvailable ? `${posts.length} ${posts.length === 1 ? 'story' : 'stories'}` : 'Temporarily unavailable'}</span></div>
      <div class="front-page__grid">
        ${leadColumnHtml}
        <aside class="recent-stories" aria-label="More recent stories">
          ${sideHtml}
        </aside>
      </div>
    </section>

    ${
      archivePosts.length
        ? `<section class="archive-section" aria-label="More stories">
            <div class="section-heading"><span>More stories</span></div>
            <div class="archive-grid">${archiveHtml}</div>
          <div class="archive-section__footer"><a href="/archive" class="read-link">View all stories <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a></div>
          </section>`
        : ''
    }

    ${mostReadHtml}

    ${authorsHtml ? `<section class="home-authors" aria-labelledby="home-authors-title">
      <div class="section-heading"><span id="home-authors-title">Meet the authors</span><a href="/authors" class="read-link">All authors <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a></div>
      <div class="author-grid">${authorsHtml}</div>
    </section>` : ''}
    ${homeRevealScript}
  `;

  // Open Graph tags for the publication
  const pageUrl = canonicalUrl(c.req.url);
  const metaTags = `
    <meta property="og:title" content="Coffee and Code.">
    <meta property="og:description" content="${escapeHtml(c.env.PUB_DESCRIPTION)}">
    <meta property="og:type" content="website">
    <meta property="og:url" content="${escapeHtml(pageUrl)}">
    <meta property="og:image" content="${escapeHtml(pageUrl.split('/').slice(0, 3).join('/'))}/og.png">
    <meta property="og:image:type" content="image/png">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="Coffee and Code.">
    <meta name="twitter:description" content="${escapeHtml(c.env.PUB_DESCRIPTION)}">
    <meta name="twitter:image" content="${escapeHtml(pageUrl.split('/').slice(0, 3).join('/'))}/og.png">
    <link rel="canonical" href="${escapeHtml(pageUrl)}">
    <link rel="alternate" href="at://did:plc:l37td5yhxl2irrzrgvei4qay/site.standard.publication/3m3lav73ujc27">
    <link rel="site.standard.publication" href="at://did:plc:l37td5yhxl2irrzrgvei4qay/site.standard.publication/3myy27riph22b">
  `;

  return c.html(renderLayout(c, 'Tech News & Analysis', body, metaTags, 'Home | Coffee & Code'));
});

export default home;
