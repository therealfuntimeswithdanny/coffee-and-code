import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalUrl, renderLayout } from '../src/templates/layout.ts';

// renderLayout only reads env, the request URL, and the cookie header, so a
// minimal stand-in for the Hono context is enough to render the shell.
function context(cookie = '') {
  return {
    env: { PUB_NAME: 'Coffee and Code', PUB_DESCRIPTION: 'A test publication', OWNER_DID: 'did:plc:owner' },
    req: { url: 'https://coffeencode.cc/', header: (name: string) => (name.toLowerCase() === 'cookie' ? cookie : undefined) },
  } as never;
}

const documentTitle = (html: string) => html.match(/<title>([\s\S]*?)<\/title>/)?.[1];

test('page titles are escaped exactly once', () => {
  const html = renderLayout(context(), `Danny's "tools" & <tricks>`, '<p>body</p>');
  assert.equal(documentTitle(html), 'Danny&#39;s &quot;tools&quot; &amp; &lt;tricks&gt; | Coffee and Code');
});

test('an explicit document title replaces the generated one', () => {
  const html = renderLayout(context(), 'Ignored', '', '', 'Home | Coffee & Code');
  assert.equal(documentTitle(html), 'Home | Coffee &amp; Code');
});

test('the publication description is the fallback meta description', () => {
  const withFallback = renderLayout(context(), 'Page', '');
  assert.match(withFallback, /<meta name="description" content="A test publication">/);
  const withOwn = renderLayout(context(), 'Page', '', '<meta name="description" content="Own">');
  assert.doesNotMatch(withOwn, /content="A test publication">/);
});

test('a valid nav hint cookie paints signed-in chrome and a malformed one does not', () => {
  const hint = encodeURIComponent(JSON.stringify({ d: 'did:plc:reader', n: 'Reader', a: 'https://cdn.example/avatar.jpg' }));
  const signedIn = renderLayout(context(`cc_nav=${hint}`), 'Page', '');
  assert.match(signedIn, /<a href="\/auth" class="login-button" data-login-link hidden>/);
  assert.match(signedIn, /aria-label="Account for Reader"/);

  const malformed = renderLayout(context('cc_nav=%7Bnot-json'), 'Page', '');
  assert.match(malformed, /<a href="\/auth" class="login-button" data-login-link>/);
});

test('nav hint avatars must be https URLs', () => {
  const hint = encodeURIComponent(JSON.stringify({ d: 'did:plc:reader', a: 'javascript:alert(1)' }));
  const html = renderLayout(context(`cc_nav=${hint}`), 'Page', '');
  assert.doesNotMatch(html, /javascript:alert/);
});

test('canonical URLs drop query strings and fragments', () => {
  assert.equal(
    canonicalUrl('https://coffeencode.cc/author/a.test/3abc?utm_source=bsky&ref=x#comments'),
    'https://coffeencode.cc/author/a.test/3abc',
  );
  assert.equal(canonicalUrl('https://coffeencode.cc/?browserRun=true'), 'https://coffeencode.cc/');
  assert.equal(canonicalUrl('https://coffeencode.cc/archive?q=apple', '/archive'), 'https://coffeencode.cc/archive');
});

test('a skip link is the first focusable element and targets main', () => {
  const html = renderLayout(context(), 'Page', '<p>body</p>');
  const body = html.slice(html.indexOf('<body'));
  assert.match(body, /^<body>\s*<a class="skip-link" href="#main-content">Skip to content<\/a>/);
  assert.match(html, /<main class="page-content" id="main-content" tabindex="-1"><p>body<\/p><\/main>/);
});
