import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderRssFeed, rssSummary, type RssChannel } from '../src/lib/rss.ts';
import type { StandardDocument } from '../src/types.ts';

const leafletContent = (...paragraphs: string[]) => JSON.stringify({
  $type: 'pub.leaflet.content',
  pages: [{
    $type: 'pub.leaflet.pages.linearDocument',
    blocks: paragraphs.map((plaintext) => ({ block: { $type: 'pub.leaflet.blocks.text', plaintext } })),
  }],
});

function story(overrides: Partial<StandardDocument> = {}): StandardDocument {
  return {
    uri: 'at://did:plc:author/site.standard.document/3abc',
    cid: 'bafycid',
    rkey: '3abc',
    title: 'A story',
    content: leafletContent('The opening paragraph.', 'A second paragraph.'),
    publishedAt: '2026-12-01T10:00:00.000Z',
    path: '/author/author.test/3abc',
    author: { did: 'did:plc:author', handle: 'author.test', displayName: 'Ada Author' },
    ...overrides,
  };
}

const channel: RssChannel = {
  title: 'Coffee and Code',
  link: 'https://coffeencode.cc/',
  description: 'A test publication',
  selfUrl: 'https://coffeencode.cc/rss.xml',
};

test('Leaflet stories without a description get readable text, not JSON', () => {
  const xml = renderRssFeed([story()], channel, 'https://coffeencode.cc');
  assert.match(xml, /<description><!\[CDATA\[The opening paragraph\. A second paragraph\.\]\]><\/description>/);
  assert.doesNotMatch(xml, /pub\.leaflet/);
});

test('an authored description is used as written', () => {
  assert.equal(rssSummary(story({ description: 'Why the new chips matter.' })), 'Why the new chips matter.');
});

test('long summaries are cut at a word boundary', () => {
  const summary = rssSummary(story({ content: leafletContent('word '.repeat(300)) }));
  assert.ok(summary.length <= 501, `summary was ${summary.length} characters`);
  assert.match(summary, /word…$/);
});

test('items carry author, tags, absolute links, and a cover image', () => {
  const xml = renderRssFeed([story({
    tags: ['Apple', 'M5'],
    cover: 'https://pds.example/xrpc/com.atproto.sync.getBlob?did=did:plc:abcdefghijklmnopqrstuvwx&cid=bafkreiabcdefghij',
  })], channel, 'https://coffeencode.cc');
  assert.match(xml, /<link>https:\/\/coffeencode\.cc\/author\/author\.test\/3abc<\/link>/);
  assert.match(xml, /<dc:creator><!\[CDATA\[Ada Author\]\]><\/dc:creator>/);
  assert.match(xml, /<category><!\[CDATA\[Apple\]\]><\/category>\s*<category><!\[CDATA\[M5\]\]><\/category>/);
  assert.match(xml, /<media:content url="https:\/\/cdn\.coffeencode\.cc\/blob\/did%3Aplc%3Aabcdefghijklmnopqrstuvwx\/bafkreiabcdefghij\/wide_medium" medium="image"\/>/);
  assert.match(xml, /<pubDate>Tue, 01 Dec 2026 10:00:00 GMT<\/pubDate>/);
});

test('the channel declares its namespaces, self link, and newest build date', () => {
  const xml = renderRssFeed([
    story({ publishedAt: '2026-11-01T00:00:00.000Z' }),
    story({ uri: 'at://did:plc:author/site.standard.document/3new', publishedAt: '2026-12-05T08:30:00.000Z' }),
  ], channel, 'https://coffeencode.cc');
  assert.match(xml, /xmlns:atom="http:\/\/www\.w3\.org\/2005\/Atom"/);
  assert.match(xml, /xmlns:dc="http:\/\/purl\.org\/dc\/elements\/1\.1\/"/);
  assert.match(xml, /<atom:link href="https:\/\/coffeencode\.cc\/rss\.xml" rel="self" type="application\/rss\+xml"\/>/);
  assert.match(xml, /<lastBuildDate>Sat, 05 Dec 2026 08:30:00 GMT<\/lastBuildDate>/);
});

test('titles and text that close a CDATA section stay well formed', () => {
  const xml = renderRssFeed([story({ title: 'Arrays like a[b[0]]> in C', description: 'x ]]> y' })], channel, 'https://coffeencode.cc');
  assert.doesNotMatch(xml, /a\[b\[0\]\]> in C/);
  assert.match(xml, /a\[b\[0\]\]\]\]><!\[CDATA\[> in C/);
});

test('an empty feed still renders a valid channel', () => {
  const xml = renderRssFeed([], channel, 'https://coffeencode.cc');
  assert.match(xml, /<channel>[\s\S]*<\/channel>/);
  assert.doesNotMatch(xml, /<item>|lastBuildDate/);
});
