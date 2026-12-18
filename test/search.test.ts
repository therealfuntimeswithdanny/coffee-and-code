import { test } from 'node:test';
import assert from 'node:assert/strict';
import { highlightTerms, rankSearch, searchArticles, searchSnippet, storyDescriptionText, storyPlainText } from '../src/lib/search.ts';
import type { StandardDocument } from '../src/types.ts';

const leafletContent = (...paragraphs: string[]) => JSON.stringify({
  $type: 'pub.leaflet.content',
  pages: [{
    $type: 'pub.leaflet.pages.linearDocument',
    blocks: [
      ...paragraphs.map((plaintext) => ({ block: { $type: 'pub.leaflet.blocks.text', plaintext } })),
      { block: { $type: 'pub.leaflet.blocks.image', alt: '', aspectRatio: { width: 4, height: 3 } } },
    ],
  }],
});

function story(rkey: string, overrides: Partial<StandardDocument> = {}): StandardDocument {
  return {
    uri: `at://did:plc:author/site.standard.document/${rkey}`,
    cid: `bafy${rkey}`,
    rkey,
    title: `Story ${rkey}`,
    content: leafletContent('Nothing special here.'),
    publishedAt: '2026-12-01T10:00:00.000Z',
    path: `/author/author.test/${rkey}`,
    author: { did: 'did:plc:author', handle: 'author.test', displayName: 'Ada Author' },
    ...overrides,
  };
}

test('Leaflet JSON keys and block types do not match searches', () => {
  const stories = [story('a'), story('b', { content: leafletContent('A new image sensor for phones.') })];
  for (const query of ['image', 'blocks', 'plaintext', 'leaflet', 'aspectRatio']) {
    const matches = searchArticles(stories, query).map((item) => item.rkey);
    assert.deepEqual(matches, query === 'image' ? ['b'] : [], `query "${query}"`);
  }
});

test('HTML markup does not match, but the text inside it does', () => {
  const stories = [story('html', { content: '<p>Read the <a href="https://example.com/docs">release notes</a>.</p>', mimeType: 'text/html' })];
  assert.deepEqual(searchArticles(stories, 'href'), []);
  assert.deepEqual(searchArticles(stories, 'release notes').map((item) => item.rkey), ['html']);
});

test('the archive filter needs every term and also searches tags', () => {
  const stories = [
    story('apple', { title: 'Apple ships a new laptop', tags: ['MacBook'] }),
    story('other', { title: 'A new phone' }),
  ];
  assert.deepEqual(searchArticles(stories, 'macbook').map((item) => item.rkey), ['apple']);
  assert.deepEqual(searchArticles(stories, 'new laptop').map((item) => item.rkey), ['apple']);
  assert.deepEqual(searchArticles(stories, 'new').map((item) => item.rkey), ['apple', 'other']);
  assert.equal(searchArticles(stories, '   ').length, 2);
});

test('site search ranks on plain text', () => {
  const stories = [story('a'), story('b', { content: leafletContent('Image quality improves.') })];
  const ranked = rankSearch(stories, 'image', (item) => [{ text: item.title, weight: 6 }, { text: storyPlainText(item), weight: 1 }]);
  assert.deepEqual(ranked.map((item) => item.rkey), ['b']);
});

test('plain text is cached by cid, and a new cid is re-read', () => {
  const first = story('c', { content: leafletContent('First version.') });
  assert.equal(storyPlainText(first), 'First version.');
  assert.equal(storyPlainText({ ...first, content: leafletContent('Ignored, same cid.') }), 'First version.');
  assert.equal(storyPlainText({ ...first, cid: 'bafynew', content: leafletContent('Second version.') }), 'Second version.');
});

test('rich-text JSON descriptions are read as text', () => {
  assert.equal(storyDescriptionText({ description: '  A plain dek.  ' }), 'A plain dek.');
  assert.equal(storyDescriptionText({ description: JSON.stringify([{ text: 'Rich dek' }]) }), 'Rich dek');
  assert.equal(storyDescriptionText({}), '');
});

test('highlighting escapes HTML around matches', () => {
  assert.equal(highlightTerms('<b>Apple</b> & apples', 'apple'), '&lt;b&gt;<mark>Apple</mark>&lt;/b&gt; &amp; <mark>apple</mark>s');
});

test('snippets center on the first match', () => {
  const text = `${'lorem '.repeat(60)}needle ${'ipsum '.repeat(60)}`;
  const snippet = searchSnippet(text, 'needle', 80);
  assert.match(snippet, /^….*needle.*…$/);
  assert.ok(snippet.length <= 82);
});
