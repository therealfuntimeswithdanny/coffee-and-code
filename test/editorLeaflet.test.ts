import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docFromLeaflet, leafletBlocksFromDoc, docTitle, docDescription, richTextFromInline } from '../src/client/features/editor/leaflet.ts';
import { schema } from '../src/client/features/editor/schema.ts';

const F = 'pub.leaflet.richtext.facet';
const bytes = (value: string) => new TextEncoder().encode(value).length;
const page = (blocks: unknown[]) => ({
  $type: 'pub.leaflet.document',
  title: 'Hello',
  description: 'World',
  pages: [{ $type: 'pub.leaflet.pages.linearDocument', blocks }],
});
const roundTrip = (blocks: unknown[]) => leafletBlocksFromDoc(docFromLeaflet(page(blocks)));

test('title and description become the first two nodes', () => {
  const doc = docFromLeaflet(page([]));
  assert.equal(doc.child(0).type.name, 'title');
  assert.equal(docTitle(doc), 'Hello');
  assert.equal(docDescription(doc), 'World');
  assert.equal(doc.child(2).type.name, 'paragraph');
});

test('rich text with overlapping facets, links, mentions and line breaks round-trips', () => {
  const text = 'héllo bold world\nnext @alice.test end';
  const boldStart = bytes('héllo ');
  const boldEnd = bytes('héllo bold world');
  const italicStart = bytes('héllo bold ');
  const mentionStart = bytes('héllo bold world\nnext ');
  const mentionEnd = bytes('héllo bold world\nnext @alice.test');
  const block = {
    $type: 'pub.leaflet.blocks.text',
    plaintext: text,
    facets: [
      { index: { byteStart: boldStart, byteEnd: boldEnd }, features: [{ $type: `${F}#bold` }] },
      { index: { byteStart: italicStart, byteEnd: boldEnd }, features: [{ $type: `${F}#italic` }, { $type: `${F}#link`, uri: 'https://example.com' }] },
      { index: { byteStart: mentionStart, byteEnd: mentionEnd }, features: [{ $type: `${F}#didMention`, did: 'did:plc:abc123' }] },
    ],
  };
  const [out] = roundTrip([{ block }]);
  assert.equal(out.block.plaintext, text);
  const facets = out.block.facets as Array<{ index: { byteStart: number; byteEnd: number }; features: Array<Record<string, unknown>> }>;
  const find = (type: string) => facets.find((facet) => facet.features[0].$type === `${F}#${type}`);
  assert.deepEqual(find('bold')?.index, { byteStart: boldStart, byteEnd: boldEnd });
  assert.deepEqual(find('italic')?.index, { byteStart: italicStart, byteEnd: boldEnd });
  assert.equal(find('link')?.features[0].uri, 'https://example.com');
  assert.deepEqual(find('didMention')?.index, { byteStart: mentionStart, byteEnd: mentionEnd });
  assert.equal(find('didMention')?.features[0].did, 'did:plc:abc123');
});

test('every supported block type round-trips', () => {
  const blob = { $type: 'blob', ref: { $link: 'bafkreiabc' }, mimeType: 'image/png', size: 10 };
  const blocks = [
    { block: { $type: 'pub.leaflet.blocks.header', level: 2, plaintext: 'Heading' }, alignment: '#textAlignCenter' },
    { block: { $type: 'pub.leaflet.blocks.blockquote', plaintext: 'Quote' } },
    { block: { $type: 'pub.leaflet.blocks.code', plaintext: 'let a = 1;\nlet b;', language: 'ts' } },
    { block: { $type: 'pub.leaflet.blocks.unorderedList', children: [
      { content: { $type: 'pub.leaflet.blocks.text', plaintext: 'one' }, children: [{ content: { $type: 'pub.leaflet.blocks.text', plaintext: 'nested' } }] },
      { content: { $type: 'pub.leaflet.blocks.text', plaintext: 'two' } },
    ] } },
    { block: { $type: 'pub.leaflet.blocks.orderedList', startIndex: 3, children: [{ content: { $type: 'pub.leaflet.blocks.text', plaintext: 'three' } }] } },
    { block: { $type: 'pub.leaflet.blocks.horizontalRule' } },
    { block: { $type: 'pub.leaflet.blocks.image', image: blob, aspectRatio: { width: 4, height: 3 }, alt: 'A cat' } },
    { block: { $type: 'pub.leaflet.blocks.iframe', url: 'https://media.coffeencode.cc/video/did:plc:x/a.mp4', title: 'Clip', playback: 'controls', aspectRatio: { width: 16, height: 9 } } },
    { block: { $type: 'pub.leaflet.blocks.iframe', url: 'https://example.com/embed', title: 'Widget', height: 300 } },
    { block: { $type: 'pub.leaflet.blocks.website', src: 'https://example.com', title: 'Example', description: 'Desc' } },
    { block: { $type: 'pub.leaflet.blocks.button', text: 'Go', url: 'https://example.com' } },
    { block: { $type: 'pub.leaflet.blocks.bskyPost', postRef: { uri: 'at://did:plc:x/app.bsky.feed.post/abc', cid: 'bafy' }, clientHost: 'coffeencode.cc' } },
    { block: { $type: 'pub.leaflet.blocks.math', tex: 'e = mc^2' } },
    { block: { $type: 'pub.leaflet.blocks.table', rows: [
      { cells: [{ plaintext: 'Name' }, { plaintext: 'Score' }] },
      { cells: [{ plaintext: 'Ada', facets: [{ index: { byteStart: 0, byteEnd: 3 }, features: [{ $type: `${F}#bold` }] }] }, { plaintext: '10' }] },
    ], headerRow: true, borders: false, style: 'striped', columnAlignments: ['left', 'right'] } },
    { block: { $type: 'pub.leaflet.blocks.imageGallery', images: [{ image: blob }] } },
  ];
  assert.deepEqual(roundTrip(blocks), blocks);
});

test('incomplete media blocks are left out of the document', () => {
  const doc = schema.nodes.doc.create(null, [
    schema.nodes.title.create(),
    schema.nodes.description.create(),
    schema.nodes.image.create({ uploadId: 'u1' }),
    schema.nodes.button.create({ label: 'No link' }),
    schema.nodes.paragraph.create(null, schema.text('kept')),
  ]);
  assert.deepEqual(leafletBlocksFromDoc(doc), [{ block: { $type: 'pub.leaflet.blocks.text', plaintext: 'kept' } }]);
});

test('richTextFromInline merges a mark across differently-marked runs', () => {
  const strong = schema.marks.strong.create();
  const em = schema.marks.em.create();
  const paragraph = schema.nodes.paragraph.create(null, [
    schema.text('ab', [strong]),
    schema.text('cd', [strong, em]),
    schema.text('ef', [strong]),
  ]);
  const { facets } = richTextFromInline(paragraph);
  assert.deepEqual(facets.map((facet) => [facet.features[0].$type, facet.index.byteStart, facet.index.byteEnd]), [
    [`${F}#bold`, 0, 6],
    [`${F}#italic`, 2, 4],
  ]);
});
