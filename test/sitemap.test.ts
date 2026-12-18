import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderSitemap, storyLastModified, storySitemapEntries } from '../src/lib/sitemap.ts';
import type { StandardDocument } from '../src/types.ts';

function story(rkey: string, overrides: Partial<StandardDocument> = {}): StandardDocument {
  return {
    uri: `at://did:plc:ada/site.standard.document/${rkey}`,
    cid: `bafy${rkey}`,
    rkey,
    title: rkey,
    content: '',
    publishedAt: '2026-12-01T10:00:00.000Z',
    path: `/author/ada.test/${rkey}`,
    author: { did: 'did:plc:ada', handle: 'ada.test' },
    ...overrides,
  };
}

test('lastmod is the latest real edit, or the publish date', () => {
  assert.equal(storyLastModified(story('a')), '2026-12-01T10:00:00.000Z');
  assert.equal(storyLastModified(story('b', { record: { updatedAt: '2026-12-03T09:00:00.000Z' } })), '2026-12-03T09:00:00.000Z');
  assert.equal(storyLastModified(story('c', {
    record: { updatedAt: '2026-12-02T00:00:00.000Z', updates: [{ at: '2026-12-05T00:00:00.000Z', note: 'Fixed a typo' }, { at: 'junk' }, null] },
  })), '2026-12-05T00:00:00.000Z');
  // A stamp written while publishing is not an edit.
  assert.equal(storyLastModified(story('d', { record: { updatedAt: '2026-12-01T10:00:30.000Z' } })), '2026-12-01T10:00:00.000Z');
  assert.equal(storyLastModified(story('e', { publishedAt: 'not a date' })), undefined);
});

test('stories bring their author and tag pages, each dated by its newest story', () => {
  const entries = storySitemapEntries([
    story('new', { publishedAt: '2026-12-10T00:00:00.000Z', tags: ['Apple'] }),
    story('old', { publishedAt: '2026-11-01T00:00:00.000Z', tags: ['apple', 'M5 & More'] }),
    story('bob', { author: { did: 'did:plc:bob', handle: 'bob.test' }, path: '/author/bob.test/bob' }),
  ]);
  assert.deepEqual(entries, [
    { path: '/author/ada.test/new', lastmod: '2026-12-10T00:00:00.000Z' },
    { path: '/author/ada.test/old', lastmod: '2026-11-01T00:00:00.000Z' },
    { path: '/author/bob.test/bob', lastmod: '2026-12-01T10:00:00.000Z' },
    { path: '/author/ada.test', lastmod: '2026-12-10T00:00:00.000Z' },
    { path: '/author/bob.test', lastmod: '2026-12-01T10:00:00.000Z' },
    { path: '/tags?tag=Apple', lastmod: '2026-12-10T00:00:00.000Z' },
    { path: '/tags?tag=M5%20%26%20More', lastmod: '2026-11-01T00:00:00.000Z' },
  ]);
});

test('the sitemap escapes URLs, drops duplicates, and omits missing dates', () => {
  const xml = renderSitemap('https://coffeencode.cc', [
    { path: '/' },
    { path: '/tags?tag=a&b', lastmod: '2026-12-01' },
    { path: '/' },
  ]);
  assert.equal(xml.match(/<url>/g)?.length, 2);
  assert.match(xml, /<url><loc>https:\/\/coffeencode\.cc\/<\/loc><\/url>/);
  assert.match(xml, /<loc>https:\/\/coffeencode\.cc\/tags\?tag=a&amp;b<\/loc><lastmod>2026-12-01<\/lastmod>/);
});
