import { test } from 'node:test';
import assert from 'node:assert/strict';
import { proxyAvatarUrl, proxyImageUrl } from '../src/lib/imageProxy.ts';

const did = 'did:plc:l37td5yhxl2irrzrgvei4qay';
const cid = 'bafkreia6woar4xdzztr7npinlwu7suybwzvq2g7zv4clmpzkqfhzewotg4';

test('routes Bluesky CDN avatars through the Coffee & Code CDN', () => {
  assert.equal(
    proxyAvatarUrl(`https://cdn.bsky.app/img/avatar/plain/${did}/${cid}@jpeg`),
    `https://cdn.coffeencode.cc/blob/${encodeURIComponent(did)}/${cid}@jpeg/avatar_small`,
  );
});

test('routes PDS getBlob URLs through the Coffee & Code CDN', () => {
  assert.equal(
    proxyImageUrl(`https://pds.example.com/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(did)}&cid=${cid}`),
    `https://cdn.coffeencode.cc/blob/${encodeURIComponent(did)}/${cid}/feed_medium`,
  );
});

test('re-presets existing CDN blob URLs, encoded DID or not', () => {
  const expected = `https://cdn.coffeencode.cc/blob/${encodeURIComponent(did)}/${cid}/banner_large`;
  assert.equal(proxyImageUrl(`https://cdn.coffeencode.cc/blob/${encodeURIComponent(did)}/${cid}/feed_medium`, undefined, 'banner_large'), expected);
  assert.equal(proxyImageUrl(`https://cdn.coffeencode.cc/blob/${did}/${cid}`, undefined, 'banner_large'), expected);
});

test('leaves ordinary web images with "/blob/" in the path alone', () => {
  for (const url of [
    'https://github.com/user/repo/blob/main/screenshot.png?raw=true',
    'https://example.com/media/blob/abc123/photo.jpg',
  ]) {
    assert.equal(proxyImageUrl(url), url);
  }
});

test('leaves URLs whose DID or CID is malformed alone', () => {
  const badDid = `https://cdn.bsky.app/img/avatar/plain/did:plc:short/${cid}@jpeg`;
  assert.equal(proxyAvatarUrl(badDid), badDid);
  const badCid = `https://pds.example.com/xrpc/com.atproto.sync.getBlob?did=${did}&cid=../x`;
  assert.equal(proxyImageUrl(badCid), badCid);
});
