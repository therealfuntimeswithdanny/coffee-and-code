import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HOME_LIMITS, mostReadCandidates, rankMostRead, selectHomeSections } from '../src/lib/homeSections.ts';
import { homeStructuredData, relativeOrDate, renderHomePage, renderLeadStory, storyDek, type HomePageModel } from '../src/templates/home.ts';
import type { AuthorProfile, StandardDocument } from '../src/types.ts';

const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const ada: AuthorProfile = { did: 'did:plc:ada', handle: 'ada.test', displayName: 'Ada' };
const bob: AuthorProfile = { did: 'did:plc:bob', handle: 'bob.test' };

// Stories are newest first, as fetchArticles returns them: s0 is newest.
function stories(count: number, overrides: (index: number) => Partial<StandardDocument> = () => ({})): StandardDocument[] {
  return Array.from({ length: count }, (_, index) => ({
    uri: `at://did:plc:ada/site.standard.document/s${index}`,
    cid: `bafy${index}`,
    rkey: `s${index}`,
    title: `Story ${index}`,
    content: '',
    publishedAt: new Date(NOW - index * HOUR).toISOString(),
    path: `/author/ada.test/s${index}`,
    author: ada,
    ...overrides(index),
  }));
}

const rkeys = (posts: StandardDocument[]) => posts.map((post) => post.rkey);

test('the newest story leads and nothing is shown twice', () => {
  const sections = selectHomeSections(stories(20));
  assert.equal(sections.hero?.rkey, 's0');
  assert.deepEqual(rkeys(sections.side), ['s1', 's2', 's3', 's4', 's5', 's6']);
  assert.deepEqual(rkeys(sections.archive), ['s7', 's8', 's9']);
  const all = [sections.hero!, ...sections.pins, ...sections.side, ...sections.archive].map((post) => post.uri);
  assert.equal(new Set(all).size, all.length);
});

test('pins come in pinned order, skip the hero, and leave the chronological lists', () => {
  const pinnedOrder: Record<number, number> = { 0: 0, 4: 2, 9: 1, 12: 3, 15: 4 };
  const sections = selectHomeSections(stories(20, (index) => (index in pinnedOrder ? { pinnedOrder: pinnedOrder[index] } : {})));
  assert.equal(sections.hero?.rkey, 's0');
  assert.deepEqual(rkeys(sections.pins), ['s9', 's4', 's12']);
  assert.deepEqual(rkeys(sections.side), ['s1', 's2', 's3', 's5', 's6', 's7']);
  assert.deepEqual(rkeys(sections.archive), ['s8', 's10', 's11']);
  assert.equal(sections.pins.length, HOME_LIMITS.pins);
});

test('authors appear once each, with counts across all their stories', () => {
  const posts = stories(30, (index) => ({ author: index % 3 === 1 ? bob : ada }));
  const { authors } = selectHomeSections(posts);
  assert.deepEqual(authors.map(({ author, storyCount }) => [author.handle, storyCount]), [['ada.test', 20], ['bob.test', 10]]);
});

test('an empty publication selects nothing', () => {
  assert.deepEqual(selectHomeSections([]), { hero: undefined, pins: [], side: [], archive: [], authors: [] });
});

test('most-read candidates use the last week, widened to 30 days when thin', () => {
  const DAY = 24 * HOUR;
  const weekly = stories(5, (index) => ({ publishedAt: new Date(NOW - index * DAY).toISOString() }));
  assert.deepEqual(rkeys(mostReadCandidates(weekly, NOW)), ['s0', 's1', 's2', 's3', 's4']);

  const sparse = stories(4, (index) => ({ publishedAt: new Date(NOW - [1, 10, 20, 40][index] * DAY).toISOString() }));
  assert.deepEqual(rkeys(mostReadCandidates(sparse, NOW)), ['s0', 's1', 's2']);

  assert.equal(mostReadCandidates(stories(40), NOW).length, HOME_LIMITS.mostReadCandidates);
});

test('most read ranks by reads, breaks ties by recency, and drops unread stories', () => {
  const [a, b, c, d] = stories(4);
  const ranked = rankMostRead([{ post: d, views: 5 }, { post: a, views: 0 }, { post: c, views: 9 }, { post: b, views: 5 }]);
  assert.deepEqual(ranked.map(({ post, views }) => [post.rkey, views]), [['s2', 9], ['s1', 5], ['s3', 5]]);
});

test('relative dates match the front-page wording', () => {
  const ago = (ms: number) => new Date(NOW - ms).toISOString();
  assert.equal(relativeOrDate(ago(20 * 1000), NOW), 'Just now');
  assert.equal(relativeOrDate(ago(5 * 60 * 1000), NOW), '5 min ago');
  assert.equal(relativeOrDate(ago(HOUR), NOW), '1 hour ago');
  assert.equal(relativeOrDate(ago(30 * HOUR), NOW), '30 hours ago');
  assert.equal(relativeOrDate(ago(72 * HOUR), NOW), '3 days ago');
  assert.equal(relativeOrDate('2026-11-01T12:00:00.000Z', NOW), 'November 1, 2026');
  assert.equal(relativeOrDate('not a date', NOW), '');
});

test('authored deks are cut, generated ones are left to the CSS clamp', () => {
  const [post] = stories(1);
  assert.equal(storyDek({ ...post, description: 'A'.repeat(20) }, 10, 'story-dek'), `<p class="story-dek">${'A'.repeat(10)}…</p>`);
  const generated = storyDek({ ...post, content: 'The body text of the story, long enough to go past ten characters.' }, 10, 'story-dek');
  assert.match(generated, /^<p class="story-dek dek--clamped">The body text of the story, long enough/);
  assert.equal(storyDek(post, 10, 'story-dek'), '');
});

test('the service worker can find the lead story in the rendered page', () => {
  // media/sw.js compares the lead-story link of the cached and fresh front
  // page to announce new stories; this markup must keep matching its regex.
  const source = readFileSync(new URL('../media/sw.js', import.meta.url), 'utf8');
  const literal = source.match(/const leadPost = \(html\) => html\.match\(\/(.+)\/\)\?\.\[1\]/)?.[1];
  assert.ok(literal, 'leadPost regex not found in media/sw.js');
  const [post] = stories(1);
  const html = renderLeadStory({ ...post, cover: 'https://cdn.example/cover.jpg' }, (source) => source, '', NOW);
  assert.match(html, /data-block-author-did="did:plc:ada"/);
  assert.equal(html.match(new RegExp(literal))?.[1], '/author/ada.test/s0');
});

function model(posts: StandardDocument[], overrides: Partial<HomePageModel> = {}): HomePageModel {
  return {
    sections: selectHomeSections(posts),
    mostRead: [],
    storyCount: posts.length,
    pdsAvailable: true,
    coverUrl: (source, preset) => `${source}#${preset}`,
    heroScreenshotUrl: 'https://coffeencode.cc/api/browser-run?path=x',
    now: NOW,
    ...overrides,
  };
}

test('the page escapes story text and falls back to a screenshot for coverless heroes', () => {
  const html = renderHomePage(model(stories(3, (index) => (index === 0 ? { title: `<script>"x"</script> & Co's` } : {}))));
  assert.match(html, /&lt;script&gt;&quot;x&quot;&lt;\/script&gt; &amp; Co&#39;s/);
  assert.doesNotMatch(html, /<script>"x"/);
  assert.match(html, /<img src="https:\/\/coffeencode\.cc\/api\/browser-run\?path=x"/);
  assert.match(html, /<span>Latest<\/span><span>3 stories<\/span>/);
  assert.match(html, /<time datetime="[^"]+" title="December 17, 2026" data-relative-time>Just now<\/time>/);
});

test('empty and unreachable publications explain themselves', () => {
  assert.match(renderHomePage(model([])), /No stories have been published yet/);
  const down = renderHomePage(model([], { pdsAvailable: false }));
  assert.match(down, /can’t reach the Coffee &amp; Code PDS/);
  assert.match(down, /Temporarily unavailable/);
});

test('optional sections only render when they have content', () => {
  const few = renderHomePage(model(stories(2)));
  assert.doesNotMatch(few, /More stories|Most read this week|Pinned stories/);
  const [top] = stories(1);
  const ranked = renderHomePage(model(stories(12), { mostRead: [{ post: top, views: 1234 }] }));
  assert.match(ranked, /Most read this week/);
  assert.match(ranked, /Ada · 1,234 reads/);
  assert.match(ranked, /More stories/);
  assert.match(ranked, /Meet the authors[\s\S]*12 stories/);
});

test('front-page structured data is valid JSON and cannot break out of its script tag', () => {
  const tag = homeStructuredData('https://coffeencode.cc', 'Coffee </script> Code', 'A publication');
  const json = tag.match(/<script type="application\/ld\+json">([\s\S]*)<\/script>/)?.[1] || '';
  assert.doesNotMatch(json, /<\/script>/);
  const data = JSON.parse(json);
  assert.equal(data['@graph'][0]['@type'], 'WebSite');
  assert.equal(data['@graph'][0].name, 'Coffee </script> Code');
  assert.equal(data['@graph'][1].logo.url, 'https://coffeencode.cc/icons/app-512.png');
});

test('every story card on the front page carries its author DID for blocking', () => {
  // Hero, a featured pin, two pin cards, the side rail, and More stories.
  const pinned: Record<number, number> = { 8: 0, 9: 1, 10: 2 };
  const posts = stories(16, (index) => ({
    author: index % 2 ? bob : ada,
    uri: `at://${index % 2 ? bob.did : ada.did}/site.standard.document/s${index}`,
    ...(index in pinned ? { pinnedOrder: pinned[index] } : {}),
    ...(index % 3 ? {} : { cover: 'https://cdn.example/cover.jpg' }),
  }));
  const html = renderHomePage(model(posts));
  const articles = html.match(/<article\b[^>]*>/g) || [];
  assert.equal(articles.length, 1 + 3 + HOME_LIMITS.side + HOME_LIMITS.archive);
  for (const tag of articles) assert.match(tag, / data-block-author-did="did:plc:(ada|bob)"/, tag);
  for (const className of ['lead-story', 'home-pin-feature', 'home-pinned__card', 'side-story', 'archive-story']) {
    assert.ok(articles.some((tag) => tag.includes(`class="${className}`)), `no ${className} card rendered`);
  }
});
