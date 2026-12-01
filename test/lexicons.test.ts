import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { USER_PROFILE_LIMITS } from '../src/lib/userProfile.ts';

const root = new URL('../lexicons/', import.meta.url).pathname;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith('.json') ? [path] : [];
  });
}

const lexicons = new Map(files(root).map((path) => [path, JSON.parse(readFileSync(path, 'utf8'))]));
const ids = new Set([...lexicons.values()].map((lexicon) => lexicon.id));

test('every lexicon file is a v1 lexicon whose id matches its path', () => {
  for (const [path, lexicon] of lexicons) {
    assert.equal(lexicon.lexicon, 1, path);
    assert.equal(lexicon.id, relative(root, path).replace(/\.json$/, '').split(sep).join('.'), path);
    assert.ok(lexicon.defs && Object.values(lexicon.defs).every((def: any) => typeof def.type === 'string'), path);
  }
});

test('local references point at lexicons in this repo', () => {
  for (const [path, lexicon] of lexicons) {
    for (const [, ref] of JSON.stringify(lexicon).matchAll(/"ref":"(cc\.coffeencode\.[^"#]+)/g)) {
      assert.ok(ids.has(ref), `${path} references missing ${ref}`);
    }
  }
});

test('the collections the website writes have lexicons', () => {
  for (const id of ['cc.coffeencode.profile', 'cc.coffeencode.save', 'cc.coffeencode.block', 'cc.coffeencode.tag.follow', 'cc.coffeencode.authPublic']) {
    assert.ok(ids.has(id), id);
  }
});

test('the profile editor limits match the profile lexicon', () => {
  const profile = [...lexicons.values()].find((lexicon) => lexicon.id === 'cc.coffeencode.profile');
  const properties = profile.defs.main.record.properties;
  for (const [field, limit] of Object.entries(USER_PROFILE_LIMITS)) {
    assert.equal(properties[field].maxGraphemes, limit, field);
  }
});

test('the profile collection is granted by a permission set the website requests', () => {
  const metadata = JSON.parse(readFileSync(new URL('../media/oauth-client-metadata.json', import.meta.url), 'utf8'));
  const included = new Set(metadata.scope.split(' ').filter((scope: string) => scope.startsWith('include:')).map((scope: string) => scope.slice(8)));
  const grants = [...lexicons.values()]
    .filter((lexicon) => included.has(lexicon.id) && lexicon.defs.main.type === 'permission-set')
    .flatMap((lexicon) => lexicon.defs.main.permissions)
    .filter((permission) => permission.resource === 'repo' && permission.collection.includes('cc.coffeencode.profile'));
  assert.ok(grants.some((permission) => permission.action.includes('create') && permission.action.includes('update')));
});

test('tag follows are granted by a permission set the website requests', () => {
  const metadata = JSON.parse(readFileSync(new URL('../media/oauth-client-metadata.json', import.meta.url), 'utf8'));
  const included = new Set(metadata.scope.split(' ').filter((scope: string) => scope.startsWith('include:')).map((scope: string) => scope.slice(8)));
  const grants = [...lexicons.values()]
    .filter((lexicon) => included.has(lexicon.id) && lexicon.defs.main.type === 'permission-set')
    .flatMap((lexicon) => lexicon.defs.main.permissions)
    .filter((permission) => permission.resource === 'repo' && permission.collection.includes('cc.coffeencode.tag.follow'));
  assert.ok(grants.some((permission) => permission.action.includes('create') && permission.action.includes('delete')));
});

test('the unified link lexicon can target posts and comments', () => {
  const link = [...lexicons.values()].find((lexicon) => lexicon.id === 'cc.coffeencode.link');
  assert.ok(link, 'cc.coffeencode.link lexicon exists');
  assert.equal(link.defs.main.type, 'record');
  assert.deepEqual(link.defs.main.record.required, ['subject', 'createdAt']);
  assert.equal(link.defs.main.record.properties.subject.ref, '#subject');
  assert.equal(link.defs.subject.properties.uri.format, 'at-uri');
});

test('OAuth permits new links and delete-only legacy like migration', () => {
  const metadata = JSON.parse(readFileSync(new URL('../media/oauth-client-metadata.json', import.meta.url), 'utf8'));
  for (const scope of [
    'repo:cc.coffeencode.link?action=create&action=delete',
    'repo:cc.coffeencode.comment.like?action=delete',
    'repo:cc.coffeencode.interact.like?action=delete',
    'repo:cc.coffeencode.interact.save?action=delete',
    'repo:cc.coffeencode.save?action=create&action=delete',
    'repo:cc.coffeencode.block?action=create&action=delete',
    'repo:cc.coffeencode.user.block?action=delete',
  ]) {
    assert.ok(metadata.scope.split(' ').includes(scope), scope);
  }
  for (const removed of [
    'repo:cc.coffeencode.interact.link?action=delete',
    'repo:cc.coffeencode.cclist.item?action=delete',
    'repo:cc.coffeencode.notifications.settings?action=create&action=update',
    'repo:app.bsky.feed.post?action=create&action=delete',
    'repo:app.bsky.feed.threadgate?action=create&action=update&action=delete',
    'repo:app.bsky.feed.postgate?action=create&action=update&action=delete',
  ]) {
    assert.ok(!metadata.scope.split(' ').includes(removed), `${removed} must not be requested`);
  }
  const publicPermissions = [...lexicons.values()].find((lexicon) => lexicon.id === 'cc.coffeencode.authPublic').defs.main.permissions;
  const actionFor = (collection: string) => publicPermissions
    .filter((permission: any) => permission.resource === 'repo' && permission.collection.includes(collection))
    .flatMap((permission: any) => permission.action);
  assert.deepEqual(actionFor('cc.coffeencode.link').sort(), ['create', 'delete']);
  assert.deepEqual(actionFor('cc.coffeencode.comment.like'), ['delete']);
  assert.deepEqual(actionFor('cc.coffeencode.interact.like'), ['delete']);
  assert.deepEqual(actionFor('cc.coffeencode.interact.save'), ['delete']);
  assert.deepEqual(actionFor('cc.coffeencode.save').sort(), ['create', 'delete']);
  assert.deepEqual(actionFor('cc.coffeencode.block').sort(), ['create', 'delete']);
  assert.deepEqual(actionFor('cc.coffeencode.user.block'), ['delete']);
  assert.deepEqual(actionFor('cc.coffeencode.interact.link'), []);
  assert.deepEqual(actionFor('cc.coffeencode.cclist.item'), []);
  assert.deepEqual(actionFor('cc.coffeencode.notifications.settings'), []);

  // Reader-only sessions must be able to remove every legacy collection too,
  // or they can neither unlike nor fully migrate their old records.
  const readerPermissions = [...lexicons.values()].find((lexicon) => lexicon.id === 'cc.coffeencode.authReader').defs.main.permissions;
  const readerActionFor = (collection: string) => readerPermissions
    .filter((permission: any) => permission.resource === 'repo' && permission.collection.includes(collection))
    .flatMap((permission: any) => permission.action);
  assert.deepEqual(readerActionFor('cc.coffeencode.comment.like'), ['delete']);
  assert.deepEqual(readerActionFor('cc.coffeencode.interact.like'), ['delete']);
  assert.deepEqual(readerActionFor('cc.coffeencode.interact.save'), ['delete']);
  assert.deepEqual(readerActionFor('cc.coffeencode.link').sort(), ['create', 'delete']);
  assert.deepEqual(readerActionFor('cc.coffeencode.save').sort(), ['create', 'delete']);
});
