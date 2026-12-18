import { Hono, type Context } from 'hono';
import { Env, StandardDocument } from '../types';
import { fetchArticles, getPdsEndpoint, isPdsAvailable, proxyImageUrl, getEdgeCachedValue } from '../lib/atproto';
import { countBacklinks } from './reactions';
import { renderLayout, browserRunScreenshotUrl, canonicalUrl } from '../templates/layout';
import { mostReadCandidates, rankMostRead, selectHomeSections } from '../lib/homeSections';
import { escapeHtml, homeStructuredData, renderHomePage } from '../templates/home';

// The front page. Which story goes where is decided in lib/homeSections.ts
// and the markup lives in templates/home.ts; the entrance animation, scroll
// reveal, and new-story refresh are in the shared layout.css / layout.js.
const home = new Hono<{ Bindings: Env }>();

/**
 * "Most read this week": recent stories ranked by public view records. The
 * ranking is edge-cached for ten minutes as uri/count pairs only.
 */
async function loadMostRead(c: Context<{ Bindings: Env }>, posts: StandardDocument[]) {
  const candidates = mostReadCandidates(posts);
  if (!candidates.length) return [];
  try {
    const counts = await getEdgeCachedValue(
      'most-read-week-v2',
      candidates.map((post) => post.uri).join('\n'),
      600,
      // Sixteen candidates are the bounded worst case. Starting them together
      // avoids turning one cold cache fill into serial Constellation waves.
      () => Promise.all(candidates.map(async (post) => ({
        uri: post.uri,
        views: await countBacklinks(post.uri, 'view', c.env, c.executionCtx).catch(() => 0),
      }))),
    );
    const viewsByUri = new Map(counts.map((entry) => [entry.uri, entry.views]));
    return rankMostRead(candidates.map((post) => ({ post, views: viewsByUri.get(post.uri) || 0 })));
  } catch (error) {
    console.error('Could not load the most-read ranking:', error);
    return [];
  }
}

home.get('/', async (c) => {
  const pds = await getPdsEndpoint(c.env.OWNER_DID, c.env.OWNER_PDS);
  const posts = await fetchArticles(pds, c.env.OWNER_DID);
  const sections = selectHomeSections(posts);
  const [pdsAvailable, mostRead, heroScreenshotUrl] = await Promise.all([
    posts.length > 0 || isPdsAvailable(pds),
    loadMostRead(c, posts),
    sections.hero && !sections.hero.cover ? browserRunScreenshotUrl(c, sections.hero.path, sections.hero.cid) : '',
  ]);
  const origin = new URL(c.req.url).origin;

  const body = renderHomePage({
    sections,
    mostRead,
    storyCount: posts.length,
    pdsAvailable,
    coverUrl: (source, preset) => proxyImageUrl(source, pds || origin, preset),
    heroScreenshotUrl,
    now: Date.now(),
  });

  const pageUrl = canonicalUrl(c.req.url);
  const metaTags = `
    <meta property="og:title" content="Coffee and Code.">
    <meta property="og:description" content="${escapeHtml(c.env.PUB_DESCRIPTION)}">
    <meta property="og:type" content="website">
    <meta property="og:url" content="${escapeHtml(pageUrl)}">
    <meta property="og:image" content="${escapeHtml(origin)}/og.png">
    <meta property="og:image:type" content="image/png">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="Coffee and Code.">
    <meta name="twitter:description" content="${escapeHtml(c.env.PUB_DESCRIPTION)}">
    <meta name="twitter:image" content="${escapeHtml(origin)}/og.png">
    <link rel="canonical" href="${escapeHtml(pageUrl)}">
    <link rel="alternate" href="at://did:plc:l37td5yhxl2irrzrgvei4qay/site.standard.publication/3m3lav73ujc27">
    <link rel="site.standard.publication" href="at://did:plc:l37td5yhxl2irrzrgvei4qay/site.standard.publication/3myy27riph22b">
    ${homeStructuredData(origin, c.env.PUB_NAME, c.env.PUB_DESCRIPTION)}
  `;

  return c.html(renderLayout(c, 'Tech News & Analysis', body, metaTags, 'Home | Coffee & Code'));
});

export default home;
