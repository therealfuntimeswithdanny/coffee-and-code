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
  for (const id of ['cc.coffeencode.profile', 'cc.coffeencode.save', 'cc.coffeencode.block', 'cc.coffeencode.follow', 'cc.coffeencode.fullPermissions']) {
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

test('follows are granted by a permission set the website requests', () => {
  const metadata = JSON.parse(readFileSync(new URL('../media/oauth-client-metadata.json', import.meta.url), 'utf8'));
  const included = new Set(metadata.scope.split(' ').filter((scope: string) => scope.startsWith('include:')).map((scope: string) => scope.slice(8)));
  const grants = [...lexicons.values()]
    .filter((lexicon) => included.has(lexicon.id) && lexicon.defs.main.type === 'permission-set')
    .flatMap((lexicon) => lexicon.defs.main.permissions)
    .filter((permission) => permission.resource === 'repo' && permission.collection.includes('cc.coffeencode.follow'));
  assert.ok(grants.some((permission) => permission.action.includes('create') && permission.action.includes('delete')));
  // The retired tag-follow collection is delete-only so migration can clean up.
  const legacy = [...lexicons.values()]
    .filter((lexicon) => included.has(lexicon.id) && lexicon.defs.main.type === 'permission-set')
    .flatMap((lexicon) => lexicon.defs.main.permissions)
    .filter((permission) => permission.resource === 'repo' && permission.collection.includes('cc.coffeencode.tag.follow'));
  assert.ok(legacy.length > 0, 'tag.follow still appears in a requested permission set');
  assert.ok(legacy.every((permission) => permission.action.length === 1 && permission.action[0] === 'delete'), 'tag.follow is delete-only everywhere');
});

test('Coffee & Code permission sets contain only Coffee & Code repo collections', () => {
  for (const lexicon of lexicons.values()) {
    if (!lexicon.id.startsWith('cc.coffeencode.') || lexicon.defs?.main?.type !== 'permission-set') continue;
    for (const permission of lexicon.defs.main.permissions) {
      if (permission.resource !== 'repo') continue;
      for (const collection of permission.collection ?? []) {
        assert.ok(collection.startsWith('cc.coffeencode.'), `${lexicon.id} includes non-Coffee & Code collection ${collection}`);
      }
    }
  }
});

test('external repo permissions are requested as standalone OAuth scopes', () => {
  const metadata = JSON.parse(readFileSync(new URL('../media/oauth-client-metadata.json', import.meta.url), 'utf8'));
  const scopes = metadata.scope.split(' ');
  for (const scope of [
    'repo:app.bsky.graph.follow?action=create&action=delete',
    'repo:app.bsky.graph.block?action=create&action=delete',
    'repo:site.standard.graph.subscription?action=create&action=delete',
  ]) {
    assert.ok(scopes.includes(scope), `${scope} must be requested independently of a Coffee & Code permission set`);
  }
});

test('the unified follow lexicon covers accounts and tags', () => {
  const follow = [...lexicons.values()].find((lexicon) => lexicon.id === 'cc.coffeencode.follow');
  assert.ok(follow, 'cc.coffeencode.follow lexicon exists');
  assert.equal(follow.defs.main.type, 'record');
  assert.deepEqual(follow.defs.main.record.properties.type.enum, ['author', 'user', 'tag']);
  assert.equal(follow.defs.main.record.properties.subject.format, 'did');
  assert.ok(follow.defs.main.record.properties.tag, 'tag property exists for tag follows');
  assert.deepEqual(follow.defs.main.record.required.sort(), ['createdAt', 'type']);
});

test('the unified link lexicon can target posts and comments', () => {
  const link = [...lexicons.values()].find((lexicon) => lexicon.id === 'cc.coffeencode.link');
  assert.ok(link, 'cc.coffeencode.link lexicon exists');
  assert.equal(link.defs.main.type, 'record');
  assert.deepEqual(link.defs.main.record.required, ['subject', 'createdAt']);
  assert.equal(link.defs.main.record.properties.subject.ref, '#subject');
  assert.equal(link.defs.subject.properties.uri.format, 'at-uri');
});

test('notification settings live in the preferences record', () => {
  const preferences = [...lexicons.values()].find((lexicon) => lexicon.id === 'cc.coffeencode.preferences');
  const notifications = preferences.defs.main.record.properties.notifications;
  assert.ok(notifications, 'preferences record carries a notifications object');
  assert.equal(notifications.type, 'object');
  for (const topic of ['comments', 'replies', 'likes', 'saves', 'reads', 'newPosts', 'follows']) {
    assert.equal(notifications.properties[topic]?.type, 'boolean', topic);
  }
  // The retired standalone collection must not come back: its settings are
  // the notifications object above.
  assert.ok(!ids.has('cc.coffeencode.notifications.settings'));
});

test('OAuth permits new links and delete-only legacy like migration', () => {
  const metadata = JSON.parse(readFileSync(new URL('../media/oauth-client-metadata.json', import.meta.url), 'utf8'));
  const metadataScopes = metadata.scope.split(' ');
  assert.ok(metadataScopes.includes('include:cc.coffeencode.authMigration'), 'include:cc.coffeencode.authMigration');
  // Collections granted by an included permission set must not also be listed
  // as standalone repo: scopes — that would request them twice.
  const included = new Set(metadataScopes.filter((scope: string) => scope.startsWith('include:')).map((scope: string) => scope.slice(8)));
  const grantedActions = (collection: string) => [...lexicons.values()]
    .filter((lexicon) => included.has(lexicon.id) && lexicon.defs.main.type === 'permission-set')
    .flatMap((lexicon) => lexicon.defs.main.permissions)
    .filter((permission) => permission.resource === 'repo' && permission.collection.includes(collection))
    .flatMap((permission) => permission.action);
  for (const [collection, actions] of [
    ['cc.coffeencode.link', ['create', 'delete']],
    ['cc.coffeencode.save', ['create', 'delete']],
    ['cc.coffeencode.block', ['create', 'delete']],
    ['cc.coffeencode.view', ['create']],
    ['cc.coffeencode.dictionary', ['create', 'update']],
  ] as const) {
    for (const action of actions) {
      assert.ok(grantedActions(collection).includes(action), `${collection} ${action} must be granted by a permission set`);
    }
    assert.ok(
      !metadataScopes.some((scope: string) => scope.startsWith(`repo:${collection}`)),
      `repo:${collection} must not be requested alongside its permission set`,
    );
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
  const publicPermissions = [...lexicons.values()].find((lexicon) => lexicon.id === 'cc.coffeencode.fullPermissions').defs.main.permissions;
  const actionFor = (collection: string) => publicPermissions
    .filter((permission: any) => permission.resource === 'repo' && permission.collection.includes(collection))
    .flatMap((permission: any) => permission.action);
  assert.deepEqual(actionFor('cc.coffeencode.link').sort(), ['create', 'delete']);
  assert.deepEqual(actionFor('cc.coffeencode.save').sort(), ['create', 'delete']);
  assert.deepEqual(actionFor('cc.coffeencode.block').sort(), ['create', 'delete']);
  // Retired collections belong only to the migration permission set: reader and
  // public sessions should not carry permanent access to them.
  for (const retired of ['cc.coffeencode.comment.like', 'cc.coffeencode.interact.like', 'cc.coffeencode.interact.save', 'cc.coffeencode.user.block']) {
    assert.deepEqual(actionFor(retired), [], retired);
  }
  assert.deepEqual(actionFor('cc.coffeencode.interact.link'), []);
  assert.deepEqual(actionFor('cc.coffeencode.cclist.item'), []);
  assert.deepEqual(actionFor('cc.coffeencode.notifications.settings'), []);

  const readerPermissions = [...lexicons.values()].find((lexicon) => lexicon.id === 'cc.coffeencode.authReader').defs.main.permissions;
  const readerActionFor = (collection: string) => readerPermissions
    .filter((permission: any) => permission.resource === 'repo' && permission.collection.includes(collection))
    .flatMap((permission: any) => permission.action);
  assert.deepEqual(readerActionFor('cc.coffeencode.link').sort(), ['create', 'delete']);
  assert.deepEqual(readerActionFor('cc.coffeencode.save').sort(), ['create', 'delete']);
  for (const retired of ['cc.coffeencode.comment.like', 'cc.coffeencode.interact.like', 'cc.coffeencode.interact.save']) {
    assert.deepEqual(readerActionFor(retired), [], retired);
  }

  // Every session includes the migration grant, so legacy records can always be
  // removed once they have been moved to the current lexicons.
  const migration = [...lexicons.values()].find((lexicon) => lexicon.id === 'cc.coffeencode.authMigration');
  assert.ok(migration, 'cc.coffeencode.authMigration lexicon exists');
  assert.equal(migration.defs.main.type, 'permission-set');
  for (const permission of migration.defs.main.permissions) {
    assert.deepEqual(permission.action, ['delete'], 'migration permissions are delete-only');
  }
  const migrationCollections = migration.defs.main.permissions.flatMap((permission: any) => permission.collection).sort();
  assert.deepEqual(migrationCollections, [
    'cc.coffeencode.author.dictionary',
    'cc.coffeencode.author.follow',
    'cc.coffeencode.comment.like',
    'cc.coffeencode.interact.dislike',
    'cc.coffeencode.interact.like',
    'cc.coffeencode.interact.save',
    'cc.coffeencode.interact.view',
    'cc.coffeencode.tag.follow',
    'cc.coffeencode.user.block',
  ]);
});
