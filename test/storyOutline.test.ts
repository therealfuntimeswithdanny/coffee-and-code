import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addHeadingIds, renderOutline } from '../src/lib/storyOutline.ts';

test('headings without ids get unique slugs; existing ids are kept', () => {
  const { html, outline } = addHeadingIds([
    '<h2 class="prose-heading prose-heading--2" id="intro">Intro</h2>',
    '<p class="prose-paragraph">Text</p>',
    '<h2 class="prose-heading prose-heading--2">What’s new in iOS 27?</h2>',
    '<h3 class="prose-heading prose-heading--3">Intro</h3>',
    '<h3>Intro</h3>',
    '<h4>Not in the outline</h4>',
  ].join(''));
  assert.deepEqual(outline, [
    { level: 2, id: 'intro', text: 'Intro' },
    { level: 2, id: 'what-s-new-in-ios-27', text: 'What’s new in iOS 27?' },
    { level: 3, id: 'intro-2', text: 'Intro' },
    { level: 3, id: 'intro-3', text: 'Intro' },
  ]);
  assert.match(html, /<h2 class="prose-heading prose-heading--2" id="what-s-new-in-ios-27">What’s new in iOS 27\?<\/h2>/);
  assert.match(html, /<h3 id="intro-3">Intro<\/h3>/);
  assert.match(html, /<h4>Not in the outline<\/h4>/);
});

test('slugs avoid ids already used elsewhere in the story', () => {
  const { outline } = addHeadingIds('<sup id="notes">1</sup><h2>Notes</h2>');
  assert.equal(outline[0].id, 'notes-2');
});

test('heading text drops markup, footnote markers, and entities', () => {
  const { outline } = addHeadingIds('<h2><strong>Fish</strong> &amp; <em>chips</em><sup class="footnote-ref"><a href="#fn1">1</a></sup></h2>');
  assert.deepEqual(outline, [{ level: 2, id: 'fish-chips', text: 'Fish & chips' }]);
});

test('headings with no text, or only symbols, are handled', () => {
  const { html, outline } = addHeadingIds('<h2><img src="x.png" alt=""></h2><h2>!!!</h2>');
  assert.deepEqual(outline, [{ level: 2, id: 'section', text: '!!!' }]);
  assert.match(html, /^<h2><img src="x.png" alt=""><\/h2>/);
});

test('short stories get no outline; longer ones get escaped links', () => {
  assert.equal(renderOutline([{ level: 2, id: 'a', text: 'A' }, { level: 2, id: 'b', text: 'B' }]), '');
  const html = renderOutline([
    { level: 2, id: 'a', text: '<A>' },
    { level: 3, id: 'b', text: 'B & C' },
    { level: 2, id: 'c', text: 'C' },
  ]);
  assert.match(html, /<nav class="story-outline" aria-labelledby="story-outline-title" data-story-outline>/);
  assert.match(html, /<li class="story-outline__item story-outline__item--h2"><a href="#a">&lt;A&gt;<\/a><\/li>/);
  assert.match(html, /<li class="story-outline__item story-outline__item--h3"><a href="#b">B &amp; C<\/a><\/li>/);
});
