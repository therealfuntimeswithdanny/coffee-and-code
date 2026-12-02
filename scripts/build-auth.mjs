import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const metadataPath = new URL('../media/oauth-client-metadata.json', import.meta.url);
const createMetadataPath = new URL('../media/oauth-client-metadata-create.json', import.meta.url);
const permissionSetPath = new URL('../lexicons/cc/coffeencode/fullPermissions.json', import.meta.url);
const forumModeratorPermissionSetPath = new URL('../lexicons/cc/coffeencode/forum/authModerator.json', import.meta.url);
const metadata = JSON.parse(await readFile(metadataPath, 'utf8'));
const createMetadata = JSON.parse(await readFile(createMetadataPath, 'utf8'));
const permissionSet = JSON.parse(await readFile(permissionSetPath, 'utf8'));
const forumModeratorPermissionSet = JSON.parse(await readFile(forumModeratorPermissionSetPath, 'utf8'));
const expectedClientId = 'https://coffeencode.cc/oauth-client-metadata.json';
const expectedRedirectUri = 'https://coffeencode.cc/auth';
const expectedNativeRedirectUri = 'cc.coffeencode:/auth/callback';

function assert(condition, message) {
  if (!condition) throw new Error(`OAuth metadata check failed: ${message}`);
}

function assertHttpsUrl(value, label) {
  assert(typeof value === 'string', `${label} must be a string URL`);
  assert(!/^\[[^\]]+\]\(https?:\/\/[^)]+\)$/.test(value), `${label} contains Markdown link syntax`);
  const parsed = new URL(value);
  assert(parsed.protocol === 'https:', `${label} must use HTTPS`);
  const canonicalRoot = parsed.pathname === '/' && !parsed.search && !parsed.hash && parsed.origin === value;
  assert(parsed.href === value || canonicalRoot, `${label} must be a plain, canonical URL`);
}

function normalizeScope(scope) {
  const [name, query] = scope.split('?', 2);
  if (!query) return scope;
  const parameters = [...new URLSearchParams(query).entries()]
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue));
  return `${name}?${new URLSearchParams(parameters).toString()}`;
}

assert(metadata.client_id === expectedClientId, 'client_id must match the deployed metadata URL');
assert(metadata.tos_uri === 'https://coffeencode.cc/terms', 'tos_uri must match the terms page');
assertHttpsUrl(metadata.client_id, 'client_id');
assertHttpsUrl(metadata.client_uri, 'client_uri');
assert(new URL(metadata.client_uri).hostname === new URL(metadata.client_id).hostname, 'client_uri must use the client_id hostname');
assertHttpsUrl(metadata.logo_uri, 'logo_uri');
assertHttpsUrl(metadata.policy_uri, 'policy_uri');
assert(Array.isArray(metadata.redirect_uris) && metadata.redirect_uris.length === 2, 'redirect_uris must contain the website and mobile callbacks');
assert(metadata.redirect_uris.includes(expectedRedirectUri), 'redirect URIs must include the /auth callback');
assert(metadata.redirect_uris.includes(expectedNativeRedirectUri), 'redirect URIs must include the native app callback');
assertHttpsUrl(expectedRedirectUri, 'website redirect URI');
assert(metadata.grant_types?.includes('authorization_code'), 'authorization_code grant is required');
assert(metadata.grant_types?.includes('refresh_token'), 'refresh_token grant is required');
assert(metadata.response_types?.includes('code'), 'code response type is required');
const requestedScopes = new Set((metadata.scope?.split(' ') ?? []).map(normalizeScope));
const moderatorScope = 'include:cc.coffeencode.forum.authModerator';
assert(!requestedScopes.has(normalizeScope(moderatorScope)), 'member client must not request the forum moderator permission set');
// Migration destinations are requested as concrete repo scopes as well as
// through permission sets: a stale published permission-set schema must not be
// able to strand legacy records after the user consents to the migration.
for (const scope of [
  'atproto',
  'include:cc.coffeencode.authPublic',
  'include:cc.coffeencode.authAuthor',
  'include:site.standard.authSocial',
  'repo:cc.coffeencode.block?action=create&action=delete',
  'repo:cc.coffeencode.link?action=create&action=delete',
  'include:cc.coffeencode.authMigration',
  'repo:cc.coffeencode.save?action=create&action=delete',
  'repo:cc.coffeencode.view?action=create',
  'repo:cc.coffeencode.dictionary?action=create&action=update',
  'repo:cc.coffeencode.notifications.read?action=create&action=update',
  'repo:app.bsky.graph.follow?action=create&action=delete',
  'repo:app.bsky.graph.block?action=create&action=delete',
  'repo:cc.coffeencode.author.draft?action=create&action=update&action=delete',
  'repo:pub.leaflet.document?action=create&action=update&action=delete',
  'repo:site.standard.document?action=create&action=update&action=delete',
  'blob:image/*',
]) {
  assert(requestedScopes.has(normalizeScope(scope)), `required permission scope is missing: ${scope}`);
}
assert(permissionSet.id === 'cc.coffeencode.fullPermissions', 'permission set id must match the requested include scope');
assert(permissionSet.defs?.main?.type === 'permission-set', 'permission set must use the permission-set lexicon type');
assert(permissionSet.defs.main.title && permissionSet.defs.main.detail, 'permission set must include a title and description');
assert(forumModeratorPermissionSet.id === 'cc.coffeencode.forum.authModerator', 'forum moderator permission set id must match its requested include scope');
const expectedForumModeratorRepoActions = new Map([
  ['cc.coffeencode.forum.post', ['create', 'update', 'delete']],
  ['cc.coffeencode.forum.reply', ['create', 'update', 'delete']],
  ['cc.coffeencode.forum.vote', ['create', 'delete']],
  ['cc.coffeencode.forum.moderation', ['create', 'delete']],
]);
function validateForumPermissionSet(permissionSet, id, expectedActions, label) {
  assert(permissionSet.id === id, `${label} permission set id must match its requested include scope`);
  assert(permissionSet.defs?.main?.type === 'permission-set', `${label} permission set must use the permission-set lexicon type`);
  assert(permissionSet.defs.main.title && permissionSet.defs.main.detail, `${label} permission set must include a title and description`);
  const actualActions = new Map();
  let imageBlobPermissionCount = 0;
  for (const permission of permissionSet.defs.main.permissions ?? []) {
    assert(permission.type === 'permission', `${label} permission set entries must be permissions`);
    if (permission.resource === 'blob') {
      assert(JSON.stringify(permission.accept) === JSON.stringify(['image/*']), `${label} permission set blob access must be limited to images`);
      imageBlobPermissionCount += 1;
      continue;
    }
    assert(permission.resource === 'repo', `${label} permission set may only declare repo or image blob permissions`);
    for (const collection of permission.collection ?? []) {
      assert(!actualActions.has(collection), `duplicate ${label} permission declaration: ${collection}`);
      actualActions.set(collection, [...(permission.action ?? [])].sort());
    }
  }
  assert(imageBlobPermissionCount === 1, `${label} permission set must include image upload access`);
  assert(actualActions.size === expectedActions.size, `${label} permission set collections must match required forum repo collections`);
  for (const [collection, actions] of expectedActions) {
    const grantedActions = actualActions.get(collection);
    assert(grantedActions?.join(',') === [...actions].sort().join(','), `${label} permission actions are incorrect for ${collection}`);
  }
}
validateForumPermissionSet(forumModeratorPermissionSet, 'cc.coffeencode.forum.authModerator', expectedForumModeratorRepoActions, 'forum moderator');
const expectedRepoActions = new Map([
  ['cc.coffeencode.link', ['create', 'delete']],
  ['cc.coffeencode.interact.like', ['delete']],
  ['cc.coffeencode.interact.save', ['delete']],
  ['cc.coffeencode.interact.dislike', ['create', 'delete']],
  ['cc.coffeencode.comment.like', ['delete']],
  ['cc.coffeencode.save', ['create', 'delete']],
  ['cc.coffeencode.view', ['create']],
  ['cc.coffeencode.notifications.read', ['create', 'update']],
  ['cc.coffeencode.handle.claim', ['create']],
  ['cc.coffeencode.comment', ['create', 'update', 'delete']],
  ['cc.coffeencode.author.profile', ['create', 'update']],
  ['cc.coffeencode.preferences', ['create', 'update', 'delete']],
  ['cc.coffeencode.block', ['create', 'delete']],
  ['cc.coffeencode.follow', ['create', 'delete']],
  ['cc.coffeencode.author.follow', ['delete']],
  ['cc.coffeencode.tag.follow', ['delete']],
  ['cc.coffeencode.user.block', ['delete']],
  ['app.bsky.graph.follow', ['create', 'delete']],
  ['site.standard.graph.subscription', ['create', 'delete']],
]);
const actualRepoActions = new Map();
for (const permission of permissionSet.defs.main.permissions ?? []) {
  assert(permission.type === 'permission' && permission.resource === 'repo', 'permission set may only declare repo record permissions');
  for (const collection of permission.collection ?? []) {
    assert(!actualRepoActions.has(collection), `duplicate permission declaration: ${collection}`);
    actualRepoActions.set(collection, [...(permission.action ?? [])].sort());
  }
}
assert(actualRepoActions.size === expectedRepoActions.size, 'permission set collections must match the app’s required repo collections');
for (const [collection, actions] of expectedRepoActions) {
  const grantedActions = actualRepoActions.get(collection);
  assert(grantedActions?.join(',') === [...actions].sort().join(','), `permission actions are incorrect for ${collection}`);
}
// The migration permission set is a narrow, delete-only grant covering every
// retired collection so new sessions can finish moving records to the current
// lexicons without holding permanent write access to them.
const migrationPermissionSetPath = new URL('../lexicons/cc/coffeencode/authMigration.json', import.meta.url);
const migrationPermissionSet = JSON.parse(await readFile(migrationPermissionSetPath, 'utf8'));
assert(migrationPermissionSet.id === 'cc.coffeencode.authMigration', 'migration permission set id must match the requested include scope');
assert(migrationPermissionSet.defs?.main?.type === 'permission-set', 'migration permission set must use the permission-set lexicon type');
assert(migrationPermissionSet.defs.main.title && migrationPermissionSet.defs.main.detail, 'migration permission set must include a title and description');
const expectedMigrationCollections = [
  'cc.coffeencode.comment.like',
  'cc.coffeencode.interact.like',
  'cc.coffeencode.interact.save',
  'cc.coffeencode.user.block',
  'cc.coffeencode.author.dictionary',
  'cc.coffeencode.interact.view',
  'cc.coffeencode.author.follow',
  'cc.coffeencode.tag.follow',
].sort();
const actualMigrationCollections = [];
for (const permission of migrationPermissionSet.defs.main.permissions ?? []) {
  assert(permission.type === 'permission' && permission.resource === 'repo', 'migration permission set may only declare repo permissions');
  assert(JSON.stringify([...(permission.action ?? [])].sort()) === JSON.stringify(['delete']), 'migration permission set must be delete-only');
  actualMigrationCollections.push(...(permission.collection ?? []));
}
assert(JSON.stringify(actualMigrationCollections.sort()) === JSON.stringify(expectedMigrationCollections),
  'migration permission set must cover exactly the retired collections');
assert(metadata.token_endpoint_auth_method === 'none', 'browser client must be public');
assert(metadata.application_type === 'native', 'application_type must be native for the shared app and website client');
assert(metadata.dpop_bound_access_tokens === true, 'DPoP must be enabled');

// The publication-creator client (unlinked /account/author/create page) is a
// separate, narrow grant: only site.standard.publication records and an icon.
assert(createMetadata.client_id === 'https://coffeencode.cc/oauth-client-metadata-create.json',
  'create client_id must match the deployed metadata URL');
assertHttpsUrl(createMetadata.client_id, 'create client_id');
assert(createMetadata.client_uri === 'https://coffeencode.cc', 'create client_uri must be the site origin');
assert(Array.isArray(createMetadata.redirect_uris)
  && createMetadata.redirect_uris.length === 1
  && createMetadata.redirect_uris[0] === 'https://coffeencode.cc/account/author/create',
'create client must redirect only to the create page');
const createScopes = new Set((createMetadata.scope?.split(' ') ?? []).map(normalizeScope));
const expectedCreateScopes = new Set([
  'atproto',
  normalizeScope('repo:site.standard.publication?action=create&action=update&action=delete'),
  normalizeScope('repo:cc.coffeencode.publications?action=create&action=update'),
  'blob:image/*',
].map(normalizeScope));
assert(createScopes.size === expectedCreateScopes.size
  && [...expectedCreateScopes].every((scope) => createScopes.has(scope)),
'create client scope must stay limited to publications and image blobs');
assert(createMetadata.token_endpoint_auth_method === 'none', 'create client must be public');
assert(createMetadata.dpop_bound_access_tokens === true, 'DPoP must be enabled for the create client');

const componentsDirectory = new URL('../media/components/', import.meta.url);
await rm(new URL('./chunks/', componentsDirectory), { recursive: true, force: true });
await mkdir(new URL('./chunks/', componentsDirectory), { recursive: true });

await build({
  entryPoints: [fileURLToPath(new URL('../src/client/atproto-auth.ts', import.meta.url))],
  bundle: true,
  minify: true,
  platform: 'browser',
  // harper.js keeps a Node-only `import('fs')` fallback behind a `process`
  // check that never runs in the browser.
  external: ['fs'],
  format: 'esm',
  target: 'es2022',
  // Keep reader-facing auth/interactions in the entry file and let editor-only
  // dynamic imports (Harper, Mammoth, Marked, and their dependencies) become
  // lazily loaded chunks instead of forcing every article reader to download them.
  splitting: true,
  chunkNames: 'chunks/[name]-[hash]',
  outdir: fileURLToPath(componentsDirectory),
});

// Harper's WASM grammar engine is served lazily alongside the bundle so it is
// only downloaded when someone opens the draft editor.
await copyFile(
  fileURLToPath(new URL('../node_modules/harper.js/dist/harper_wasm_slim_bg.wasm', import.meta.url)),
  fileURLToPath(new URL('../media/components/harper_wasm_slim_bg.wasm', import.meta.url)),
);
