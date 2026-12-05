import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../src/client/features/interactions.ts', import.meta.url), 'utf8');

function sliceBetween(startNeedle: string, endNeedle: string) {
  const start = source.indexOf(startNeedle);
  const end = source.indexOf(endNeedle, start + startNeedle.length);
  assert.notEqual(start, -1, `missing ${startNeedle}`);
  assert.notEqual(end, -1, `missing ${endNeedle}`);
  return source.slice(start, end);
}

test('story reaction writes use create permission instead of putRecord', () => {
  const reactions = sliceBetween(
    "document.querySelectorAll<HTMLElement>('[data-reaction-subject]')",
    "document.querySelectorAll<HTMLButtonElement>('[data-reaction-subject] [data-save-post]')",
  );
  assert.ok(reactions.includes('com.atproto.repo.createRecord'));
  assert.equal(reactions.includes('com.atproto.repo.putRecord'), false, 'putRecord requires an update grant that story reactions do not request');
});

test('story save writes use create permission instead of putRecord', () => {
  const saves = sliceBetween(
    "document.querySelectorAll<HTMLButtonElement>('[data-reaction-subject] [data-save-post]')",
    "document.querySelectorAll<HTMLButtonElement>('[data-reaction-subject] [data-add-to-list]')",
  );
  assert.ok(saves.includes('com.atproto.repo.createRecord'));
  assert.equal(saves.includes('com.atproto.repo.putRecord'), false, 'putRecord requires an update grant that story saves do not request');
});
