import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderLeafletText } from '../src/lib/contentRenderer.ts';

const bytes = (value: string) => new TextEncoder().encode(value).length;
const facet = (byteStart: number, byteEnd: number, type: string, extra: Record<string, unknown> = {}) => ({
  index: { byteStart, byteEnd },
  features: [{ $type: type, ...extra }],
});

test('renderLeafletText applies a facet using byte offsets', () => {
  const html = renderLeafletText('hello world', [facet(0, bytes('hello'), 'pub.leaflet.richtext.facet#bold')]);
  assert.equal(html, '<strong>hello</strong> world');
});

test('renderLeafletText preserves nested overlap ordering', () => {
  const html = renderLeafletText('abcdef', [
    facet(0, bytes('abcd'), 'pub.leaflet.richtext.facet#bold'),
    facet(bytes('ab'), bytes('abcdef'), 'pub.leaflet.richtext.facet#italic'),
  ]);
  assert.equal(html, '<strong>ab</strong><strong><em>cd</em></strong><em>ef</em>');
});

test('renderLeafletText maps multi-byte character boundaries correctly', () => {
  const prefix = 'a';
  const throughGlobe = 'a🌍';
  const html = renderLeafletText('a🌍bc', [
    facet(bytes(prefix), bytes(throughGlobe), 'pub.leaflet.richtext.facet#bold'),
  ]);
  assert.equal(html, 'a<strong>🌍</strong>bc');
});

test('renderLeafletText wraps links outside bold formatting', () => {
  const end = bytes('hello');
  const html = renderLeafletText('hello', [
    facet(0, end, 'pub.leaflet.richtext.facet#bold'),
    facet(0, end, 'pub.leaflet.richtext.facet#link', { uri: 'https://example.com/' }),
  ]);
  assert.equal(html, '<a href="https://example.com/" target="_blank" rel="noopener noreferrer"><strong>hello</strong></a>');
});

test('renderLeafletText emits footnote markers and content', () => {
  const footnotes: Array<{ id: string; number: number; html: string }> = [];
  const end = bytes('note');
  const html = renderLeafletText('note', [
    facet(0, end, 'pub.leaflet.richtext.facet#footnote', { footnoteId: 'first', contentPlaintext: 'foot' }),
  ], footnotes);
  assert.equal(html, 'note<sup class="prose-footnote-ref" id="fnref-1"><a href="#fn-1" aria-label="Footnote 1">1</a></sup>');
  assert.equal(footnotes.length, 1);
  assert.equal(footnotes[0].id, 'first');
  assert.equal(footnotes[0].html, 'foot');
});
