import authAuthor from '../../lexicons/cc/coffeencode/authAuthor.json' with { type: 'json' };
import authForum from '../../lexicons/cc/coffeencode/authForum.json' with { type: 'json' };
import authMigration from '../../lexicons/cc/coffeencode/authMigration.json' with { type: 'json' };
import fullPermissions from '../../lexicons/cc/coffeencode/fullPermissions.json' with { type: 'json' };

export const REPO_ACTIONS = ['create', 'update', 'delete'] as const;
export type RepoAction = typeof REPO_ACTIONS[number];
export type RepoPermissionRequirement = {
  collection: string;
  action: RepoAction;
};

type ParsedRepoScope = {
  collections: ReadonlySet<string>;
  actions: ReadonlySet<RepoAction>;
};

type PermissionSetLexicon = {
  defs: {
    main: {
      permissions: ReadonlyArray<{
        resource: string;
        collection?: readonly string[];
        action?: readonly string[];
      }>;
    };
  };
};

const localPermissionSets = new Map<string, PermissionSetLexicon>([
  ['cc.coffeencode.authAuthor', authAuthor],
  ['cc.coffeencode.authForum', authForum],
  ['cc.coffeencode.authMigration', authMigration],
  ['cc.coffeencode.fullPermissions', fullPermissions],
]);

function includedSetGrantsRepoAction(scopeValue: string, collection: string, action: RepoAction) {
  if (!scopeValue.startsWith('include:')) return false;
  const permissionSet = localPermissionSets.get(scopeValue.slice('include:'.length));
  return Boolean(permissionSet?.defs.main.permissions.some((permission) => (
    permission.resource === 'repo'
    && (permission.collection ?? []).includes(collection)
    && (permission.action ?? REPO_ACTIONS).includes(action)
  )));
}

function isRepoAction(value: string): value is RepoAction {
  return (REPO_ACTIONS as readonly string[]).includes(value);
}

function decodeScopeComponent(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

// AT Protocol OAuth serializes granular repo access either as
// repo:collection?action=create or, for a permission-set entry covering
// several collections, as repo?collection=a&collection=b&action=delete.
// Parse both forms rather than comparing raw strings: permission sets are
// expanded before they ever reach the access token.
function parseRepoScope(scopeValue: string): ParsedRepoScope | undefined {
  const queryIndex = scopeValue.indexOf('?');
  const head = queryIndex === -1 ? scopeValue : scopeValue.slice(0, queryIndex);
  if (head !== 'repo' && !head.startsWith('repo:')) return undefined;

  let positionalCollection: string | undefined;
  if (head.startsWith('repo:')) {
    positionalCollection = decodeScopeComponent(head.slice('repo:'.length));
    if (!positionalCollection) return undefined;
  }

  const params = queryIndex === -1 || queryIndex === scopeValue.length - 1
    ? undefined
    : new URLSearchParams(scopeValue.slice(queryIndex + 1));
  if (params) {
    for (const key of params.keys()) {
      if (key !== 'collection' && key !== 'action') return undefined;
    }
  }

  const collectionParams = params?.getAll('collection') ?? [];
  // The upstream scope parser rejects mixing the positional collection form
  // with named collection parameters, so do not treat that as a grant either.
  if (positionalCollection && collectionParams.length) return undefined;

  const collections = new Set<string>();
  if (positionalCollection) collections.add(positionalCollection);
  for (const collection of collectionParams) {
    if (!collection) return undefined;
    collections.add(collection);
  }
  if (!collections.size) return undefined;

  const actionParams = params?.getAll('action') ?? [];
  if (actionParams.some((action) => !isRepoAction(action))) return undefined;
  const actions = new Set<RepoAction>(actionParams.length
    ? actionParams as RepoAction[]
    : REPO_ACTIONS);

  return { collections, actions };
}

export function scopeGrantsRepoAction(scope: string, collection: string, action: RepoAction) {
  const values = scope.split(/\s+/).filter(Boolean);
  // Transitional OAuth sessions predate granular repo scopes but are still
  // honored by PDS implementations as full repository access.
  if (values.includes('transition:generic')) return true;
  return values.some((value) => {
    if (includedSetGrantsRepoAction(value, collection, action)) return true;
    const parsed = parseRepoScope(value);
    return Boolean(parsed
      && parsed.actions.has(action)
      && (parsed.collections.has('*') || parsed.collections.has(collection)));
  });
}

// Expand literal repo scopes and locally-defined include permission sets into
// individual collection/action requirements. External permission sets remain
// opaque here; the PDS expands those into repo scopes in the granted token.
export function repoScopeRequirements(scope: string): RepoPermissionRequirement[] {
  const requirements: RepoPermissionRequirement[] = [];
  for (const value of scope.split(/\s+/).filter(Boolean)) {
    if (value.startsWith('include:')) {
      const permissionSet = localPermissionSets.get(value.slice('include:'.length));
      for (const permission of permissionSet?.defs.main.permissions ?? []) {
        if (permission.resource !== 'repo') continue;
        for (const collection of permission.collection ?? []) {
          for (const action of permission.action ?? REPO_ACTIONS) {
            if (isRepoAction(action)) requirements.push({ collection, action });
          }
        }
      }
      continue;
    }
    const parsed = parseRepoScope(value);
    if (!parsed) continue;
    for (const collection of parsed.collections) {
      if (collection === '*') continue;
      for (const action of parsed.actions) requirements.push({ collection, action });
    }
  }
  return requirements;
}

export function missingRepoPermissions(scope: string, requirements: RepoPermissionRequirement[]) {
  const unique = new Map<string, RepoPermissionRequirement>();
  for (const requirement of requirements) {
    unique.set(`${requirement.collection}\0${requirement.action}`, requirement);
  }
  return [...unique.values()].filter((requirement) => (
    !scopeGrantsRepoAction(scope, requirement.collection, requirement.action)
  ));
}
