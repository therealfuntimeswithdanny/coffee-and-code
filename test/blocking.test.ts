import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { blockAuthorAttribute, storyAuthorDid, storyBlockAttribute } from '../src/lib/blocking.ts';
import {
  BLOCKABLE_SELECTOR,
  applyBlockVisibility,
  blockableElementsIn,
  updateBlockVisibility,
} from '../src/client/blockVisibility.ts';

const BLOCKED = 'did:plc:blocked';
const OTHER = 'did:plc:someoneelse';

// Minimal stand-in for an HTMLElement: enough for class selectors and the
// [data-block-author-did] attribute selector used by blockVisibility.ts.
class FakeElement {
  dataset: { blockAuthorDid?: string } = {};
  hidden = false;
  children: FakeElement[] = [];
  private classes: Set<string>;
  classList = {
    toggle: (token: string, force?: boolean) => {
      const on = force ?? !this.classes.has(token);
      if (on) this.classes.add(token); else this.classes.delete(token);
      return on;
    },
    contains: (token: string) => this.classes.has(token),
  };

  constructor(className: string, authorDid?: string, children: FakeElement[] = []) {
    this.classes = new Set(className.split(/\s+/).filter(Boolean));
    if (authorDid) this.dataset.blockAuthorDid = authorDid;
    this.children = children;
  }

  matches(selector: string): boolean {
    return selector.split(',').map((part) => part.trim()).some((part) => {
      if (part === BLOCKABLE_SELECTOR) return this.dataset.blockAuthorDid !== undefined;
      const match = part.match(/^\.([\w-]+)$/);
      return Boolean(match && this.classes.has(match[1]));
    });
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.children.flatMap((child) => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

const asElement = (element: FakeElement) => element as unknown as HTMLElement;
const blocked = new Set([BLOCKED]);

test('storyAuthorDid prefers the primary author, then the repo DID, then the record URI', () => {
  assert.equal(storyAuthorDid({ author: { did: 'did:plc:author' }, repoDid: 'did:plc:repo', uri: 'at://did:plc:uri/site.standard.document/1' }), 'did:plc:author');
  assert.equal(storyAuthorDid({ repoDid: 'did:plc:repo', uri: 'at://did:plc:uri/site.standard.document/1' }), 'did:plc:repo');
  assert.equal(storyAuthorDid({ authorDid: 'did:web:example.com', uri: 'at://did:plc:uri/site.standard.document/1' }), 'did:web:example.com');
  assert.equal(storyAuthorDid({ uri: 'at://did:plc:uri/site.standard.document/1' }), 'did:plc:uri');
  assert.equal(storyAuthorDid({ uri: 'https://example.com/post' }), undefined);
});

test('block attributes only carry valid DIDs, so they never need escaping', () => {
  assert.equal(blockAuthorAttribute(BLOCKED), ` data-block-author-did="${BLOCKED}"`);
  assert.equal(blockAuthorAttribute('did:plc:x" onmouseover="alert(1)'), '');
  assert.equal(blockAuthorAttribute(undefined), '');
  assert.equal(storyBlockAttribute({ author: { did: '<script>' }, uri: `at://${BLOCKED}/site.standard.document/1` }), ` data-block-author-did="${BLOCKED}"`);
});

test('blocked story cards are hidden and unblocking shows them again', () => {
  const story = new FakeElement('archive-story', BLOCKED);
  const otherStory = new FakeElement('archive-story', OTHER);
  const page = new FakeElement('page', undefined, [story, otherStory]);
  applyBlockVisibility(page as unknown as ParentNode, blocked);
  assert.equal(story.hidden, true);
  assert.equal(otherStory.hidden, false);
  applyBlockVisibility(page as unknown as ParentNode, new Set());
  assert.equal(story.hidden, false);
});

test('a blocked comment with no replies is hidden outright', () => {
  const comment = new FakeElement('comment', BLOCKED);
  updateBlockVisibility(asElement(comment), blocked);
  assert.equal(comment.hidden, true);
  assert.equal(comment.classList.contains('is-blocked'), true);
});

test('a blocked comment keeps other people’s replies visible', () => {
  const reply = new FakeElement('comment', OTHER);
  const comment = new FakeElement('comment', BLOCKED, [new FakeElement('comment-content', undefined, [new FakeElement('comment-children', undefined, [reply])])]);
  const root = new FakeElement('root', undefined, [comment]);
  applyBlockVisibility(root as unknown as ParentNode, blocked);
  assert.equal(comment.hidden, false, 'the thread container stays so replies can render');
  assert.equal(comment.classList.contains('is-blocked'), true, 'the blocked author’s own content collapses');
  assert.equal(reply.hidden, false);
  assert.equal(reply.classList.contains('is-blocked'), false);
});

test('forum replies keep their nested replies the same way', () => {
  const nested = new FakeElement('forum-reply', OTHER);
  const reply = new FakeElement('forum-reply', BLOCKED, [new FakeElement('forum-replies', undefined, [nested])]);
  updateBlockVisibility(asElement(reply), blocked);
  assert.equal(reply.hidden, false);
  assert.equal(reply.classList.contains('is-blocked'), true);
});

test('blockableElementsIn finds the added node and blockable descendants', () => {
  const card = new FakeElement('archive-story', BLOCKED);
  const wrapper = new FakeElement('archive-page', undefined, [card, new FakeElement('pagination')]);
  assert.deepEqual(blockableElementsIn(asElement(wrapper)), [card]);
  assert.deepEqual(blockableElementsIn(asElement(card)), [card]);
});

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('every story card template is tagged with its author DID', () => {
  const cards: Array<[string, string]> = [
    ['src/routes/home.ts', '<article class="lead-story"${storyBlockAttribute(heroPost)}>'],
    ['src/routes/home.ts', '<article class="home-pin-feature"${storyBlockAttribute(pinFeature)}>'],
    ['src/routes/home.ts', "home-pinned__card--no-cover'}\"${storyBlockAttribute(post)}>"],
    ['src/routes/home.ts', "side-story--no-cover'}\"${storyBlockAttribute(post)}>"],
    ['src/routes/home.ts', "archive-story--no-cover'}\"${storyBlockAttribute(post)}>"],
    ['src/routes/pages.ts', "archive-story--no-cover'}\"${storyBlockAttribute(post)}>"],
    ['src/routes/pages.ts', "author-pinned-card--no-cover'}\"${storyBlockAttribute(post)}>"],
    ['src/routes/posts.ts', "recommendation-card--no-cover'}\"${storyBlockAttribute(item)}>"],
    ['src/routes/search.ts', '<article class="search-result"${storyBlockAttribute(article)}>'],
    ['src/routes/users.ts', '<article class="user-comment"${blockAuthorAttribute(did)}>'],
  ];
  for (const [path, needle] of cards) assert.ok(read(path).includes(needle), `${path} is missing ${needle}`);
});

test('archive "load more" pages keep the author DID for blocking', () => {
  const pages = read('src/routes/pages.ts');
  assert.ok(pages.includes('...(storyAuthorDid(post) ? { authorDid: storyAuthorDid(post) } : {}),'));
  assert.ok(pages.includes("...(typeof story.authorDid === 'string' ? { authorDid: story.authorDid } : {}),"));
});

test('article comments are tagged and filtered inside the shadow root', () => {
  const comments = read('media/components/sequoia-comments.js');
  assert.equal(comments.split('data-comment-uri="${escapeHtml(comment.uri)}"${blockAttribute(comment.did)}>').length - 1, 2, 'both site and Bluesky comments carry the author DID');
  assert.ok(comments.includes('window.coffeeAndCodeAuth?.applyBlockFilter?.(this.shadowRoot)'));
  assert.ok(comments.includes("window.addEventListener('coffee-and-code-blocks-changed', this.applyBlocks)"));
  assert.ok(comments.includes('.comment.is-blocked > .comment-content > :not(.comment-children)'));
});
