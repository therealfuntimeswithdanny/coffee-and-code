import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserRunScreenshotUrl, isRenderablePath, signBrowserRun, verifyBrowserRun } from '../src/lib/browserRun.ts';

const env = { BROWSER_RUN_SIGNING_KEY: 'test-secret', SITE_ORIGIN: 'https://coffeencode.cc' };

test('signed URLs verify for their own path and version only', async () => {
  const url = new URL(await browserRunScreenshotUrl(env, 'https://coffeencode.cc/x', '/author/a/b', 'bafycid'));
  assert.equal(url.pathname, '/api/browser-run');
  const path = url.searchParams.get('path')!;
  const version = url.searchParams.get('v')!;
  const sig = url.searchParams.get('sig')!;
  assert.equal(path, '/author/a/b');
  assert.equal(await verifyBrowserRun(env.BROWSER_RUN_SIGNING_KEY, path, version, sig), true);
  assert.equal(await verifyBrowserRun(env.BROWSER_RUN_SIGNING_KEY, '/author/a/c', version, sig), false);
  assert.equal(await verifyBrowserRun(env.BROWSER_RUN_SIGNING_KEY, path, 'other', sig), false);
  assert.equal(await verifyBrowserRun('wrong-secret', path, version, sig), false);
  assert.equal(await verifyBrowserRun(env.BROWSER_RUN_SIGNING_KEY, path, version, ''), false);
});

test('signatures are stable and URL-safe', async () => {
  const a = await signBrowserRun('k', '/docs', '');
  assert.equal(a, await signBrowserRun('k', '/docs', ''));
  assert.match(a, /^[A-Za-z0-9_-]{32}$/);
});

test('only same-site absolute paths are renderable', () => {
  assert.equal(isRenderablePath('/author/a/b?x=1'), true);
  for (const bad of ['', 'https://evil.example/', '//evil.example/', '/\\evil.example', '/a#b', '/a b', `/${'a'.repeat(600)}`]) {
    assert.equal(isRenderablePath(bad), false, bad);
  }
});

test('falls back to the static card without a signing key', async () => {
  assert.equal(
    await browserRunScreenshotUrl({ SITE_ORIGIN: 'https://coffeencode.cc' }, 'https://coffeencode.cc/', '/author/a/b'),
    'https://coffeencode.cc/og.png',
  );
});
