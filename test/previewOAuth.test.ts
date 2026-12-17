import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isPreviewOrigin, previewClientMetadata, PREVIEW_METADATA_PATH } from '../src/lib/previewOAuth.ts';

const production = JSON.parse(readFileSync(new URL('../media/oauth-client-metadata.json', import.meta.url), 'utf8'));

test('only this project\'s https workers.dev previews count as preview origins', () => {
  assert.ok(isPreviewOrigin('https://claude-project-thread-qhhq1h-coffeencode.madebydannyuk.workers.dev'));
  assert.ok(isPreviewOrigin('https://d2f1a7cc-coffeencode.madebydannyuk.workers.dev'));
  for (const origin of [
    'https://coffeencode.cc',
    'https://coffeencode.madebydannyuk.workers.dev',
    'http://x-coffeencode.madebydannyuk.workers.dev',
    'https://x-coffeencode.madebydannyuk.workers.dev:8443',
    'https://x-coffeencode.evil.workers.dev',
    'https://x-coffeencode.madebydannyuk.workers.dev.evil.com',
    'https://a.b-coffeencode.madebydannyuk.workers.dev',
    'not a url',
  ]) assert.equal(isPreviewOrigin(origin), false, origin);
});

test('preview client metadata keeps production scopes and binds URLs to the preview origin', () => {
  const origin = 'https://d2f1a7cc-coffeencode.madebydannyuk.workers.dev';
  const metadata = previewClientMetadata(production, origin);
  assert.equal(metadata.client_id, `${origin}${PREVIEW_METADATA_PATH}`);
  assert.deepEqual(metadata.redirect_uris, [`${origin}/auth`]);
  assert.equal(metadata.client_uri, origin);
  assert.equal(metadata.scope, production.scope);
  assert.equal(metadata.dpop_bound_access_tokens, true);
  assert.equal(metadata.token_endpoint_auth_method, 'none');
  assert.throws(() => previewClientMetadata(production, 'https://coffeencode.cc'));
});
