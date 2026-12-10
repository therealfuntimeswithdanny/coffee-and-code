import {
  accountPage,
  createFollowRecord,
  deleteFollowRecord,
  blockCollection,
  createTid,
  DICTIONARY_COLLECTION,
  DICTIONARY_RKEY,
  errorMessage,
  findOwnRepoRecord,
  FOLLOW_COLLECTION,
  getOwnRecords,
  LEGACY_AUTHOR_FOLLOW_COLLECTION,
  LEGACY_BLOCK_COLLECTION,
  LEGACY_COMMENT_LIKE_COLLECTION,
  LEGACY_DICTIONARY_COLLECTION,
  LEGACY_DISLIKE_COLLECTION,
  LEGACY_MIGRATION_COLLECTIONS,
  LEGACY_POST_LIKE_COLLECTION,
  LEGACY_SAVE_COLLECTION,
  LEGACY_TAG_FOLLOW_COLLECTION,
  LEGACY_VIEW_COLLECTION,
  LINK_COLLECTION,
  listItemCollection,
  listOwnRepoCollection,
  listPublicationSubscriptions,
  loadSitePublicationUris,
  subscriptionCollection,
  listUriPattern,
  listViewRecordsPage,
  loadNavSubscriptionState,
  oauthInitialized,
  oauthReady,
  recordKey,
  recordKeyFromUri,
  repoRequest,
  safeReturnPath,
  SAVE_COLLECTION,
  session,
  subscribedToAllSitePublications,
  updateNavSubscribeVisibility,
  validBlockDid,
  VIEW_COLLECTION,
  type OwnRepoRecord,
} from '../atproto-auth';
import { missingRepoPermissions, type RepoPermissionRequirement } from '../../lib/oauthRepoScopes';

// Story reactions, follows, reading positions, lists, sharing, and the legacy
// lexicon migration. These are reader/author interactions rather than sign-in
// machinery, so the auth shell mounts this module only on pages that need it.

type UserListSummary = { uri: string; rkey: string; title: string; about?: string; icon?: string; createdAt: string };

const migrationDialog = document.querySelector<HTMLDialogElement>('[data-lexicon-migration-dialog]');
const migrationCount = migrationDialog?.querySelector<HTMLElement>('[data-lexicon-migration-count]');
const migrationStatus = migrationDialog?.querySelector<HTMLElement>('[data-lexicon-migration-status]');
const migrationStart = migrationDialog?.querySelector<HTMLButtonElement>('[data-lexicon-migration-start]');
const migrationLater = migrationDialog?.querySelector<HTMLButtonElement>('[data-lexicon-migration-later]');
let migrationScanDid: string | undefined;
let migrationScanning = false;
let migrationSnoozedDid: string | undefined;

type LegacyMigrationRecord = OwnRepoRecord & {
  collection: string;
  rkey: string;
  target: string;
  createdAt: string;
  deleted?: boolean;
  copied?: boolean;
};
type LegacyMigrationGroup = {
  target: string;
  kind: 'like' | 'save' | 'block' | 'view' | 'dictionary' | 'follow' | 'tag' | 'dislike';
  records: LegacyMigrationRecord[];
  hasNewRecord: boolean;
};


function legacyMigrationTarget(collection: string, value: Record<string, unknown>) {
  const subject = value.subject;
  if (collection === LEGACY_BLOCK_COLLECTION) {
    return typeof subject === 'string' && validBlockDid(subject) ? subject : undefined;
  }
  if (collection === LEGACY_DICTIONARY_COLLECTION) {
    // The dictionary is a singleton record rather than a per-target record, so
    // every entry in the retired collection groups under one migration unit.
    return 'self';
  }
  if (collection === LEGACY_AUTHOR_FOLLOW_COLLECTION) {
    return typeof subject === 'string' && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(subject) ? subject : undefined;
  }
  if (collection === LEGACY_TAG_FOLLOW_COLLECTION) {
    const tag = typeof value.tag === 'string' ? value.tag.trim() : '';
    return tag && tag.length <= 100 ? tag.toLocaleLowerCase() : undefined;
  }
  const subjectUri = typeof subject === 'object' && subject !== null && !Array.isArray(subject)
    ? (subject as { uri?: unknown }).uri
    : subject;
  const targetObject = typeof value.target === 'object' && value.target !== null && !Array.isArray(value.target)
    ? (value.target as { document?: unknown }).document
    : undefined;
  const target = collection === LEGACY_COMMENT_LIKE_COLLECTION
    ? subjectUri
    : typeof value.document === 'string' ? value.document : typeof targetObject === 'string' ? targetObject : subjectUri;
  return typeof target === 'string'
    && target.length <= 2048
    && /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9._:-]+\/[a-zA-Z0-9._~:-]+$/.test(target)
    ? target
    : undefined;
}

async function scanLexiconMigration(did: string): Promise<LegacyMigrationGroup[]> {
  // Scan the retired collections first: the current collections only need
  // reading for kinds that actually have legacy records, so a fully migrated
  // repo costs one quick round of mostly-empty listings.
  const legacyCollections = await Promise.all(
    LEGACY_MIGRATION_COLLECTIONS.map((collection) => listOwnRepoCollection(collection, did).catch(() => [])),
  );
  const legacyIndex = new Map<string, number>(LEGACY_MIGRATION_COLLECTIONS.map((collection, index) => [collection, index]));
  const hasLegacy = (collection: string) => (legacyCollections[legacyIndex.get(collection) ?? 0] || []).length > 0;

  // Older OAuth sessions cannot necessarily read the new collections yet. Treat
  // them as empty so the migration prompt can still appear and ask the user to
  // migrate; the write itself will give a clear re-sign-in error if needed.
  const emptyScan: never[] = [];
  const [newLinks, newSaves, newBlocks, newViews, newDictionary, newFollows] = await Promise.all([
    hasLegacy(LEGACY_COMMENT_LIKE_COLLECTION) || hasLegacy(LEGACY_POST_LIKE_COLLECTION)
      ? listOwnRepoCollection(LINK_COLLECTION, did).catch(() => []) : Promise.resolve(emptyScan),
    hasLegacy(LEGACY_SAVE_COLLECTION) ? listOwnRepoCollection(SAVE_COLLECTION, did).catch(() => []) : Promise.resolve(emptyScan),
    hasLegacy(LEGACY_BLOCK_COLLECTION) ? listOwnRepoCollection(blockCollection, did).catch(() => []) : Promise.resolve(emptyScan),
    hasLegacy(LEGACY_VIEW_COLLECTION) ? listOwnRepoCollection(VIEW_COLLECTION, did).catch(() => []) : Promise.resolve(emptyScan),
    hasLegacy(LEGACY_DICTIONARY_COLLECTION) ? listOwnRepoCollection(DICTIONARY_COLLECTION, did).catch(() => []) : Promise.resolve(emptyScan),
    hasLegacy(LEGACY_AUTHOR_FOLLOW_COLLECTION) || hasLegacy(LEGACY_TAG_FOLLOW_COLLECTION) ? listOwnRepoCollection(FOLLOW_COLLECTION, did).catch(() => []) : Promise.resolve(emptyScan),
  ]);
  const newLinkTargets = new Set(newLinks.map((record) => {
    const subject = record.value.subject;
    return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
      ? (subject as { uri?: unknown }).uri
      : undefined;
  }).filter((uri): uri is string => typeof uri === 'string'));
  const newSaveTargets = new Set(newSaves.map((record) => {
    const target = record.value.target;
    return typeof target === 'object' && target !== null && !Array.isArray(target)
      ? (target as { document?: unknown }).document
      : undefined;
  }).filter((uri): uri is string => typeof uri === 'string'));
  const newBlockSubjects = new Set(newBlocks.map((record) => record.value.subject)
    .filter((subject): subject is string => typeof subject === 'string'));
  const newAuthorFollowSubjects = new Set(newFollows.map((record) =>
    record.value.type === 'author' && typeof record.value.subject === 'string' ? record.value.subject : undefined)
    .filter((subject): subject is string => typeof subject === 'string'));
  const newTagFollows = new Set(newFollows.map((record) =>
    record.value.type === 'tag' && typeof record.value.tag === 'string' ? record.value.tag.trim().toLocaleLowerCase() : undefined)
    .filter((tag): tag is string => typeof tag === 'string' && tag.length > 0));
  // Copied views keep the legacy record's document and createdAt, which makes
  // migration retries idempotent even though copies get fresh server TIDs.
  const newViewKeys = new Set(newViews.map((record) => `${record.value.document}|${record.value.createdAt}`));
  const groups = new Map<string, LegacyMigrationGroup>();
  legacyCollections.forEach((records, index) => {
    const collection = LEGACY_MIGRATION_COLLECTIONS[index];
    const kind = collection === LEGACY_SAVE_COLLECTION ? 'save'
      : collection === LEGACY_BLOCK_COLLECTION ? 'block'
      : collection === LEGACY_VIEW_COLLECTION ? 'view'
      : collection === LEGACY_DICTIONARY_COLLECTION ? 'dictionary'
      : collection === LEGACY_AUTHOR_FOLLOW_COLLECTION ? 'follow'
      : collection === LEGACY_TAG_FOLLOW_COLLECTION ? 'tag'
      : collection === LEGACY_DISLIKE_COLLECTION ? 'dislike'
      : 'like';
    for (const record of records) {
      const target = legacyMigrationTarget(collection, record.value);
      if (!target) continue;
      let rkey: string;
      try { rkey = recordKeyFromUri(record.uri); }
      catch { continue; }
      const createdAt = typeof record.value.createdAt === 'string' && Number.isFinite(Date.parse(record.value.createdAt))
        ? record.value.createdAt
        : new Date().toISOString();
      const key = `${kind}:${target}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          target,
          kind,
          records: [],
          hasNewRecord: kind === 'save' ? newSaveTargets.has(target)
            // Dislikes are deleted, not copied: nothing ever needs creating.
            : kind === 'dislike' ? true
            : kind === 'block' ? newBlockSubjects.has(target)
            : kind === 'follow' ? newAuthorFollowSubjects.has(target)
            : kind === 'tag' ? newTagFollows.has(target)
            : kind === 'dictionary' ? newDictionary.length > 0
            : kind === 'view' ? false
            : newLinkTargets.has(target),
        };
        groups.set(key, group);
      }
      const copied = kind === 'view' && newViewKeys.has(`${target}|${createdAt}`);
      group.records.push({ ...record, collection, rkey, target, createdAt, ...(copied ? { copied: true } : {}) });
    }
  });
  return [...groups.values()].filter((group) => group.records.length);
}

async function deletePostLikeRecord(did: string, documentUri: string, collection: string, rkey: string) {
  try {
    await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection, rkey });
    return;
  } catch (error) {
    // Constellation can lag or omit the legacy record key. Fall back to the
    // repository itself so an unmigrated like remains removable.
    for (const legacyCollection of [LEGACY_POST_LIKE_COLLECTION]) {
      const legacyRecords = await listOwnRepoCollection(legacyCollection, did).catch(() => []);
      const legacy = legacyRecords.find((record) => record.value.document === documentUri
        || (typeof record.value.subject === 'object' && record.value.subject !== null && !Array.isArray(record.value.subject)
          && (record.value.subject as { uri?: unknown }).uri === documentUri));
      if (!legacy) continue;
      await repoRequest('com.atproto.repo.deleteRecord', {
        repo: did,
        collection: legacyCollection,
        rkey: recordKeyFromUri(legacy.uri),
      });
      return;
    }
    throw error;
  }
}

async function deleteSaveRecord(did: string, documentUri: string, rkey: string) {
  let newError: unknown;
  let removedNew = false;
  try {
    await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection: SAVE_COLLECTION, rkey });
    removedNew = true;
  } catch (error) {
    // The save may be an unmigrated legacy interact.save record, whose rkey is
    // a TID rather than the deterministic key new saves use.
    newError = error;
  }
  // Remove a legacy duplicate too when one exists: unmigrated accounts can
  // hold both records for the same story until the migration runs.
  const legacyRecords = await listOwnRepoCollection(LEGACY_SAVE_COLLECTION, did).catch(() => []);
  const legacy = legacyRecords.find((record) => record.value.document === documentUri);
  if (legacy) {
    await repoRequest('com.atproto.repo.deleteRecord', {
      repo: did,
      collection: LEGACY_SAVE_COLLECTION,
      rkey: recordKeyFromUri(legacy.uri),
    });
    return;
  }
  if (!removedNew) throw newError;
}

async function migrateLegacyLinkRecords(groups: LegacyMigrationGroup[], did: string) {
  // Migrate every group even when one fails: the groups array is mutated with
  // per-record progress, so a retry picks up exactly where this run stopped.
  let firstError: unknown;

  // Views are high-volume event records: copy every legacy record into the new
  // collection (preserving createdAt so retries recognize the copy) with atomic
  // batched writes instead of thousands of sequential round trips. All copies
  // are created before any legacy record is deleted, so an interrupted run is
  // always recoverable by scanning for the document|createdAt pairs again.
  const viewRecords = groups.filter((group) => group.kind === 'view').flatMap((group) => group.records);
  const chunksOf = <T,>(items: T[], size: number) => {
    const chunks: T[][] = [];
    for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
    return chunks;
  };
  for (const chunk of chunksOf(viewRecords.filter((record) => !record.copied), 100)) {
    try {
      await repoRequest('com.atproto.repo.applyWrites', {
        repo: did,
        writes: chunk.map((record) => ({
          $type: 'com.atproto.repo.applyWrites#create',
          collection: VIEW_COLLECTION,
          value: {
            $type: VIEW_COLLECTION,
            document: record.target,
            createdAt: record.createdAt,
            ...(Number.isInteger(record.value.progress) ? { progress: record.value.progress } : {}),
            ...(Number.isInteger(record.value.scrollY) ? { scrollY: record.value.scrollY } : {}),
            ...(typeof record.value.completed === 'boolean' ? { completed: record.value.completed } : {}),
          },
        })),
      });
      for (const record of chunk) record.copied = true;
    } catch (error) {
      if (!firstError) firstError = error;
      break;
    }
  }
  if (!firstError) {
    for (const chunk of chunksOf(viewRecords.filter((record) => !record.deleted), 100)) {
      try {
        await repoRequest('com.atproto.repo.applyWrites', {
          repo: did,
          writes: chunk.map((record) => ({
            $type: 'com.atproto.repo.applyWrites#delete',
            collection: record.collection,
            rkey: record.rkey,
          })),
        });
        for (const record of chunk) record.deleted = true;
      } catch (error) {
        if (!firstError) firstError = error;
        break;
      }
    }
  }

  for (const group of groups) {
    if (group.kind === 'view') continue;
    try {
      if (!group.hasNewRecord) {
        const createdAt = group.records.map((record) => record.createdAt).sort()[0] || new Date().toISOString();
        const collection = group.kind === 'save' ? SAVE_COLLECTION
          : group.kind === 'block' ? blockCollection
          : group.kind === 'dictionary' ? DICTIONARY_COLLECTION
          : group.kind === 'follow' || group.kind === 'tag' ? FOLLOW_COLLECTION
          : LINK_COLLECTION;
        if (group.kind === 'dictionary') {
          // The dictionary is a singleton self record: copy its content forward
          // wholesale rather than rebuilding it from a target.
          const source = group.records.map((record) => record.value)
            .sort((a, b) => (Date.parse(String(b.updatedAt)) || 0) - (Date.parse(String(a.updatedAt)) || 0))[0] || {};
          await repoRequest('com.atproto.repo.putRecord', {
            repo: did,
            collection: DICTIONARY_COLLECTION,
            rkey: DICTIONARY_RKEY,
            record: {
              $type: DICTIONARY_COLLECTION,
              ...(Array.isArray(source.words) ? { words: source.words } : {}),
              ...(typeof source.ignored === 'string' ? { ignored: source.ignored } : {}),
              updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : new Date().toISOString(),
            },
          });
        } else {
          const record = group.kind === 'save'
            ? { $type: SAVE_COLLECTION, target: { document: group.target }, createdAt }
            : group.kind === 'block'
              ? { $type: blockCollection, subject: group.target, createdAt }
              : group.kind === 'follow'
                ? { $type: FOLLOW_COLLECTION, subject: group.target, type: 'author', createdAt }
                : group.kind === 'tag'
                  ? { $type: FOLLOW_COLLECTION, type: 'tag', tag: group.target, createdAt }
                  : { $type: LINK_COLLECTION, subject: { uri: group.target }, createdAt };
          // No explicit rkey: the server generates a fresh TID, so a key already
          // taken in the destination collection can never fail the migration.
          // Retries stay safe because the next scan matches by target, not key.
          await repoRequest('com.atproto.repo.createRecord', { repo: did, collection, record });
        }
        group.hasNewRecord = true;
      }
      for (const record of group.records) {
        if (record.deleted) continue;
        await repoRequest('com.atproto.repo.deleteRecord', {
          repo: did,
          collection: record.collection,
          rkey: record.rkey,
        });
        record.deleted = true;
      }
    } catch (error) {
      if (!firstError) firstError = error;
    }
  }
  if (firstError) throw firstError;
}

function migrationRepoRequirements(groups: LegacyMigrationGroup[]) {
  const requirements = new Map<string, RepoPermissionRequirement>();
  const requirePermission = (collection: string, action: RepoPermissionRequirement['action']) => {
    requirements.set(`${collection}\0${action}`, { collection, action });
  };

  for (const group of groups) {
    if (group.kind === 'view') {
      if (group.records.some((record) => !record.copied)) requirePermission(VIEW_COLLECTION, 'create');
    } else if (!group.hasNewRecord) {
      if (group.kind === 'save') requirePermission(SAVE_COLLECTION, 'create');
      else if (group.kind === 'block') requirePermission(blockCollection, 'create');
      else if (group.kind === 'follow' || group.kind === 'tag') requirePermission(FOLLOW_COLLECTION, 'create');
      else if (group.kind === 'dictionary') {
        // putRecord requires both create and update authorization, even when
        // the record does not exist yet and only the create branch will run.
        requirePermission(DICTIONARY_COLLECTION, 'create');
        requirePermission(DICTIONARY_COLLECTION, 'update');
      } else {
        requirePermission(LINK_COLLECTION, 'create');
      }
    }
    for (const record of group.records) {
      if (!record.deleted) requirePermission(record.collection, 'delete');
    }
  }
  return [...requirements.values()];
}

// The granted OAuth scope is inspectable through the session's token info, but
// authorization servers do not preserve include: permission-set scopes there:
// they expand them into concrete repo: permissions when the token is issued.
// Checking for the literal include is therefore a false negative even for a
// fresh, fully consented session. Match the effective repo permissions the
// migration actually uses instead.
async function sessionMissingMigrationPermissions(groups: LegacyMigrationGroup[]) {
  const activeSession = session as unknown as { getTokenInfo?: () => Promise<{ scope?: string }> } | undefined;
  if (!activeSession || typeof activeSession.getTokenInfo !== 'function') {
    // App-password sessions carry full repo access; there is no scope to read.
    return [];
  }
  try {
    const info = await activeSession.getTokenInfo();
    if (typeof info?.scope !== 'string' || !info.scope.trim()) return [];
    return missingRepoPermissions(info.scope, migrationRepoRequirements(groups));
  } catch {
    // The grant cannot be inspected — let the migration try rather than
    // blocking it on a failed introspection.
    return [];
  }
}

export function maybeScanLexiconMigration() {
  if (!session || !oauthInitialized || !migrationDialog || !migrationStart || !migrationCount || !migrationStatus) return;
  const did = session.did;
  if (migrationScanDid === did || migrationSnoozedDid === did || migrationScanning) return;
  migrationScanning = true;
  migrationScanDid = did;
  void scanLexiconMigration(did).then(async (groups) => {
    if (!groups.length || session?.did !== did || migrationSnoozedDid === did) return;
    const recordCount = groups.reduce((total, group) => total + group.records.length, 0);
    migrationCount.textContent = `${recordCount} legacy record${recordCount === 1 ? '' : 's'} can be moved to the new lexicons.`;
    const missingPermissions = await sessionMissingMigrationPermissions(groups);
    if (session?.did !== did || migrationSnoozedDid === did) return;
    if (missingPermissions.length) {
      const missingSummary = missingPermissions.slice(0, 3)
        .map((permission) => `${permission.action} ${permission.collection}`)
        .join(', ');
      const extraCount = missingPermissions.length - 3;
      migrationStatus.textContent = `Your account has not granted the migration permission yet (${missingSummary}${extraCount > 0 ? `, and ${extraCount} more` : ''}). Sign out, then sign in again and approve the updated permissions — the migration will be offered again afterwards.`;
      migrationStart.disabled = true;
      migrationStart.textContent = 'Migrate now';
      migrationStart.onclick = null;
      if (!migrationDialog.open) migrationDialog.showModal();
      return;
    }
    migrationStatus.textContent = '';
    migrationStart.disabled = false;
    migrationStart.textContent = 'Migrate now';
    migrationStart.onclick = async () => {
      migrationStart.disabled = true;
      migrationStart.textContent = 'Migrating…';
      migrationStatus.textContent = '';
      try {
        await migrateLegacyLinkRecords(groups, did);
        migrationStatus.textContent = 'Migration complete.';
        window.setTimeout(() => migrationDialog.close(), 900);
      } catch (error) {
        migrationScanDid = undefined;
        migrationStatus.textContent = errorMessage(error);
        migrationStart.disabled = false;
        migrationStart.textContent = 'Try again';
      }
    };
    if (!migrationDialog.open) migrationDialog.showModal();
  }).catch((error) => {
    console.warn('Could not scan for legacy Coffee & Code records:', error);
    // A failed scan must not suppress future checks — clear the marker so the
    // next render (or page load) scans the repo again.
    if (migrationScanDid === did) migrationScanDid = undefined;
  }).finally(() => {
    migrationScanning = false;
  });
}

migrationLater?.addEventListener('click', () => {
  migrationSnoozedDid = session?.did;
  migrationDialog?.close();
});


document.querySelectorAll<HTMLElement>('[data-tag-follow]').forEach((container) => {
  const button = container.querySelector<HTMLButtonElement>('[data-tag-follow-button]');
  const status = container.querySelector<HTMLElement>('[data-tag-follow-status]');
  const tag = container.dataset.tag?.trim().toLocaleLowerCase();
  if (!button || !tag) return;

  let followRecord: OwnRepoRecord | undefined;
  let legacyRecord: OwnRepoRecord | undefined;
  button.disabled = true;
  const renderFollowState = () => {
    const followed = Boolean(followRecord || legacyRecord);
    button.textContent = followed ? 'Following tag' : 'Follow tag';
    button.setAttribute('aria-pressed', String(followed));
  };
  const loadFollowState = async () => {
    await oauthReady;
    if (!session) {
      if (status) status.textContent = 'Sign in to follow this tag.';
      return;
    }
    const activeDid = session.did;
    // The current collection holds type 'tag' records; a legacy tag.follow
    // record still means followed until the migration moves it.
    const [unified, legacy] = await Promise.all([
      listOwnRepoCollection(FOLLOW_COLLECTION, activeDid).catch(() => [] as OwnRepoRecord[]),
      listOwnRepoCollection(LEGACY_TAG_FOLLOW_COLLECTION, activeDid).catch(() => [] as OwnRepoRecord[]),
    ]);
    if (session?.did !== activeDid) return;
    followRecord = unified.find((record) => record.value.type === 'tag'
      && typeof record.value.tag === 'string' && record.value.tag.trim().toLocaleLowerCase() === tag);
    legacyRecord = legacy.find((record) => typeof record.value.tag === 'string'
      && record.value.tag.trim().toLocaleLowerCase() === tag);
    renderFollowState();
    if (status) status.textContent = '';
  };

  void loadFollowState().catch((error) => {
    console.error('Could not load tag follow state:', error);
    if (status) status.textContent = error instanceof Error ? error.message : 'Could not load follow status.';
  }).finally(() => {
    button.disabled = false;
  });

  button.addEventListener('click', async () => {
    await oauthReady;
    if (!session) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }
    const activeDid = session.did;
    button.disabled = true;
    if (status) status.textContent = 'Updating your follows…';
    try {
      if (followRecord || legacyRecord) {
        for (const record of [followRecord, legacyRecord]) {
          if (!record) continue;
          const collection = record.uri.match(/^at:\/\/[^/]+\/([^/]+)\//)?.[1];
          if (collection) await deleteFollowRecord(collection, record.uri, activeDid);
        }
      } else {
        // Deterministic rkey: one tag follow per tag, idempotent re-follows.
        const rkey = await recordKey(`tag:${tag}`, 'follow');
        await createFollowRecord(FOLLOW_COLLECTION, {
          $type: FOLLOW_COLLECTION,
          type: 'tag',
          tag,
          createdAt: new Date().toISOString(),
        }, activeDid, rkey);
      }
      await loadFollowState();
      if (status) status.textContent = followRecord || legacyRecord ? 'Following this tag.' : 'Unfollowed this tag.';
    } catch (error) {
      if (status) status.textContent = errorMessage(error);
    } finally {
      button.disabled = false;
    }
  });
});

const unfollowDialog = document.querySelector<HTMLDialogElement>('[data-unfollow-dialog]');
const unfollowDialogTitle = unfollowDialog?.querySelector<HTMLElement>('[data-unfollow-dialog-title]');
const unfollowDialogStatus = unfollowDialog?.querySelector<HTMLElement>('[data-unfollow-dialog-status]');
const unfollowOnBluesky = unfollowDialog?.querySelector<HTMLInputElement>('[data-unfollow-on-bluesky]');
const confirmUnfollowButton = unfollowDialog?.querySelector<HTMLButtonElement>('[data-confirm-unfollow]');
const cancelUnfollowButton = unfollowDialog?.querySelector<HTMLButtonElement>('[data-cancel-unfollow]');

// Resolves 'both' (also unfollow on Bluesky), 'site' (Coffee & Code only), or
// null when the user cancels. Without the dialog in the DOM, keep the old
// behavior and unfollow on both.
function promptAuthorUnfollow(name: string): Promise<'both' | 'site' | null> {
  if (!unfollowDialog) return Promise.resolve('both');
  return new Promise((resolve) => {
    let settled = false;
    const done = (choice: 'both' | 'site' | null) => {
      if (settled) return;
      settled = true;
      confirmUnfollowButton?.removeEventListener('click', onConfirm);
      cancelUnfollowButton?.removeEventListener('click', onCancel);
      unfollowDialog.removeEventListener('cancel', onEscape);
      resolve(choice);
    };
    const onConfirm = () => {
      const alsoOnBluesky = Boolean(unfollowOnBluesky?.checked);
      unfollowDialog.close();
      done(alsoOnBluesky ? 'both' : 'site');
    };
    const onCancel = () => { unfollowDialog.close(); done(null); };
    const onEscape = () => { done(null); };
    if (unfollowDialogTitle) unfollowDialogTitle.textContent = `Unfollow ${name}?`;
    if (unfollowDialogStatus) unfollowDialogStatus.textContent = '';
    if (unfollowOnBluesky) unfollowOnBluesky.checked = true;
    confirmUnfollowButton?.addEventListener('click', onConfirm);
    cancelUnfollowButton?.addEventListener('click', onCancel);
    unfollowDialog.addEventListener('cancel', onEscape);
    unfollowDialog.showModal();
  });
}

const followDialog = document.querySelector<HTMLDialogElement>('[data-follow-dialog]');
const followDialogTitle = followDialog?.querySelector<HTMLElement>('[data-follow-dialog-title]');
const followDialogStatus = followDialog?.querySelector<HTMLElement>('[data-follow-dialog-status]');
const followTypeAuthor = followDialog?.querySelector<HTMLInputElement>('[data-follow-type-author]');
const followTypeUser = followDialog?.querySelector<HTMLInputElement>('[data-follow-type-user]');
const confirmFollowButton = followDialog?.querySelector<HTMLButtonElement>('[data-confirm-follow]');
const cancelFollowButton = followDialog?.querySelector<HTMLButtonElement>('[data-cancel-follow]');

// Asks which follow types the reader wants for an author: stories ('author')
// or forum activity ('user'), or both. Resolves null on cancel or when neither
// box is checked. Without the dialog in the DOM, default to author-only,
// matching the pre-dialog behavior of the bundled author follow.
function promptAuthorFollowTypes(name: string): Promise<Array<'author' | 'user'> | null> {
  if (!followDialog) return Promise.resolve(['author']);
  return new Promise((resolve) => {
    let settled = false;
    const done = (choice: Array<'author' | 'user'> | null) => {
      if (settled) return;
      settled = true;
      confirmFollowButton?.removeEventListener('click', onConfirm);
      cancelFollowButton?.removeEventListener('click', onCancel);
      followDialog.removeEventListener('cancel', onEscape);
      resolve(choice);
    };
    const onConfirm = () => {
      const picked: Array<'author' | 'user'> = [];
      if (followTypeAuthor?.checked) picked.push('author');
      if (followTypeUser?.checked) picked.push('user');
      if (!picked.length) {
        if (followDialogStatus) followDialogStatus.textContent = 'Pick at least one, or cancel.';
        return;
      }
      followDialog.close();
      done(picked);
    };
    const onCancel = () => { followDialog.close(); done(null); };
    const onEscape = () => { done(null); };
    if (followDialogTitle) followDialogTitle.textContent = `Follow ${name}?`;
    if (followDialogStatus) followDialogStatus.textContent = '';
    if (followTypeAuthor) followTypeAuthor.checked = true;
    if (followTypeUser) followTypeUser.checked = true;
    confirmFollowButton?.addEventListener('click', onConfirm);
    cancelFollowButton?.addEventListener('click', onCancel);
    followDialog.addEventListener('cancel', onEscape);
    followDialog.showModal();
  });
}

// Germ DM buttons — the profile owner's com.germnetwork.declaration record
// says who may message them ("everyone" or only accounts they follow). For
// "usersIFollow" we check the owner's Bluesky graph for a follow of the
// signed-in viewer, then complete the messageMeUrl with [subject]+[viewer]
// DIDs in the fragment per the Germ spec (plus the "web" platform hint).
document.querySelectorAll<HTMLAnchorElement>('[data-germ-dm]').forEach((link) => {
  const subjectDid = link.dataset.germDid || '';
  if (!subjectDid) return;
  void (async () => {
    try {
      const response = await fetch(`/api/germ/declaration?did=${encodeURIComponent(subjectDid)}`, { cache: 'no-store' });
      if (!response.ok) return;
      const info = await response.json() as { available?: unknown; showButtonTo?: unknown; messageMeUrl?: unknown };
      if (!info.available || typeof info.messageMeUrl !== 'string' || typeof info.showButtonTo !== 'string') return;

      await oauthReady;
      const viewerDid = session?.did;
      if (viewerDid === subjectDid) return; // No DM button on your own profile.
      if (info.showButtonTo === 'none') return;
      if (info.showButtonTo === 'usersIFollow') {
        // Only people the profile owner follows may DM them. The public
        // Bluesky appview exposes the relationship check; signed-out viewers
        // can't prove a follow, so the button stays hidden.
        if (!viewerDid || viewerDid === subjectDid) return;
        let follows = false;
        try {
          const rel = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.graph.getRelationships?actor=${encodeURIComponent(subjectDid)}&others=${encodeURIComponent(viewerDid)}`);
          if (!rel.ok) return;
          const payload = await rel.json() as { relationships?: Array<{ did?: unknown; following?: unknown }> };
          const entry = Array.isArray(payload.relationships)
            ? payload.relationships.find((item) => item.did === viewerDid) || payload.relationships[0]
            : undefined;
          follows = Boolean(entry?.following);
        } catch {
          return;
        }
        if (!follows) return;
      }

      const url = new URL(info.messageMeUrl);
      if (!/^https?:$/.test(url.protocol)) return;
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/web`;
      url.hash = viewerDid ? `${subjectDid}+${viewerDid}` : subjectDid;
      link.href = url.toString();
      link.hidden = false;
    } catch { /* No declaration record or unreachable PDS — no button. */ }
  })();
});

document.querySelectorAll<HTMLElement>('[data-author-follow]').forEach((container) => {
  const button = container.querySelector<HTMLButtonElement>('[data-author-follow-button]');
  const status = container.querySelector<HTMLElement>('[data-author-follow-status]');
  const did = container.dataset.authorDid;
  const authorName = container.dataset.authorName || 'this author';
  const publication = container.dataset.publicationUri;
  const followCollection = 'app.bsky.graph.follow';
  const subscriptionCollection = 'site.standard.graph.subscription';
  // Authors carry their publication and follow with the full author bundle
  // (Bluesky follow + subscription); plain users have no publication and are
  // followed only for their forum activity.
  if (!button || !did) return;

  let followRecord: OwnRepoRecord | undefined;
  let subscriptionRecord: OwnRepoRecord | undefined;
  let coffeeAuthorFollow: OwnRepoRecord | undefined;
  let coffeeUserFollow: OwnRepoRecord | undefined;
  let followStateReady = false;
  button.disabled = true;
  const renderFollowState = () => {
    const followed = Boolean(coffeeAuthorFollow || coffeeUserFollow || (followRecord && subscriptionRecord));
    button.textContent = followed ? 'Following' : 'Follow';
    button.setAttribute('aria-pressed', String(followed));
  };
  const loadFollowState = async () => {
    await oauthReady;
    if (!session) {
      followStateReady = true;
      if (status) status.textContent = 'Sign in to follow this author on Bluesky and Coffee & Code.';
      return;
    }
    const activeDid = session.did;
    const [nextFollow, nextSubscription, nextCoffeeFollows] = await Promise.all([
      findOwnRepoRecord(followCollection, 'subject', did, activeDid),
      publication
        ? findOwnRepoRecord(subscriptionCollection, 'publication', publication, activeDid)
        : Promise.resolve(undefined),
      listOwnRepoCollection(FOLLOW_COLLECTION, activeDid).catch(() => []),
    ]);
    if (session?.did !== activeDid) return;
    followRecord = nextFollow;
    subscriptionRecord = nextSubscription;
    coffeeAuthorFollow = nextCoffeeFollows.find((record) => record.value.subject === did && record.value.type === 'author');
    coffeeUserFollow = nextCoffeeFollows.find((record) => record.value.subject === did && record.value.type === 'user');
    followStateReady = true;
    renderFollowState();
    if (status) status.textContent = '';
  };

  void loadFollowState().catch((error) => {
    console.error('Could not load author follow state:', error);
    if (status) status.textContent = error instanceof Error ? error.message : 'Could not load follow status.';
  }).finally(() => {
    button.disabled = false;
  });

  button.addEventListener('click', async () => {
    await oauthReady;
    if (!session) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }
    if (!followStateReady) {
      button.disabled = true;
      if (status) status.textContent = 'Checking your current follow status…';
      try {
        await loadFollowState();
      } catch (error) {
        if (status) status.textContent = error instanceof Error ? error.message : 'Could not check your follow status.';
        return;
      } finally {
        button.disabled = false;
      }
    }
    const activeDid = session.did;
    button.disabled = true;
    if (status) status.textContent = 'Updating your follows…';
    const shouldFollow = !(coffeeAuthorFollow || coffeeUserFollow || (followRecord && subscriptionRecord));
    let unfollowedOnBluesky = false;
    const compensations: Array<() => Promise<void>> = [];
    try {
      if (shouldFollow) {
        const pickedTypes: Array<'author' | 'user'> | null = publication
          ? await promptAuthorFollowTypes(authorName)
          : ['user'];
        if (!pickedTypes) {
          if (status) status.textContent = '';
          return;
        }
        if (pickedTypes.includes('author') && publication) {
          if (!coffeeAuthorFollow) {
            // Deterministic rkey: a same-type follow of one subject exists at
            // most once, so re-follows and double-clicks cannot duplicate it.
            const rkey = await recordKey(`author:${did}`, 'follow');
            const uri = await createFollowRecord(FOLLOW_COLLECTION, {
              $type: FOLLOW_COLLECTION,
              subject: did,
              type: 'author',
              createdAt: new Date().toISOString(),
            }, activeDid, rkey);
            compensations.push(() => deleteFollowRecord(FOLLOW_COLLECTION, uri, activeDid));
          }
          if (!followRecord) {
            const uri = await createFollowRecord(followCollection, {
              $type: followCollection,
              subject: did,
              createdAt: new Date().toISOString(),
            }, activeDid);
            compensations.push(() => deleteFollowRecord(followCollection, uri, activeDid));
          }
          if (!subscriptionRecord) {
            const uri = await createFollowRecord(subscriptionCollection, {
              $type: subscriptionCollection,
              publication,
            }, activeDid);
            compensations.push(() => deleteFollowRecord(subscriptionCollection, uri, activeDid));
          }
        }
        if (pickedTypes.includes('user') && !coffeeUserFollow) {
          const rkey = await recordKey(`user:${did}`, 'follow');
          const uri = await createFollowRecord(FOLLOW_COLLECTION, {
            $type: FOLLOW_COLLECTION,
            subject: did,
            type: 'user',
            createdAt: new Date().toISOString(),
          }, activeDid, rkey);
          compensations.push(() => deleteFollowRecord(FOLLOW_COLLECTION, uri, activeDid));
        }
      } else {
        const unfollowScope = publication
          ? await promptAuthorUnfollow(authorName)
          : ('site' as const);
        if (!unfollowScope) {
          if (status) status.textContent = '';
          return;
        }
        for (const coffeeFollow of [coffeeAuthorFollow, coffeeUserFollow]) {
          if (!coffeeFollow) continue;
          const oldCoffeeFollow = coffeeFollow;
          await deleteFollowRecord(FOLLOW_COLLECTION, oldCoffeeFollow.uri, activeDid);
          compensations.push(async () => {
            await createFollowRecord(FOLLOW_COLLECTION, {
              ...oldCoffeeFollow.value,
              $type: FOLLOW_COLLECTION,
            }, activeDid, recordKeyFromUri(oldCoffeeFollow.uri));
          });
        }
        if (subscriptionRecord) {
          const oldSubscription = subscriptionRecord;
          await deleteFollowRecord(subscriptionCollection, oldSubscription.uri, activeDid);
          compensations.push(async () => {
            await createFollowRecord(subscriptionCollection, {
              ...oldSubscription.value,
              $type: subscriptionCollection,
            }, activeDid);
          });
        }
        if (unfollowScope === 'both' && followRecord) {
          const oldFollow = followRecord;
          await deleteFollowRecord(followCollection, oldFollow.uri, activeDid);
          compensations.push(async () => {
            await createFollowRecord(followCollection, {
              ...oldFollow.value,
              $type: followCollection,
            }, activeDid);
          });
        }
        unfollowedOnBluesky = unfollowScope === 'both';
      }

      await loadFollowState();
      if (status) status.textContent = shouldFollow
        ? 'Following on Bluesky and Coffee & Code.'
        : unfollowedOnBluesky
          ? 'Unfollowed on Bluesky and Coffee & Code.'
          : 'Unfollowed on Coffee & Code; still following on Bluesky.';
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      for (const compensate of compensations.reverse()) {
        try {
          await compensate();
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      try {
        await loadFollowState();
      } catch (refreshError) {
        followStateReady = false;
        rollbackErrors.push(refreshError);
      }
      const message = error instanceof Error ? error.message : 'Could not update your follow.';
      if (status) {
        status.textContent = rollbackErrors.length
          ? `${message} The follow records may be out of sync; refresh and check your account.`
          : message;
      }
    } finally {
      button.disabled = false;
    }
  });
});

// Standalone publication subscribe: writes only a site.standard.graph.subscription
// record, without the Bluesky follow the author follow button bundles in.
document.querySelectorAll<HTMLElement>('[data-publication-subscribe]').forEach((container) => {
  const button = container.querySelector<HTMLButtonElement>('[data-publication-subscribe-button]');
  const status = container.querySelector<HTMLElement>('[data-publication-subscribe-status]');
  const publication = container.dataset.publicationUri;
  if (!button || !publication) return;
  const isNavSubscribe = container.hasAttribute('data-nav-subscribe');

  let subscriptionRecord: OwnRepoRecord | undefined;
  let subscribeStateReady = false;
  button.disabled = true;
  const renderSubscribeState = () => {
    const subscribed = isNavSubscribe ? subscribedToAllSitePublications() : Boolean(subscriptionRecord);
    container.dataset.subscriptionState = subscribed ? 'subscribed' : 'unsubscribed';
    button.textContent = subscribed ? 'Subscribed' : 'Subscribe';
    button.setAttribute('aria-pressed', String(subscribed));
    updateNavSubscribeVisibility();
  };
  const loadSubscribeState = async () => {
    await oauthReady;
    if (!session) {
      subscriptionRecord = undefined;
      subscribeStateReady = true;
      renderSubscribeState();
      if (status) status.textContent = 'Sign in to subscribe to this publication.';
      return;
    }
    const activeDid = session.did;
    if (!isNavSubscribe) {
      const next = await findOwnRepoRecord(subscriptionCollection, 'publication', publication, activeDid);
      if (session?.did !== activeDid) return;
      subscriptionRecord = next;
    }
    subscribeStateReady = true;
    renderSubscribeState();
    if (status) status.textContent = '';
  };

  void loadSubscribeState().catch((error) => {
    console.error('Could not load publication subscription state:', error);
    if (status) status.textContent = error instanceof Error ? error.message : 'Could not load subscription status.';
  }).finally(() => {
    button.disabled = false;
  });

  button.addEventListener('click', async () => {
    await oauthReady;
    if (!session) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }
    if (!subscribeStateReady) {
      button.disabled = true;
      if (status) status.textContent = 'Checking your subscription status…';
      try {
        await loadSubscribeState();
      } catch (error) {
        if (status) status.textContent = error instanceof Error ? error.message : 'Could not check your subscription status.';
        return;
      } finally {
        button.disabled = false;
      }
    }
    const activeDid = session.did;
    button.disabled = true;
    const shouldSubscribe = isNavSubscribe || !subscriptionRecord;
    if (status) status.textContent = shouldSubscribe ? 'Subscribing…' : 'Unsubscribing…';
    try {
      if (isNavSubscribe) {
        // The header action is site-wide: fill in every publication subscription
        // the reader is missing, then hide the action once all are present.
        const [publications, subscriptions] = await Promise.all([
          loadSitePublicationUris(),
          listPublicationSubscriptions(activeDid),
        ]);
        const existing = new Set(subscriptions.map((record) => record.publication));
        const missing = publications.filter((uri) => !existing.has(uri));
        if (missing.length) {
          if (status) {
            status.textContent = missing.length === 1
              ? 'Subscribing…'
              : `Subscribing to ${missing.length} publications…`;
          }
          for (const missingPublication of missing) {
            await createFollowRecord(subscriptionCollection, {
              $type: subscriptionCollection,
              publication: missingPublication,
            }, activeDid);
          }
        }
        await loadSubscribeState();
        void loadNavSubscriptionState(activeDid, true);
        if (status) {
          status.textContent = missing.length
            ? 'Subscribed to all publications.'
            : 'Already subscribed to all publications.';
        }
      } else {
        if (shouldSubscribe) {
          await createFollowRecord(subscriptionCollection, {
            $type: subscriptionCollection,
            publication,
          }, activeDid);
        } else if (subscriptionRecord) {
          await deleteFollowRecord(subscriptionCollection, subscriptionRecord.uri, activeDid);
        }
        await loadSubscribeState();
        void loadNavSubscriptionState(activeDid, true);
        if (status) status.textContent = shouldSubscribe
          ? 'Subscribed to this publication.'
          : 'Unsubscribed from this publication.';
      }
    } catch (error) {
      try {
        await loadSubscribeState();
        void loadNavSubscriptionState(activeDid, true);
      } catch { /* Keep the stale state; the error message below explains. */ }
      if (status) status.textContent = error instanceof Error ? error.message : 'Could not update your subscription.';
    } finally {
      button.disabled = false;
    }
  });
});

type ReadingPosition = { documentUri: string; y: number; f: number };
let latestReadingPosition: ReadingPosition | undefined;
let readingPositionWrite: Promise<void> | undefined;

type ViewRepoRecord = { uri: string; rkey: string; collection: string; value: Record<string, unknown> };

// Views are being renamed from cc.coffeencode.interact.view to cc.coffeencode.view.
// Reads merge both collections so unmigrated history and reading positions keep
// working; writes only go to the new collection.

async function loadReadingPosition(documentUri: string, did: string) {
  const allRecords = await listViewRecordsPage(did);
  const records = allRecords
    .filter((record) => record.value?.document === documentUri && Number.isInteger(record.value.progress)
      && Number.isInteger(record.value.scrollY) && typeof record.value.createdAt === 'string')
    .sort((a, b) => Date.parse(String(b.value?.createdAt)) - Date.parse(String(a.value?.createdAt)));
  const value = records[0]?.value;
  if (value && typeof value.progress === 'number' && typeof value.scrollY === 'number') {
    window.dispatchEvent(new CustomEvent('coffee-and-code-reading-position-loaded', { detail: { documentUri, y: value.scrollY, f: value.progress / 100 } }));
  }
}

// Views (including scroll-progress records, which are view records too) are
// throttled to one write per post per minute so an active reading session —
// or a quick reload — doesn't spam the repo.
const VIEW_WRITE_COOLDOWN_MS = 60_000;
const viewWriteKey = (documentUri: string) => `cc.view-write:${documentUri}`;
function viewWriteDue(documentUri: string) {
  try {
    const last = Number(window.sessionStorage.getItem(viewWriteKey(documentUri)) || '');
    return !Number.isFinite(last) || Date.now() - last >= VIEW_WRITE_COOLDOWN_MS;
  } catch {
    return true;
  }
}
function markViewWritten(documentUri: string) {
  try { window.sessionStorage.setItem(viewWriteKey(documentUri), String(Date.now())); } catch {}
}

async function saveReadingPosition(position: ReadingPosition) {
  await oauthReady;
  if (!session || position.documentUri !== latestReadingPosition?.documentUri) return;
  if (!viewWriteDue(position.documentUri)) return;
  const activeDid = session.did;
  const record = {
    $type: VIEW_COLLECTION,
    document: position.documentUri,
    createdAt: new Date().toISOString(),
    progress: Math.min(100, Math.max(0, Math.round(position.f * 100))),
    scrollY: Math.max(0, Math.round(position.y)),
    completed: position.f >= .95,
  };
  await repoRequest('com.atproto.repo.createRecord', { repo: activeDid, collection: VIEW_COLLECTION, record });
  markViewWritten(position.documentUri);
}

window.addEventListener('coffee-and-code-reading-position', (event) => {
  const detail = (event as CustomEvent<Partial<ReadingPosition>>).detail;
  if (!detail || typeof detail.documentUri !== 'string' || typeof detail.y !== 'number' || typeof detail.f !== 'number') return;
  latestReadingPosition = { documentUri: detail.documentUri, y: detail.y, f: Math.min(1, Math.max(0, detail.f)) };
  if (readingPositionWrite) return;
  readingPositionWrite = saveReadingPosition(latestReadingPosition).catch(() => undefined).finally(() => {
    readingPositionWrite = undefined;
  });
});

document.querySelectorAll<HTMLElement>('[data-view-subject]').forEach((container) => {
  const documentUri = container.dataset.viewSubject;
  if (!documentUri) return;

  void (async () => {
    await oauthReady;
    if (!session) return;
    latestReadingPosition = { documentUri, y: 0, f: 0 };
    // Load the saved position in parallel with the view write — the resume
    // toast must not depend on the write succeeding.
    const positionLoad = loadReadingPosition(documentUri, session.did).catch(() => undefined);
    try {
      if (viewWriteDue(documentUri)) {
        await repoRequest('com.atproto.repo.createRecord', {
          repo: session.did,
          collection: VIEW_COLLECTION,
          record: {
            $type: VIEW_COLLECTION,
            document: documentUri,
            createdAt: new Date().toISOString(),
          },
        });
        markViewWritten(documentUri);
      }
    } finally {
      await positionLoad;
    }

    window.setTimeout(async () => {
      try {
        const response = await fetch(`/api/reactions?subject=${encodeURIComponent(documentUri)}&_=${Date.now()}`, { cache: 'no-store' });
        if (!response.ok) return;
        const counts = await response.json() as { views: number };
        const viewCount = container.querySelector<HTMLElement>('[data-at-view-count]');
        if (viewCount) viewCount.textContent = Number(counts.views || 0).toLocaleString();
      } catch {
        // The normal count loader will retry on the next page view.
      }
    }, 2000);
  })().catch((error) => {
    const status = container.querySelector<HTMLElement>('.article-reactions__status');
    if (status) status.textContent = errorMessage(error);
  });
});

document.querySelectorAll<HTMLElement>('[data-reaction-subject]').forEach((container) => {
  const documentUri = container.dataset.reactionSubject;
  const status = container.querySelector<HTMLElement>('.article-reactions__status');
  if (!documentUri) return;

  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-reaction]'));
  let reactionActionVersion = 0;
  let ownReactionState: { liked: boolean; recommended: boolean; saved: boolean; likeCollection?: string; likeRkey?: string } | undefined;

  const setReactionActive = (target: HTMLButtonElement | null | undefined, active: boolean) => {
    if (!target) return;
    target.setAttribute('aria-pressed', String(active));
    const icon = target.querySelector('i');
    if (icon) {
      icon.classList.toggle('fa-solid', active);
      icon.classList.toggle('fa-regular', !active);
    }
  };

  const refreshReactionState = async () => {
    await oauthReady;
    if (!session) return;
    const version = reactionActionVersion;
    const state = await getOwnRecords(documentUri, session.did);
    if (version !== reactionActionVersion) return;
    ownReactionState = state;
    setReactionActive(container.querySelector<HTMLButtonElement>('[data-reaction="like"]'), state.liked);
  };

  const readLikeCount = () => {
    const count = container.querySelector<HTMLElement>('[data-reaction-count="like"]');
    const value = count?.textContent?.replace(/,/g, '').trim() || '';
    return /^\d+$/.test(value) ? Number(value) : undefined;
  };
  const writeLikeCount = (value: number) => {
    const count = container.querySelector<HTMLElement>('[data-reaction-count="like"]');
    if (count) count.textContent = Math.max(0, value).toLocaleString();
  };
  const refreshLikeCount = async (before: number | undefined, delta: number, version: number) => {
    const delays = [1200, 1800, 2600, 4000, 6000];
    const viewerQuery = session ? `&did=${encodeURIComponent(session.did)}` : '';
    for (const delay of delays) {
      await new Promise((resolve) => window.setTimeout(resolve, delay));
      if (version !== reactionActionVersion) return;
      try {
        const response = await fetch(`/api/reactions?subject=${encodeURIComponent(documentUri)}${viewerQuery}&_=${Date.now()}`, { cache: 'no-store' });
        if (!response.ok) continue;
        const counts = await response.json() as { likes?: number; liked?: boolean; likeCollection?: string; likeRkey?: string };
        // Re-verify the pressed state every pass — the merged site+Bluesky
        // like only counts once the backlink index has seen the record.
        if (typeof counts.liked === 'boolean' && ownReactionState) {
          ownReactionState = {
            ...ownReactionState,
            liked: counts.liked,
            likeCollection: counts.likeCollection,
            likeRkey: counts.likeRkey,
          };
          setReactionActive(container.querySelector<HTMLButtonElement>('[data-reaction="like"]'), counts.liked);
        }
        const observed = Number(counts.likes);
        if (!Number.isFinite(observed)) continue;
        if (before !== undefined && delta !== 0) {
          const indexed = delta > 0 ? observed >= before + delta : observed < before;
          if (!indexed) continue;
        }
        writeLikeCount(observed);
        return;
      } catch { /* Keep the optimistic count if the index is temporarily unavailable. */ }
    }
  };

  void refreshReactionState().catch((error) => {
    if (status) status.textContent = errorMessage(error);
  });

  buttons.forEach((button) => button.addEventListener('click', async () => {
    await oauthReady;
    if (!session) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }

    if (button.dataset.reaction !== 'like') return;
    const activeSession = session;
    const actionVersion = ++reactionActionVersion;

    const wasSelected = button.getAttribute('aria-pressed') === 'true';
    const nowSelected = !wasSelected;
    const priorReactionState = ownReactionState;
    const beforeCount = readLikeCount();
    const delta = nowSelected ? 1 : -1;

    // Optimistic update: show the reaction and count immediately so the
    // interface feels instant. The record is written in the background and
    // the change is reverted if that write fails.
    setReactionActive(button, nowSelected);
    if (beforeCount !== undefined) writeLikeCount(beforeCount + delta);
    if (status) {
      status.textContent = nowSelected ? 'You liked this post.' : 'Your like was removed.';
    }

    // Liking here also likes the publication's Bluesky post about the story —
    // an app.bsky.feed.like in the reader's own repo. It mirrors symmetrically:
    // unliking removes that record too. A Bluesky failure never fails the
    // site like, which has already been written.
    const mirrorBskyLike = async (liked: boolean) => {
      const postUri = container.dataset.bskyRepostUri;
      if (!postUri) return;
      try {
        const likes = await listOwnRepoCollection('app.bsky.feed.like', activeSession.did);
        const existing = likes.find((record) => {
          const subject = record.value.subject;
          return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
            && (subject as { uri?: unknown }).uri === postUri;
        });
        if (!liked) {
          if (!existing) return;
          await repoRequest('com.atproto.repo.deleteRecord', {
            repo: activeSession.did,
            collection: 'app.bsky.feed.like',
            rkey: recordKeyFromUri(existing.uri),
          });
          return;
        }
        if (existing) return;
        await repoRequest('com.atproto.repo.createRecord', {
          repo: activeSession.did,
          collection: 'app.bsky.feed.like',
          record: {
            $type: 'app.bsky.feed.like',
            subject: { uri: postUri, ...(container.dataset.bskyRepostCid ? { cid: container.dataset.bskyRepostCid } : {}) },
            createdAt: new Date().toISOString(),
          },
        });
      } catch (error) {
        console.warn('Could not mirror the like onto Bluesky:', error);
      }
    };

    void (async () => {
      const rkey = await recordKey(documentUri);
      const createdAt = new Date().toISOString();
      if (!nowSelected) {
        const collection = priorReactionState?.likeCollection || LINK_COLLECTION;
        const deleteRkey = priorReactionState?.likeRkey || rkey;
        await deletePostLikeRecord(activeSession.did, documentUri, collection, deleteRkey);
        await mirrorBskyLike(false);
        return;
      }
      // Use createRecord rather than putRecord: the interaction permission is
      // create/delete, while a PDS authorizes every putRecord as requiring both
      // create and update. The deterministic rkey already makes this one record
      // per account and story.
      await repoRequest('com.atproto.repo.createRecord', {
        repo: activeSession.did,
        collection: LINK_COLLECTION,
        rkey,
        record: { $type: LINK_COLLECTION, subject: { uri: documentUri }, createdAt },
      });
      try {
        const recommendationCollection = 'site.standard.graph.recommend';
        const current = await getOwnRecords(documentUri, activeSession.did);
        if (!current.recommended) {
          await repoRequest('com.atproto.repo.createRecord', {
            repo: activeSession.did,
            collection: recommendationCollection,
            rkey,
            record: {
              $type: recommendationCollection,
              document: documentUri,
              createdAt,
            },
          });
        }
      } catch (error) {
        // Recommendations are optional. The like itself has already been
        // saved, so this must not make the like appear to have failed.
        console.warn('Could not create an optional post recommendation:', error);
      }
      await mirrorBskyLike(true);
    })().then(() => {
      if (actionVersion !== reactionActionVersion) return;
      ownReactionState = {
        liked: nowSelected,
        recommended: Boolean(priorReactionState?.recommended),
        saved: Boolean(priorReactionState?.saved),
        ...(nowSelected ? { likeCollection: LINK_COLLECTION, likeRkey: undefined } : {}),
      };
      void refreshLikeCount(beforeCount, delta, actionVersion);
    }).catch((error) => {
      // The write failed: restore the previous button and count, but do not
      // pretend nothing happened. Readers need to know the reaction did not stick.
      if (actionVersion !== reactionActionVersion) return;
      setReactionActive(button, wasSelected);
      if (beforeCount !== undefined) writeLikeCount(beforeCount);
      if (status) status.textContent = `Your reaction was not saved. ${errorMessage(error)}`;
    });
  }));
});

document.querySelectorAll<HTMLButtonElement>('[data-reaction-subject] [data-save-post]').forEach((button) => {
  const container = button.closest<HTMLElement>('[data-reaction-subject]');
  const documentUri = container?.dataset.reactionSubject;
  const status = container?.querySelector<HTMLElement>('.article-reactions__status');
  if (!container || !documentUri) return;
  const updateCount = (count: number) => {
    const countNode = button.querySelector<HTMLElement>('[data-save-count]');
    if (countNode) countNode.textContent = Math.max(0, count).toLocaleString();
  };
  const readCount = () => {
    const value = button.querySelector<HTMLElement>('[data-save-count]')?.textContent?.replace(/,/g, '').trim() || '';
    return /^\d+$/.test(value) ? Number(value) : undefined;
  };

  void (async () => {
    await oauthReady;
    if (!session) return;
    const state = await getOwnRecords(documentUri, session.did);
    button.setAttribute('aria-pressed', String(state.saved));
    button.querySelector('i')?.classList.replace('fa-regular', state.saved ? 'fa-solid' : 'fa-regular');
    const label = button.childNodes[1];
    if (label) label.textContent = state.saved ? ' Saved ' : ' Save ';
  })().catch((error) => { if (status) status.textContent = errorMessage(error); });

  const renderSaved = (saved: boolean) => {
    button.setAttribute('aria-pressed', String(saved));
    button.querySelector('i')?.classList.replace(saved ? 'fa-regular' : 'fa-solid', saved ? 'fa-solid' : 'fa-regular');
    const label = button.childNodes[1];
    if (label) label.textContent = saved ? ' Saved ' : ' Save ';
  };

  let saveActionVersion = 0;
  button.addEventListener('click', async () => {
    await oauthReady;
    if (!session) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }
    const activeSession = session;
    const actionVersion = ++saveActionVersion;
    const wasSaved = button.getAttribute('aria-pressed') === 'true';
    const saved = !wasSaved;
    const beforeCount = readCount();

    // Optimistic update: show the saved state and bump the count right away,
    // then create or remove the record in the background. On failure, the
    // change is reverted.
    renderSaved(saved);
    if (beforeCount !== undefined) updateCount(beforeCount + (saved ? 1 : -1));
    if (status) status.textContent = saved ? 'Story saved to your account.' : 'Story removed from your saved posts.';

    void (async () => {
      const rkey = await recordKey(documentUri);
      if (wasSaved) {
        await deleteSaveRecord(activeSession.did, documentUri, rkey);
      } else {
        await repoRequest('com.atproto.repo.createRecord', {
          repo: activeSession.did,
          collection: 'cc.coffeencode.save',
          rkey,
          record: { $type: 'cc.coffeencode.save', target: { document: documentUri }, createdAt: new Date().toISOString() },
        });
      }
    })().then(() => {
      if (actionVersion !== saveActionVersion || beforeCount === undefined) return;
      void (async () => {
        for (const delay of [1200, 1800, 2600, 4000, 6000]) {
          await new Promise((resolve) => window.setTimeout(resolve, delay));
          if (actionVersion !== saveActionVersion) return;
          try {
            const response = await fetch(`/api/reactions?subject=${encodeURIComponent(documentUri)}&_=${Date.now()}`, { cache: 'no-store' });
            if (!response.ok) continue;
            const counts = await response.json() as { saves?: number };
            if (Number.isFinite(counts.saves) && (saved ? Number(counts.saves) >= beforeCount + 1 : Number(counts.saves) < beforeCount)) {
              updateCount(Number(counts.saves));
              break;
            }
          } catch { /* Keep the optimistic count if the index is temporarily unavailable. */ }
        }
      })();
    }).catch((error) => {
      // The write failed: restore the previous icon, label, and count, while
      // making clear that the save did not stick.
      if (actionVersion !== saveActionVersion) return;
      renderSaved(wasSaved);
      if (beforeCount !== undefined) updateCount(beforeCount);
      if (status) status.textContent = `The story was not saved. ${errorMessage(error)}`;
    });
  });
});

// Reposts boost the publication's earliest Bluesky post linking this story —
// a real app.bsky.feed.repost record in the reader's own repo. The button only
// unhides once a target post is known (the anonymous batch counts set
// data-bsky-repost-uri; this signed-in fetch covers viewer state too).
document.querySelectorAll<HTMLButtonElement>('[data-reaction-subject] [data-repost]').forEach((button) => {
  const container = button.closest<HTMLElement>('[data-reaction-subject]');
  const documentUri = container?.dataset.reactionSubject;
  const status = container?.querySelector<HTMLElement>('.article-reactions__status');
  if (!container || !documentUri) return;
  const countNode = button.querySelector<HTMLElement>('[data-repost-count]');
  const updateCount = (count: number) => { if (countNode) countNode.textContent = Math.max(0, count).toLocaleString(); };
  const readCount = () => {
    const value = countNode?.textContent?.replace(/,/g, '').trim() || '';
    return /^\d+$/.test(value) ? Number(value) : undefined;
  };
  let reposted = false;
  let repostRkey: string | undefined;
  const renderReposted = (active: boolean) => {
    button.setAttribute('aria-pressed', String(active));
    const label = button.childNodes[1];
    if (label) label.textContent = active ? ' Reposted ' : ' Repost ';
  };
  const applyTarget = (target: { uri?: string; cid?: string } | null | undefined) => {
    if (!target?.uri) return;
    container.dataset.bskyRepostUri = target.uri;
    container.dataset.bskyRepostCid = typeof target.cid === 'string' ? target.cid : '';
    button.hidden = false;
  };
  void (async () => {
    await oauthReady;
    const query = new URLSearchParams({ subject: documentUri });
    if (session) query.set('did', session.did);
    const response = await fetch(`/api/reactions?${query}`, { cache: 'no-store' });
    if (!response.ok) return;
    const counts = await response.json() as {
      reposts?: number; repostTarget?: { uri?: string; cid?: string } | null;
      reposted?: boolean; repostRkey?: string;
    };
    applyTarget(counts.repostTarget);
    if (Number.isFinite(Number(counts.reposts))) updateCount(Number(counts.reposts));
    reposted = Boolean(counts.reposted);
    repostRkey = typeof counts.repostRkey === 'string' ? counts.repostRkey : undefined;
    renderReposted(reposted);
  })().catch(() => undefined);

  let repostActionVersion = 0;
  button.addEventListener('click', async () => {
    await oauthReady;
    if (!session) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }
    const postUri = container.dataset.bskyRepostUri;
    if (!postUri) {
      if (status) status.textContent = 'No Bluesky post to repost yet.';
      return;
    }
    const activeSession = session;
    const actionVersion = ++repostActionVersion;
    const wasReposted = reposted;
    const next = !wasReposted;
    const beforeCount = readCount();

    // Optimistic update like the other reactions; the record write happens in
    // the background and the change reverts if it fails.
    reposted = next;
    renderReposted(next);
    if (beforeCount !== undefined) updateCount(beforeCount + (next ? 1 : -1));
    if (status) status.textContent = next ? 'You reposted this story on Bluesky.' : 'Your repost was removed.';

    void (async () => {
      if (wasReposted) {
        let rkey = repostRkey;
        if (!rkey || !/^[a-zA-Z0-9._~:-]+$/.test(rkey)) {
          const records = await listOwnRepoCollection('app.bsky.feed.repost', activeSession.did);
          const found = records.find((record) => {
            const subject = record.value.subject;
            return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
              && (subject as { uri?: unknown }).uri === postUri;
          });
          rkey = found ? recordKeyFromUri(found.uri) : undefined;
        }
        if (!rkey) throw new Error('Could not find your repost record. Reload the page and try again.');
        await repoRequest('com.atproto.repo.deleteRecord', {
          repo: activeSession.did,
          collection: 'app.bsky.feed.repost',
          rkey,
        });
        repostRkey = undefined;
      } else {
        const response = await repoRequest('com.atproto.repo.createRecord', {
          repo: activeSession.did,
          collection: 'app.bsky.feed.repost',
          record: {
            $type: 'app.bsky.feed.repost',
            subject: { uri: postUri, ...(container.dataset.bskyRepostCid ? { cid: container.dataset.bskyRepostCid } : {}) },
            createdAt: new Date().toISOString(),
          },
        });
        const result = await response.json() as { uri?: string };
        repostRkey = result.uri ? recordKeyFromUri(result.uri) : undefined;
      }
    })().then(() => {
      if (actionVersion !== repostActionVersion || beforeCount === undefined) return;
      void (async () => {
        // Re-check the viewer's repost state on every poll, not just the count:
        // the backlink index confirms the record exists before we trust it.
        const viewerQuery = `subject=${encodeURIComponent(documentUri)}&did=${encodeURIComponent(activeSession.did)}`;
        for (const delay of [1200, 1800, 2600, 4000, 6000]) {
          await new Promise((resolve) => window.setTimeout(resolve, delay));
          if (actionVersion !== repostActionVersion) return;
          try {
            const response = await fetch(`/api/reactions?${viewerQuery}&_=${Date.now()}`, { cache: 'no-store' });
            if (!response.ok) continue;
            const counts = await response.json() as { reposts?: number; reposted?: boolean; repostRkey?: string };
            reposted = Boolean(counts.reposted);
            repostRkey = typeof counts.repostRkey === 'string' ? counts.repostRkey : undefined;
            renderReposted(reposted);
            if (reposted !== next) continue; // The index has not caught up yet.
            if (Number.isFinite(counts.reposts) && (next ? Number(counts.reposts) >= beforeCount + 1 : Number(counts.reposts) < beforeCount)) {
              updateCount(Number(counts.reposts));
              break;
            }
            if (Number.isFinite(counts.reposts)) updateCount(Number(counts.reposts));
          } catch { /* Keep the optimistic state if the index is temporarily unavailable. */ }
        }
      })();
    }).catch((error) => {
      if (actionVersion !== repostActionVersion) return;
      reposted = wasReposted;
      renderReposted(wasReposted);
      if (beforeCount !== undefined) updateCount(beforeCount);
      const message = errorMessage(error);
      if (status) {
        status.textContent = /scope|permission|authorize/i.test(message)
          ? 'Your sign-in does not include Bluesky reposts yet. Sign out and sign in again to approve the updated access.'
          : `Your repost was not saved. ${message}`;
      }
    });
  });
});

function listIconNode(icon: string | undefined) {
  const span = document.createElement('span');
  span.className = 'list-icon';
  span.setAttribute('aria-hidden', 'true');
  if (icon && /^https:\/\//i.test(icon)) {
    const img = document.createElement('img');
    img.src = icon;
    img.alt = '';
    img.width = 40;
    img.height = 40;
    img.loading = 'lazy';
    span.append(img);
  } else if (icon) {
    span.classList.add('list-icon--emoji');
    span.textContent = icon;
  } else {
    const glyph = document.createElement('i');
    glyph.className = 'fa-solid fa-list';
    span.append(glyph);
  }
  return span;
}

export async function loadAccountLists(did: string) {
  if (!accountPage) return;
  const section = accountPage.querySelector<HTMLElement>('[data-account-lists]');
  const list = accountPage.querySelector<HTMLUListElement>('[data-lists-list]');
  const status = accountPage.querySelector<HTMLElement>('[data-lists-status]');
  const count = accountPage.querySelector<HTMLElement>('[data-lists-count]');
  const form = accountPage.querySelector<HTMLFormElement>('[data-list-form]');
  const formStatus = accountPage.querySelector<HTMLElement>('[data-list-form-status]');
  const formTitle = accountPage.querySelector<HTMLElement>('[data-list-form-title]');
  const submitButton = accountPage.querySelector<HTMLButtonElement>('[data-list-submit]');
  const cancelButton = accountPage.querySelector<HTMLButtonElement>('[data-list-cancel]');
  if (!section || !list || !status) return;

  let editingUri: string | undefined;
  const setFormMode = (editing: UserListSummary | undefined) => {
    editingUri = editing?.uri;
    if (formTitle) formTitle.textContent = editing ? `Edit “${editing.title}”` : 'Create a list';
    if (submitButton) submitButton.textContent = editing ? 'Save changes' : 'Create list';
    if (cancelButton) cancelButton.hidden = !editing;
    if (!editing) form?.reset();
    if (formStatus) formStatus.textContent = '';
  };
  cancelButton?.addEventListener('click', () => setFormMode(undefined));

  const renderLists = async () => {
    if (session?.did !== did) return;
    status.hidden = false;
    status.textContent = 'Loading your lists…';
    try {
      const lists = await window.coffeeAndCodeAuth?.getLists() || [];
      if (session?.did !== did) return;
      list.replaceChildren();
      lists.forEach((entry) => {
        const item = document.createElement('li');
        item.className = 'account-page__saved-item account-list-item';
        item.append(listIconNode(entry.icon));
        const body = document.createElement('div');
        body.className = 'account-list-item__body';
        const link = document.createElement('a');
        link.href = `/user/${encodeURIComponent(did)}/list/${encodeURIComponent(entry.rkey)}`;
        link.textContent = entry.title;
        body.append(link);
        if (entry.about) {
          const about = document.createElement('small');
          about.textContent = entry.about;
          body.append(about);
        }
        const created = document.createElement('small');
        created.textContent = `Created ${new Date(entry.createdAt).toLocaleDateString()}`;
        body.append(created);
        item.append(body);

        const actions = document.createElement('div');
        actions.className = 'account-list-item__actions';
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'account-page__remove-save';
        edit.innerHTML = '<i class="fa-solid fa-pen" aria-hidden="true"></i> Edit';
        edit.setAttribute('aria-label', `Edit the list ${entry.title}`);
        edit.addEventListener('click', () => {
          if (!form) return;
          const titleInput = form.elements.namedItem('title');
          const aboutInput = form.elements.namedItem('about');
          const iconInput = form.elements.namedItem('icon');
          if (titleInput instanceof HTMLInputElement) titleInput.value = entry.title;
          if (aboutInput instanceof HTMLTextAreaElement) aboutInput.value = entry.about || '';
          if (iconInput instanceof HTMLInputElement) iconInput.value = entry.icon || '';
          setFormMode(entry);
          form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          if (titleInput instanceof HTMLInputElement) titleInput.focus();
        });
        const share = document.createElement('button');
        share.type = 'button';
        share.className = 'account-page__remove-save';
        share.innerHTML = '<i class="fa-solid fa-link" aria-hidden="true"></i> Copy link';
        share.setAttribute('aria-label', `Copy share link for ${entry.title}`);
        share.addEventListener('click', async () => {
          const url = new URL(link.href, window.location.origin).toString();
          try {
            await navigator.clipboard.writeText(url);
            status.hidden = false;
            status.textContent = `Share link for “${entry.title}” copied to your clipboard.`;
          } catch {
            window.prompt('Copy this list link:', url);
          }
        });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'account-page__remove-save';
        remove.innerHTML = '<i class="fa-solid fa-trash-can" aria-hidden="true"></i> Delete';
        remove.setAttribute('aria-label', `Delete the list ${entry.title}`);
        remove.addEventListener('click', async () => {
          if (session?.did !== did || !window.coffeeAndCodeAuth) return;
          remove.disabled = true;
          status.hidden = false;
          status.textContent = `Deleting “${entry.title}”…`;
          try {
            await window.coffeeAndCodeAuth.deleteList(entry.uri);
            item.remove();
            if (count) count.textContent = list.children.length ? `${list.children.length} ${list.children.length === 1 ? 'list' : 'lists'}` : '';
            status.textContent = list.children.length
              ? `Deleted “${entry.title}”.`
              : 'You have no lists yet. Create one below.';
          } catch (error) {
            status.textContent = errorMessage(error);
            remove.disabled = false;
          }
        });
        actions.append(edit, share, remove);
        item.append(actions);
        list.append(item);
      });
      if (count) count.textContent = lists.length ? `${lists.length} ${lists.length === 1 ? 'list' : 'lists'}` : '';
      status.textContent = lists.length
        ? ''
        : 'You have no lists yet. Create one below.';
      status.hidden = Boolean(lists.length);
    } catch (error) {
      status.hidden = false;
      status.textContent = errorMessage(error);
    }
  };

  await renderLists();

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (session?.did !== did || !window.coffeeAndCodeAuth) return;
    const data = new FormData(form);
    const title = String(data.get('title') || '');
    const about = String(data.get('about') || '');
    const icon = String(data.get('icon') || '');
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submit) submit.disabled = true;
    const editing = editingUri;
    if (formStatus) formStatus.textContent = editing ? 'Saving your changes…' : 'Creating your list…';
    try {
      if (editing) {
        await window.coffeeAndCodeAuth.updateList(editing, { title, about, icon });
        setFormMode(undefined);
        if (formStatus) formStatus.textContent = 'List updated.';
      } else {
        const uri = await window.coffeeAndCodeAuth.createList({ title, about, icon });
        const rkey = uri.split('/').at(-1) || '';
        form.reset();
        if (formStatus) {
          const link = `/user/${encodeURIComponent(did)}/list/${encodeURIComponent(rkey)}`;
          formStatus.innerHTML = '';
          const text = document.createElement('span');
          text.textContent = 'List created. ';
          const anchor = document.createElement('a');
          anchor.href = link;
          anchor.textContent = 'Open the public page';
          formStatus.append(text, anchor);
        }
      }
      await renderLists();
    } catch (error) {
      if (formStatus) formStatus.textContent = errorMessage(error);
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}

// Story pages: "Add to list" opens a dialog of the reader's own lists.
document.querySelectorAll<HTMLButtonElement>('[data-reaction-subject] [data-add-to-list]').forEach((button) => {
  const container = button.closest<HTMLElement>('[data-reaction-subject]');
  const documentUri = container?.dataset.reactionSubject;
  const status = container?.querySelector<HTMLElement>('.article-reactions__status');
  const dialog = document.querySelector<HTMLDialogElement>('[data-list-dialog]');
  const dialogStatus = dialog?.querySelector<HTMLElement>('[data-list-dialog-status]');
  const dialogLists = dialog?.querySelector<HTMLUListElement>('[data-list-dialog-lists]');
  const dialogEmpty = dialog?.querySelector<HTMLElement>('[data-list-dialog-empty]');
  if (!container || !documentUri || !dialog || !dialogStatus || !dialogLists || !dialogEmpty) return;

  dialog.querySelector<HTMLButtonElement>('[data-list-dialog-close]')?.addEventListener('click', () => dialog.close());

  button.addEventListener('click', async () => {
    await oauthReady;
    if (!session || !window.coffeeAndCodeAuth) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }
    const did = session.did;
    dialogStatus.hidden = false;
    dialogStatus.textContent = 'Loading your lists…';
    dialogLists.replaceChildren();
    dialogEmpty.hidden = true;
    dialog.showModal();
    try {
      const lists = await window.coffeeAndCodeAuth.getListsWithMembership(documentUri);
      if (session?.did !== did) return;
      dialogLists.replaceChildren();
      lists.forEach((entry) => {
        const item = document.createElement('li');
        const label = document.createElement('label');
        label.className = 'list-dialog__list';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = entry.inList;
        const name = document.createElement('span');
        name.append(listIconNode(entry.icon), document.createTextNode(entry.title));
        label.append(checkbox, name);
        item.append(label);
        dialogLists.append(item);
        checkbox.addEventListener('change', async () => {
          checkbox.disabled = true;
          dialogStatus.hidden = false;
          dialogStatus.textContent = checkbox.checked
            ? `Adding to “${entry.title}”…`
            : `Removing from “${entry.title}”…`;
          try {
            await window.coffeeAndCodeAuth!.setListItem(entry.uri, documentUri, checkbox.checked);
            dialogStatus.textContent = checkbox.checked
              ? `Added to “${entry.title}”.`
              : `Removed from “${entry.title}”.`;
            if (status) {
              status.textContent = checkbox.checked
                ? `Story added to your list “${entry.title}”.`
                : `Story removed from your list “${entry.title}”.`;
            }
          } catch (error) {
            checkbox.checked = !checkbox.checked;
            dialogStatus.textContent = errorMessage(error);
          } finally {
            checkbox.disabled = false;
          }
        });
      });
      dialogEmpty.hidden = Boolean(lists.length);
      dialogStatus.hidden = true;
      dialogStatus.textContent = '';
    } catch (error) {
      dialogStatus.hidden = false;
      dialogStatus.textContent = errorMessage(error);
    }
  });
});

// Public list pages: enable owner controls (remove items, share link).
document.querySelectorAll<HTMLElement>('[data-list-page]').forEach((page) => {
  const ownerDid = page.dataset.listOwnerDid || '';
  const listUri = page.dataset.listUri || '';
  const status = page.querySelector<HTMLElement>('[data-list-status]');
  const share = page.querySelector<HTMLButtonElement>('[data-list-share]');
  const manage = page.querySelector<HTMLElement>('[data-list-manage]');
  const itemsList = page.querySelector<HTMLUListElement>('[data-list-items]');
  const empty = page.querySelector<HTMLElement>('[data-list-empty]');

  share?.addEventListener('click', async () => {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      if (status) status.textContent = 'List link copied to your clipboard.';
    } catch {
      window.prompt('Copy this list link:', url);
    }
  });

  void (async () => {
    await oauthReady;
    if (!session || session.did !== ownerDid || !listUriPattern.test(listUri)) return;
    manage?.removeAttribute('hidden');
    page.querySelectorAll<HTMLButtonElement>('[data-list-remove-item]').forEach((remove) => {
      remove.hidden = false;
      remove.addEventListener('click', async () => {
        if (session?.did !== ownerDid) return;
        const rkey = remove.dataset.itemRkey || '';
        const title = remove.dataset.itemTitle || 'story';

        if (!/^[a-zA-Z0-9._~:-]+$/.test(rkey)) return;
        remove.disabled = true;
        if (status) status.textContent = `Removing “${title}”…`;
        try {
          await repoRequest('com.atproto.repo.deleteRecord', {
            repo: ownerDid,
            collection: listItemCollection,
            rkey,
          });
          remove.closest('li')?.remove();
          if (status) status.textContent = `Removed “${title}” from this list.`;
          if (itemsList && !itemsList.children.length) {
            itemsList.hidden = true;
            if (empty) empty.hidden = false;
          }
        } catch (error) {
          if (status) status.textContent = errorMessage(error);
          remove.disabled = false;
        }
      });
    });
  })();
});

// Article share buttons: native Web Share API (when available) and copy link.
document.querySelectorAll<HTMLElement>('.article-share').forEach((shareSection) => {
  const status = shareSection.closest('.article-engagement')?.querySelector<HTMLElement>('.article-reactions__status');
  const title = shareSection.dataset.shareTitle || document.title;
  const url = shareSection.dataset.shareUrl || window.location.href;

  const nativeShare = shareSection.querySelector<HTMLButtonElement>('[data-share-native]');
  if (nativeShare && typeof navigator.share === 'function') {
    nativeShare.hidden = false;
    nativeShare.addEventListener('click', async () => {
      try {
        await navigator.share({ title, url });
        if (status) status.textContent = 'Thanks for sharing this story.';
      } catch (error) {
        if ((error as DOMException)?.name === 'AbortError') return;
        if (status) status.textContent = errorMessage(error);
      }
    });
  }

  // "Copy link" expands in place to a choice between the canonical URL and a
  // Privo short link. Short links are looked up or created server-side at
  // /api/shortlink so the API key never reaches the browser.
  const copyToggle = shareSection.querySelector<HTMLButtonElement>('[data-share-copy]');
  const copyPanel = shareSection.querySelector<HTMLElement>('[data-share-copy-panel]');
  const copyFull = shareSection.querySelector<HTMLButtonElement>('[data-share-copy-full]');
  const copyShort = shareSection.querySelector<HTMLButtonElement>('[data-share-copy-short]');

  const copyText = async (text: string, fallbackLabel: string) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      window.prompt(fallbackLabel, text);
      return false;
    }
  };

  if (copyToggle && copyPanel && copyFull && copyShort) {
    const setPanelOpen = (open: boolean) => {
      copyPanel.hidden = !open;
      copyToggle.setAttribute('aria-expanded', String(open));
    };
    copyToggle.addEventListener('click', () => {
      setPanelOpen(copyPanel.hidden);
    });
    document.addEventListener('click', (event) => {
      if (copyPanel.hidden || shareSection.contains(event.target as Node)) return;
      setPanelOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !copyPanel.hidden) {
        setPanelOpen(false);
        copyToggle.focus();
      }
    });

    copyFull.addEventListener('click', async () => {
      const copied = await copyText(url, 'Copy this story link:');
      if (copied && status) status.textContent = 'Story link copied to your clipboard.';
    });

    copyShort.addEventListener('click', async () => {
      copyShort.disabled = true;
      if (status) status.textContent = 'Getting the short link…';
      try {
        const response = await fetch(`/api/shortlink?path=${encodeURIComponent(window.location.pathname)}`);
        const data = await response.json() as { shortUrl?: string; error?: string };
        if (!response.ok || !data.shortUrl) {
          throw new Error(data.error || 'Could not get the short link.');
        }
        const copied = await copyText(data.shortUrl, 'Copy this short link:');
        if (copied && status) status.textContent = `Short link copied: ${data.shortUrl}`;
      } catch (error) {
        if (status) status.textContent = errorMessage(error);
      } finally {
        copyShort.disabled = false;
      }
    });
  } else {
    copyToggle?.addEventListener('click', async () => {
      const copied = await copyText(url, 'Copy this story link:');
      if (copied && status) status.textContent = 'Story link copied to your clipboard.';
    });
  }
});
