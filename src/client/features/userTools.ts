import {
  accountPage,
  blockUser,
  createTid,
  errorMessage,
  LEGACY_COMMENT_LIKE_COLLECTION,
  LINK_COLLECTION,
  listCollection,
  listItemCollection,
  listUriPattern,
  listOwnRepoCollection,
  oauthReady,
  PREFERENCES_COLLECTION,
  PREFERENCES_RKEY,
  readNotificationsMarker,
  recordKey,
  recordKeyFromUri,
  renderBlockManager,
  repoRequest,
  requireSession,
  safeReturnPath,
  session,
  siteApiFetch,
  unblockUser,
  validBlockDid,
  type AuthSession,
} from '../atproto-auth';
import { isMissingRecordResponse } from '../../lib/userProfile';

// Reader/author operations exposed through window.coffeeAndCodeAuth and the
// preferences panel. The auth entry keeps a small proxy facade; this module is
// fetched only when signed-in preferences or one of those operations is needed.

type ForumImageInput = { file: File; alt: string };
type ForumStrongRef = { uri: string; cid: string };
type UserListSummary = { uri: string; rkey: string; title: string; about?: string; icon?: string; createdAt: string };
type ListMembership = UserListSummary & { inList: boolean };
type ListInput = { title: string; about?: string; icon?: string };

async function listOwnForumVotes(activeSession: AuthSession) {
  const votes: Array<{ rkey: string; subjectUri: string; direction: 'up' | 'down'; createdAt: string }> = [];
  const uriPrefix = `at://${activeSession.did}/cc.coffeencode.forum.vote/`;
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const query = new URLSearchParams({
      repo: activeSession.did,
      collection: 'cc.coffeencode.forum.vote',
      limit: '100',
    });
    if (cursor) query.set('cursor', cursor);
    const response = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.listRecords?${query.toString()}`);
    if (!response.ok) throw new Error(`Could not load your forum votes (${response.status}).`);
    const page = await response.json() as {
      records?: Array<{ uri?: unknown; value?: { subject?: { uri?: unknown }; direction?: unknown; createdAt?: unknown } }>;
      cursor?: string;
    };
    for (const record of page.records || []) {
      const rkey = typeof record.uri === 'string' && record.uri.startsWith(uriPrefix)
        ? record.uri.slice(uriPrefix.length)
        : '';
      const direction = record.value?.direction;
      const createdAt = record.value?.createdAt;
      const subjectUri = record.value?.subject?.uri;
      if (/^[a-zA-Z0-9._~:-]+$/.test(rkey) && typeof subjectUri === 'string'
        && /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9._:-]+\/[a-zA-Z0-9._~:-]+$/.test(subjectUri)
        && (direction === 'up' || direction === 'down')
        && typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt))) {
        votes.push({ rkey, subjectUri, direction, createdAt });
      }
    }
    cursor = page.cursor;
    if (cursor && seenCursors.has(cursor)) throw new Error('The account provider returned a repeated forum vote cursor.');
    if (cursor) seenCursors.add(cursor);
    if (seenCursors.size > 1000) throw new Error('Your forum vote history is too large to load.');
  } while (cursor);
  return votes.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}


function ownListRkey(listUri: string, did: string) {
  const match = listUri.match(listUriPattern);
  if (!match || match[1] !== did) throw new Error('You can only change your own lists.');
  return match[2];
}

async function listOwnLists(did: string): Promise<UserListSummary[]> {
  const lists: UserListSummary[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const query = new URLSearchParams({ repo: did, collection: listCollection, limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const response = await repoRequest(`com.atproto.repo.listRecords?${query}`);
    const page = await response.json() as {
      records?: Array<{ uri?: unknown; value?: { title?: unknown; about?: unknown; icon?: unknown; createdAt?: unknown } }>;
      cursor?: unknown;
    };
    for (const record of page.records || []) {
      const value = record.value;
      if (typeof record.uri !== 'string' || !listUriPattern.test(record.uri)) continue;
      const title = typeof value?.title === 'string' ? value.title.trim() : '';
      const createdAt = value?.createdAt;
      if (!title || title.length > 600 || typeof createdAt !== 'string'
        || !Number.isFinite(Date.parse(createdAt))) continue;
      const icon = typeof value?.icon === 'string' ? value.icon.trim() : '';
      const about = typeof value?.about === 'string' ? value.about.trim() : '';
      lists.push({
        uri: record.uri,
        rkey: record.uri.split('/').at(-1) || '',
        title,
        ...(about ? { about } : {}),
        ...(icon && (icon.length <= 8 || /^https:\/\//i.test(icon)) ? { icon } : {}),
        createdAt,
      });
    }
    if (typeof page.cursor !== 'string' || !page.cursor || seenCursors.has(page.cursor)) break;
    seenCursors.add(page.cursor);
    if (seenCursors.size > 100) break;
    cursor = page.cursor;
  } while (cursor);
  return lists.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

type OwnListItem = { uri: string; rkey: string; collection: string; list: string; document: string };

async function listOwnListItems(did: string): Promise<OwnListItem[]> {
  const items: OwnListItem[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const query = new URLSearchParams({ repo: did, collection: listItemCollection, limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const response = await repoRequest(`com.atproto.repo.listRecords?${query}`);
    const page = await response.json() as {
      records?: Array<{ uri?: unknown; value?: { list?: unknown; document?: unknown } }>;
      cursor?: unknown;
    };
    for (const record of page.records || []) {
      if (typeof record.uri !== 'string' || !record.uri.startsWith(`at://${did}/`)
        || typeof record.value?.list !== 'string' || !listUriPattern.test(record.value.list)
        || typeof record.value?.document !== 'string' || !record.value.document.startsWith('at://')) continue;
      items.push({
        uri: record.uri,
        rkey: record.uri.split('/').at(-1) || '',
        collection: listItemCollection,
        list: record.value.list,
        document: record.value.document,
      });
    }
    if (typeof page.cursor !== 'string' || !page.cursor || seenCursors.has(page.cursor)) break;
    seenCursors.add(page.cursor);
    if (seenCursors.size > 100) break;
    cursor = page.cursor;
  } while (cursor);
  return items;
}

async function listItemKey(listUri: string, documentUri: string) {
  return recordKey(`${listUri} ${documentUri}`, 'item');
}

const preferencesSection = document.querySelector<HTMLElement>('[data-preferences]');
const preferencesStatus = preferencesSection?.querySelector<HTMLElement>('[data-preferences-status]');
const preferencesFontSize = preferencesSection?.querySelector<HTMLInputElement>('[data-pref-font-size]');
const preferencesFontSizeOutput = preferencesSection?.querySelector<HTMLOutputElement>('[data-pref-font-size-output]');
let readerPreferencesDid: string | undefined;
let preferencesSaveTimer: number | undefined;
let preferencesSaveQueue: Promise<void> = Promise.resolve();
// Latest known preferences record, in full. Appearance and notification
// settings share this record, so every write merges into this copy instead of
// rewriting only the fields that panel knows about.
let preferencesRecordDid: string | undefined;
let preferencesRecordValue: Record<string, unknown> = {};

function setPreferencesStatus(message: string) {
  if (preferencesStatus) preferencesStatus.textContent = message;
}

function syncPreferencesForm() {
  if (!preferencesSection) return;
  const prefs = window.coffeeAndCodePreferences?.get();
  if (!prefs) return;
  preferencesSection.querySelectorAll<HTMLInputElement>('input[name="pref-theme"]').forEach((input) => {
    input.checked = input.value === prefs.theme;
  });
  preferencesSection.querySelectorAll<HTMLInputElement>('input[name="pref-ui-font"]').forEach((input) => {
    input.checked = input.value === prefs.uiFont;
  });
  preferencesSection.querySelectorAll<HTMLInputElement>('input[name="pref-font"]').forEach((input) => {
    input.checked = input.value === prefs.postFont;
  });
  const size = prefs.postFontSize ?? 19;
  if (preferencesFontSize) preferencesFontSize.value = String(size);
  if (preferencesFontSizeOutput) preferencesFontSizeOutput.textContent = `${size}px`;
}

function readPreferencesForm(): { theme?: unknown; uiFont?: unknown; postFont?: unknown; postFontSize?: unknown } {
  return {
    theme: preferencesSection?.querySelector<HTMLInputElement>('input[name="pref-theme"]:checked')?.value,
    uiFont: preferencesSection?.querySelector<HTMLInputElement>('input[name="pref-ui-font"]:checked')?.value,
    postFont: preferencesSection?.querySelector<HTMLInputElement>('input[name="pref-font"]:checked')?.value,
    postFontSize: preferencesFontSize ? Number(preferencesFontSize.value) : undefined,
  };
}

async function fetchPreferencesRecord(did: string): Promise<Record<string, unknown>> {
  const query = new URLSearchParams({ repo: did, collection: PREFERENCES_COLLECTION, rkey: PREFERENCES_RKEY });
  const response = await requireSession().fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query.toString()}`);
  if (response.ok) {
    const result = await response.json() as { value?: Record<string, unknown> };
    if (result.value && result.value.$type !== PREFERENCES_COLLECTION) {
      throw new Error('Your preferences record has an unexpected record type.');
    }
    return result.value && typeof result.value === 'object' && !Array.isArray(result.value) ? result.value : {};
  }
  const payload = await response.json().catch(() => null) as { error?: string; message?: string } | null;
  if (isMissingRecordResponse(response.status, payload)) return {};
  if (response.status === 401 || response.status === 403) {
    throw new Error('Your account needs updated preferences permissions. Sign out, then sign in again and approve the requested permissions.');
  }
  throw new Error([payload?.error, payload?.message].filter(Boolean).join(': ') || `Could not load your preferences (${response.status}).`);
}

// Serialized read-modify-write on the shared preferences record. The mutate
// callback runs inside the queue against the freshest cached copy, so writes
// from different panels compound instead of overwriting each other.
function writePreferencesRecord(did: string, mutate: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  const run = preferencesSaveQueue.then(async () => {
    if (session?.did !== did) return;
    if (preferencesRecordDid !== did) {
      preferencesRecordValue = await fetchPreferencesRecord(did);
      preferencesRecordDid = did;
    }
    const record: Record<string, unknown> = {
      ...preferencesRecordValue,
      ...mutate(preferencesRecordValue),
      $type: PREFERENCES_COLLECTION,
      updatedAt: new Date().toISOString(),
    };
    await repoRequest('com.atproto.repo.putRecord', {
      repo: did,
      collection: PREFERENCES_COLLECTION,
      rkey: PREFERENCES_RKEY,
      record,
    });
    preferencesRecordValue = record;
  });
  // A failed write rejects the caller's promise but must not poison the
  // queue, or every later save would silently never run.
  preferencesSaveQueue = run.catch(() => {});
  return run;
}

function schedulePreferencesSave(did: string) {
  window.clearTimeout(preferencesSaveTimer);
  preferencesSaveTimer = window.setTimeout(() => {
    void (async () => {
      if (session?.did !== did) return;
      const active = window.coffeeAndCodePreferences?.get();
      if (!active) return;
      setPreferencesStatus('Saving your appearance…');
      try {
        await writePreferencesRecord(did, () => {
          const patch: Record<string, unknown> = {
            theme: active.theme,
            uiFont: active.uiFont,
            postFont: active.postFont,
          };
          if (active.postFontSize !== undefined) patch.postFontSize = active.postFontSize;
          return patch;
        });
        if (session?.did !== did) return;
        setPreferencesStatus('Appearance saved.');
      } catch (error) {
        setPreferencesStatus(errorMessage(error));
      }
    })();
  }, 500);
}

if (preferencesSection) {
  preferencesSection.querySelectorAll<HTMLInputElement>('input[name="pref-theme"], input[name="pref-ui-font"], input[name="pref-font"]').forEach((input) => {
    input.addEventListener('change', () => {
      const did = session?.did;
      window.coffeeAndCodePreferences?.apply(readPreferencesForm());
      if (did) schedulePreferencesSave(did);
    });
  });
  preferencesFontSize?.addEventListener('input', () => {
    if (preferencesFontSizeOutput) preferencesFontSizeOutput.textContent = `${preferencesFontSize.value}px`;
    const did = session?.did;
    window.coffeeAndCodePreferences?.apply(readPreferencesForm());
    if (did) schedulePreferencesSave(did);
  });
}
syncPreferencesForm();

// --- Notification settings (stored in cc.coffeencode.preferences) -------------

type NotificationTopics = {
  comments: boolean;
  replies: boolean;
  likes: boolean;
  saves: boolean;
  reads: boolean;
  newPosts: boolean;
  follows: boolean;
};
const NOTIFICATION_TOPIC_KEYS: Array<keyof NotificationTopics> = ['comments', 'replies', 'likes', 'saves', 'reads', 'newPosts', 'follows'];
const notificationSettingsSection = document.querySelector<HTMLElement>('[data-notification-settings]');
const notificationSettingsStatus = notificationSettingsSection?.querySelector<HTMLElement>('[data-notification-settings-status]');
const notificationTopicInputs = [...(notificationSettingsSection?.querySelectorAll<HTMLInputElement>('[data-notification-topic]') || [])];
let notificationSettingsSaveTimer: number | undefined;

function normalizeNotificationTopics(value: unknown): NotificationTopics {
  const input = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const pick = (key: keyof NotificationTopics) => typeof input[key] === 'boolean' ? input[key] as boolean : true;
  return { comments: pick('comments'), replies: pick('replies'), likes: pick('likes'), saves: pick('saves'), reads: pick('reads'), newPosts: pick('newPosts'), follows: pick('follows') };
}

function setNotificationSettingsStatus(message: string) {
  if (notificationSettingsStatus) notificationSettingsStatus.textContent = message;
}

function syncNotificationSettingsForm(recordValue: Record<string, unknown>) {
  if (!notificationSettingsSection) return;
  const topics = normalizeNotificationTopics(recordValue.notifications);
  for (const input of notificationTopicInputs) {
    const key = input.dataset.notificationTopic as keyof NotificationTopics | undefined;
    if (key && NOTIFICATION_TOPIC_KEYS.includes(key)) input.checked = topics[key];
  }
}

function readNotificationTopicsForm(): NotificationTopics {
  const topics = normalizeNotificationTopics(undefined);
  for (const input of notificationTopicInputs) {
    const key = input.dataset.notificationTopic as keyof NotificationTopics | undefined;
    if (key && NOTIFICATION_TOPIC_KEYS.includes(key)) topics[key] = input.checked;
  }
  return topics;
}

if (notificationSettingsSection && notificationTopicInputs.length) {
  notificationTopicInputs.forEach((input) => {
    input.addEventListener('change', () => {
      const did = session?.did;
      if (!did) return;
      window.clearTimeout(notificationSettingsSaveTimer);
      notificationSettingsSaveTimer = window.setTimeout(() => {
        void (async () => {
          if (session?.did !== did) return;
          const topics = readNotificationTopicsForm();
          setNotificationSettingsStatus('Saving your notification settings…');
          try {
            await writePreferencesRecord(did, () => ({ notifications: topics }));
            if (session?.did !== did) return;
            setNotificationSettingsStatus('Notification settings saved.');
          } catch (error) {
            setNotificationSettingsStatus(errorMessage(error));
          }
        })();
      }, 500);
    });
  });
}

export async function loadReaderPreferences(did: string) {
  if (readerPreferencesDid === did) return;
  try {
    const value = await fetchPreferencesRecord(did);
    if (session?.did !== did) return;
    readerPreferencesDid = did;
    if (preferencesRecordDid !== did) {
      preferencesRecordDid = did;
      preferencesRecordValue = value;
    }
    window.coffeeAndCodePreferences?.apply(preferencesRecordValue);
    syncPreferencesForm();
    syncNotificationSettingsForm(preferencesRecordValue);
  } catch (error) {
    setPreferencesStatus(errorMessage(error));
    setNotificationSettingsStatus(errorMessage(error));
  }
}

export const userTools = {
  getDid: async () => {
    await oauthReady;
    return session?.did;
  },
  fetchSiteApi: async (input: RequestInfo | URL, init: RequestInit = {}) => {
    await oauthReady;
    return siteApiFetch(input, init);
  },
  getNotificationsReadAt: async () => {
    await oauthReady;
    const marker = await readNotificationsMarker();
    return marker.lastRead;
  },
  markNotificationsRead: async () => {
    await oauthReady;
    const activeSession = requireSession();
    const marker = await readNotificationsMarker();
    const lastRead = new Date().toISOString();
    const record = { $type: 'cc.coffeencode.notifications.read', lastRead };
    if (marker.exists) {
      await repoRequest('com.atproto.repo.putRecord', {
        repo: activeSession.did,
        collection: 'cc.coffeencode.notifications.read',
        rkey: 'self',
        record,
      });
    } else {
      await repoRequest('com.atproto.repo.createRecord', {
        repo: activeSession.did,
        collection: 'cc.coffeencode.notifications.read',
        rkey: 'self',
        record,
      });
    }
    return lastRead;
  },
  getFeedSkeleton: async (cursor?: string | null) => {
    await oauthReady;
    if (!session) return undefined;
    const query = new URLSearchParams({
      feed: 'at://did:plc:z7hzwpuv5ytin56wecfxa4mx/app.bsky.feed.generator/following',
      limit: '20',
    });
    if (cursor) query.set('cursor', cursor);
    const response = await session.fetchHandler(`/xrpc/app.bsky.feed.getFeedSkeleton?${query.toString()}`, {
      headers: {
        Accept: 'application/json',
        'atproto-proxy': 'did:web:feed.coffeencode.cc#bsky_fg',
      },
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new Error('Your sign-in needs feed access. Sign out and sign in again to approve the updated access, then reload this page.');
      }
      throw new Error('Your personalized feed could not be loaded. Please try again shortly.');
    }
    return await response.json();
  },
  blockUser: async (did: string, alsoOnBluesky: boolean) => {
    await oauthReady;
    await blockUser(did, alsoOnBluesky);
  },
  unblockUser: async (did: string) => {
    await oauthReady;
    await unblockUser(did);
  },
  createComment: async (record: { subject: { uri: string }; reply?: { parent: { uri: string } }; text: string; facets?: unknown[]; createdAt: string }) => {
    await oauthReady;
    const activeSession = requireSession();
    await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: 'cc.coffeencode.comment',
      record: { $type: 'cc.coffeencode.comment', ...record },
    });
  },
  editComment: async (uri: string, record: { subject: { uri: string }; reply?: { parent: { uri: string } }; text: string; facets?: unknown[]; createdAt: string }) => {
    await oauthReady;
    const activeSession = requireSession();
    const match = uri.match(/^at:\/\/(did:[^/]+)\/([^/]+)\/([^/]+)$/);
    if (!match || match[1] !== activeSession.did || match[2] !== 'cc.coffeencode.comment') {
      throw new Error('You can only edit your own comments.');
    }
    await repoRequest('com.atproto.repo.putRecord', {
      repo: activeSession.did,
      collection: match[2],
      rkey: match[3],
      record: { $type: 'cc.coffeencode.comment', ...record },
    });
  },
  deleteComment: async (uri: string) => {
    await oauthReady;
    const activeSession = requireSession();
    const match = uri.match(/^at:\/\/(did:[^/]+)\/([^/]+)\/([^/]+)$/);
    if (!match || match[1] !== activeSession.did || match[2] !== 'cc.coffeencode.comment') {
      throw new Error('You can only delete your own comments.');
    }
    await repoRequest('com.atproto.repo.deleteRecord', { repo: activeSession.did, collection: match[2], rkey: match[3] });
  },
  toggleCommentLike: async (commentUri: string, isLiked: boolean, likeRkey?: string, likeCollection?: string) => {
    await oauthReady;
    const activeSession = requireSession();
    const collection = likeCollection === LEGACY_COMMENT_LIKE_COLLECTION ? LEGACY_COMMENT_LIKE_COLLECTION : LINK_COLLECTION;
    if (!/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/cc\.coffeencode\.comment\/[a-zA-Z0-9._~:-]+$/.test(commentUri)) {
      throw new Error('This comment link is invalid.');
    }
    if (isLiked) {
      let rkey = likeRkey;
      let recordCollection = collection;
      if (!rkey || !/^[a-zA-Z0-9._~:-]+$/.test(rkey)) {
        const records = await listOwnRepoCollection(recordCollection, activeSession.did);
        const found = records.find((record) => {
          const subject = record.value.subject;
          return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
            && (subject as { uri?: unknown }).uri === commentUri;
        });
        rkey = found ? recordKeyFromUri(found.uri) : undefined;
      }
      if (!rkey) {
        // A like created before the migration lives in the legacy collection.
        // Look there before giving up so declining the migration dialog does not
        // trap the reader in a permanently liked state.
        const legacyRecords = await listOwnRepoCollection(LEGACY_COMMENT_LIKE_COLLECTION, activeSession.did);
        const found = legacyRecords.find((record) => {
          const subject = record.value.subject;
          return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
            && (subject as { uri?: unknown }).uri === commentUri;
        });
        if (found) {
          rkey = recordKeyFromUri(found.uri);
          recordCollection = LEGACY_COMMENT_LIKE_COLLECTION;
        }
      }
      if (!rkey) throw new Error('Could not find your comment-like record. Refresh the comments and try again.');
      try {
        await repoRequest('com.atproto.repo.deleteRecord', { repo: activeSession.did, collection: recordCollection, rkey });
      } catch (error) {
        let removed = false;
        for (const candidateCollection of [LINK_COLLECTION, LEGACY_COMMENT_LIKE_COLLECTION]) {
          const records = await listOwnRepoCollection(candidateCollection, activeSession.did).catch(() => []);
          const found = records.find((record) => {
            const subject = record.value.subject;
            return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
              && (subject as { uri?: unknown }).uri === commentUri;
          });
          if (!found) continue;
          await repoRequest('com.atproto.repo.deleteRecord', {
            repo: activeSession.did,
            collection: candidateCollection,
            rkey: recordKeyFromUri(found.uri),
          });
          removed = true;
          break;
        }
        if (!removed) throw error;
      }
      return undefined;
    }
    const rkey = await recordKey(commentUri, 'comment');
    const response = await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: LINK_COLLECTION,
      rkey,
      record: { $type: LINK_COLLECTION, subject: { uri: commentUri }, createdAt: new Date().toISOString() },
    });
    const result = await response.json() as { uri?: string };
    const match = result.uri?.match(/^at:\/\/[^/]+\/cc\.coffeencode\.link\/([a-zA-Z0-9._~:-]+)$/);
    if (match?.[1] !== rkey) throw new Error('Your like was created, but its record key could not be confirmed. Refresh the comments before changing it.');
    return rkey;
  },
  toggleBskyLike: async (postUri: string, postCid: string | undefined, isLiked: boolean, likeRkey?: string) => {
    await oauthReady;
    const activeSession = requireSession();
    if (!/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/app\.bsky\.feed\.post\/[a-zA-Z0-9._~:-]+$/.test(postUri)) {
      throw new Error('This Bluesky post link is invalid.');
    }
    const collection = 'app.bsky.feed.like';
    if (isLiked) {
      let rkey = likeRkey;
      if (!rkey || !/^[a-zA-Z0-9._~:-]+$/.test(rkey)) {
        // Fall back to scanning the reader's own like records when the page
        // did not return an rkey (e.g. stale cache or a deleted record).
        const records = await listOwnRepoCollection(collection, activeSession.did);
        const found = records.find((record) => {
          const subject = record.value.subject;
          return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
            && (subject as { uri?: unknown }).uri === postUri;
        });
        rkey = found ? recordKeyFromUri(found.uri) : undefined;
      }
      if (!rkey) throw new Error('Could not find your Bluesky like record. Refresh the comments and try again.');
      try {
        await repoRequest('com.atproto.repo.deleteRecord', { repo: activeSession.did, collection, rkey });
      } catch (error) {
        const message = errorMessage(error);
        if (/scope|permission|authorize/i.test(message)) {
          throw new Error('Your sign-in does not include Bluesky likes yet. Sign out and sign in again to approve the updated access.');
        }
        throw error;
      }
      return undefined;
    }
    try {
      const response = await repoRequest('com.atproto.repo.createRecord', {
        repo: activeSession.did,
        collection,
        record: {
          $type: collection,
          subject: { uri: postUri, ...(postCid ? { cid: postCid } : {}) },
          createdAt: new Date().toISOString(),
        },
      });
      const result = await response.json() as { uri?: string };
      return result.uri ? recordKeyFromUri(result.uri) : undefined;
    } catch (error) {
      const message = errorMessage(error);
      if (/scope|permission|authorize/i.test(message)) {
        throw new Error('Your sign-in does not include Bluesky likes yet. Sign out and sign in again to approve the updated access.');
      }
      throw error;
    }
  },
  createBskyReply: async (input: { text: string; parent: { uri: string; cid?: string }; root: { uri: string; cid?: string }; images?: Array<{ file: File; alt: string }>; facets?: Array<{ index: { byteStart: number; byteEnd: number }; features: Array<Record<string, unknown>> }> }) => {
    await oauthReady;
    const activeSession = requireSession();
    const postUriPattern = /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/app\.bsky\.feed\.post\/[a-zA-Z0-9._~:-]+$/;
    const text = input.text.trim();
    const images = input.images ?? [];
    if (images.length > 4) throw new Error('A Bluesky reply can contain at most 4 images.');
    if ((!text || text.length > 3000) && !images.length) throw new Error('Reply text is required.');
    if (text.length > 3000) throw new Error('Reply text must be 3,000 characters or fewer.');
    if (!postUriPattern.test(input.parent.uri) || !postUriPattern.test(input.root.uri)) {
      throw new Error('This Bluesky thread link is invalid.');
    }
    let embed: { $type: string; images: Array<{ image: unknown; alt: string }> } | undefined;
    if (images.length) {
      // Images live as blobs in the reader's own repo — the same uploadBlob
      // grant forum images use. Bluesky caps feed images at 1 MB.
      const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
      const uploaded = [];
      for (const { file, alt } of images) {
        if (!allowedTypes.has(file.type) || file.size > 1_000_000) {
          throw new Error('Bluesky images must be PNG, JPEG, WebP, or GIF files no larger than 1 MB.');
        }
        const response = await activeSession.fetchHandler('/xrpc/com.atproto.repo.uploadBlob', {
          method: 'POST',
          headers: { 'Content-Type': file.type },
          body: file,
        });
        if (!response.ok) {
          const payload = await response.json().catch(() => undefined) as { error?: string; message?: string } | undefined;
          const detail = [payload?.error, payload?.message].filter(Boolean).join(': ');
          if (/scope|permission|authorize/i.test(detail)) {
            throw new Error('Your sign-in does not include image uploads yet. Sign out and sign in again to approve the updated access.');
          }
          throw new Error(detail || `Image upload failed (${response.status}).`);
        }
        const payload = await response.json() as { blob?: unknown };
        if (!payload.blob || typeof payload.blob !== 'object') {
          throw new Error('The account provider did not return the uploaded image blob.');
        }
        uploaded.push({ image: payload.blob, alt: alt.trim().slice(0, 1000) });
      }
      embed = { $type: 'app.bsky.embed.images', images: uploaded };
    }
    try {
      // A Bluesky reply is just an app.bsky.feed.post record whose reply field
      // carries the thread root and direct parent as strong refs.
      await repoRequest('com.atproto.repo.createRecord', {
        repo: activeSession.did,
        collection: 'app.bsky.feed.post',
        record: {
          $type: 'app.bsky.feed.post',
          text,
          ...(Array.isArray(input.facets) && input.facets.length ? { facets: input.facets } : {}),
          reply: {
            root: { uri: input.root.uri, ...(input.root.cid ? { cid: input.root.cid } : {}) },
            parent: { uri: input.parent.uri, ...(input.parent.cid ? { cid: input.parent.cid } : {}) },
          },
          ...(embed ? { embed } : {}),
          createdAt: new Date().toISOString(),
          via: 'Coffee & Code Web App',
        },
      });
    } catch (error) {
      const message = errorMessage(error);
      if (/scope|permission|authorize/i.test(message)) {
        throw new Error('Your sign-in does not include posting to Bluesky yet. Sign out and sign in again to approve the updated access.');
      }
      throw error;
    }
  },
  createForumPost: async (forumUri: string, title: string, content: string, tags: string[], images: ForumImageInput[]) => {
    await oauthReady;
    const activeSession = requireSession();
    const uploadedImages = await uploadForumImages(images, activeSession);
    await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: 'cc.coffeencode.forum.post',
      record: {
        $type: 'cc.coffeencode.forum.post',
        forum: forumUri,
        title: title.trim(),
        content,
        ...(tags.length ? { tags } : {}),
        ...(uploadedImages.length ? { images: uploadedImages } : {}),
        createdAt: new Date().toISOString(),
      },
    });
  },
  createForumReply: async (root: ForumStrongRef, parent: ForumStrongRef, content: string, images: ForumImageInput[]) => {
    await oauthReady;
    const activeSession = requireSession();
    const uploadedImages = await uploadForumImages(images, activeSession);
    await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: 'cc.coffeencode.forum.reply',
      record: {
        $type: 'cc.coffeencode.forum.reply',
        root,
        parent,
        content,
        ...(uploadedImages.length ? { images: uploadedImages } : {}),
        createdAt: new Date().toISOString(),
      },
    });
  },
  getForumVotes: async (subjectUris: string[]) => {
    await oauthReady;
    const activeSession = requireSession();
    const subjects = new Set(subjectUris);
    const current: Record<string, 'up' | 'down'> = {};
    for (const vote of await listOwnForumVotes(activeSession)) {
      if (subjects.has(vote.subjectUri)) current[vote.subjectUri] = vote.direction;
    }
    return current;
  },
  setForumVote: async (subject: ForumStrongRef, direction: 'up' | 'down' | undefined) => {
    await oauthReady;
    const activeSession = requireSession();
    const votes = (await listOwnForumVotes(activeSession)).filter((vote) => vote.subjectUri === subject.uri);
    const latest = votes[votes.length - 1];
    for (const vote of votes) {
      if (!direction || vote.rkey !== latest?.rkey) {
        await repoRequest('com.atproto.repo.deleteRecord', {
          repo: activeSession.did,
          collection: 'cc.coffeencode.forum.vote',
          rkey: vote.rkey,
        });
      }
    }
    if (!direction) return;
    const record = {
      $type: 'cc.coffeencode.forum.vote',
      subject,
      direction,
      createdAt: new Date().toISOString(),
    };
    if (latest) {
      await repoRequest('com.atproto.repo.putRecord', {
        repo: activeSession.did,
        collection: 'cc.coffeencode.forum.vote',
        rkey: latest.rkey,
        record,
      });
    } else {
      await repoRequest('com.atproto.repo.createRecord', {
        repo: activeSession.did,
        collection: 'cc.coffeencode.forum.vote',
        record,
      });
    }
  },
  createForumModeration: async (forumUri: string, subject: ForumStrongRef, action: string, moderators: string[]) => {
    await oauthReady;
    const activeSession = requireSession();
    if (!moderators.some((did) => did.toLowerCase() === activeSession.did.toLowerCase())) {
      throw new Error('Your account is not a moderator of this forum.');
    }
    await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: 'cc.coffeencode.forum.moderation',
      record: {
        $type: 'cc.coffeencode.forum.moderation',
        forum: forumUri,
        subject,
        action,
        createdAt: new Date().toISOString(),
      },
    });
  },
  getLists: async () => {
    await oauthReady;
    const activeSession = requireSession();
    return listOwnLists(activeSession.did);
  },
  createList: async (input: ListInput) => {
    await oauthReady;
    const activeSession = requireSession();
    const title = input.title.trim();
    if (!title || title.length > 600) throw new Error('A list title is required (120 characters or fewer).');
    const about = input.about?.trim() || '';
    const icon = input.icon?.trim() || '';
    const response = await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: listCollection,
      rkey: createTid(),
      record: {
        $type: listCollection,
        title,
        ...(about ? { about } : {}),
        ...(icon ? { icon } : {}),
        createdAt: new Date().toISOString(),
      },
    });
    const result = await response.json() as { uri?: string };
    if (typeof result.uri !== 'string') throw new Error('The account provider did not return the new list URI.');
    return result.uri;
  },
  updateList: async (listUri: string, input: ListInput) => {
    await oauthReady;
    const activeSession = requireSession();
    const rkey = ownListRkey(listUri, activeSession.did);
    const title = input.title.trim();
    if (!title || title.length > 600) throw new Error('A list title is required (120 characters or fewer).');
    const about = input.about?.trim() || '';
    const icon = input.icon?.trim() || '';
    // Preserve createdAt and any fields other tools may have written.
    const getQuery = new URLSearchParams({ repo: activeSession.did, collection: listCollection, rkey });
    const existing = await repoRequest(`com.atproto.repo.getRecord?${getQuery}`)
      .then((response) => response.json() as Promise<{ value?: Record<string, unknown> }>)
      .then((data) => data.value || {})
      .catch(() => ({} as Record<string, unknown>));
    const createdAt = typeof existing.createdAt === 'string' ? existing.createdAt : new Date().toISOString();
    const record: Record<string, unknown> = {
      ...existing,
      $type: listCollection,
      title,
      createdAt,
      updatedAt: new Date().toISOString(),
    };
    if (about) record.about = about; else delete record.about;
    if (icon) record.icon = icon; else delete record.icon;
    await repoRequest('com.atproto.repo.putRecord', {
      repo: activeSession.did,
      collection: listCollection,
      rkey,
      record,
    });
  },
  deleteList: async (listUri: string) => {
    await oauthReady;
    const activeSession = requireSession();
    const rkey = ownListRkey(listUri, activeSession.did);
    const items = (await listOwnListItems(activeSession.did)).filter((item) => item.list === listUri);
    for (const item of items) {
      await repoRequest('com.atproto.repo.deleteRecord', {
        repo: activeSession.did,
        collection: item.collection,
        rkey: item.rkey,
      });
    }
    await repoRequest('com.atproto.repo.deleteRecord', {
      repo: activeSession.did,
      collection: listCollection,
      rkey,
    });
  },
  getListsWithMembership: async (documentUri: string) => {
    await oauthReady;
    const activeSession = requireSession();
    const [lists, items] = await Promise.all([
      listOwnLists(activeSession.did),
      listOwnListItems(activeSession.did),
    ]);
    const membership = new Set(items.filter((item) => item.document === documentUri).map((item) => item.list));
    return lists.map((list) => ({ ...list, inList: membership.has(list.uri) }));
  },
  setListItem: async (listUri: string, documentUri: string, inList: boolean) => {
    await oauthReady;
    const activeSession = requireSession();
    ownListRkey(listUri, activeSession.did);
    if (!documentUri.startsWith('at://') || !documentUri.includes('/site.standard.document/')) {
      throw new Error('Only stories can be added to a list.');
    }
    const rkey = await listItemKey(listUri, documentUri);
    if (!inList) {
      await repoRequest('com.atproto.repo.deleteRecord', {
        repo: activeSession.did,
        collection: listItemCollection,
        rkey,
      }).catch(() => undefined);
      return;
    }
    await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: listItemCollection,
      rkey,
      record: {
        $type: listItemCollection,
        list: listUri,
        document: documentUri,
        createdAt: new Date().toISOString(),
      },
    });
  },
};
const blockDialog = document.querySelector<HTMLDialogElement>('[data-block-dialog]');
const blockDialogTitle = blockDialog?.querySelector<HTMLElement>('[data-block-dialog-title]');
const blockDialogStatus = blockDialog?.querySelector<HTMLElement>('[data-block-dialog-status]');
const blockOnBluesky = blockDialog?.querySelector<HTMLInputElement>('[data-block-on-bluesky]');
const confirmBlockButton = blockDialog?.querySelector<HTMLButtonElement>('[data-confirm-block]');

document.addEventListener('click', async (event) => {
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('[data-block-user-did]')
    : null;
  if (!button) return;
  event.preventDefault();
  await oauthReady;
  if (!session) {
    const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
    return;
  }
  if (!blockDialog || !validBlockDid(button.dataset.blockUserDid)) return;
  blockDialog.dataset.blockDid = button.dataset.blockUserDid;
  if (blockDialogTitle) blockDialogTitle.textContent = `Block ${button.dataset.blockUserName || button.dataset.blockUserDid}?`;
  if (blockDialogStatus) blockDialogStatus.textContent = '';
  if (blockOnBluesky) blockOnBluesky.checked = false;
  blockDialog.showModal();
});

blockDialog?.querySelector('[data-cancel-block]')?.addEventListener('click', () => blockDialog.close());
confirmBlockButton?.addEventListener('click', async () => {
  const did = blockDialog?.dataset.blockDid;
  if (!did || !blockDialogStatus) return;
  confirmBlockButton.disabled = true;
  if (blockDialogStatus) blockDialogStatus.textContent = 'Saving your block…';
  try {
    await userTools.blockUser(did, Boolean(blockOnBluesky?.checked));
    if (blockDialogStatus) blockDialogStatus.textContent = 'Account blocked.';
    blockDialog?.close();
    if (accountPage) await renderBlockManager(session?.did || '');
  } catch (error) {
    blockDialogStatus.textContent = errorMessage(error);
  } finally {
    confirmBlockButton.disabled = false;
  }
});

async function uploadForumImages(images: ForumImageInput[], activeSession: AuthSession) {
  if (images.length > 10) throw new Error('A forum post can contain at most 10 images.');
  const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const uploaded = [];
  for (const { file, alt } of images) {
    if (!allowedTypes.has(file.type) || file.size > 2_000_000) {
      throw new Error('Forum images must be PNG, JPEG, WebP, or GIF files no larger than 2 MB.');
    }
    if (!alt.trim() || alt.trim().length > 1000) {
      throw new Error('Add alt text of no more than 1,000 characters for each image.');
    }
    const response = await activeSession.fetchHandler('/xrpc/com.atproto.repo.uploadBlob', {
      method: 'POST',
      headers: { 'Content-Type': file.type },
      body: file,
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined) as { error?: string; message?: string } | undefined;
      const detail = [payload?.error, payload?.message].filter(Boolean).join(': ');
      throw new Error(detail || `Image upload failed (${response.status}).`);
    }
    const payload = await response.json() as { blob?: unknown };
    if (!payload.blob || typeof payload.blob !== 'object') {
      throw new Error('The account provider did not return the uploaded image blob.');
    }
    uploaded.push({
      $type: 'cc.coffeencode.forum.defs#image',
      image: payload.blob,
      alt: alt.trim(),
    });
  }
  return uploaded;
}
