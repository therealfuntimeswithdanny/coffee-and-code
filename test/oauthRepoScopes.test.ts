import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missingRepoPermissions, scopeGrantsRepoAction } from '../src/lib/oauthRepoScopes.ts';

test('positional repo scopes grant only their listed actions', () => {
  const scope = 'atproto repo:cc.coffeencode.link?action=create&action=delete';
  assert.equal(scopeGrantsRepoAction(scope, 'cc.coffeencode.link', 'create'), true);
  assert.equal(scopeGrantsRepoAction(scope, 'cc.coffeencode.link', 'delete'), true);
  assert.equal(scopeGrantsRepoAction(scope, 'cc.coffeencode.link', 'update'), false);
  assert.equal(scopeGrantsRepoAction(scope, 'cc.coffeencode.save', 'create'), false);
});

test('multi-collection repo scopes produced by expanded permission sets are matched', () => {
  const scope = [
    'atproto',
    'repo?collection=cc.coffeencode.author.dictionary&collection=cc.coffeencode.comment.like&collection=cc.coffeencode.interact.like&collection=cc.coffeencode.interact.save&collection=cc.coffeencode.interact.view&collection=cc.coffeencode.user.block&action=delete',
  ].join(' ');
  for (const collection of [
    'cc.coffeencode.author.dictionary',
    'cc.coffeencode.comment.like',
    'cc.coffeencode.interact.like',
    'cc.coffeencode.interact.save',
    'cc.coffeencode.interact.view',
    'cc.coffeencode.user.block',
  ]) {
    assert.equal(scopeGrantsRepoAction(scope, collection, 'delete'), true, collection);
    assert.equal(scopeGrantsRepoAction(scope, collection, 'create'), false, collection);
  }
});

test('repo scopes without an action parameter default to all repo actions', () => {
  assert.equal(scopeGrantsRepoAction('repo:cc.coffeencode.preferences', 'cc.coffeencode.preferences', 'create'), true);
  assert.equal(scopeGrantsRepoAction('repo:cc.coffeencode.preferences', 'cc.coffeencode.preferences', 'update'), true);
  assert.equal(scopeGrantsRepoAction('repo:cc.coffeencode.preferences', 'cc.coffeencode.preferences', 'delete'), true);
});

test('wildcard and legacy transitional scopes cover repo permissions', () => {
  assert.equal(scopeGrantsRepoAction('repo:*?action=delete', 'cc.coffeencode.interact.like', 'delete'), true);
  assert.equal(scopeGrantsRepoAction('repo:*?action=delete', 'cc.coffeencode.interact.like', 'create'), false);
  assert.equal(scopeGrantsRepoAction('transition:generic', 'cc.coffeencode.interact.like', 'delete'), true);
});

test('included local permission sets grant only the actions they declare', () => {
  const scope = 'atproto include:cc.coffeencode.authMigration';
  assert.equal(scopeGrantsRepoAction(scope, 'cc.coffeencode.interact.like', 'delete'), true);
  assert.equal(scopeGrantsRepoAction(scope, 'cc.coffeencode.interact.like', 'create'), false);
  assert.equal(scopeGrantsRepoAction(scope, 'cc.coffeencode.link', 'delete'), false);
});

test('malformed or unrelated repo scopes do not count as grants', () => {
  for (const scope of [
    'atproto',
    'include:cc.coffeencode.unknownSet',
    'repo:cc.coffeencode.interact.like?action=delete&surprise=true',
    'repo:cc.coffeencode.interact.like?action=delete&collection=cc.coffeencode.interact.like',
    'repo:cc.coffeencode.interact.like?action=exterminate',
  ]) {
    assert.equal(scopeGrantsRepoAction(scope, 'cc.coffeencode.interact.like', 'delete'), false, scope);
  }
});

test('missingRepoPermissions deduplicates and reports only absent requirements', () => {
  const missing = missingRepoPermissions(
    'repo?collection=cc.coffeencode.interact.like&collection=cc.coffeencode.interact.save&action=delete repo:cc.coffeencode.link?action=create&action=delete',
    [
      { collection: 'cc.coffeencode.interact.like', action: 'delete' },
      { collection: 'cc.coffeencode.interact.like', action: 'delete' },
      { collection: 'cc.coffeencode.interact.save', action: 'delete' },
      { collection: 'cc.coffeencode.link', action: 'create' },
      { collection: 'cc.coffeencode.view', action: 'create' },
    ],
  );
  assert.deepEqual(missing, [{ collection: 'cc.coffeencode.view', action: 'create' }]);
});
