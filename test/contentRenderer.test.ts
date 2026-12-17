import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderLeafletDocument, renderLeafletText, toPlainText } from '../src/lib/contentRenderer.ts';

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

const tableDoc = (table: Record<string, unknown>) => ({
  $type: 'pub.leaflet.content',
  pages: [{ $type: 'pub.leaflet.pages.linearDocument', blocks: [{ block: { $type: 'pub.leaflet.blocks.table', ...table } }] }],
});

test('Leaflet tables render header rows, alignment, styles and escaped rich text', () => {
  const { html } = renderLeafletDocument(tableDoc({
    headerRow: true,
    borders: false,
    style: 'striped',
    columnAlignments: ['left', 'right', 'bogus'],
    rows: [
      { cells: [{ plaintext: 'Name' }, { plaintext: 'Price' }, { plaintext: 'Notes' }] },
      { cells: [{ plaintext: 'Mug', facets: [{ index: { byteStart: 0, byteEnd: 3 }, features: [{ $type: 'pub.leaflet.richtext.facet#bold' }] }] }, { plaintext: '$4' }, { plaintext: '<script>x</script>' }] },
    ],
  }));
  assert.match(html, /<table class="prose-table prose-table--borderless prose-table--striped">/);
  assert.match(html, /<thead><tr><th scope="col">Name<\/th><th scope="col" style="text-align:right">Price<\/th><th scope="col">Notes<\/th><\/tr><\/thead>/);
  assert.match(html, /<tbody><tr><td><strong>Mug<\/strong><\/td><td style="text-align:right">\$4<\/td><td>&lt;script&gt;x&lt;\/script&gt;<\/td><\/tr><\/tbody>/);
  assert.doesNotMatch(html, /bogus/);
});

test('Leaflet tables without a header row keep every row in the body', () => {
  const { html } = renderLeafletDocument(tableDoc({ rows: [{ cells: [{ plaintext: 'a' }] }, { cells: [{ plaintext: 'b' }] }] }));
  assert.match(html, /<table class="prose-table"><tbody><tr><td>a<\/td><\/tr><tr><td>b<\/td><\/tr><\/tbody><\/table>/);
  assert.doesNotMatch(html, /<thead>/);
  assert.equal(renderLeafletDocument(tableDoc({ rows: [] })).html.includes('<table'), false);
});

test('table cell text counts toward plain text excerpts', () => {
  const text = toPlainText(JSON.stringify(tableDoc({ rows: [{ cells: [{ plaintext: 'Espresso' }, { plaintext: 'Latte' }] }] })));
  assert.match(text, /Espresso/);
  assert.match(text, /Latte/);
});
