// Polyfills must load before @atproto packages so they find native APIs.
import 'core-js/modules/es.uint8-array.from-base64';
import 'core-js/modules/es.uint8-array.to-base64';
import 'core-js/modules/es.uint8-array.set-from-base64';
import '@formatjs/intl-segmenter/polyfill.js';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import * as FileSystem from 'expo-file-system/legacy';

// expo-image-picker is a native module: it only exists in builds made after it
// was installed. Require it lazily so older dev-client builds keep working.
let ImagePicker = null;
try {
  ImagePicker = require('expo-image-picker');
} catch (pickerError) {
  log.warn('expo-image-picker native module unavailable', pickerError?.message);
}
import SymbolView from './src/Icon';
import {
  backfillKnownAccount, createAccount, forgetAccount, listKnownAccounts, restoreSession, signIn, signOut, switchAccount,
} from './oauth';
import {
  cachePreferences, loadCachedPreferences, loadPreferencesRecord, normalizePreferences, readerTextStyle, savePreferencesRecord,
} from './src/preferences';
import { C, styles, TAB_BAR_HEIGHT } from './src/theme';
import { articleReadingTime, formatDate, storyAuthor } from './src/utils';
import { ArticleBody, ArticleTagRow, SectionBar, SkeletonImage, StoryRow, SwipeableDeleteRow, TabButton } from './src/components';
import { cdnBlobImageUrl, imageUrlForPreset } from './src/imageUrls';
import { listRepoRecords, listRepoRecordsFromCollections, recordCollection, resolvePdsEndpoint, storiesFromRecords, storyRecordKey } from './src/recordStore';
import AccountSettings, { accountSettingsPages, publicSettingsPageIds, SettingsRow } from './src/AccountSettings';
import { cachePost, getApiBase, getCachedPost, log, registerImageUrl } from './src/developer';
import { onNotificationResponse, registerForPushNotifications, unregisterForPushNotifications } from './src/push';
import { apiFetch, clearSiteCapability } from './src/siteApi';
import Welcome, { WELCOME_KEY } from './src/Welcome';
import AuthCard from './src/AuthCard';
import {
  ActivityIndicator, Image, Linking, Modal, Pressable, ScrollView, Share,
  StatusBar, Text, TextInput, View, RefreshControl,
} from 'react-native';

const IS_EXPO_GO = Constants.appOwnership === 'expo';
const SAVED_KEY = 'coffee-and-code:saved';
const SAVED_OWNER_KEY = 'coffee-and-code:saved-owner';
const SAVE_COLLECTION = 'cc.coffeencode.save';
const VIEW_COLLECTION = 'cc.coffeencode.view';
// Views moved collections; read both so unmigrated viewing history still shows.
const LEGACY_VIEW_COLLECTION = 'cc.coffeencode.interact.view';
const BLOCK_COLLECTION = 'cc.coffeencode.block';
const LEGACY_BLOCK_COLLECTION = 'cc.coffeencode.user.block';
const LIKE_COLLECTION = 'cc.coffeencode.link';
const LEGACY_POST_LIKE_COLLECTION = 'cc.coffeencode.interact.like';
const LEGACY_COMMENT_LIKE_COLLECTION = 'cc.coffeencode.comment.like';
const LEGACY_LINK_COLLECTIONS = [LEGACY_COMMENT_LIKE_COLLECTION, LEGACY_POST_LIKE_COLLECTION];
const LEGACY_SAVE_COLLECTION = 'cc.coffeencode.interact.save';
const LEGACY_DICTIONARY_COLLECTION = 'cc.coffeencode.author.dictionary';
const DICTIONARY_COLLECTION = 'cc.coffeencode.dictionary';
const DICTIONARY_RKEY = 'self';
const FOLLOW_COLLECTION = 'cc.coffeencode.follow';
const LEGACY_AUTHOR_FOLLOW_COLLECTION = 'cc.coffeencode.author.follow';
const LEGACY_TAG_FOLLOW_COLLECTION = 'cc.coffeencode.tag.follow';
const BSKY_FOLLOW_COLLECTION = 'app.bsky.graph.follow';
const SUBSCRIPTION_COLLECTION = 'site.standard.graph.subscription';
const LEGACY_MIGRATION_COLLECTIONS = [...LEGACY_LINK_COLLECTIONS, LEGACY_SAVE_COLLECTION, LEGACY_BLOCK_COLLECTION, LEGACY_VIEW_COLLECTION, LEGACY_DICTIONARY_COLLECTION, LEGACY_AUTHOR_FOLLOW_COLLECTION, LEGACY_TAG_FOLLOW_COLLECTION];
const DISLIKE_COLLECTION = 'cc.coffeencode.interact.dislike';
const NOTIFICATION_READ_COLLECTION = 'cc.coffeencode.notifications.read';
const LIST_COLLECTION = 'cc.coffeencode.list';
const LIST_ITEM_COLLECTION = 'cc.coffeencode.list.item';
async function deterministicRkey(value, prefix) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return `${prefix}-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

const AUTHOR_FOLLOW_COLLECTION = LEGACY_AUTHOR_FOLLOW_COLLECTION;

async function listTagFollowRecords(agent, did) {
  const [unified, legacy] = await Promise.all([
    listRepoRecords(agent, did, FOLLOW_COLLECTION).catch(() => []),
    listRepoRecords(agent, did, LEGACY_TAG_FOLLOW_COLLECTION).catch(() => []),
  ]);
  const byTag = new Map();
  const add = (record, unifiedRecord) => {
    const tag = unifiedRecord
      ? (record.value?.type === 'tag' ? record.value?.tag : undefined)
      : record.value?.tag;
    if (typeof record.uri !== 'string' || typeof tag !== 'string' || !tag.trim()) return;
    const key = tag.trim().toLocaleLowerCase();
    byTag.set(key, {
      uri: record.uri,
      rkey: record.uri.split('/').pop(),
      collection: recordCollection(record.uri) || (unifiedRecord ? FOLLOW_COLLECTION : LEGACY_TAG_FOLLOW_COLLECTION),
      tag: tag.trim(),
      createdAt: typeof record.value?.createdAt === 'string' ? record.value.createdAt : '',
    });
  };
  legacy.forEach((record) => add(record, false));
  unified.forEach((record) => add(record, true));
  return [...byTag.values()].sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
}

function storyWebUrl(story) {
  const rkey = storyRecordKey(story?.uri || '');
  if (!rkey) return 'https://coffeencode.cc';
  const author = story?.author?.handle || story?.author?.did || '';
  return `https://coffeencode.cc/post/${author ? `${encodeURIComponent(author)}/` : ''}${encodeURIComponent(rkey)}`;
}

function profileBlobUrl(blob, did, preset) {
  const cid = blob?.ref?.$link;
  if (typeof cid !== 'string' || !did) return undefined;
  return cdnBlobImageUrl(did, cid, preset);
}

async function readNotificationMarker(agent, did) {
  try {
    const { data } = await agent.com.atproto.repo.getRecord({
      repo: did,
      collection: NOTIFICATION_READ_COLLECTION,
      rkey: 'self',
    });
    const lastRead = data.value?.lastRead;
    return {
      exists: true,
      lastRead: typeof lastRead === 'string' && Number.isFinite(Date.parse(lastRead)) ? lastRead : undefined,
    };
  } catch (error) {
    const status = error.status || error.statusCode;
    if (status === 404 || (status === 400 && error.error === 'RecordNotFound')) {
      return { exists: false, lastRead: undefined };
    }
    if (status === 401 || status === 403) {
      throw new Error('Your account needs notification read access. Sign out and sign in again to approve the updated permissions.');
    }
    throw new Error(`Could not load your notification read status${status ? ` (${status})` : ''}.`);
  }
}

function parseListRecord(record, did) {
  const uri = record?.uri;
  const value = record?.value;
  if (typeof uri !== 'string' || !uri.startsWith('at://')) return null;
  const rkey = uri.split('/').pop();
  if (!rkey || typeof value?.title !== 'string' || !value.title.trim()
    || typeof value?.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) return null;
  const icon = typeof value.icon === 'string' ? value.icon.trim() : '';
  const about = typeof value.about === 'string' ? value.about.trim() : '';
  const imageCid = typeof value.image?.ref?.$link === 'string' ? value.image.ref.$link : '';
  return { uri, rkey, title: value.title.trim(), about, icon, imageUrl: imageCid && did ? cdnBlobImageUrl(did, imageCid, 'avatar_small') : '', createdAt: value.createdAt };
}

function legacyMigrationTarget(collection, value) {
  if (collection === LEGACY_BLOCK_COLLECTION) return typeof value?.subject === 'string' ? value.subject : undefined;
  if (collection === LEGACY_DICTIONARY_COLLECTION) return 'self';
  if (collection === LEGACY_AUTHOR_FOLLOW_COLLECTION) return typeof value?.subject === 'string' && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(value.subject) ? value.subject : undefined;
  if (collection === LEGACY_TAG_FOLLOW_COLLECTION) {
    const tag = typeof value?.tag === 'string' ? value.tag.trim() : '';
    return tag && tag.length <= 100 ? tag.toLocaleLowerCase() : undefined;
  }
  const subjectUri = value?.subject?.uri || (typeof value?.subject === 'string' ? value.subject : undefined);
  const targetDocument = typeof value?.target?.document === 'string' ? value.target.document : undefined;
  const target = collection === LEGACY_COMMENT_LIKE_COLLECTION ? subjectUri : value?.document || targetDocument || subjectUri;
  return typeof target === 'string' && target.startsWith('at://') && target.length <= 2048 ? target : undefined;
}

async function scanLegacyLinkRecords(agent, did) {
  const legacyCollections = await Promise.all(LEGACY_MIGRATION_COLLECTIONS.map((collection) => listRepoRecords(agent, did, collection).catch(() => [])));
  const hasLegacy = (collection) => legacyCollections[LEGACY_MIGRATION_COLLECTIONS.indexOf(collection)]?.length > 0;
  const [newLinks, newSaves, newBlocks, newViews, newDictionary, newFollows] = await Promise.all([
    hasLegacy(LEGACY_COMMENT_LIKE_COLLECTION) || hasLegacy(LEGACY_POST_LIKE_COLLECTION) ? listRepoRecords(agent, did, LIKE_COLLECTION).catch(() => []) : Promise.resolve([]),
    hasLegacy(LEGACY_SAVE_COLLECTION) ? listRepoRecords(agent, did, SAVE_COLLECTION).catch(() => []) : Promise.resolve([]),
    hasLegacy(LEGACY_BLOCK_COLLECTION) ? listRepoRecords(agent, did, BLOCK_COLLECTION).catch(() => []) : Promise.resolve([]),
    hasLegacy(LEGACY_VIEW_COLLECTION) ? listRepoRecords(agent, did, VIEW_COLLECTION).catch(() => []) : Promise.resolve([]),
    hasLegacy(LEGACY_DICTIONARY_COLLECTION) ? listRepoRecords(agent, did, DICTIONARY_COLLECTION).catch(() => []) : Promise.resolve([]),
    hasLegacy(LEGACY_AUTHOR_FOLLOW_COLLECTION) || hasLegacy(LEGACY_TAG_FOLLOW_COLLECTION) ? listRepoRecords(agent, did, FOLLOW_COLLECTION).catch(() => []) : Promise.resolve([]),
  ]);
  const newLinkTargets = new Set(newLinks.map((record) => record.value?.subject?.uri).filter(Boolean));
  const newSaveTargets = new Set(newSaves.map((record) => record.value?.target?.document).filter(Boolean));
  const newBlockSubjects = new Set(newBlocks.map((record) => record.value?.subject).filter((subject) => typeof subject === 'string'));
  const newFollowSubjects = new Set(newFollows.map((record) => record.value?.type === 'author' && record.value?.subject).filter(Boolean));
  const newTagFollows = new Set(newFollows.map((record) => record.value?.type === 'tag' && typeof record.value?.tag === 'string' ? record.value.tag.trim().toLocaleLowerCase() : undefined).filter(Boolean));
  const newViewKeys = new Set(newViews.map((record) => `${record.value?.document}|${record.value?.createdAt}`));
  const groups = new Map();
  legacyCollections.forEach((records, index) => {
    const collection = LEGACY_MIGRATION_COLLECTIONS[index];
    const kind = collection === LEGACY_SAVE_COLLECTION ? 'save' : collection === LEGACY_BLOCK_COLLECTION ? 'block' : collection === LEGACY_VIEW_COLLECTION ? 'view' : collection === LEGACY_DICTIONARY_COLLECTION ? 'dictionary' : collection === LEGACY_AUTHOR_FOLLOW_COLLECTION ? 'follow' : collection === LEGACY_TAG_FOLLOW_COLLECTION ? 'tag' : 'like';
    for (const record of records) {
      const target = legacyMigrationTarget(collection, record.value);
      const rkey = record.uri?.split('/').pop();
      if (!target || !rkey) continue;
      const key = `${kind}:${target}`;
      if (!groups.has(key)) groups.set(key, { target, kind, records: [], hasNewRecord: kind === 'save' ? newSaveTargets.has(target) : kind === 'block' ? newBlockSubjects.has(target) : kind === 'follow' ? newFollowSubjects.has(target) : kind === 'tag' ? newTagFollows.has(target) : kind === 'dictionary' ? newDictionary.length > 0 : false });
      groups.get(key).records.push({ collection, rkey, value: record.value, createdAt: typeof record.value?.createdAt === 'string' && Number.isFinite(Date.parse(record.value.createdAt)) ? record.value.createdAt : new Date().toISOString(), copied: kind === 'view' && newViewKeys.has(`${record.value?.document}|${record.value?.createdAt}`) });
    }
  });
  return [...groups.values()].filter((group) => group.records.length);
}

async function migrateLegacyLinkRecords(agent, did, groups) {
  let firstError;
  for (const group of groups) {
    try {
      if (group.kind === 'view') {
        for (const source of group.records) {
          if (!source.copied) {
            await agent.com.atproto.repo.createRecord({ repo: did, collection: VIEW_COLLECTION, record: { $type: VIEW_COLLECTION, document: group.target, createdAt: source.createdAt, ...(Number.isInteger(source.value?.progress) ? { progress: source.value.progress } : {}), ...(Number.isInteger(source.value?.scrollY) ? { scrollY: source.value.scrollY } : {}), ...(typeof source.value?.completed === 'boolean' ? { completed: source.value.completed } : {}) } });
            source.copied = true;
          }
        }
      } else if (!group.hasNewRecord) {
        const createdAt = group.records.map((record) => record.createdAt).sort()[0] || new Date().toISOString();
        const collection = group.kind === 'save' ? SAVE_COLLECTION : group.kind === 'block' ? BLOCK_COLLECTION : group.kind === 'dictionary' ? DICTIONARY_COLLECTION : group.kind === 'follow' || group.kind === 'tag' ? FOLLOW_COLLECTION : LIKE_COLLECTION;
        const dictionarySource = group.kind === 'dictionary' ? group.records.slice().sort((a, b) => (Date.parse(String(b.value?.updatedAt)) || 0) - (Date.parse(String(a.value?.updatedAt)) || 0))[0]?.value || {} : {};
        const record = group.kind === 'dictionary' ? { $type: DICTIONARY_COLLECTION, ...(Array.isArray(dictionarySource.words) ? { words: dictionarySource.words } : {}), ...(typeof dictionarySource.ignored === 'string' ? { ignored: dictionarySource.ignored } : {}), updatedAt: typeof dictionarySource.updatedAt === 'string' ? dictionarySource.updatedAt : createdAt }
          : group.kind === 'save' ? { $type: SAVE_COLLECTION, target: { document: group.target }, createdAt }
            : group.kind === 'block' ? { $type: BLOCK_COLLECTION, subject: group.target, createdAt }
              : group.kind === 'follow' ? { $type: FOLLOW_COLLECTION, subject: group.target, type: 'author', createdAt }
                : group.kind === 'tag' ? { $type: FOLLOW_COLLECTION, type: 'tag', tag: group.target, createdAt }
                  : { $type: LIKE_COLLECTION, subject: { uri: group.target }, createdAt };
        await agent.com.atproto.repo.createRecord({ repo: did, collection, ...(group.kind === 'dictionary' ? { rkey: DICTIONARY_RKEY } : {}), record });
        group.hasNewRecord = true;
      }
      for (const record of group.records) {
        if (record.deleted || (group.kind === 'view' && !record.copied)) continue;
        await agent.com.atproto.repo.deleteRecord({ repo: did, collection: record.collection, rkey: record.rkey });
        record.deleted = true;
      }
    } catch (error) { if (!firstError) firstError = error; }
  }
  if (firstError) throw firstError;
}

// Reads saves from both the current collection and the legacy interact.save
// collection. Legacy records are normalized to the current target.document
// shape so storiesFromRecords can consume them, and each record carries its
// own saveCollection so removals delete from the right collection.
async function listAllSaveRecords(agent, did) {
  const [current, legacy] = await Promise.all([
    listRepoRecords(agent, did, SAVE_COLLECTION).catch(() => []),
    listRepoRecords(agent, did, LEGACY_SAVE_COLLECTION).catch(() => []),
  ]);
  return [
    ...current.map((record) => ({ ...record, saveCollection: SAVE_COLLECTION })),
    ...legacy
      .filter((record) => typeof record.value?.document === 'string')
      .map((record) => ({
        ...record,
        saveCollection: LEGACY_SAVE_COLLECTION,
        value: { ...record.value, target: { document: record.value.document } },
      })),
  ];
}

function relativeNotificationTime(value) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return '';
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (elapsedSeconds < 60) return 'now';
  if (elapsedSeconds < 3600) return `${Math.floor(elapsedSeconds / 60)}m`;
  if (elapsedSeconds < 86400) return `${Math.floor(elapsedSeconds / 3600)}h`;
  if (elapsedSeconds < 604800) return `${Math.floor(elapsedSeconds / 86400)}d`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// Forum bodies are Markdown; the app renders them as readable plain text.
function forumText(markdown) {
  return String(markdown || '')
    .replace(/```[a-z]*\n?([\s\S]*?)```/gi, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1 ($2)')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/[*_~`]+/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export default function App() {
  const [feed, setFeed] = useState(null);
  const [selected, setSelected] = useState(null);
  const [articleRecord, setArticleRecord] = useState(null);
  const [tab, setTab] = useState('Latest');
  const [query, setQuery] = useState('');
  const [activeAuthor, setActiveAuthor] = useState(null);
  const [saved, setSaved] = useState([]);
  const [comments, setComments] = useState([]);
  const [commentLoading, setCommentLoading] = useState(false);
  const [commentCursor, setCommentCursor] = useState(null);
  const [commentTotal, setCommentTotal] = useState(0);
  const [commentError, setCommentError] = useState('');
  const [replyTarget, setReplyTarget] = useState(null);
  const [engagement, setEngagement] = useState(null);
  const [authorProfile, setAuthorProfile] = useState(null);
  const [activeTag, setActiveTag] = useState('');
  const [tagFollows, setTagFollows] = useState([]);
  const [authorFollows, setAuthorFollows] = useState([]);
  const [archiveStories, setArchiveStories] = useState([]);
  const [archiveLoaded, setArchiveLoaded] = useState(false);
  const [savedLoaded, setSavedLoaded] = useState(false);
  const [savedRefreshing, setSavedRefreshing] = useState(false);
  const [notifications, setNotifications] = useState([]);
  const [notificationsUnreadCount, setNotificationsUnreadCount] = useState(0);
  const [notificationsReadAt, setNotificationsReadAt] = useState(undefined);
  const [notificationsLoadedAt, setNotificationsLoadedAt] = useState(null);
  const [notificationMarkerExists, setNotificationMarkerExists] = useState(false);
  const [notificationsLoading, setNotificationsLoading] = useState(false);
  const [notificationsRefreshing, setNotificationsRefreshing] = useState(false);
  const [notificationsMarkingRead, setNotificationsMarkingRead] = useState(false);
  const [notificationsError, setNotificationsError] = useState('');
  const [account, setAccount] = useState(null);
  const [migrationPrompt, setMigrationPrompt] = useState(null);
  const migrationScanDid = useRef(null);
  const [accountProfile, setAccountProfile] = useState(null);
  const [accountPds, setAccountPds] = useState(null);
  const refreshSaved = useCallback(async () => {
    setSavedRefreshing(true);
    try {
      if (!account?.agent) {
        const stored = await AsyncStorage.getItem(SAVED_KEY);
        setSaved(stored ? JSON.parse(stored) : []);
        return;
      }
      const did = account.session.did;
      const [records, postsResponse] = await Promise.all([
        listAllSaveRecords(account.agent, did),
        fetch(`${getApiBase()}/account/posts`, { cache: 'no-store' }).catch(() => null),
      ]);
      const publishedPosts = postsResponse?.ok ? await postsResponse.json().catch(() => []) : [];
      const postByUri = new Map((Array.isArray(publishedPosts) ? publishedPosts : []).map((post) => [post.uri, post]));
      const syncedSaved = storiesFromRecords(records, postByUri, saved);
      setSaved(syncedSaved);
      await Promise.all([
        AsyncStorage.setItem(SAVED_KEY, JSON.stringify(syncedSaved)),
        AsyncStorage.setItem(SAVED_OWNER_KEY, did),
      ]);
    } catch (e) {
      console.error('Error refreshing saved stories:', e);
    } finally {
      setSavedRefreshing(false);
    }
  }, [account, saved]);
  const [viewedStories, setViewedStories] = useState([]);
  const [showAllViewed, setShowAllViewed] = useState(false);
  const [blockedAccounts, setBlockedAccounts] = useState([]);
  const [coffeeProfile, setCoffeeProfile] = useState(null);
  const [accountDataLoading, setAccountDataLoading] = useState(false);
  const [accountDataError, setAccountDataError] = useState('');
  const [accountRefresh, setAccountRefresh] = useState(0);
  const [settingsPage, setSettingsPage] = useState(null);
  const [accountView, setAccountView] = useState(null);
  const [userLists, setUserLists] = useState(null);
  const [userListCounts, setUserListCounts] = useState({});
  const [listsLoading, setListsLoading] = useState(false);
  const [listsError, setListsError] = useState('');
  const [activeList, setActiveList] = useState(null);
  const [listPicker, setListPicker] = useState(false);
  const [listDraft, setListDraft] = useState({ title: '', about: '', icon: '', image: null });
  const [listBusy, setListBusy] = useState(false);
  const [loginHandle, setLoginHandle] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [inviteLoading, setInviteLoading] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const [commentDraft, setCommentDraft] = useState('');
  const [accountBusy, setAccountBusy] = useState(false);
  const [followPrompt, setFollowPrompt] = useState(null);
  const [loading, setLoading] = useState(true);
  const [welcomed, setWelcomed] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [articleLoading, setArticleLoading] = useState(false);
  const navCompactProgress = useRef(new Animated.Value(0)).current;
  const navCollapsedRef = useRef(false);
  const lastArticleScrollY = useRef(0);
  const articleTouchStart = useRef(null);
  const commentsRequestId = useRef(0);
  const notificationsRequestId = useRef(0);
  const notificationInitialLoadDid = useRef(null);
  const notificationAutoMarkAttemptedAt = useRef(null);
  const forumRequestId = useRef(0);
  const [forumConfig, setForumConfig] = useState(null);
  const [forumPosts, setForumPosts] = useState([]);
  const [forumLoaded, setForumLoaded] = useState(false);
  const [forumLoading, setForumLoading] = useState(false);
  const [forumError, setForumError] = useState('');
  const [forumPage, setForumPage] = useState(1);
  const [forumHasMore, setForumHasMore] = useState(false);
  const [forumSort, setForumSort] = useState('new');
  const [forumTag, setForumTag] = useState('');
  const [forumThread, setForumThread] = useState(null);
  const [forumThreadLoading, setForumThreadLoading] = useState(false);
  const [forumThreadError, setForumThreadError] = useState('');
  const [forumVotes, setForumVotes] = useState({});
  const [forumBusy, setForumBusy] = useState(false);
  const [forumComposing, setForumComposing] = useState(false);
  const [forumDraft, setForumDraft] = useState({ title: '', content: '', tags: '' });
  const [forumImages, setForumImages] = useState([]);
  const [forumReplyDraft, setForumReplyDraft] = useState('');
  const [forumReplyTarget, setForumReplyTarget] = useState(null);
  const [knownAccounts, setKnownAccounts] = useState([]);
  const [readerPrefs, setReaderPrefs] = useState(() => normalizePreferences({}));
  const [readerPrefsStatus, setReaderPrefsStatus] = useState('');
  const [error, setError] = useState('');

  const loadFeed = useCallback(async (refresh = false) => {
    if (refresh) setRefreshing(true); else setLoading(true);
    setError('');
    try {
      let payload;
      try {
        const response = await fetch(`${getApiBase()}/home`);
        if (response.ok) payload = await response.json().catch(() => null);
      } catch { /* Try the archive endpoint below if the home feed is unavailable. */ }
      if (!Array.isArray(payload?.latest) || !Array.isArray(payload?.pinned)) {
        const response = await fetch(`${getApiBase()}/documents?limit=100`);
        if (!response.ok) throw new Error('Coffee & Code is temporarily unavailable. Please try again.');
        const archive = await response.json();
        const documents = Array.isArray(archive.documents) ? archive.documents : [];
        payload = { hero: documents[0] || null, latest: documents.slice(1, 5), pinned: [], more: documents.slice(5), totalAvailable: archive.totalAvailable || documents.length, authors: [] };
      }
      setFeed(payload);
    } catch (e) {
      setError(e.message || 'Failed to load stories. Check your internet connection and try again.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  const loadNotifications = useCallback(async (refresh = false) => {
    if (!account?.agent) return;
    const requestId = ++notificationsRequestId.current;
    const did = account.session.did;
    if (refresh) setNotificationsRefreshing(true);
    else setNotificationsLoading(true);
    setNotificationsLoadedAt(null);
    setNotificationsError('');
    try {
      const marker = await readNotificationMarker(account.agent, did);
      const params = new URLSearchParams({ did, limit: '100' });
      const countParams = new URLSearchParams({ did, count: '1' });
      if (marker.lastRead) countParams.set('lastRead', marker.lastRead);
      if (refresh) {
        params.set('refresh', '1');
        countParams.set('refresh', '1');
      }
      const response = await apiFetch(account, `/notifications?${params}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('Notifications are temporarily unavailable. Please try again.');
      const payload = await response.json();
      if (!Array.isArray(payload.notifications)) throw new Error('The notifications service returned an invalid response.');
      const countResponse = await apiFetch(account, `/notifications?${countParams}`, { cache: 'no-store' });
      if (!countResponse.ok) throw new Error('Could not load the unread notification count.');
      const countPayload = await countResponse.json();
      if (!Number.isInteger(countPayload.unreadCount) || countPayload.unreadCount < 0) {
        throw new Error('The notifications service returned an invalid unread count.');
      }
      if (requestId !== notificationsRequestId.current) return;
      setNotifications(payload.notifications);
      setNotificationsUnreadCount(countPayload.unreadCount);
      setNotificationsReadAt(marker.lastRead);
      setNotificationMarkerExists(marker.exists);
      setNotificationsLoadedAt(Date.now());
    } catch (loadError) {
      if (requestId === notificationsRequestId.current) {
        setNotificationsError(loadError.message || 'Could not load notifications.');
      }
    } finally {
      if (requestId === notificationsRequestId.current) {
        setNotificationsLoading(false);
        setNotificationsRefreshing(false);
      }
    }
  }, [account]);

  useEffect(() => { loadFeed(); }, [loadFeed]);
  useEffect(() => {
    if ((tab === 'Notifications' || accountView === 'notifications') && account?.agent) void loadNotifications();
    else notificationsRequestId.current += 1;
  }, [tab, accountView, account, loadNotifications]);
  useEffect(() => {
    if (!account?.agent) {
      notificationInitialLoadDid.current = null;
      setNotifications([]);
      setNotificationsUnreadCount(0);
      setNotificationsReadAt(undefined);
      setNotificationMarkerExists(false);
      setNotificationsLoadedAt(null);
      setAccountView(null);
      setActiveList(null);
      setListPicker(false);
      setUserLists(null);
      setUserListCounts({});
      return;
    }
    const did = account.session.did;
    if (tab === 'Notifications' || accountView === 'notifications' || notificationInitialLoadDid.current === did) return;
    notificationInitialLoadDid.current = did;
    void loadNotifications();
  }, [tab, accountView, account, loadNotifications]);

  const loadForum = useCallback(async ({ page = 1, sort = forumSort, tag = forumTag, append = false } = {}) => {
    const requestId = ++forumRequestId.current;
    setForumLoading(true);
    setForumError('');
    try {
      const params = new URLSearchParams({ sort, page: String(page) });
      if (tag) params.set('tag', tag);
      const response = await fetch(`${getApiBase()}/forum?${params.toString()}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('The forum is temporarily unavailable. Please try again.');
      const payload = await response.json();
      if (requestId !== forumRequestId.current) return;
      setForumConfig(payload.forum || null);
      setForumPosts((existing) => append ? [...existing, ...(payload.posts || [])] : (payload.posts || []));
      setForumPage(payload.page || page);
      setForumHasMore(Boolean(payload.hasMore));
      setForumLoaded(true);
    } catch (forumLoadError) {
      if (requestId === forumRequestId.current) setForumError(forumLoadError.message || 'Could not load the forum.');
    } finally {
      if (requestId === forumRequestId.current) setForumLoading(false);
    }
  }, [forumSort, forumTag]);

  const openForumThread = useCallback(async (subject) => {
    if (!subject?.uri) return;
    setForumThreadLoading(true);
    setForumThreadError('');
    try {
      const response = await fetch(`${getApiBase()}/forum/thread?uri=${encodeURIComponent(subject.uri)}`, { cache: 'no-store' });
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new Error(payload?.error || 'This discussion could not be loaded.');
      setForumThread(payload);
      setForumReplyTarget(null);
      setForumReplyDraft('');
    } catch (threadError) {
      setForumThreadError(threadError.message || 'This discussion could not be loaded.');
    } finally {
      setForumThreadLoading(false);
    }
  }, []);

  const listOwnForumVotes = useCallback(async () => {
    const votes = [];
    const uriPrefix = `at://${account.session.did}/cc.coffeencode.forum.vote/`;
    let cursor;
    let guard = 0;
    do {
      const { data } = await account.agent.com.atproto.repo.listRecords({
        repo: account.session.did, collection: 'cc.coffeencode.forum.vote', limit: 100, cursor,
      });
      for (const record of data.records || []) {
        const rkey = typeof record.uri === 'string' && record.uri.startsWith(uriPrefix)
          ? record.uri.slice(uriPrefix.length) : '';
        const subjectUri = record.value?.subject?.uri;
        const direction = record.value?.direction;
        if (rkey && typeof subjectUri === 'string' && (direction === 'up' || direction === 'down')) {
          votes.push({ rkey, subjectUri, direction, createdAt: record.value?.createdAt || '' });
        }
      }
      cursor = data.cursor;
      if (++guard > 50) break;
    } while (cursor);
    return votes.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, [account]);

  const castForumVote = useCallback(async (subject, direction) => {
    if (!account?.agent || forumBusy || !subject?.uri) {
      if (!account?.agent) setForumThreadError('Sign in from the Account tab to vote.');
      return;
    }
    setForumBusy(true);
    setForumThreadError('');
    try {
      const current = forumVotes[subject.uri];
      const next = current === direction ? undefined : direction;
      const votes = (await listOwnForumVotes()).filter((vote) => vote.subjectUri === subject.uri);
      const latest = votes[votes.length - 1];
      for (const vote of votes) {
        if (!next || vote.rkey !== latest?.rkey) {
          await account.agent.com.atproto.repo.deleteRecord({
            repo: account.session.did, collection: 'cc.coffeencode.forum.vote', rkey: vote.rkey,
          });
        }
      }
      if (next) {
        const record = {
          $type: 'cc.coffeencode.forum.vote',
          subject: { uri: subject.uri, cid: subject.cid },
          direction: next,
          createdAt: new Date().toISOString(),
        };
        if (latest) {
          await account.agent.com.atproto.repo.putRecord({
            repo: account.session.did, collection: 'cc.coffeencode.forum.vote', rkey: latest.rkey, record,
          });
        } else {
          await account.agent.com.atproto.repo.createRecord({
            repo: account.session.did, collection: 'cc.coffeencode.forum.vote', record,
          });
        }
      }
      const delta = (next === 'up' ? 1 : next === 'down' ? -1 : 0) - (current === 'up' ? 1 : current === 'down' ? -1 : 0);
      setForumVotes((existing) => {
        const copy = { ...existing };
        if (next) copy[subject.uri] = next; else delete copy[subject.uri];
        return copy;
      });
      const bump = (item) => (item.uri === subject.uri ? { ...item, score: (item.score || 0) + delta } : item);
      setForumPosts((posts) => posts.map(bump));
      setForumThread((thread) => (thread ? { ...thread, post: bump(thread.post), replies: thread.replies.map(bump) } : thread));
    } catch (voteError) {
      setForumThreadError(voteError.message || 'Your vote could not be saved.');
    } finally {
      setForumBusy(false);
    }
  }, [account, forumBusy, forumVotes, listOwnForumVotes]);

  const sendForumReply = useCallback(async () => {
    if (!account?.agent || !forumThread || forumBusy || !forumReplyDraft.trim()) return;
    const root = { uri: forumThread.post.uri, cid: forumThread.post.cid };
    const parent = forumReplyTarget && forumReplyTarget.uri !== forumThread.post.uri
      ? { uri: forumReplyTarget.uri, cid: forumReplyTarget.cid }
      : root;
    setForumBusy(true);
    setForumThreadError('');
    try {
      await account.agent.com.atproto.repo.createRecord({
        repo: account.session.did,
        collection: 'cc.coffeencode.forum.reply',
        record: {
          $type: 'cc.coffeencode.forum.reply',
          root,
          parent,
          content: forumReplyDraft.trim(),
          createdAt: new Date().toISOString(),
        },
      });
      setForumReplyDraft('');
      setForumReplyTarget(null);
      await openForumThread(forumThread.post);
    } catch (replyError) {
      setForumThreadError(replyError.message || 'Your reply could not be posted.');
    } finally {
      setForumBusy(false);
    }
  }, [account, forumThread, forumBusy, forumReplyDraft, forumReplyTarget, openForumThread]);

  const pickForumImages = async () => {
    if (forumBusy || !ImagePicker) {
      if (!ImagePicker) setForumError('Image picking needs a newer app build. Rebuild the app to use it.');
      return;
    }
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: 4,
        quality: 0.9,
      });
      if (result.canceled) return;
      const assets = (result.assets || []).slice(0, 4);
      const valid = assets.filter((asset) => asset?.uri).map((asset) => ({
        uri: asset.uri,
        mimeType: asset.mimeType || (/\.png$/i.test(asset.uri) ? 'image/png' : /\.webp$/i.test(asset.uri) ? 'image/webp' : /\.gif$/i.test(asset.uri) ? 'image/gif' : 'image/jpeg'),
        alt: '',
      }));
      if (valid.some((asset) => asset.mimeType && !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(asset.mimeType))) {
        setForumError('Forum images must be PNG, JPEG, WebP, or GIF files.');
        return;
      }
      setForumImages(valid);
      setForumError('');
    } catch (pickError) {
      setForumError(pickError.message || 'Could not open the image picker.');
    }
  };

  const uploadForumImages = async (images) => {
    const uploaded = [];
    for (const image of images) {
      if (!image.alt.trim() || image.alt.trim().length > 1000) throw new Error('Add alt text of no more than 1,000 characters for each image.');
      const blob = await (await fetch(image.uri)).blob();
      const response = await account.agent.fetchHandler('/xrpc/com.atproto.repo.uploadBlob', {
        method: 'POST', headers: { 'Content-Type': image.mimeType }, body: blob,
      });
      if (!response.ok) throw new Error(`Image upload failed (${response.status}).`);
      const payload = await response.json();
      if (!payload?.blob) throw new Error('The account provider did not return the uploaded image blob.');
      uploaded.push({ $type: 'cc.coffeencode.forum.defs#image', image: payload.blob, alt: image.alt.trim() });
    }
    return uploaded;
  };

  const sendForumPost = useCallback(async () => {
    if (!account?.agent || !forumConfig || forumBusy) return;
    const title = forumDraft.title.trim();
    const content = forumDraft.content.trim();
    if (!title || !content) return;
    const tags = forumDraft.tags.split(',').map((tag) => tag.trim().slice(0, 32)).filter(Boolean).slice(0, 8);
    setForumBusy(true);
    setForumError('');
    try {
      const uploadedImages = await uploadForumImages(forumImages);
      const result = await account.agent.com.atproto.repo.createRecord({
        repo: account.session.did,
        collection: 'cc.coffeencode.forum.post',
        record: {
          $type: 'cc.coffeencode.forum.post',
          forum: forumConfig.uri,
          title,
          content,
          ...(tags.length ? { tags } : {}),
          ...(uploadedImages.length ? { images: uploadedImages } : {}),
          createdAt: new Date().toISOString(),
        },
      });
      setForumDraft({ title: '', content: '', tags: '' });
      setForumImages([]);
      setForumComposing(false);
      const uri = result?.data?.uri;
      void loadForum({ page: 1 });
      if (uri) void openForumThread({ uri });
    } catch (postError) {
      setForumError(postError.message || 'Your discussion could not be published.');
    } finally {
      setForumBusy(false);
    }
  }, [account, forumConfig, forumBusy, forumDraft, forumImages, loadForum, openForumThread]);

  const moderateForumSubject = useCallback(async (subject, action) => {
    if (!account?.agent || forumBusy || !forumConfig
      || !forumConfig.moderators?.some((did) => did.toLowerCase() === account.session.did.toLowerCase())) return;
    setForumBusy(true);
    try {
      await account.agent.com.atproto.repo.createRecord({
        repo: account.session.did,
        collection: 'cc.coffeencode.forum.moderation',
        record: {
          $type: 'cc.coffeencode.forum.moderation',
          forum: forumConfig.uri,
          subject: { uri: subject.uri, cid: subject.cid },
          action,
          createdAt: new Date().toISOString(),
        },
      });
      if (forumThread) {
        if (action === 'hide' || action === 'remove') setForumThread(null);
        else await openForumThread(forumThread.post);
      }
      await loadForum({ page: 1 });
    } catch (moderationError) {
      setForumThreadError(moderationError.message || 'The moderation action could not be saved.');
    } finally {
      setForumBusy(false);
    }
  }, [account, forumBusy, forumConfig, forumThread, loadForum, openForumThread]);

  useEffect(() => {
    if (tab === 'Forum' && !forumLoaded && !forumLoading) void loadForum();
  }, [tab, forumLoaded, forumLoading, loadForum]);

  useEffect(() => {
    if (!account?.agent) { setForumVotes({}); return; }
    const subjects = new Set(forumPosts.map((post) => post.uri));
    if (forumThread) {
      subjects.add(forumThread.post.uri);
      forumThread.replies.forEach((reply) => subjects.add(reply.uri));
    }
    if (!subjects.size) return;
    let cancelled = false;
    listOwnForumVotes().then((votes) => {
      if (cancelled) return;
      const map = {};
      for (const vote of votes) if (subjects.has(vote.subjectUri)) map[vote.subjectUri] = vote.direction;
      setForumVotes(map);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [account, forumPosts, forumThread, listOwnForumVotes]);
  useEffect(() => {
    AsyncStorage.getItem(SAVED_KEY)
      .then((value) => setSaved(value ? JSON.parse(value) : []))
      .catch(() => {})
      .finally(() => setSavedLoaded(true));
  }, []);
  useEffect(() => {
    AsyncStorage.getItem(WELCOME_KEY)
      .then((value) => setWelcomed(value === '1'))
      .catch(() => setWelcomed(false));
  }, []);
  // Signing in or creating an account during onboarding is handled by
  // Welcome itself, which shows a confirmation screen before onDone.
  useEffect(() => {
    log.info('App launched');
    restoreSession()
      .then((session) => { log.info('Session restore', session ? 'restored' : 'no session'); setAccount(session); })
      .catch((error) => { log.warn('Session restore failed', error?.message); });
  }, []);
  // Account switcher + synced reading preferences.
  useEffect(() => {
    loadCachedPreferences().then(setReaderPrefs).catch(() => {});
    let cancelled = false;
    listKnownAccounts().then(async (accounts) => {
      if (cancelled) return;
      setKnownAccounts(accounts);
      // Rows saved before profiles were cached only carry a DID; fill them in.
      await Promise.all(accounts
        .filter((entry) => !entry.handle || !entry.avatar)
        .map((entry) => backfillKnownAccount(entry.did)));
      if (!cancelled) setKnownAccounts(await listKnownAccounts());
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [account?.session?.did]);
  useEffect(() => {
    if (!account?.agent) return undefined;
    let cancelled = false;
    loadPreferencesRecord(account)
      .then((prefs) => {
        if (cancelled || !prefs) return;
        setReaderPrefs(prefs);
        void cachePreferences(prefs);
      })
      .catch((prefsError) => {
        if (cancelled) return;
        const status = prefsError.status || prefsError.statusCode;
        setReaderPrefsStatus(status === 401 || status === 403
          ? 'Your account needs updated appearance permissions. Sign out, then sign in again to approve them.'
          : prefsError.message || 'Could not load your synced appearance.');
      });
    return () => { cancelled = true; };
  }, [account]);

  const handleReaderPrefsChange = useCallback((prefs) => {
    const next = normalizePreferences(prefs);
    setReaderPrefs(next);
    void cachePreferences(next);
    if (!account?.agent) {
      setReaderPrefsStatus('Saved on this device. Sign in to sync with the website.');
      return;
    }
    setReaderPrefsStatus('Saving your appearance…');
    savePreferencesRecord(account, next)
      .then(() => setReaderPrefsStatus('Appearance saved.'))
      .catch((saveError) => {
        const status = saveError.status || saveError.statusCode;
        setReaderPrefsStatus(status === 401 || status === 403
          ? 'Your account needs updated appearance permissions. Sign out, then sign in again to approve them.'
          : saveError.message || 'Could not save your appearance.');
      });
  }, [account]);
  useEffect(() => {
    if (!account?.session?.did) return;
    void registerForPushNotifications(account, AsyncStorage);
  }, [account]);
  useEffect(() => onNotificationResponse(() => {
    setSelected(null);
    setSettingsPage(null);
    setActiveList(null);
    setAccountView('notifications');
    setTab('Account');
  }), []);

  const stories = useMemo(() => {
    if (!feed) return [];
    const unique = new Map();
    [feed.hero, ...(feed.latest || []), ...(feed.pinned || []), ...(feed.more || [])].filter(Boolean).forEach((story) => {
      if (!unique.has(story.uri || story.title)) unique.set(story.uri || story.title, story);
    });
    return [...unique.values()];
  }, [feed]);

  useEffect(() => {
    if (accountView !== 'lists' || !account?.agent || userLists !== null) return undefined;
    let cancelled = false;
    const activeAccount = account;
    setListsLoading(true);
    setListsError('');
    (async () => {
      try {
        const [listRecords, itemRecords] = await Promise.all([
          listRepoRecords(activeAccount.agent, activeAccount.session.did, LIST_COLLECTION),
          listRepoRecords(activeAccount.agent, activeAccount.session.did, LIST_ITEM_COLLECTION),
        ]);
        if (cancelled) return;
        const lists = listRecords.map((record) => parseListRecord(record, activeAccount.session.did)).filter(Boolean)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        const counts = {};
        for (const record of itemRecords) {
          const listUri = record.value?.list;
          if (typeof listUri === 'string' && typeof record.value?.document === 'string') {
            counts[listUri] = (counts[listUri] || 0) + 1;
          }
        }
        setUserLists(lists);
        setUserListCounts(counts);
      } catch (loadError) {
        if (!cancelled) setListsError(loadError.message || 'Could not load your lists.');
      } finally {
        if (!cancelled) setListsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [accountView, account, userLists]);

  const openList = useCallback(async (list) => {
    if (!account?.agent || !list?.uri) return;
    setActiveList({ list, items: null, loading: true, error: '' });
    try {
      const records = await listRepoRecords(account.agent, account.session.did, LIST_ITEM_COLLECTION);
      const seen = new Set();
      const items = records
        .filter((record) => record.value?.list === list.uri && typeof record.value?.document === 'string'
          && record.value.document.startsWith('at://'))
        .sort((a, b) => (b.value.createdAt || '').localeCompare(a.value.createdAt || ''))
        .filter((record) => {
          if (seen.has(record.value.document)) return false;
          seen.add(record.value.document);
          return true;
        })
        .slice(0, 100);
      const known = new Map();
      [...stories, ...saved, ...viewedStories, ...archiveStories].forEach((story) => {
        if (story?.uri) known.set(story.uri, story);
      });
      const resolved = await Promise.all(items.map(async (record) => {
        const uri = record.value.document;
        const base = { uri, listItemUri: record.uri, savedAt: record.value.createdAt };
        const cached = known.get(uri) || getCachedPost(uri);
        if (cached?.title) return { ...cached, ...base };
        try {
          const response = await fetch(`${getApiBase()}/documents?uri=${encodeURIComponent(uri)}`, { cache: 'no-store' });
          if (!response.ok) return { title: 'Story', ...base };
          const post = await response.json();
          cachePost(uri, post);
          return { ...post, ...base };
        } catch {
          return { title: 'Story', ...base };
        }
      }));
      setActiveList({ list, items: resolved, loading: false, error: '' });
    } catch (openError) {
      setActiveList({ list, items: null, loading: false, error: openError.message || 'Could not load this list.' });
    }
  }, [account, stories, saved, viewedStories, archiveStories]);

  const pickListImage = async () => {
    if (listBusy) return;
    if (!ImagePicker) {
      setListsError('Image picking needs a newer app build. Rebuild the app to use it.');
      return;
    }
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.9,
      });
      if (result.canceled) return;
      const asset = result.assets?.[0];
      if (!asset?.uri) return;
      if (asset.fileSize && asset.fileSize > 2_000_000) {
        setListsError('List images must be smaller than 2 MB. Choose a smaller image.');
        return;
      }
      const mimeType = asset.mimeType
        || `image/${/\.(png)$/i.test(asset.uri) ? 'png' : /\.(gif)$/i.test(asset.uri) ? 'gif' : /\.(webp)$/i.test(asset.uri) ? 'webp' : 'jpeg'}`;
      if (!/^image\/(jpeg|png|gif|webp)$/.test(mimeType)) {
        setListsError('List images must be JPEG, PNG, GIF, or WebP.');
        return;
      }
      setListsError('');
      setListDraft((draft) => ({ ...draft, image: { uri: asset.uri, mimeType } }));
    } catch (pickError) {
      setListsError(pickError.message || 'Could not open the image picker.');
    }
  };

  const createList = async () => {
    const title = listDraft.title.trim();
    if (!account?.agent || !title || listBusy) return;
    setListBusy(true);
    setListsError('');
    try {
      const record = {
        $type: LIST_COLLECTION,
        title: title.slice(0, 600),
        createdAt: new Date().toISOString(),
      };
      const about = listDraft.about.trim();
      if (about) record.about = about.slice(0, 2000);
      const icon = listDraft.icon.trim();
      if (icon && (icon.length <= 8 || /^https:\/\//i.test(icon))) record.icon = icon;
      if (listDraft.image?.uri) {
        const base64 = await FileSystem.readAsStringAsync(listDraft.image.uri, { encoding: FileSystem.EncodingType.Base64 });
        const bytes = Uint8Array.fromBase64(base64);
        if (bytes.length > 2_000_000) throw new Error('List images must be smaller than 2 MB. Choose a smaller image.');
        const uploaded = await account.agent.com.atproto.repo.uploadBlob(bytes, { encoding: listDraft.image.mimeType || 'image/jpeg' });
        const blob = uploaded?.data?.blob;
        if (!blob?.ref?.$link) throw new Error('The account provider did not return the uploaded image.');
        record.image = blob;
      }
      await account.agent.com.atproto.repo.createRecord({ repo: account.session.did, collection: LIST_COLLECTION, record });
      setListDraft({ title: '', about: '', icon: '', image: null });
      setUserLists(null);
      setAccountView('lists');
    } catch (createError) {
      setListsError(createError.message || 'Could not create the list.');
    } finally {
      setListBusy(false);
    }
  };

  const deleteList = async (list) => {
    if (!account?.agent || !list?.uri || listBusy) return;
    setListBusy(true);
    try {
      const itemRecords = await listRepoRecords(account.agent, account.session.did, LIST_ITEM_COLLECTION);
      for (const record of itemRecords) {
        if (record.value?.list === list.uri && typeof record.uri === 'string') {
          await account.agent.com.atproto.repo.deleteRecord({ repo: account.session.did, collection: recordCollection(record.uri) || LIST_ITEM_COLLECTION, rkey: record.uri.split('/').pop() });
        }
      }
      await account.agent.com.atproto.repo.deleteRecord({ repo: account.session.did, collection: LIST_COLLECTION, rkey: list.rkey });
      setActiveList(null);
      setListPicker(false);
      setUserLists(null);
    } catch (deleteError) {
      setActiveList((current) => current ? { ...current, error: deleteError.message || 'Could not delete this list.' } : current);
    } finally {
      setListBusy(false);
    }
  };

  const addToList = async (story) => {
    const list = activeList?.list;
    if (!account?.agent || !list?.uri || !story?.uri || listBusy) return;
    if (activeList.items?.some((item) => item.uri === story.uri)) return;
    setListBusy(true);
    try {
      const createdAt = new Date().toISOString();
      const result = await account.agent.com.atproto.repo.createRecord({
        repo: account.session.did,
        collection: LIST_ITEM_COLLECTION,
        record: { $type: LIST_ITEM_COLLECTION, list: list.uri, document: story.uri, createdAt },
      });
      setActiveList((current) => current ? { ...current, items: [{ ...story, listItemUri: result?.data?.uri, savedAt: createdAt }, ...(current.items || [])] } : current);
      setUserListCounts((current) => ({ ...current, [list.uri]: (current[list.uri] || 0) + 1 }));
    } catch (addError) {
      setListsError(addError.message || 'Could not add this story to the list.');
    } finally {
      setListBusy(false);
    }
  };

  const removeListItem = async (story) => {
    const list = activeList?.list;
    if (!account?.agent || !list?.uri || !story?.listItemUri || listBusy) return;
    setListBusy(true);
    try {
      await account.agent.com.atproto.repo.deleteRecord({ repo: account.session.did, collection: recordCollection(story.listItemUri) || LIST_ITEM_COLLECTION, rkey: story.listItemUri.split('/').pop() });
      setActiveList((current) => current ? { ...current, items: (current.items || []).filter((item) => item.listItemUri !== story.listItemUri) } : current);
      setUserListCounts((current) => ({ ...current, [list.uri]: Math.max(0, (current[list.uri] || 0) - 1) }));
    } catch (removeError) {
      setActiveList((current) => current ? { ...current, error: removeError.message || 'Could not remove this story from the list.' } : current);
    } finally {
      setListBusy(false);
    }
  };

  useEffect(() => {
    if (!account?.agent || !account?.session?.did) {
      migrationScanDid.current = null;
      setMigrationPrompt(null);
      return undefined;
    }
    const did = account.session.did;
    if (migrationScanDid.current === did) return undefined;
    migrationScanDid.current = did;
    let cancelled = false;
    scanLegacyLinkRecords(account.agent, did).then((groups) => {
      if (cancelled || !groups.length) return;
      const count = groups.reduce((total, group) => total + group.records.length, 0);
      setMigrationPrompt({ groups, count, busy: false, error: '' });
    }).catch((scanError) => {
      log.warn('Legacy lexicon scan failed', scanError?.message);
    });
    return () => { cancelled = true; };
  }, [account?.session?.did]);

  const runLexiconMigration = async () => {
    if (!account?.agent || !migrationPrompt?.groups || migrationPrompt.busy) return;
    setMigrationPrompt((current) => current && ({ ...current, busy: true, error: '' }));
    try {
      await migrateLegacyLinkRecords(account.agent, account.session.did, migrationPrompt.groups);
      setMigrationPrompt(null);
    } catch (migrationError) {
      setMigrationPrompt((current) => current && ({ ...current, busy: false, error: migrationError.message || 'Could not migrate your records.' }));
    }
  };

  useEffect(() => {
    if (!account?.agent || !savedLoaded) {
      if (!account) {
        setAccountDataLoading(false);
        setAccountDataError('');
        setAccountProfile(null);
        setAccountPds(null);
        setViewedStories([]);
        setBlockedAccounts([]);
        setCoffeeProfile(null);
        setTagFollows([]);
        setAuthorFollows([]);
      }
      return;
    }
    let cancelled = false;
    const activeAccount = account;
    const did = account.session.did;
    const loadAccountData = async () => {
      setAccountProfile(null);
      setAccountPds(null);
      setViewedStories([]);
      setShowAllViewed(false);
      setBlockedAccounts([]);
      setCoffeeProfile(null);
      setTagFollows([]);
      setAuthorFollows([]);
      setAccountDataLoading(true);
      setAccountDataError('');
      try {
        const [profileResponse, postsResponse, viewRecords, blockRecords, followRecords, coffeeFollowRecords, ownerValue, pdsEndpoint] = await Promise.all([
          fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`).catch(() => null),
          fetch(`${getApiBase()}/account/posts`, { cache: 'no-store' }).catch(() => null),
          listRepoRecordsFromCollections(activeAccount.agent, did, [VIEW_COLLECTION, LEGACY_VIEW_COLLECTION]),
          listRepoRecordsFromCollections(activeAccount.agent, did, [BLOCK_COLLECTION, LEGACY_BLOCK_COLLECTION]),
          listTagFollowRecords(activeAccount.agent, did),
          Promise.all([
            listRepoRecords(activeAccount.agent, did, FOLLOW_COLLECTION).catch(() => []),
            listRepoRecords(activeAccount.agent, did, AUTHOR_FOLLOW_COLLECTION).catch(() => []),
          ]).then(([current, legacy]) => [...current, ...legacy]),
          AsyncStorage.getItem(SAVED_OWNER_KEY),
          resolvePdsEndpoint(did),
        ]);
        if (cancelled) return;
        if (profileResponse?.ok) setAccountProfile(await profileResponse.json());
        setAccountPds(pdsEndpoint);
        const publishedPosts = postsResponse?.ok ? await postsResponse.json() : [];
        const postByUri = new Map((Array.isArray(publishedPosts) ? publishedPosts : []).map((post) => [post.uri, post]));
        const viewSeen = new Set();
        const viewed = [...viewRecords]
          .filter((record) => typeof record.value?.document === 'string' && record.value.document.startsWith('at://'))
          .sort((a, b) => (Date.parse(b.value?.createdAt || '') || 0) - (Date.parse(a.value?.createdAt || '') || 0))
          .filter((record) => {
            const uri = record.value.document;
            if (viewSeen.has(uri)) return false;
            viewSeen.add(uri);
            return true;
          })
          .slice(0, 50)
          .map((record) => {
            const uri = record.value.document;
            const post = postByUri.get(uri) || {};
            const key = storyRecordKey(uri);
            return { ...post, uri, title: post.title || 'Viewed story', publishedAt: post.publishedAt, viewedAt: record.value.createdAt };
          });
        setViewedStories(viewed);
        const blockedByDid = new Map();
        for (const record of blockRecords) {
          if (typeof record.uri !== 'string' || typeof record.value?.subject !== 'string') continue;
          const subject = record.value.subject;
          const collection = recordCollection(record.uri) || BLOCK_COLLECTION;
          // Current-collection records win over an unmigrated legacy duplicate.
          if (blockedByDid.has(subject) && collection !== BLOCK_COLLECTION) continue;
          blockedByDid.set(subject, { rkey: record.uri.split('/').pop(), collection, did: subject, createdAt: record.value.createdAt });
        }
        setBlockedAccounts([...blockedByDid.values()]);
        setTagFollows(followRecords);
        setAuthorFollows(coffeeFollowRecords
          .filter((record) => typeof record.uri === 'string' && typeof record.value?.subject === 'string' && (recordCollection(record.uri) === FOLLOW_COLLECTION ? ['author', 'user'].includes(record.value.type) : true))
          .map((record) => ({ rkey: record.uri.split('/').pop(), did: record.value.subject, type: recordCollection(record.uri) === FOLLOW_COLLECTION ? record.value.type : 'author', collection: recordCollection(record.uri) || AUTHOR_FOLLOW_COLLECTION, createdAt: record.value.createdAt })));

        const storedSaved = await AsyncStorage.getItem(SAVED_KEY);
        const cachedSaved = storedSaved ? JSON.parse(storedSaved) : [];
        const existingSaveRecords = await listAllSaveRecords(activeAccount.agent, did);
        const canImportDeviceSaves = !ownerValue || ownerValue === did;
        const savedUris = new Set(existingSaveRecords.map((record) => record.value?.target?.document).filter(Boolean));
        if (canImportDeviceSaves) {
          for (const story of cachedSaved) {
            if (!story?.uri || savedUris.has(story.uri)) continue;
            const record = { $type: SAVE_COLLECTION, target: { document: story.uri }, createdAt: new Date().toISOString() };
            const result = await activeAccount.agent.com.atproto.repo.createRecord({ repo: did, collection: SAVE_COLLECTION, record });
            existingSaveRecords.push({ uri: result.data.uri, value: record });
            savedUris.add(story.uri);
          }
        }
        if (cancelled) return;
        const syncedSaved = storiesFromRecords(existingSaveRecords, postByUri, cachedSaved);
        setSaved(syncedSaved);
        await Promise.all([
          AsyncStorage.setItem(SAVED_KEY, JSON.stringify(syncedSaved)),
          AsyncStorage.setItem(SAVED_OWNER_KEY, did),
        ]);

        try {
          const { data } = await activeAccount.agent.com.atproto.repo.getRecord({ repo: did, collection: 'cc.coffeencode.profile', rkey: 'self' });
          if (!cancelled && data.value?.$type === 'cc.coffeencode.profile') {
            setCoffeeProfile({
              ...data.value,
              avatarUrl: profileBlobUrl(data.value.avatar, did, 'avatar_medium'),
              bannerUrl: profileBlobUrl(data.value.banner, did, 'banner_medium'),
            });
          }
        } catch {
          if (!cancelled) setCoffeeProfile(null);
        }
      } catch (e) {
        if (!cancelled) setAccountDataError(e.message || 'Could not sync your account details.');
      } finally {
        if (!cancelled) setAccountDataLoading(false);
      }
    };
    loadAccountData();
    return () => { cancelled = true; };
  }, [account?.session?.did, savedLoaded, accountRefresh]);

  const loadComments = useCallback(async (storyUri, cursor = null, append = false) => {
    const requestId = append ? commentsRequestId.current : ++commentsRequestId.current;
    setCommentLoading(true);
    setCommentError('');
    try {
      const params = new URLSearchParams({ subject: storyUri, limit: '40' });
      if (account?.session?.did) params.set('did', account.session.did);
      if (cursor) params.set('cursor', cursor);
      // Comment state is public AT Protocol data, so it must not depend on the
      // private-site proof flow used for notifications and account settings.
      const response = await fetch(`${getApiBase()}/comments?${params.toString()}`, { cache: 'no-store' });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'Comments are temporarily unavailable.');
      if (!Array.isArray(payload.records)) throw new Error('The comments response was incomplete.');
      if (requestId !== commentsRequestId.current) return;
      const records = payload.records;
      setComments((current) => {
        if (!append) return records;
        const byUri = new Map(current.map((comment) => [comment.uri, comment]));
        records.forEach((comment) => byUri.set(comment.uri, comment));
        return [...byUri.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      });
      setCommentCursor(typeof payload.cursor === 'string' && payload.cursor ? payload.cursor : null);
      setCommentTotal(Number.isFinite(Number(payload.total)) ? Number(payload.total) : records.length);
      return records;
    } catch (e) {
      if (requestId === commentsRequestId.current) setCommentError(e.message || 'Could not load comments.');
      return null;
    } finally {
      if (requestId === commentsRequestId.current) setCommentLoading(false);
    }
  }, [account?.session?.did]);

  const animateArticleNav = useCallback((collapsed) => {
    if (navCollapsedRef.current === collapsed) return;
    navCollapsedRef.current = collapsed;
    Animated.timing(navCompactProgress, {
      toValue: collapsed ? 1 : 0,
      duration: 240,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    }).start();
  }, [navCompactProgress]);

  const onArticleScroll = useCallback((event) => {
    const offset = event.nativeEvent.contentOffset.y;
    const delta = offset - lastArticleScrollY.current;
    if (offset <= 8) {
      animateArticleNav(false);
      lastArticleScrollY.current = offset;
      return;
    }
    if (Math.abs(delta) < 8) return;
    animateArticleNav(delta > 0);
    lastArticleScrollY.current = offset;
  }, [animateArticleNav]);

  const openStory = useCallback(async (story) => {
    setSelected(story);
    setArticleRecord(null);
    setError('');
    setArticleLoading(true);
    setComments([]);
    setCommentTotal(0);
    setCommentCursor(null);
    setCommentError('');
    setReplyTarget(null);
    navCollapsedRef.current = false;
    navCompactProgress.setValue(0);
    lastArticleScrollY.current = 0;
    void loadComments(story.uri);
    if (story.cover) registerImageUrl(story.cover);
    setEngagement(null);
        setAuthorProfile(null);
    const authorDid = story.author?.did;
    if (authorDid) {
      (async () => {
        let bsky = null;
        let coffee = null;
        try {
          const r = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(authorDid)}`);
          if (r.ok) bsky = await r.json();
        } catch {}
        try {
          const pds = await resolvePdsEndpoint(authorDid);
          if (pds) {
            const r = await fetch(`${pds}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(authorDid)}&collection=cc.coffeencode.profile&rkey=self`);
            if (r.ok) {
              const { value } = await r.json();
              coffee = { ...value, avatarUrl: profileBlobUrl(value?.avatar, authorDid, 'avatar_small') };
            }
          }
        } catch {}
        setAuthorProfile((current) => current === null ? { did: authorDid, bsky, coffee, uri: story.uri } : current);
      })();
    }
    try {
      const storyResponse = await fetch(`${getApiBase()}/documents?uri=${encodeURIComponent(story.uri)}`, { cache: 'no-store' });
      if (!storyResponse.ok) throw new Error(`Story request failed (${storyResponse.status}). Please try again.`);
      const responseText = await storyResponse.text();
      const json = JSON.parse(responseText);
      cachePost(story.uri, json && typeof json === 'object' ? { ...json, story } : { content: responseText, story });
      if (json.error) throw new Error(json.error);
      const recordValue = json.record?.value;
      if (!recordValue || typeof recordValue !== 'object') {
        throw new Error('The document API did not return the source record. Update the API before opening this story.');
      }
      const content = recordValue.content || recordValue.textContent || recordValue.content?.textContent;
      const hasContent = (typeof content === 'string' && content.trim())
        || (content && typeof content === 'object' && (
          Array.isArray(content.pages) || Array.isArray(content.blocks) || Array.isArray(content.items)
        ))
        || Array.isArray(recordValue.blocks);
      if (!hasContent) throw new Error('This story has no readable structured content.');
      setArticleRecord(recordValue);
      const reactionQuery = `subject=${encodeURIComponent(story.uri)}${account?.session?.did ? `&did=${encodeURIComponent(account.session.did)}` : ''}`;
      const engagementResponse = await fetch(`${getApiBase()}/reactions?${reactionQuery}`).catch(() => null);
      if (engagementResponse?.ok) setEngagement(await engagementResponse.json());
      if (account?.agent) {
        account.agent.com.atproto.repo.createRecord({ repo: account.session.did, collection: VIEW_COLLECTION, record: { $type: VIEW_COLLECTION, document: story.uri, createdAt: new Date().toISOString() } })
          .then(() => setViewedStories((current) => [story, ...current.filter((item) => item.uri !== story.uri)].slice(0, 50)))
          .catch(() => {});
      }
    } catch (e) {
      const cached = getCachedPost(story.uri);
      if (cached?.record?.value) {
        log.warn('Story loaded from cache after fetch failed', `${story.uri}: ${e?.message}`);
        setArticleRecord(cached.record.value);
      } else if (cached && typeof cached.content === 'string') {
        log.warn('Story loaded from cache after fetch failed', `${story.uri}: ${e?.message}`);
        setArticleRecord({ content: cached.content });
      } else {
        log.error('Story open failed', `${story.uri}: ${e?.message}`);
        setError(e.message || 'This story could not be opened.');
      }
    } finally {
      setArticleLoading(false);
    }
  }, [account, loadComments]);

  const loadArchive = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch(`${getApiBase()}/documents?limit=100`);
      if (!response.ok) throw new Error('The archive is temporarily unavailable.');
      const data = await response.json();
      setArchiveStories(data.documents || []);
      setArchiveLoaded(true);
    } catch (e) { log.error('Archive load failed', e?.message); setError(e.message || 'Could not load the archive.'); }
    finally { setLoading(false); }
  }, []);

  const toggleSaved = async (story) => {
    if (!story?.uri || accountBusy) return;
    setAccountBusy(true);
    setError('');
    try {
      let currentlySaved = saved.some((item) => item.uri === story.uri);
      if (account?.agent) {
        const records = await listAllSaveRecords(account.agent, account.session.did);
        const matching = records.filter((item) => item.value?.target?.document === story.uri);
        currentlySaved = matching.length > 0;
        if (matching.length) {
          for (const item of matching) {
            await account.agent.com.atproto.repo.deleteRecord({ repo: account.session.did, collection: item.saveCollection || SAVE_COLLECTION, rkey: item.uri.split('/').pop() });
          }
        } else {
          await account.agent.com.atproto.repo.createRecord({ repo: account.session.did, collection: SAVE_COLLECTION, record: { $type: SAVE_COLLECTION, target: { document: story.uri }, createdAt: new Date().toISOString() } });
        }
      }
      const next = currentlySaved ? saved.filter((item) => item.uri !== story.uri) : [story, ...saved];
      setSaved(next);
      await AsyncStorage.setItem(SAVED_KEY, JSON.stringify(next));
      if (account?.session?.did) await AsyncStorage.setItem(SAVED_OWNER_KEY, account.session.did);
      if (account?.agent && selected?.uri === story.uri) {
        const response = await fetch(`${getApiBase()}/reactions?subject=${encodeURIComponent(story.uri)}&did=${encodeURIComponent(account.session.did)}`).catch(() => null);
        if (response?.ok) setEngagement(await response.json());
      }
    } catch (e) {
      setError(e.message || 'Could not sync this story to your account.');
    } finally {
      setAccountBusy(false);
    }
  };

  const toggleTagFollow = async (tag) => {
    const normalized = (tag || '').trim().toLocaleLowerCase();
    if (!normalized) return;
    if (!account?.agent) {
      setError('Sign in to follow tags and get notified about new matching stories.');
      return;
    }
    if (accountBusy) return;
    setAccountBusy(true);
    setError('');
    try {
      const existing = tagFollows.filter((item) => item.tag.toLocaleLowerCase() === normalized);
      if (existing.length) {
        for (const item of existing) {
          await account.agent.com.atproto.repo.deleteRecord({
            repo: account.session.did,
            collection: recordCollection(item.uri) || item.collection || LEGACY_TAG_FOLLOW_COLLECTION,
            rkey: item.rkey,
          });
        }
        // A legacy twin can coexist with the unified record until migration; remove
        // it as well so unfollowing cannot leave the tag followed.
        const legacyRecords = await listRepoRecords(account.agent, account.session.did, LEGACY_TAG_FOLLOW_COLLECTION).catch(() => []);
        for (const record of legacyRecords) {
          const legacyTag = typeof record.value?.tag === 'string' ? record.value.tag.trim().toLocaleLowerCase() : '';
          if (record.uri === existing[0].uri || legacyTag !== normalized) continue;
          await account.agent.com.atproto.repo.deleteRecord({ repo: account.session.did, collection: recordCollection(record.uri) || LEGACY_TAG_FOLLOW_COLLECTION, rkey: record.uri.split('/').pop() });
        }
        setTagFollows((current) => current.filter((item) => item.tag.toLocaleLowerCase() !== normalized));
      } else {
        const createdAt = new Date().toISOString();
        const rkey = await deterministicRkey(`tag:${normalized}`, 'follow');
        const result = await account.agent.com.atproto.repo.createRecord({
          repo: account.session.did,
          collection: FOLLOW_COLLECTION,
          rkey,
          record: { $type: FOLLOW_COLLECTION, type: 'tag', tag: normalized, createdAt },
        });
        setTagFollows((current) => [{
          uri: result?.data?.uri || `at://${account.session.did}/${FOLLOW_COLLECTION}/${rkey}`,
          rkey: result?.data?.uri?.split('/').pop() || rkey,
          collection: FOLLOW_COLLECTION,
          tag: normalized,
          createdAt,
        }, ...current]);
      }
    } catch (e) {
      setError(e.message || 'Could not update this tag follow.');
    } finally {
      setAccountBusy(false);
    }
  };

  const applyAuthorFollow = async (author, pickedTypes) => {
    const did = author?.did;
    if (!did || !account?.agent || !pickedTypes?.length) return;
    setAccountBusy(true);
    setError('');
    try {
      const repo = account.agent.com.atproto.repo;
      const repoDid = account.session.did;
      const existing = authorFollows.filter((item) => item.did?.toLowerCase() === did.toLowerCase());
      const currentByType = new Map(existing.map((item) => [item.type, item]));
      const created = [];
      const createdAt = new Date().toISOString();
      if (pickedTypes.includes('author') && !currentByType.has('author')) {
        const rkey = await deterministicRkey(`author:${did}`, 'follow');
        const result = await repo.createRecord({ repo: repoDid, collection: FOLLOW_COLLECTION, rkey, record: { $type: FOLLOW_COLLECTION, subject: did, type: 'author', createdAt } });
        created.push({ rkey: result?.data?.uri?.split('/').pop() || rkey, did, type: 'author', collection: FOLLOW_COLLECTION, createdAt });
        if (author.publicationUri) {
          const [bsky, subscription] = await Promise.all([
            listRepoRecords(repo, repoDid, BSKY_FOLLOW_COLLECTION).catch(() => []),
            listRepoRecords(repo, repoDid, SUBSCRIPTION_COLLECTION).catch(() => []),
          ]);
          if (!bsky.some((record) => record.value?.subject === did)) await repo.createRecord({ repo: repoDid, collection: BSKY_FOLLOW_COLLECTION, record: { $type: BSKY_FOLLOW_COLLECTION, subject: did, createdAt } });
          if (!subscription.some((record) => record.value?.publication === author.publicationUri)) await repo.createRecord({ repo: repoDid, collection: SUBSCRIPTION_COLLECTION, record: { $type: SUBSCRIPTION_COLLECTION, publication: author.publicationUri, createdAt } });
        }
      }
      if (pickedTypes.includes('user') && !currentByType.has('user')) {
        const rkey = await deterministicRkey(`user:${did}`, 'follow');
        const result = await repo.createRecord({ repo: repoDid, collection: FOLLOW_COLLECTION, rkey, record: { $type: FOLLOW_COLLECTION, subject: did, type: 'user', createdAt } });
        created.push({ rkey: result?.data?.uri?.split('/').pop() || rkey, did, type: 'user', collection: FOLLOW_COLLECTION, createdAt });
      }
      setAuthorFollows((current) => [...created, ...current]);
    } catch (e) { setError(e.message || 'Could not update this follow.'); }
    finally { setAccountBusy(false); }
  };

  const toggleAuthorFollow = async (author) => {
    const did = author?.did;
    if (!did) return;
    if (!account?.agent) { setError('Sign in to follow authors and get notified about new stories.'); return; }
    if (accountBusy) return;
    const existing = authorFollows.filter((item) => item.did?.toLowerCase() === did.toLowerCase());
    if (!existing.length) {
      if (author.publicationUri) {
        setFollowPrompt({ author, selected: { author: true, user: true } });
        return;
      }
      await applyAuthorFollow(author, ['user']);
      return;
    }
    setAccountBusy(true);
    setError('');
    try {
      const repo = account.agent.com.atproto.repo;
      for (const item of existing) await repo.deleteRecord({ repo: account.session.did, collection: item.collection || FOLLOW_COLLECTION, rkey: item.rkey });
      if (author.publicationUri) {
        const [bsky, subscription] = await Promise.all([
          listRepoRecords(repo, account.session.did, BSKY_FOLLOW_COLLECTION).catch(() => []),
          listRepoRecords(repo, account.session.did, SUBSCRIPTION_COLLECTION).catch(() => []),
        ]);
        for (const record of bsky.filter((item) => item.value?.subject === did)) await repo.deleteRecord({ repo: account.session.did, collection: BSKY_FOLLOW_COLLECTION, rkey: record.uri.split('/').pop() });
        for (const record of subscription.filter((item) => item.value?.publication === author.publicationUri)) await repo.deleteRecord({ repo: account.session.did, collection: SUBSCRIPTION_COLLECTION, rkey: record.uri.split('/').pop() });
      }
      setAuthorFollows((current) => current.filter((item) => item.did?.toLowerCase() !== did.toLowerCase()));
    } catch (e) { setError(e.message || 'Could not update this follow.'); }
    finally { setAccountBusy(false); }
  };

  const unblockAccount = async (blockedDid) => {
    if (!account?.agent || !blockedDid || accountBusy) return;
    const blocked = blockedAccounts.find((item) => item.did === blockedDid);
    if (!blocked?.rkey) return;
    setAccountBusy(true);
    setAccountDataError('');
    try {
      const collection = blocked.collection || BLOCK_COLLECTION;
      await account.agent.com.atproto.repo.deleteRecord({ repo: account.session.did, collection, rkey: blocked.rkey });
      // Remove a duplicate in the other collection too: unmigrated accounts can
      // hold both records for the same subject until the migration runs, and a
      // leftover copy would keep the account blocked.
      const otherCollection = collection === BLOCK_COLLECTION ? LEGACY_BLOCK_COLLECTION : BLOCK_COLLECTION;
      const duplicates = await listRepoRecords(account.agent, account.session.did, otherCollection).catch(() => []);
      for (const duplicate of duplicates) {
        if (duplicate.value?.subject !== blockedDid || typeof duplicate.uri !== 'string') continue;
        await account.agent.com.atproto.repo.deleteRecord({ repo: account.session.did, collection: otherCollection, rkey: duplicate.uri.split('/').pop() });
      }
      setBlockedAccounts((current) => current.filter((item) => item.did !== blockedDid));
    } catch (e) {
      setAccountDataError(e.message || 'Could not unblock this account.');
    } finally {
      setAccountBusy(false);
    }
  };

  const handleLogin = async () => {
    if (!loginHandle.trim()) { setError('Enter your AT Protocol handle to continue.'); return; }
    setAccountBusy(true); setError('');
    try {
      const response = await fetch(`${getApiBase()}/authors/check?handle=${encodeURIComponent(loginHandle.trim())}`);
      const data = response.ok ? await response.json() : {};
      setAccount(await signIn(loginHandle.trim(), Boolean(data.isAuthor)));
      log.info('Signed in', loginHandle.trim());
      setLoginHandle('');
      setAccountView(null);
      setSettingsPage(null);
      setKnownAccounts(await listKnownAccounts());
    } catch (e) { log.warn('Sign-in failed', e?.message); setError(e.message || 'Sign-in could not be completed.'); }
    finally { setAccountBusy(false); }
  };

  const getInviteCode = async () => {
    if (inviteLoading) return;
    setInviteLoading(true);
    setInviteError('');
    try {
      const ticketResponse = await fetch(`${getApiBase()}/invite-ticket`, { method: 'POST', cache: 'no-store' });
      const ticketPayload = await ticketResponse.json().catch(() => ({}));
      if (!ticketResponse.ok) throw new Error(ticketPayload.error || 'An invite code is temporarily unavailable. Please try again.');
      if (typeof ticketPayload.ticket !== 'string' || !ticketPayload.ticket) throw new Error('The invite service returned an invalid ticket.');
      const response = await fetch(`${getApiBase()}/invite-code`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket: ticketPayload.ticket }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error || 'An invite code is temporarily unavailable. Please try again.');
      if (typeof payload.code !== 'string' || !payload.code.trim()) throw new Error('The invite service returned an invalid code.');
      setInviteCode(payload.code.trim());
    } catch (e) {
      setInviteError(e.message || 'Could not get an invite code.');
    } finally {
      setInviteLoading(false);
    }
  };

  const continueAccountCreation = async () => {
    if (!inviteCode || accountBusy) return;
    setAccountBusy(true);
    setError('');
    try {
      setAccount(await createAccount());
      log.info('Account created');
      setAccountView(null);
      setKnownAccounts(await listKnownAccounts());
    } catch (e) {
      log.warn('Account creation failed', e?.message);
      setError(e.message || 'Account creation could not be started.');
    } finally {
      setAccountBusy(false);
    }
  };

  const sendComment = async () => {
    const text = commentDraft.trim();
    if (!account?.agent) { setSelected(null); setTab('Account'); setError('Sign in to post a comment.'); return; }
    if (!text || accountBusy) return;
    setAccountBusy(true); setError(''); setCommentError('');
    try {
      const createdAt = new Date().toISOString();
      const record = {
        $type: 'cc.coffeencode.comment',
        subject: { uri: selected.uri },
        ...(replyTarget ? { reply: { parent: { uri: replyTarget.uri } } } : {}),
        text,
        createdAt,
      };
      const result = await account.agent.com.atproto.repo.createRecord({ repo: account.session.did, collection: 'cc.coffeencode.comment', record });
      const optimisticComment = {
        uri: result.data.uri,
        did: account.session.did,
        handle: accountProfile?.handle || account.session.did,
        displayName: accountProfile?.displayName,
        avatar: accountProfile?.avatar,
        text,
        createdAt,
        parentUri: replyTarget?.uri,
        likeCount: 0,
        liked: false,
      };
      setComments((current) => [...current, optimisticComment].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
      setCommentTotal((current) => current + 1);
      setCommentDraft('');
      setReplyTarget(null);
    } catch (e) { setCommentError(e.message || 'Could not publish your comment.'); }
    finally { setAccountBusy(false); }
  };

  const markNotificationsRead = async () => {
    if (!account?.agent || notificationsMarkingRead) return;
    setNotificationsMarkingRead(true);
    setNotificationsError('');
    const lastRead = new Date().toISOString();
    const record = { $type: NOTIFICATION_READ_COLLECTION, lastRead };
    try {
      const request = {
        repo: account.session.did,
        collection: NOTIFICATION_READ_COLLECTION,
        rkey: 'self',
        record,
      };
      if (notificationMarkerExists) {
        await account.agent.com.atproto.repo.putRecord(request);
      } else {
        await account.agent.com.atproto.repo.createRecord(request);
      }
      setNotificationMarkerExists(true);
      setNotificationsReadAt(lastRead);
      setNotificationsUnreadCount(0);
    } catch (markError) {
      setNotificationsError(markError.message || 'Could not save your notification read status.');
    } finally {
      setNotificationsMarkingRead(false);
    }
  };

  useEffect(() => {
    if ((tab !== 'Notifications' && accountView !== 'notifications') || !account?.agent || !notificationsLoadedAt || notificationsLoading) return undefined;
    const cutoff = notificationsReadAt ? Date.parse(notificationsReadAt) : Number.NEGATIVE_INFINITY;
    const hasUnread = notifications.some((item) => {
      const timestamp = Date.parse(item.createdAt || '');
      return !Number.isFinite(timestamp) || timestamp > cutoff;
    });
    if (!hasUnread || notificationsMarkingRead || notificationAutoMarkAttemptedAt.current === notificationsLoadedAt) return undefined;
    const timeout = setTimeout(() => {
      notificationAutoMarkAttemptedAt.current = notificationsLoadedAt;
      void markNotificationsRead();
    }, 5000);
    return () => clearTimeout(timeout);
  }, [tab, accountView, account, notificationsLoadedAt, notificationsLoading, notificationsMarkingRead, notifications, notificationsReadAt]);

  const toggleCommentLike = async (comment) => {
    if (!account?.agent) { setSelected(null); setTab('Account'); setError('Sign in to like a comment.'); return; }
    if (accountBusy) return;
    setAccountBusy(true);
    setCommentError('');
    try {
      if (comment.liked) {
        let rkey = comment.likeRkey;
        let collection = comment.likeCollection === LEGACY_COMMENT_LIKE_COLLECTION ? LEGACY_COMMENT_LIKE_COLLECTION : LIKE_COLLECTION;
        if (!rkey) {
          const records = await listRepoRecords(account.agent, account.session.did, collection);
          const found = records.find((record) => record.value?.subject?.uri === comment.uri);
          rkey = found?.uri.split('/').pop();
          if (!rkey && collection !== LEGACY_COMMENT_LIKE_COLLECTION) {
            const legacyRecords = await listRepoRecords(account.agent, account.session.did, LEGACY_COMMENT_LIKE_COLLECTION);
            const legacy = legacyRecords.find((record) => record.value?.subject?.uri === comment.uri);
            rkey = legacy?.uri.split('/').pop();
            if (rkey) collection = LEGACY_COMMENT_LIKE_COLLECTION;
          }
        }
        if (!rkey) throw new Error('Could not find your comment like. Refresh comments and try again.');
        await account.agent.com.atproto.repo.deleteRecord({ repo: account.session.did, collection, rkey });
        setComments((current) => current.map((item) => item.uri === comment.uri ? { ...item, liked: false, likeCount: Math.max(0, (item.likeCount || 0) - 1), likeRkey: undefined, likeCollection: undefined } : item));
      } else {
        const result = await account.agent.com.atproto.repo.createRecord({ repo: account.session.did, collection: LIKE_COLLECTION, record: { $type: LIKE_COLLECTION, subject: { uri: comment.uri }, createdAt: new Date().toISOString() } });
        const rkey = result.data.uri.split('/').pop();
        setComments((current) => current.map((item) => item.uri === comment.uri ? { ...item, liked: true, likeCount: (item.likeCount || 0) + 1, likeRkey: rkey, likeCollection: LIKE_COLLECTION } : item));
      }
    } catch (e) { setCommentError(e.message || 'Could not update your comment like.'); }
    finally { setAccountBusy(false); }
  };

  const toggleReaction = async (kind) => {
    if (!account?.agent) { setSelected(null); setTab('Account'); setError('Sign in to react to this story.'); return; }
    const collection = kind === 'like' ? LIKE_COLLECTION : DISLIKE_COLLECTION;
    setAccountBusy(true); setError('');
    try {
      const oppositeKind = kind === 'like' ? 'dislike' : 'like';
      let oppositeWasActive = false;
      const targetMatches = (item) => kind === 'like'
        ? item.value?.subject?.uri === selected.uri || item.value?.document === selected.uri
        : item.value?.document === selected.uri;
      const records = await listRepoRecords(account.agent, account.session.did, collection);
      let existing = records.find(targetMatches);
      let existingCollection = collection;
      if (!existing && kind === 'like') {
        for (const legacyCollection of [LEGACY_POST_LIKE_COLLECTION]) {
          const legacyRecords = await listRepoRecords(account.agent, account.session.did, legacyCollection).catch(() => []);
          existing = legacyRecords.find((item) => item.value?.document === selected.uri || item.value?.subject?.uri === selected.uri);
          if (existing) {
            existingCollection = legacyCollection;
            break;
          }
        }
      }
      if (existing) await account.agent.com.atproto.repo.deleteRecord({ repo: account.session.did, collection: existingCollection, rkey: existing.uri.split('/').pop() });
      else {
        const other = kind === 'like' ? DISLIKE_COLLECTION : LIKE_COLLECTION;
        const oppositeRecords = await listRepoRecords(account.agent, account.session.did, other);
        let previous = oppositeRecords.find((item) => kind === 'like'
          ? item.value?.document === selected.uri
          : item.value?.subject?.uri === selected.uri || item.value?.document === selected.uri);
        let previousCollection = other;
        if (!previous && kind === 'dislike') {
          for (const legacyCollection of [LEGACY_POST_LIKE_COLLECTION]) {
            const legacyLikes = await listRepoRecords(account.agent, account.session.did, legacyCollection).catch(() => []);
            previous = legacyLikes.find((item) => item.value?.document === selected.uri || item.value?.subject?.uri === selected.uri);
            if (previous) {
              previousCollection = legacyCollection;
              break;
            }
          }
        }
        oppositeWasActive = Boolean(previous);
        const record = kind === 'like'
          ? { $type: LIKE_COLLECTION, subject: { uri: selected.uri }, createdAt: new Date().toISOString() }
          : { $type: DISLIKE_COLLECTION, document: selected.uri, createdAt: new Date().toISOString() };
        await account.agent.com.atproto.repo.createRecord({ repo: account.session.did, collection, record });
        if (previous) await account.agent.com.atproto.repo.deleteRecord({ repo: account.session.did, collection: previousCollection, rkey: previous.uri.split('/').pop() });
      }
      const wasActive = Boolean(existing);
      const localState = (current) => current && ({
        ...current,
        [`${kind}d`]: !wasActive,
        [`${kind}s`]: Math.max(0, (current[`${kind}s`] || 0) + (wasActive ? -1 : 1)),
        ...(oppositeWasActive ? {
          [`${oppositeKind}d`]: false,
          [`${oppositeKind}s`]: Math.max(0, (current[`${oppositeKind}s`] || 0) - 1),
        } : {}),
      });
      setEngagement(localState);
      const response = await fetch(`${getApiBase()}/reactions?subject=${encodeURIComponent(selected.uri)}&did=${encodeURIComponent(account.session.did)}`, { cache: 'no-store' }).catch(() => null);
      if (response?.ok) {
        const indexed = await response.json();
        setEngagement((current) => current && ({
          ...indexed,
          // The backlink index can lag behind a successful repo write. Keep
          // this account's just-written state and optimistic count until it catches up.
          [`${kind}d`]: !wasActive,
          [`${kind}s`]: indexed[`${kind}d`] === !wasActive ? indexed[`${kind}s`] : current[`${kind}s`],
          ...(oppositeWasActive ? {
            [`${oppositeKind}d`]: false,
            [`${oppositeKind}s`]: indexed[`${oppositeKind}d`] === false ? indexed[`${oppositeKind}s`] : current[`${oppositeKind}s`],
          } : {}),
        }));
      }
    } catch (e) { setError(e.message || 'Could not update your reaction.'); }
    finally { setAccountBusy(false); }
  };

    const articleAuthor = selected?.author?.did ? {
    did: selected.author.did,
    handle: authorProfile?.bsky?.handle || selected.author.handle,
    name: authorProfile?.coffee?.displayName || authorProfile?.bsky?.displayName || selected.author.displayName || selected.author.handle || storyAuthor(selected),
    avatar: authorProfile?.coffee?.avatarUrl || authorProfile?.bsky?.avatar || selected.author.avatar,
    bio: authorProfile?.coffee?.description || authorProfile?.bsky?.description || selected.author.description || '',
  } : null;
  const readingMinutes = articleReadingTime(articleRecord) || articleReadingTime(selected);
  const readerBodyStyle = useMemo(() => readerTextStyle(readerPrefs), [readerPrefs]);
  const openAuthorProfile = () => Linking.openURL(`https://bsky.app/profile/${encodeURIComponent(articleAuthor.handle || articleAuthor.did)}`);
  const closeStory = () => { commentsRequestId.current += 1; setCommentLoading(false); setSelected(null); setArticleRecord(null); setError(''); setReplyTarget(null); animateArticleNav(false); lastArticleScrollY.current = 0; };
  const allArchiveStories = archiveLoaded ? archiveStories : stories;
  const tags = [...new Set(allArchiveStories.flatMap((story) => story.tags || []))].sort((a, b) => a.localeCompare(b));
  const visibleStories = allArchiveStories.filter((story) => {
    const matchesAuthor = !activeAuthor || story.author?.did === activeAuthor.did;
    const haystack = `${story.title} ${story.description || ''} ${storyAuthor(story)}`.toLocaleLowerCase();
    const matchesTag = !activeTag || story.tags?.some((tag) => tag.toLocaleLowerCase() === activeTag.toLocaleLowerCase());
    return matchesAuthor && matchesTag && haystack.includes(query.trim().toLocaleLowerCase());
  });
  const authors = feed?.authors || [];
  const promotion = feed?.promotion;
  const recentStories = [feed?.hero, ...(feed?.latest || [])].filter(Boolean);
  const topStories = recentStories.slice(0, 3);
  const remainingLatest = [...recentStories.slice(3), ...(feed?.more || [])];
  const pinnedStories = feed?.pinned || [];
  const notificationBadgeCount = account?.agent ? notificationsUnreadCount : 0;
  const openContributor = (author) => { setActiveAuthor(author); setTab('Authors'); };
  const selectMainTab = (destination) => { commentsRequestId.current += 1; setCommentLoading(false); setSelected(null); setReplyTarget(null); setTab(destination); setActiveAuthor(null); if (destination === 'Account') { setSettingsPage(null); setAccountView(null); setActiveList(null); setListPicker(false); } animateArticleNav(false); };

  const onArticleTouchStart = (event) => {
    const touch = event.nativeEvent.touches?.[0] || event.nativeEvent;
    articleTouchStart.current = { x: touch.pageX, y: touch.pageY };
  };
  const onArticleTouchEnd = (event) => {
    const start = articleTouchStart.current;
    articleTouchStart.current = null;
    if (!start) return;
    const touch = event.nativeEvent.changedTouches?.[0] || event.nativeEvent;
    const dx = touch.pageX - start.x;
    const dy = touch.pageY - start.y;
    if (Math.abs(dy) > 110 && Math.abs(dx) < 70 && dy > 0 && lastArticleScrollY.current <= 8) {
      closeStory();
      return;
    }
    if (Math.abs(dx) < 88 || Math.abs(dx) < Math.abs(dy) * 1.35) return;
    const collection = [...topStories, ...pinnedStories, ...remainingLatest];
    const index = collection.findIndex((story) => story.uri === selected?.uri);
    if (dx > 0) {
      if (index > 0) openStory(collection[index - 1]);
      else closeStory();
    } else if (index >= 0 && index < collection.length - 1) {
      openStory(collection[index + 1]);
    }
  };

  const renderLatest = () => <ScrollView contentContainerStyle={styles.homeContent} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => loadFeed(true)} tintColor={C.muted} /> }>
    <SectionBar title="Latest" detail={`${feed?.totalAvailable ?? stories.length} STORIES`} />
    {error ? <View style={styles.empty}><Text style={styles.error}>{error}</Text><Pressable onPress={() => loadFeed()}><Text style={styles.action}>TRY AGAIN</Text></Pressable></View>
      : !stories.length ? <Text style={styles.emptyText}>No stories have been published yet. Please check back soon.</Text>
        : topStories.map((story, index) => <StoryRow key={story.uri || `${story.title}-${index}`} story={story} featured={index === 0} compact={index > 0} onPress={() => openStory(story)} />)}
    {!!pinnedStories.length && <><SectionBar title="Pinned" detail={`${pinnedStories.length} PICKS`} />{pinnedStories.map((story) => <StoryRow key={`pinned-${story.uri}`} story={story} compact keepPlaceholder onPress={() => openStory(story)} />)}</>}
    {!!promotion && <Pressable style={styles.promotion} onPress={() => Linking.openURL(promotion.url)}><Text style={styles.promoTitle}>We're looking for writers</Text><Text style={styles.promoDescription}>Coffee &amp; Code is made possible thanks to you! One way you can contribute is to write for us!</Text><Text style={styles.action}>WRITE FOR US  ›</Text></Pressable>}
    {!!remainingLatest.length && <><SectionBar title="More stories" detail={`${remainingLatest.length} STORIES`} />{remainingLatest.map((story) => <StoryRow key={`more-${story.uri}`} story={story} compact onPress={() => openStory(story)} />)}</>}
    {!!authors.length && <><SectionBar title="Authors" />{authors.map((author) => <Pressable key={author.did} accessibilityRole="button" accessibilityLabel={`Open contributor profile for ${author.displayName || author.handle}`} style={styles.authorRow} onPress={() => openContributor(author)}>
      {author.avatar ? <SkeletonImage source={{ uri: author.avatar }} imagePreset="avatar_thumb" accessibilityLabel={`${author.displayName || author.handle} profile photo`} style={styles.avatar} /> : <View style={styles.avatarPlaceholder}><Text style={styles.avatarInitial}>{(author.displayName || author.handle || 'C')[0].toUpperCase()}</Text></View>}
      <View style={styles.authorCopy}><Text style={styles.authorName}>{author.displayName || author.handle}</Text><Text style={styles.meta}>@{author.handle}  ·  {author.storyCount} {author.storyCount === 1 ? 'STORY' : 'STORIES'}</Text></View><Text style={styles.chevron}>›</Text>
    </Pressable>)}</>}
  </ScrollView>;

  const renderSearch = () => <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => loadFeed(true)} tintColor={C.muted} />}>
    <Text style={styles.pageTitle}>Find a story</Text>
    <TextInput value={query} onChangeText={setQuery} placeholder="Search headlines, authors, topics" placeholderTextColor={C.muted} autoCapitalize="none" returnKeyType="search" style={styles.searchInput} accessibilityLabel="Search stories" />
    <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tagStrip} contentContainerStyle={styles.tagContent}>
      {['', ...tags].map((tag) => <Pressable key={tag || 'all'} onPress={() => setActiveTag(tag)} style={[styles.tagChip, activeTag === tag && styles.tagChipActive]}><Text style={[styles.tagText, activeTag === tag && styles.tagTextActive]}>{tag || 'All topics'}</Text></Pressable>)}
    </ScrollView>
    {!!activeTag && !!account?.agent && <Pressable accessibilityRole="button" accessibilityState={{ selected: tagFollows.some((item) => item.tag.toLocaleLowerCase() === activeTag.toLocaleLowerCase()) }} accessibilityLabel={`${tagFollows.some((item) => item.tag.toLocaleLowerCase() === activeTag.toLocaleLowerCase()) ? 'Unfollow' : 'Follow'} ${activeTag}`} disabled={accountBusy} onPress={() => toggleTagFollow(activeTag)} style={[styles.tagChip, styles.tagFollowChip, tagFollows.some((item) => item.tag.toLocaleLowerCase() === activeTag.toLocaleLowerCase()) && styles.tagChipActive]}>
      <Text style={[styles.tagText, tagFollows.some((item) => item.tag.toLocaleLowerCase() === activeTag.toLocaleLowerCase()) && styles.tagTextActive]}>{tagFollows.some((item) => item.tag.toLocaleLowerCase() === activeTag.toLocaleLowerCase()) ? 'Following' : 'Follow tag'}</Text>
    </Pressable>}
    <SectionBar title={query ? 'Search results' : 'All stories'} detail={`${visibleStories.length} SHOWN`} />
    {visibleStories.length ? visibleStories.map((story, index) => <StoryRow key={story.uri || `${story.title}-${index}`} story={story} compact onPress={() => openStory(story)} />)
      : <Text style={styles.emptyText}>{query ? 'No stories match that search. Try another title, topic, or author.' : 'Stories will appear here as they are published.'}</Text>}
  </ScrollView>;

  const renderSaved = () => <ScrollView contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={savedRefreshing} onRefresh={refreshSaved} tintColor={C.muted} />}>
    <Text style={styles.pageTitle}>Saved stories</Text>
    {saved.length ? saved.map((story, index) => <SwipeableDeleteRow key={story.uri || index} accessibilityLabel={`Remove ${story.title} from your saved list`} onDelete={() => toggleSaved(story)}><StoryRow compact story={story} onPress={() => openStory(story)} /></SwipeableDeleteRow>) : <View style={styles.empty}><Text style={styles.emptyTitle}>Save a story for later</Text><Text style={styles.emptyText}>Tap the bookmark on any story to add it to your saved list. {account ? 'Your saved list syncs with your Coffee & Code account.' : 'Saved stories stay on this device until you sign in.'}</Text></View>}
  </ScrollView>;

  const renderNotificationItem = (item) => {
    const message = item.type === 'comment.like' ? 'liked your reply'
      : item.type === 'post.like' ? 'liked your story'
        : item.type === 'post.save' ? 'saved your story'
        : item.type === 'post.view' ? 'viewed your story'
        : item.type === 'comment.reply' ? 'replied to your comment on'
        : item.type === 'follow' ? (item.followType === 'author' ? 'follows your stories' : 'follows your forum activity')
        : item.type === 'forum.post' ? 'posted in the forum:'
        : item.type === 'forum.reply' ? 'replied in the forum thread'
          : 'commented on';
    const forumItem = item.type === 'forum.post' || item.type === 'forum.reply';
    const destination = item.documentPath && (/^https?:\/\//i.test(item.documentPath) ? item.documentPath : `https://coffeencode.cc${item.documentPath.startsWith('/') ? '' : '/'}${item.documentPath}`);
    const story = stories.find((candidate) => candidate.uri === item.documentUri)
      || { uri: item.documentUri, title: item.documentTitle || 'Story' };
    const time = item.createdAt ? relativeNotificationTime(item.createdAt) : '';
    const openNotification = () => forumItem && destination ? Linking.openURL(destination) : openStory(story);
    const icon = item.type === 'follow' ? 'person.badge.plus' : item.type.includes('like') ? 'heart.fill' : item.type === 'post.save' ? 'bookmark.fill' : item.type === 'post.view' ? 'eye' : 'bubble.left';
    return <Pressable key={item.uri} accessibilityRole="button" accessibilityLabel={`${item.actorName || item.actorHandle || 'Someone'} ${message} ${item.documentTitle || ''}`} onPress={openNotification} style={styles.notificationRow}>
      {item.actorAvatar
        ? <SkeletonImage source={{ uri: item.actorAvatar }} imagePreset="avatar_thumb" accessibilityLabel={`${item.actorName || 'User'} profile photo`} style={styles.notificationAvatar} />
        : <View style={styles.notificationAvatarPlaceholder}><Text style={styles.notificationAvatarInitial}>{(item.actorName || item.actorHandle || '?')[0].toUpperCase()}</Text></View>}
      <View style={styles.notificationCopy}>
        <Text style={styles.notificationSummary}><Text style={styles.notificationActor}>{item.actorName || item.actorHandle || item.actorDid}</Text>{` ${message} `}<Text style={styles.notificationStory}>{item.documentTitle || (item.type === 'follow' ? '' : 'a story')}</Text></Text>
        {!!(item.text || item.targetText) && <Text numberOfLines={3} style={styles.notificationQuote}>“{item.type === 'comment.like' ? item.targetText : item.text}”</Text>}
        {!!time && <Text style={styles.notificationTime}>{time}</Text>}
      </View>
      <SymbolView name={icon} size={15} tintColor={item.type.includes('like') ? C.error : C.muted} />
    </Pressable>;
  };

  const renderForum = () => {
    const signedIn = Boolean(account?.agent);
    const isModerator = Boolean(account?.session?.did
      && forumConfig?.moderators?.some((did) => did.toLowerCase() === account.session.did.toLowerCase()));

    const voteControls = (item) => {
      const myVote = forumVotes[item.uri];
      return <View style={styles.forumVoteRow}>
        <Pressable accessibilityRole="button" accessibilityLabel="Upvote" disabled={forumBusy} onPress={() => castForumVote(item, 'up')} style={[styles.forumVoteButton, myVote === 'up' && styles.forumVoteButtonActive]}>
          <SymbolView name="arrow.up" size={13} tintColor={myVote === 'up' ? C.bg : C.muted} />
        </Pressable>
        <Text style={styles.forumVoteScore}>{item.score || 0}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Downvote" disabled={forumBusy} onPress={() => castForumVote(item, 'down')} style={[styles.forumVoteButton, myVote === 'down' && styles.forumVoteButtonActive]}>
          <SymbolView name="arrow.down" size={13} tintColor={myVote === 'down' ? C.bg : C.muted} />
        </Pressable>
      </View>;
    };

    const modControls = (item, root = false) => {
      if (!isModerator) return null;
      const actions = root
        ? [[item.pinned ? 'unpin' : 'pin', item.pinned ? 'UNPIN' : 'PIN'],
           [item.locked ? 'unlock' : 'lock', item.locked ? 'UNLOCK REPLIES' : 'LOCK REPLIES'],
           ['hide', 'HIDE'], ['remove', 'REMOVE']]
        : [['hide', 'HIDE'], ['remove', 'REMOVE']];
      return <View style={styles.forumModRow}>
        {actions.map(([action, label]) => (
          <Pressable key={action} accessibilityRole="button" disabled={forumBusy} onPress={() => moderateForumSubject(item, action)} style={styles.forumModButton}>
            <Text style={styles.forumModLabel}>{label}</Text>
          </Pressable>
        ))}
      </View>;
    };

    const byline = (item) => <View style={styles.forumByline}>
      {item.avatar
        ? <SkeletonImage source={{ uri: item.avatar }} imagePreset="avatar_thumb" accessibilityLabel={`${item.name} profile photo`} style={styles.forumAvatar} />
        : <View style={styles.forumAvatarPlaceholder}><Text style={styles.avatarInitial}>{(item.name || 'C')[0].toUpperCase()}</Text></View>}
      <Text style={styles.meta} numberOfLines={1}>{item.name} · {formatDate(item.createdAt)}</Text>
      {!!item.pinned && <Text style={styles.forumBadge}>PINNED</Text>}
    </View>;

    const images = (list) => list?.length ? <View style={styles.forumImages}>
      {list.map((image, index) => <SkeletonImage key={`${image.url}-${index}`} source={{ uri: image.url }} accessibilityLabel={image.alt || 'Forum image'} style={styles.forumImage} resizeMode="cover" />)}
    </View> : null;

    if (forumThread) {
      const post = forumThread.post;
      const childrenByParent = new Map();
      for (const reply of forumThread.replies) {
        const children = childrenByParent.get(reply.parentUri) || [];
        children.push(reply);
        childrenByParent.set(reply.parentUri, children);
      }
      const renderReply = (reply, depth, ancestors) => {
        if (ancestors.has(reply.uri) || depth > 12) return null;
        const next = new Set(ancestors);
        next.add(reply.uri);
        return <View key={reply.uri} style={[styles.forumReply, depth > 1 && { marginLeft: 14 }]}>
          {byline(reply)}
          <Text style={styles.forumReplyContent}>{forumText(reply.content)}</Text>
          {images(reply.images)}
          <View style={styles.forumFooter}>
            {voteControls(reply)}
            {!forumThread.locked && signedIn && <Pressable accessibilityRole="button" onPress={() => setForumReplyTarget(reply)}><Text style={styles.action}>REPLY</Text></Pressable>}
          </View>
          {modControls(reply)}
          {(childrenByParent.get(reply.uri) || []).map((child) => renderReply(child, depth + 1, next))}
        </View>;
      };
      return <ScrollView contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={forumThreadLoading} onRefresh={() => openForumThread(post)} tintColor={C.muted} />}>
        <Pressable accessibilityRole="button" onPress={() => { setForumThread(null); setForumReplyTarget(null); }}><Text style={styles.action}>← ALL DISCUSSIONS</Text></Pressable>
        {!!post.pinned && <Text style={[styles.forumBadge, { alignSelf: 'flex-start', marginLeft: 0, marginTop: 10 }]}>PINNED DISCUSSION</Text>}
        <Text style={styles.pageTitle}>{post.title}</Text>
        {byline(post)}
        <Text style={styles.forumBody}>{forumText(post.content)}</Text>
        {images(post.images)}
        <View style={styles.forumFooter}>
          {voteControls(post)}
          {post.tags.map((tag) => <Text key={tag} style={styles.forumTagChipText}>#{tag}</Text>)}
        </View>
        {modControls(post, true)}
        <SectionBar title="Replies" detail={String(forumThread.replies.length)} />
        {!!forumThreadError && <Text accessibilityRole="alert" style={styles.error}>{forumThreadError}</Text>}
        {forumThread.locked
          ? <Text style={styles.emptyText}>Replies are locked by a forum moderator.</Text>
          : <View style={styles.commentComposer}>
            {!!forumReplyTarget && <View style={styles.replyingTo}>
              <View style={{ flex: 1 }}>
                <Text style={styles.fieldLabel}>REPLYING TO</Text>
                <Text style={styles.commentAuthor}>{forumReplyTarget.name || forumReplyTarget.handle}</Text>
              </View>
              <Pressable accessibilityRole="button" onPress={() => setForumReplyTarget(null)}><Text style={styles.action}>CANCEL</Text></Pressable>
            </View>}
            <Text style={styles.fieldLabel}>{signedIn ? forumReplyTarget ? 'WRITE A REPLY' : 'JOIN THE DISCUSSION' : 'SIGN IN TO REPLY'}</Text>
            <TextInput value={forumReplyDraft} onChangeText={setForumReplyDraft} editable={signedIn && !forumBusy}
              placeholder={signedIn ? 'Write your reply…' : 'Sign in from the Account tab to reply'}
              placeholderTextColor={C.muted} multiline maxLength={30000} style={[styles.commentInput, !signedIn && styles.disabledInput]} />
            <Pressable accessibilityRole="button" disabled={forumBusy || (signedIn && !forumReplyDraft.trim())} onPress={sendForumReply}
              style={[styles.primaryButton, (forumBusy || (signedIn && !forumReplyDraft.trim())) && styles.disabledButton]}>
              <Text style={styles.primaryButtonText}>{forumBusy ? 'POSTING…' : !signedIn ? 'SIGN IN TO REPLY' : 'POST REPLY'}</Text>
            </Pressable>
          </View>}
        {(childrenByParent.get(post.uri) || []).map((reply) => renderReply(reply, 1, new Set([post.uri])))}
        {forumThreadLoading && <ActivityIndicator color={C.muted} style={{ marginVertical: 18 }} />}
      </ScrollView>;
    }

    if (forumComposing) {
      if (!signedIn) {
        return <ScrollView contentContainerStyle={styles.content}>
          <Pressable accessibilityRole="button" onPress={() => setForumComposing(false)}><Text style={styles.action}>← BACK TO FORUM</Text></Pressable>
          <View style={styles.empty}>
            <Text style={styles.emptyTitle}>Sign in to post</Text>
            <Text style={styles.emptyText}>Discussions are published to your own AT Protocol account. Sign in from the Account tab to start one.</Text>
            <Pressable accessibilityRole="button" onPress={() => { setForumComposing(false); selectMainTab('Account'); }} style={styles.notificationSignIn}><Text style={styles.primaryButtonText}>GO TO SIGN IN</Text></Pressable>
          </View>
        </ScrollView>;
      }
      return <ScrollView contentContainerStyle={styles.content}>
        <Pressable accessibilityRole="button" onPress={() => setForumComposing(false)}><Text style={styles.action}>← BACK TO FORUM</Text></Pressable>
        <Text style={styles.pageTitle}>Start a discussion</Text>
        <Text style={styles.pageSubtitle}>Share a project, ask a question, or start a conversation with the community.</Text>
        {!!forumError && <Text accessibilityRole="alert" style={styles.error}>{forumError}</Text>}
        <Text style={styles.fieldLabel}>TITLE</Text>
        <TextInput value={forumDraft.title} onChangeText={(title) => setForumDraft((draft) => ({ ...draft, title }))}
          placeholder="Give your discussion a clear title" placeholderTextColor={C.muted} maxLength={300} style={styles.commentInput} />
        <Text style={[styles.fieldLabel, { marginTop: 14 }]}>YOUR POST</Text>
        <TextInput value={forumDraft.content} onChangeText={(content) => setForumDraft((draft) => ({ ...draft, content }))}
          placeholder="Write your post in Markdown…" placeholderTextColor={C.muted} multiline maxLength={100000}
          style={[styles.commentInput, { minHeight: 160 }]} />
        <Text style={styles.meta}>Markdown is supported on the web; it is shown as plain text in the app.</Text>
        <Text style={[styles.fieldLabel, { marginTop: 14 }]}>TOPICS (COMMA-SEPARATED)</Text>
        <TextInput value={forumDraft.tags} onChangeText={(tags) => setForumDraft((draft) => ({ ...draft, tags }))}
          placeholder={forumConfig?.tags?.length ? forumConfig.tags.slice(0, 3).join(', ') : 'For example: projects, web development'}
          placeholderTextColor={C.muted} maxLength={256} style={styles.commentInput} />
        <Pressable accessibilityRole="button" accessibilityLabel="Add up to four images" disabled={forumBusy} onPress={pickForumImages} style={styles.forumImagePicker}>
          <Text style={styles.action}>ADD IMAGES ({forumImages.length}/4)</Text>
        </Pressable>
        {!!forumImages.length && <View style={styles.forumAttachmentEditor}>{forumImages.map((image, index) => <View key={image.uri} style={styles.forumAttachment}>
          <Image source={{ uri: image.uri }} accessibilityLabel={`Selected image ${index + 1}`} style={styles.forumAttachmentThumb} />
          <TextInput value={image.alt} onChangeText={(alt) => setForumImages((current) => current.map((item, itemIndex) => itemIndex === index ? { ...item, alt } : item))}
            placeholder={`Alt text for image ${index + 1}`} placeholderTextColor={C.muted} maxLength={1000} style={styles.forumAltInput} accessibilityLabel={`Alt text for image ${index + 1}`} />
          <Pressable accessibilityRole="button" accessibilityLabel={`Remove image ${index + 1}`} onPress={() => setForumImages((current) => current.filter((_, itemIndex) => itemIndex !== index))}><Text style={styles.action}>REMOVE</Text></Pressable>
        </View>)}</View>}
        <Pressable accessibilityRole="button" disabled={forumBusy || !forumDraft.title.trim() || !forumDraft.content.trim()} onPress={sendForumPost}
          style={[styles.primaryButton, (forumBusy || !forumDraft.title.trim() || !forumDraft.content.trim()) && styles.disabledButton, { marginTop: 16 }]}>
          <Text style={styles.primaryButtonText}>{forumBusy ? 'PUBLISHING…' : 'PUBLISH DISCUSSION'}</Text>
        </Pressable>
      </ScrollView>;
    }

    return <ScrollView contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={forumLoading && forumLoaded} onRefresh={() => loadForum({ page: 1 })} tintColor={C.muted} />}>
      <Text style={styles.pageTitle}>{forumConfig?.name || 'Forum'}</Text>
      {!!forumConfig?.description && <Text style={styles.pageSubtitle}>{forumText(forumConfig.description)}</Text>}
      {!!forumConfig?.rules?.length && <View style={styles.forumRuleCard}>
        <Text style={styles.fieldLabel}>COMMUNITY RULES</Text>
        {forumConfig.rules.map((rule, index) => <View key={`${rule.title}-${index}`} style={{ marginTop: 8 }}>
          <Text style={styles.forumRuleTitle}>{index + 1}. {rule.title}</Text>
          {!!rule.description && <Text style={styles.forumRuleText}>{rule.description}</Text>}
        </View>)}
      </View>}
      <Pressable accessibilityRole="button" onPress={() => setForumComposing(true)} style={[styles.forumCreateButton, { marginTop: 14 }]}>
        <Text style={styles.primaryButtonText}>START A DISCUSSION</Text>
      </Pressable>
      <View style={[styles.forumFooter, { marginTop: 16 }]}>
        <Pressable accessibilityRole="button" onPress={() => { setForumSort('new'); void loadForum({ page: 1, sort: 'new' }); }} style={[styles.forumTagChip, forumSort === 'new' && styles.forumTagChipActive]}>
          <Text style={[styles.forumTagChipText, forumSort === 'new' && styles.forumTagChipTextActive]}>NEWEST</Text>
        </Pressable>
        <Pressable accessibilityRole="button" onPress={() => { setForumSort('top'); void loadForum({ page: 1, sort: 'top' }); }} style={[styles.forumTagChip, forumSort === 'top' && styles.forumTagChipActive]}>
          <Text style={[styles.forumTagChipText, forumSort === 'top' && styles.forumTagChipTextActive]}>TOP</Text>
        </Pressable>
      </View>
      {!!forumConfig?.tags?.length && <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.forumTagRow}>
        <Pressable accessibilityRole="button" onPress={() => { setForumTag(''); void loadForum({ page: 1, tag: '' }); }} style={[styles.forumTagChip, !forumTag && styles.forumTagChipActive]}>
          <Text style={[styles.forumTagChipText, !forumTag && styles.forumTagChipTextActive]}>ALL</Text>
        </Pressable>
        {forumConfig.tags.map((tag) => <Pressable key={tag} accessibilityRole="button"
          onPress={() => { const next = forumTag === tag ? '' : tag; setForumTag(next); void loadForum({ page: 1, tag: next }); }}
          style={[styles.forumTagChip, forumTag === tag && styles.forumTagChipActive]}>
          <Text style={[styles.forumTagChipText, forumTag === tag && styles.forumTagChipTextActive]}>{tag}</Text>
        </Pressable>)}
      </ScrollView>}
      {!!forumError && <View><Text accessibilityRole="alert" style={styles.error}>{forumError}</Text><Pressable accessibilityRole="button" onPress={() => loadForum({ page: 1 })}><Text style={styles.action}>TRY AGAIN</Text></Pressable></View>}
      {forumLoading && !forumPosts.length && <ActivityIndicator color={C.muted} style={{ marginVertical: 28 }} />}
      {!forumLoading && forumLoaded && !forumPosts.length && !forumError && <Text style={styles.emptyText}>No discussions yet. Be the first to post.</Text>}
      {forumPosts.map((post) => <Pressable key={post.uri} accessibilityRole="button" accessibilityLabel={`Open discussion ${post.title}`} onPress={() => openForumThread(post)} style={styles.forumCard}>
        {byline(post)}
        <Text style={styles.forumTitle}>{post.title}</Text>
        <Text style={styles.forumExcerpt} numberOfLines={4}>{forumText(post.content.slice(0, 520))}</Text>
        <View style={styles.forumFooter}>
          {voteControls(post)}
          {post.tags.map((tag) => <Text key={tag} style={styles.forumTagChipText}>#{tag}</Text>)}
        </View>
      </Pressable>)}
      {forumHasMore && <Pressable accessibilityRole="button" disabled={forumLoading} onPress={() => loadForum({ page: forumPage + 1, append: true })} style={styles.loadCommentsButton}>
        <Text style={styles.action}>{forumLoading ? 'LOADING…' : 'OLDER DISCUSSIONS'}</Text>
      </Pressable>}
      {forumLoading && !!forumPosts.length && <ActivityIndicator color={C.muted} style={{ marginVertical: 12 }} />}
    </ScrollView>;
  };

  const renderNotifications = (onBack) => {
    if (!account?.agent) return <ScrollView contentContainerStyle={styles.content}>
      <Text style={styles.pageTitle}>Notifications</Text>
      <View style={styles.empty}>
        <Text style={styles.emptyTitle}>Your inbox is waiting</Text>
        <Text style={styles.emptyText}>Sign in to see comments on your stories and likes on those comments.</Text>
        <Pressable accessibilityRole="button" onPress={() => selectMainTab('Account')} style={styles.notificationSignIn}><Text style={styles.primaryButtonText}>GO TO SIGN IN</Text></Pressable>
      </View>
    </ScrollView>;

    const cutoff = notificationsReadAt ? Date.parse(notificationsReadAt) : Number.NEGATIVE_INFINITY;
    const unread = notifications.filter((item) => {
      const timestamp = Date.parse(item.createdAt || '');
      return !Number.isFinite(timestamp) || timestamp > cutoff;
    });
    const read = notifications.filter((item) => {
      const timestamp = Date.parse(item.createdAt || '');
      return Number.isFinite(timestamp) && timestamp <= cutoff;
    });
    const renderSection = (title, items, emptyText) => <View>
      <SectionBar title={title} detail={String(items.length)} />
      {items.length ? items.map(renderNotificationItem) : <Text style={styles.notificationEmpty}>{emptyText}</Text>}
    </View>;

    return <ScrollView contentContainerStyle={styles.content}
      refreshControl={<RefreshControl refreshing={notificationsRefreshing} onRefresh={() => loadNotifications(true)} tintColor={C.muted} />}>
      {!!onBack && <Pressable accessibilityRole="button" onPress={onBack} style={styles.backLink}><Text style={styles.action}>‹  BACK</Text></Pressable>}
      <Text style={[styles.pageTitle, onBack && { marginTop: 0 }]}>Notifications</Text>
      <Text style={styles.pageSubtitle}>Notifications are in beta testing, expect a slow response and degraded experience. Notifications API is in development.</Text>
      {!!notificationsError && <View><Text accessibilityRole="alert" style={styles.error}>{notificationsError}</Text><Pressable accessibilityRole="button" onPress={() => loadNotifications()}><Text style={styles.action}>TRY AGAIN</Text></Pressable></View>}
      {notificationsLoading
        ? <ActivityIndicator color={C.muted} style={{ marginVertical: 28 }} />
        : <>
          {renderSection('Unread', unread, 'No unread notifications.')}
          {renderSection('Read', read, 'No read notifications yet.')}
        </>}
    </ScrollView>;
  };

  const renderAuthors = () => <ScrollView contentContainerStyle={styles.content} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => loadFeed(true)} tintColor={C.muted} />}>
    {activeAuthor ? <Pressable onPress={() => setActiveAuthor(null)} style={styles.backLink}><Text style={styles.action}>‹  ALL CONTRIBUTORS</Text></Pressable> : <Pressable onPress={() => { setTab('Latest'); setActiveAuthor(null); }} style={styles.backLink}><Text style={styles.action}>‹  BACK TO HOME</Text></Pressable>}
    <Text style={[styles.pageTitle, { marginTop: 0 }]}>{activeAuthor?.displayName || 'Authors'}</Text>
    {activeAuthor && <Text style={styles.handle}>@{activeAuthor.handle}</Text>}
    {!activeAuthor ? authors.length ? authors.map((author) => <Pressable key={author.did} accessibilityRole="button" accessibilityLabel={`Open contributor profile for ${author.displayName || author.handle}`} style={styles.authorRow} onPress={() => setActiveAuthor(author)}>
      {author.avatar ? <SkeletonImage source={{ uri: author.avatar }} imagePreset="avatar_thumb" style={styles.avatar} /> : <View style={styles.avatarPlaceholder}><Text style={styles.avatarInitial}>{(author.displayName || author.handle || 'C')[0].toUpperCase()}</Text></View>}
      <View style={styles.authorCopy}><Text style={styles.authorName}>{author.displayName || author.handle}</Text><Text style={styles.meta}>@{author.handle}  ·  {author.storyCount} {author.storyCount === 1 ? 'STORY' : 'STORIES'}</Text></View><Text style={styles.chevron}>›</Text>
    </Pressable>) : <Text style={styles.emptyText}>Contributor profiles will appear here.</Text>
      : <><SectionBar title="Stories" detail={`${visibleStories.length} STORIES`} />{visibleStories.length ? visibleStories.map((story, index) => <StoryRow key={story.uri || `${story.title}-${index}`} story={story} onPress={() => openStory(story)} />) : <Text style={styles.emptyText}>No stories from this contributor are in the current edition.</Text>}</>}
  </ScrollView>;

  const renderAccountStoryList = (items, emptyText, allowRemove = false) => items.length
    ? items.map((story, index) => {
      const row = <>
        <StoryRow story={story} compact onPress={() => openStory(story)} />
        <Text style={styles.accountRecordDate}>{allowRemove ? 'Saved' : 'Viewed'} {formatDate(allowRemove ? story.savedAt : story.viewedAt) || 'recently'}</Text>
      </>;
      return allowRemove
        ? <SwipeableDeleteRow key={`${story.uri}-${index}`} accessibilityLabel={`Remove ${story.title} from your saved list`} onDelete={() => toggleSaved(story)}>{row}</SwipeableDeleteRow>
        : <View key={`${story.uri}-${index}`}>{row}</View>;
    })
    : <Text style={styles.emptyText}>{emptyText}</Text>;

  const renderCommentThread = (comment, depth = 0, ancestors = new Set()) => {
    if (ancestors.has(comment.uri)) return null;
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(comment.uri);
    const replies = comments.filter((item) => item.parentUri === comment.uri);
    return <React.Fragment key={comment.uri}>
      <View style={[styles.comment, depth > 0 && styles.commentReply]}>
        <View style={styles.commentHeader}>
          {comment.avatar ? <SkeletonImage source={{ uri: comment.avatar }} imagePreset="avatar_thumb" accessibilityLabel={`${comment.displayName || comment.handle} profile photo`} style={styles.commentAvatar} /> : <View style={styles.commentAvatarPlaceholder}><SymbolView name="person.fill" size={14} tintColor={C.muted} /></View>}
          <View style={{ flex: 1 }}><Text style={styles.commentAuthor}>{comment.displayName || comment.handle}</Text><Text style={styles.meta}>{formatDate(comment.createdAt)}</Text></View>
        </View>
        {!!comment.parentUri && <Text style={styles.commentReplyLabel}>REPLY</Text>}
        <Text style={styles.commentText}>{comment.text}</Text>
        <View style={styles.commentActions}>
          <Pressable accessibilityRole="button" accessibilityState={{ selected: Boolean(comment.liked) }} disabled={accountBusy} onPress={() => toggleCommentLike(comment)}><Text style={[styles.commentAction, comment.liked && styles.commentActionActive]}>{comment.liked ? 'LIKED' : 'LIKE'}  ·  {comment.likeCount || 0}</Text></Pressable>
          <Pressable accessibilityRole="button" disabled={accountBusy} onPress={() => { setReplyTarget(comment); setCommentDraft(''); }}><Text style={styles.commentAction}>REPLY</Text></Pressable>
        </View>
      </View>
      {replies.map((reply) => renderCommentThread(reply, depth + 1, nextAncestors))}
    </React.Fragment>;
  };

  const handleSwitchAccount = async (entry) => {
    if (!entry?.did || accountBusy || entry.did === account?.session?.did) return;
    setAccountBusy(true);
    setError('');
    try {
      const next = await switchAccount(entry.did);
      log.info('Switched account', entry.did);
      setAccount(next);
      setSettingsPage(null);
      setAccountView(null);
      setActiveList(null);
      setListPicker(false);
      setKnownAccounts(await listKnownAccounts());
    } catch (switchError) {
      // The stored session is gone (revoked or expired); drop it from the list.
      log.warn('Account switch failed', switchError?.message);
      await forgetAccount(entry.did).catch(() => {});
      setKnownAccounts(await listKnownAccounts());
      setError(`Could not switch accounts: ${switchError.message || 'the saved session expired. Sign in again.'}`);
    } finally {
      setAccountBusy(false);
    }
  };

  const handleSignOut = async () => {
    await unregisterForPushNotifications(account, AsyncStorage);
    clearSiteCapability(account?.session?.did);
    await signOut(account);
    log.info('Signed out');
    setAccount(null);
    setSettingsPage(null);
    setAccountView(null);
    setActiveList(null);
    setKnownAccounts(await listKnownAccounts());
  };

  const handleProfileSaved = useCallback((next) => {
    const did = account?.session?.did;
    setCoffeeProfile({
      ...next,
      avatarUrl: profileBlobUrl(next.avatar, did, 'avatar_medium'),
      bannerUrl: profileBlobUrl(next.banner, did, 'banner_medium'),
    });
  }, [account]);

  const renderAccountSubpage = (title, onBack, children) => <ScrollView contentContainerStyle={styles.content}
    refreshControl={<RefreshControl refreshing={accountDataLoading} onRefresh={() => setAccountRefresh((value) => value + 1)} tintColor={C.muted} />}>
    <Pressable accessibilityRole="button" onPress={onBack} style={styles.backLink}><Text style={styles.action}>‹  BACK</Text></Pressable>
    <Text style={[styles.pageTitle, { marginTop: 0 }]}>{title}</Text>
    {children}
  </ScrollView>;

  const renderListPicker = () => renderAccountSubpage(`Add to ${activeList.list.title}`, () => setListPicker(false), <>
    <Text style={styles.pageSubtitle}>Tap a story to add it to this list.</Text>
    {!!listsError && <Text accessibilityRole="alert" style={styles.error}>{listsError}</Text>}
    {!archiveLoaded && <Pressable accessibilityRole="button" onPress={loadArchive}><Text style={styles.action}>LOAD FULL ARCHIVE</Text></Pressable>}
    {allArchiveStories.map((story, index) => {
      const added = activeList.items?.some((item) => item.uri === story.uri);
      return <View key={story.uri || index} style={styles.blockedAccountRow}>
        <View style={{ flex: 1 }}>
          <Text numberOfLines={2} style={styles.accountIdentityValue}>{story.title}</Text>
          <Text style={styles.meta}>{storyAuthor(story)}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityState={{ selected: Boolean(added) }} accessibilityLabel={`${added ? 'Added' : 'Add'} ${story.title}`} disabled={listBusy || added} onPress={() => addToList(story)} style={styles.accountRemoveButton}>
          <Text style={styles.action}>{added ? 'ADDED' : 'ADD'}</Text>
        </Pressable>
      </View>;
    })}
    {listBusy && <ActivityIndicator color={C.muted} style={{ marginVertical: 12 }} />}
  </>);

  const renderListDetail = () => renderAccountSubpage(activeList.list.title, () => { setActiveList(null); setListPicker(false); }, <>
    {!!activeList.list.about && <Text style={styles.pageSubtitle}>{activeList.list.about}</Text>}
    {activeList.loading && <ActivityIndicator color={C.muted} style={{ marginVertical: 28 }} />}
    {!!activeList.error && <View><Text accessibilityRole="alert" style={styles.error}>{activeList.error}</Text><Pressable accessibilityRole="button" onPress={() => openList(activeList.list)}><Text style={styles.action}>TRY AGAIN</Text></Pressable></View>}
    {activeList.items && (activeList.items.length
      ? activeList.items.map((story, index) => <SwipeableDeleteRow key={story.listItemUri || story.uri || index} accessibilityLabel={`Remove ${story.title} from ${activeList.list.title}`} onDelete={() => removeListItem(story)}><StoryRow key={story.uri || index} story={story} compact onPress={() => openStory(story)} /></SwipeableDeleteRow>)
      : <Text style={styles.emptyText}>This list does not have any stories yet.</Text>)}
    {!activeList.loading && <>
      <Pressable accessibilityRole="button" disabled={listBusy} onPress={() => { setListsError(''); setListPicker(true); if (!archiveLoaded) loadArchive(); }} style={styles.secondaryButton}><Text style={styles.action}>ADD STORIES</Text></Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel={`Delete ${activeList.list.title}`} disabled={listBusy} onPress={() => deleteList(activeList.list)} style={styles.secondaryButton}><Text style={[styles.action, { color: C.error }]}>{listBusy ? 'PLEASE WAIT…' : 'DELETE LIST'}</Text></Pressable>
    </>}
  </>);

  const renderNewListView = () => renderAccountSubpage('New list', () => setAccountView('lists'), <>
    <Text style={styles.pageSubtitle}>Create a curated list of stories. Lists are public records on your account.</Text>
    {!!listsError && <Text accessibilityRole="alert" style={styles.error}>{listsError}</Text>}
    <Text style={styles.fieldLabel}>TITLE</Text>
    <TextInput value={listDraft.title} onChangeText={(title) => setListDraft((draft) => ({ ...draft, title }))} placeholder="Give your list a name" placeholderTextColor={C.muted} maxLength={600} style={styles.commentInput} />
    <Text style={[styles.fieldLabel, { marginTop: 14 }]}>DESCRIPTION (OPTIONAL)</Text>
    <TextInput value={listDraft.about} onChangeText={(about) => setListDraft((draft) => ({ ...draft, about }))} placeholder="What belongs on this list?" placeholderTextColor={C.muted} multiline maxLength={2000} style={[styles.commentInput, { minHeight: 80 }]} />
    <Text style={[styles.fieldLabel, { marginTop: 14 }]}>LIST IMAGE (OPTIONAL)</Text>
    <View style={styles.listImagePickerRow}>
      {listDraft.image?.uri
        ? <Image source={{ uri: listDraft.image.uri }} accessibilityLabel="Selected list image" style={styles.listImagePreview} />
        : <View style={[styles.listImagePreview, styles.listImagePreviewEmpty]}><SymbolView name="photo" size={18} tintColor={C.muted} /></View>}
      <View style={{ flex: 1 }}>
        <Pressable accessibilityRole="button" disabled={listBusy} onPress={pickListImage} style={styles.secondaryButton}><Text style={styles.action}>{listDraft.image?.uri ? 'CHANGE IMAGE' : 'CHOOSE IMAGE'}</Text></Pressable>
        {!!listDraft.image?.uri && <Pressable accessibilityRole="button" disabled={listBusy} onPress={() => setListDraft((draft) => ({ ...draft, image: null }))}><Text style={[styles.action, { color: C.error, marginTop: 8 }]}>REMOVE IMAGE</Text></Pressable>}
      </View>
    </View>
    <Text style={styles.meta}>Uploaded to your account, up to 2 MB. It is shown instead of the icon.</Text>
    <Text style={[styles.fieldLabel, { marginTop: 14 }]}>ICON EMOJI OR IMAGE URL (OPTIONAL)</Text>
    <TextInput value={listDraft.icon} onChangeText={(icon) => setListDraft((draft) => ({ ...draft, icon }))} placeholder="For example: 📚" placeholderTextColor={C.muted} maxLength={2048} autoCapitalize="none" autoCorrect={false} style={styles.commentInput} />
    <Pressable accessibilityRole="button" disabled={listBusy || !listDraft.title.trim()} onPress={createList} style={[styles.primaryButton, (listBusy || !listDraft.title.trim()) && styles.disabledButton, { marginTop: 16 }]}>
      <Text style={styles.primaryButtonText}>{listBusy ? 'CREATING…' : 'CREATE LIST'}</Text>
    </Pressable>
  </>);

  const renderListsView = () => renderAccountSubpage('Your lists', () => { setAccountView(null); }, <>
    <Pressable accessibilityRole="button" onPress={() => { setListsError(''); setAccountView('new-list'); }} style={[styles.primaryButton, { marginTop: 8, marginBottom: 14 }]}>
      <Text style={styles.primaryButtonText}>NEW LIST</Text>
    </Pressable>
    {listsLoading && <ActivityIndicator color={C.muted} style={{ marginVertical: 28 }} />}
    {!!listsError && <View><Text accessibilityRole="alert" style={styles.error}>{listsError}</Text><Pressable accessibilityRole="button" onPress={() => setUserLists(null)}><Text style={styles.action}>TRY AGAIN</Text></Pressable></View>}
    {!listsLoading && !listsError && userLists && (userLists.length
      ? userLists.map((list) => <Pressable key={list.uri} accessibilityRole="button" accessibilityLabel={`Open list ${list.title}`} onPress={() => openList(list)} style={styles.settingsRow}>
        {!!list.imageUrl
          ? <SkeletonImage source={{ uri: list.imageUrl }} imagePreset="avatar_thumb" accessibilityLabel="" style={styles.listIconImage} />
          : /^https:\/\//i.test(list.icon)
            ? <SkeletonImage source={{ uri: list.icon }} imagePreset="avatar_thumb" accessibilityLabel="" style={styles.listIconImage} />
            : <View style={styles.settingsIcon}>{list.icon ? <Text style={styles.listIconEmoji}>{list.icon}</Text> : <SymbolView name="list.bullet" size={17} tintColor={C.muted} />}</View>}
        <View style={styles.settingsCopy}>
          <Text style={styles.authorName}>{list.title}</Text>
          <Text style={styles.meta}>{userListCounts[list.uri] || 0} {userListCounts[list.uri] === 1 ? 'STORY' : 'STORIES'}{list.about ? `  ·  ${list.about}` : ''}</Text>
        </View>
        <SymbolView name="chevron.right" size={15} tintColor={C.muted} />
      </Pressable>)
      : <Text style={styles.emptyText}>You have not created any lists yet.</Text>)}
    {!!accountProfile?.handle && <Pressable accessibilityRole="link" onPress={() => Linking.openURL(`https://coffeencode.cc/user/${encodeURIComponent(accountProfile.handle)}/lists`)} style={styles.profileLink}><Text style={styles.action}>MANAGE LISTS ON THE WEB  ↗</Text></Pressable>}
  </>);

  const renderAccount = () => {
    if (settingsPage) return <AccountSettings
      key={settingsPage}
      account={account}
      accountProfile={accountProfile}
      coffeeProfile={coffeeProfile}
      accountPds={accountPds}
      blockedAccounts={blockedAccounts}
      tagFollows={tagFollows}
      authors={authors}
      authorFollows={authorFollows}
      savedCount={saved.length}
      viewedCount={viewedStories.length}
      accountBusy={accountBusy}
      initialPage={settingsPage}
      onBack={() => setSettingsPage(null)}
      onUnblock={unblockAccount}
      onToggleTagFollow={toggleTagFollow}
      onToggleAuthorFollow={toggleAuthorFollow}
      onSignOut={handleSignOut}
      onProfileSaved={handleProfileSaved}
      readerPrefs={readerPrefs}
      onReaderPrefsChange={handleReaderPrefsChange}
      readerPrefsStatus={readerPrefsStatus}
    />;
    if (account) {
      if (accountView === 'add-account') return renderAccountSubpage('Add account', () => setAccountView(null), <>
        <Text style={styles.pageSubtitle}>Sign in with another account. Both accounts stay available in the account switcher.</Text>
        <AuthCard
          loginHandle={loginHandle} onChangeHandle={setLoginHandle} onLogin={handleLogin}
          accountBusy={accountBusy} error={error}
          inviteCode={inviteCode} inviteError={inviteError} inviteLoading={inviteLoading}
          onGetInviteCode={getInviteCode} onContinueAccountCreation={continueAccountCreation}
        />
      </>);
      if (accountView === 'notifications') return renderNotifications(() => setAccountView(null));
      if (activeList) return listPicker ? renderListPicker() : renderListDetail();
      if (accountView === 'new-list') return renderNewListView();
      if (accountView === 'lists') return renderListsView();
      if (accountView === 'read') return renderAccountSubpage('Read posts', () => setAccountView(null), <>
        {renderAccountStoryList(showAllViewed ? viewedStories : viewedStories.slice(0, 20), 'Posts you read while signed in will appear here.')}
        {viewedStories.length > 20 && !showAllViewed && <Pressable accessibilityRole="button" onPress={() => setShowAllViewed(true)} style={styles.viewedExpandButton}>
          <Text style={styles.action}>{`SHOW ALL ${viewedStories.length} POSTS`}</Text><SymbolView name="chevron.down" size={13} tintColor={C.muted} />
        </Pressable>}
      </>);
      if (accountView === 'saved') return renderAccountSubpage('Saved posts', () => setAccountView(null),
        renderAccountStoryList(saved, 'Stories you save will appear here. Your saved list syncs with your Coffee & Code account.', true));
    }
    return <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" refreshControl={<RefreshControl refreshing={accountDataLoading} onRefresh={() => setAccountRefresh((value) => value + 1)} tintColor={C.muted} />}>
    <Text style={styles.pageTitle}>{account ? 'Your account' : 'Sign in'}</Text>
    {account ? <>
      <View style={styles.accountCardCompact}>
        {!!coffeeProfile?.avatarUrl || !!accountProfile?.avatar
          ? <SkeletonImage source={{ uri: coffeeProfile?.avatarUrl || accountProfile.avatar }} imagePreset="avatar_medium" accessibilityLabel="Profile photo" style={styles.accountCompactAvatar} />
          : <View style={[styles.accountCompactAvatar, styles.accountCompactAvatarPlaceholder]}><SymbolView name="person.fill" size={22} tintColor={C.ink} /></View>}
        <View style={styles.accountCompactCopy}>
          <Text numberOfLines={1} style={styles.accountCompactName}>{coffeeProfile?.displayName || accountProfile?.displayName || accountProfile?.handle || 'Your account'}</Text>
          {!!coffeeProfile?.pronouns && <Text numberOfLines={1} style={styles.meta}>{coffeeProfile.pronouns}</Text>}
          <Text numberOfLines={1} style={styles.meta}>@{accountProfile?.handle || account.session.did}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Sign out" disabled={accountBusy} onPress={handleSignOut} style={styles.accountSignOut}>
          <SymbolView name="rectangle.portrait.and.arrow.right" size={18} tintColor={C.muted} />
        </Pressable>
      </View>
      <View style={styles.settingsCard}>
        <SettingsRow icon="bell" title="Notifications" subtitle="Check your notifications" badge={notificationBadgeCount} onPress={() => setAccountView('notifications')} />
        <SettingsRow icon="tag" title="Following" subtitle="Tags you follow" onPress={() => setSettingsPage('follows')} />
        <SettingsRow icon="clock.arrow.circlepath" title="Read posts" subtitle={`${viewedStories.length} ${viewedStories.length === 1 ? 'story' : 'stories'} viewed`} onPress={() => setAccountView('read')} />
        <SettingsRow icon="list.bullet" title="Your lists" subtitle="Curated lists of stories" onPress={() => { setActiveList(null); setAccountView('lists'); }} />
        <SettingsRow icon="bookmark" title="Saved posts" subtitle={`${saved.length} saved ${saved.length === 1 ? 'story' : 'stories'}`} onPress={() => setAccountView('saved')} />
        <SettingsRow icon="person.crop.circle" title="Your posts" subtitle="View your posts on the web" onPress={() => Linking.openURL(`https://coffeencode.cc/user/${encodeURIComponent(accountProfile?.handle || account.session.did)}`)} />
      </View>
      {!!accountDataError && <Text accessibilityRole="alert" style={[styles.error, { marginTop: 12 }]}>{accountDataError}</Text>}
      {accountDataLoading && <View style={styles.accountSyncing}><ActivityIndicator color={C.muted} /><Text style={styles.muted}>Syncing your account…</Text></View>}
      <SectionBar title="Settings" />
      <View style={styles.settingsCard}>
        {accountSettingsPages.map((page) => <SettingsRow key={page.id} {...page} onPress={() => setSettingsPage(page.id)} />)}
      </View>
      <SectionBar title="Switch account" />
      <View style={styles.settingsCard}>
        {knownAccounts.filter((entry) => entry.did !== account.session.did).map((entry) => <Pressable key={entry.did} accessibilityRole="button" accessibilityLabel={`Switch to ${entry.displayName || entry.handle || entry.did}`} disabled={accountBusy} onPress={() => handleSwitchAccount(entry)} style={styles.switcherRow}>
          {entry.avatar
            ? <SkeletonImage source={{ uri: entry.avatar }} imagePreset="avatar_thumb" accessibilityLabel="" style={styles.switcherAvatar} />
            : <View style={[styles.switcherAvatar, styles.accountCompactAvatarPlaceholder]}><SymbolView name="person.fill" size={16} tintColor={C.muted} /></View>}
          <View style={styles.settingsCopy}>
            <Text numberOfLines={1} style={styles.authorName}>{entry.displayName || entry.handle || `${entry.did.slice(0, 18)}…`}</Text>
            {!!entry.handle && <Text numberOfLines={1} style={styles.meta}>@{entry.handle}</Text>}
          </View>
          <SymbolView name="arrow.right.arrow.left" size={15} tintColor={C.muted} />
        </Pressable>)}
        <SettingsRow icon="plus" title="Add account" subtitle="Sign in with another account" onPress={() => setAccountView('add-account')} />
      </View>
      {account.author && <>
        <SectionBar title="Author profile" detail="COFFEE & CODE" />
        <View style={styles.accountCard}>
          <Text style={styles.authorName}>{coffeeProfile?.displayName || accountProfile?.displayName || 'Author profile'}</Text>
          {!!coffeeProfile?.pronouns && <Text style={styles.meta}>{coffeeProfile.pronouns}</Text>}
          {!coffeeProfile && <Text style={styles.accountDescription}>Manage the author profile shown on your Coffee & Code author page.</Text>}
          <Pressable accessibilityRole="link" onPress={() => Linking.openURL('https://coffeencode.cc/account')} style={styles.profileLink}><Text style={styles.action}>MANAGE ON COFFEE & CODE  ↗</Text></Pressable>
        </View>
      </>}
    </> : <>
      {!!knownAccounts.length && <>
        <SectionBar title="Switch account" />
        <View style={styles.settingsCard}>
          {knownAccounts.map((entry) => <Pressable key={entry.did} accessibilityRole="button" accessibilityLabel={`Switch to ${entry.displayName || entry.handle || entry.did}`} disabled={accountBusy} onPress={() => handleSwitchAccount(entry)} style={styles.switcherRow}>
            {entry.avatar
              ? <SkeletonImage source={{ uri: entry.avatar }} imagePreset="avatar_thumb" accessibilityLabel="" style={styles.switcherAvatar} />
              : <View style={[styles.switcherAvatar, styles.accountCompactAvatarPlaceholder]}><SymbolView name="person.fill" size={16} tintColor={C.muted} /></View>}
            <View style={styles.settingsCopy}>
              <Text numberOfLines={1} style={styles.authorName}>{entry.displayName || entry.handle || `${entry.did.slice(0, 18)}…`}</Text>
              {!!entry.handle && <Text numberOfLines={1} style={styles.meta}>@{entry.handle}</Text>}
            </View>
            <SymbolView name="arrow.right.arrow.left" size={15} tintColor={C.muted} />
          </Pressable>)}
        </View>
      </>}
      <AuthCard
        loginHandle={loginHandle} onChangeHandle={setLoginHandle} onLogin={handleLogin}
        accountBusy={accountBusy} error={error}
        inviteCode={inviteCode} inviteError={inviteError} inviteLoading={inviteLoading}
        onGetInviteCode={getInviteCode} onContinueAccountCreation={continueAccountCreation}
      />
    </>}
    {!account && <>
      <SectionBar title="Settings" />
      <View style={styles.settingsCard}>
        {accountSettingsPages.filter((page) => publicSettingsPageIds.includes(page.id)).map((page) => <SettingsRow key={page.id} {...page} onPress={() => setSettingsPage(page.id)} />)}
      </View>
    </>}
  </ScrollView>;
  };

  if (welcomed === false) {
    return <SafeAreaView style={styles.safe}>
      <StatusBar barStyle="light-content" backgroundColor={C.bg} />
      <Welcome
        onDone={() => { AsyncStorage.setItem(WELCOME_KEY, '1').catch(() => {}); setWelcomed(true); }}
        auth={{
          account,
          loginHandle, onChangeHandle: setLoginHandle, onLogin: handleLogin,
          accountBusy, error,
          inviteCode, inviteError, inviteLoading,
          onGetInviteCode: getInviteCode, onContinueAccountCreation: continueAccountCreation,
        }}
      />
    </SafeAreaView>;
  }

  return <SafeAreaView style={styles.safe}>
    <StatusBar barStyle="light-content" backgroundColor={C.bg} />
    <View style={styles.header}>
      {selected ? <Pressable accessibilityRole="button" accessibilityLabel="Back to stories" onPress={closeStory} style={styles.headerSide}><SymbolView name="chevron.left" size={20} tintColor={C.muted} /><Text style={styles.action}>BACK</Text></Pressable> : <View style={styles.headerSide} />}
      <Text style={styles.brand}>Coffee & Code</Text>
      {selected ? <Pressable accessibilityRole="button" accessibilityLabel="Share this story" onPress={() => Share.share({ message: `${selected.title} ${storyWebUrl(selected)}`, url: storyWebUrl(selected) }).catch(() => {})} style={[styles.headerSide, styles.headerTrailing]}><SymbolView name="square.and.arrow.up" size={18} tintColor={C.muted} /></Pressable> : <View style={styles.headerSide} />}
    </View>
    {loading ? <View style={styles.launchLoading}>
        <Image source={require('./assets/SplashScreen.png')} accessibilityLabel="Coffee & Code splash screen" style={styles.launchMark} resizeMode="contain" />
        <Text style={styles.launchTitle}>Coffee & Code</Text>
        <Text style={styles.launchSubtitle}>by daniel morrisey</Text>
        <ActivityIndicator color={C.muted} size="small" style={styles.launchSpinner} />
        <Text style={styles.launchStatus}>Loading...</Text>
      </View>
      : selected ? <ScrollView key={selected.uri || selected.title} contentContainerStyle={styles.article} onScroll={onArticleScroll} scrollEventThrottle={16} onTouchStart={onArticleTouchStart} onTouchEnd={onArticleTouchEnd} onTouchCancel={() => { articleTouchStart.current = null; }}>
        {!!selected.cover && <SkeletonImage source={{ uri: selected.cover }} imagePreset="wide_medium" style={styles.cover} resizeMode="cover" />}
        <Text style={styles.articleTitle}>{selected.title}</Text>
        {!!selected.description && <Text style={styles.dek}>{selected.description}</Text>}
        <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 6 }}>
          {articleAuthor?.avatar
            ? <SkeletonImage source={{ uri: articleAuthor.avatar }} imagePreset="avatar_thumb" accessibilityLabel={`${articleAuthor.name} profile photo`} style={{ width: 22, height: 22, borderRadius: 11, marginRight: 8 }} />
            : null}
          <Text style={[styles.meta, { flexShrink: 1 }]} numberOfLines={1}>{articleAuthor?.name || storyAuthor(selected)}  ·  {formatDate(selected.publishedAt)}{readingMinutes ? `  ·  ${readingMinutes} min read` : ''}</Text>
        </View>
        <View style={styles.engagementRow}>
          <View style={styles.engagementStat}><SymbolView name="eye" size={12} tintColor={C.muted} /><Text style={styles.engagementStatText}>{engagement?.views ?? '—'} reads</Text></View><View style={styles.engagementStat}><SymbolView name="text.bubble" size={12} tintColor={C.muted} /><Text style={styles.engagementStatText}>{commentTotal || engagement?.comments || comments.length || 0} comments</Text></View>
        </View>
        {!!selected.tags?.length && <ArticleTagRow
          key={`tags-${selected.uri || selected.title}`}
          tags={selected.tags}
          followedTags={tagFollows.map((item) => item.tag)}
          onPressTag={(tag) => { setActiveTag(tag); selectMainTab('Archive'); if (!archiveLoaded) loadArchive(); }}
        />}
        <View style={styles.reactionActions}>
          <Pressable accessibilityRole="button" accessibilityState={{ selected: Boolean(engagement?.liked) }} accessibilityLabel={`Like, ${engagement?.likes ?? 0}`} disabled={accountBusy} onPress={() => toggleReaction('like')} style={[styles.reactionButton, engagement?.liked && styles.reactionSelected]}><SymbolView name="hand.thumbsup" size={14} tintColor={engagement?.liked ? C.bg : C.muted} /><Text style={[styles.reactionButtonLabel, engagement?.liked && styles.reactionSelectedText]}>{engagement?.liked ? 'LIKED' : 'LIKE'}</Text><Text style={[styles.reactionButtonCount, engagement?.liked && styles.reactionSelectedText]}>{engagement?.likes ?? 0}</Text></Pressable>
          <Pressable accessibilityRole="button" accessibilityState={{ selected: saved.some((item) => item.uri === selected.uri) }} accessibilityLabel={`Save, ${engagement?.saves ?? 0}`} disabled={accountBusy} onPress={() => toggleSaved(selected)} style={[styles.reactionButton, saved.some((item) => item.uri === selected.uri) && styles.reactionSelected]}><SymbolView name="bookmark" size={14} tintColor={saved.some((item) => item.uri === selected.uri) ? C.bg : C.muted} /><Text style={[styles.reactionButtonLabel, saved.some((item) => item.uri === selected.uri) && styles.reactionSelectedText]}>{saved.some((item) => item.uri === selected.uri) ? 'SAVED' : 'SAVE'}</Text><Text style={[styles.reactionButtonCount, saved.some((item) => item.uri === selected.uri) && styles.reactionSelectedText]}>{engagement?.saves ?? 0}</Text></Pressable>
          <Pressable accessibilityRole="button" accessibilityState={{ selected: Boolean(engagement?.disliked) }} accessibilityLabel={`Dislike, ${engagement?.dislikes ?? 0}`} disabled={accountBusy} onPress={() => toggleReaction('dislike')} style={[styles.reactionButton, engagement?.disliked && styles.reactionSelected]}><SymbolView name="hand.thumbsdown" size={14} tintColor={engagement?.disliked ? C.bg : C.muted} /><Text style={[styles.reactionButtonLabel, engagement?.disliked && styles.reactionSelectedText]}>{engagement?.disliked ? 'DISLIKED' : 'DISLIKE'}</Text><Text style={[styles.reactionButtonCount, engagement?.disliked && styles.reactionSelectedText]}>{engagement?.dislikes ?? 0}</Text></Pressable>
        </View>
        <View style={styles.rule} />
        {articleLoading ? <ActivityIndicator color={C.muted} style={{ marginTop: 28 }} /> : error ? <Text style={styles.error}>{error}</Text> : <ArticleBody record={articleRecord} uri={selected.uri} bodyStyle={readerBodyStyle} />}
                {!!articleAuthor && !articleLoading && !error && <>
          <SectionBar title="About the author" />
          <View style={styles.accountCard}>
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              {articleAuthor.avatar
                ? <SkeletonImage source={{ uri: articleAuthor.avatar }} imagePreset="avatar_thumb" accessibilityLabel={`${articleAuthor.name} profile photo`} style={{ width: 56, height: 56, borderRadius: 28, marginRight: 12 }} />
                : <View style={[styles.avatarPlaceholder, { marginRight: 12 }]}><Text style={styles.avatarInitial}>{(articleAuthor.name || 'C')[0].toUpperCase()}</Text></View>}
              <View style={{ flex: 1 }}>
                <Text style={styles.authorName}>{articleAuthor.name}</Text>
                {!!articleAuthor.handle && <Text style={styles.meta}>@{articleAuthor.handle}</Text>}
              </View>
            </View>
            {!!articleAuthor.bio && <Text style={styles.accountDescription}>{articleAuthor.bio}</Text>}
            <Pressable accessibilityRole="link" onPress={openAuthorProfile} style={styles.secondaryButton}><Text style={styles.action}>VIEW PROFILE  ↗</Text></Pressable>
          </View>
        </>}
        <SectionBar title="Conversation" detail={`${commentTotal || comments.length} COMMENTS`} />
        {commentLoading && !comments.length && <ActivityIndicator color={C.muted} style={{ marginVertical: 18 }} />}
        {!!commentError && <Text accessibilityRole="alert" style={styles.error}>{commentError}</Text>}
        {comments.length ? comments.filter((comment) => !comment.parentUri || !comments.some((parent) => parent.uri === comment.parentUri)).map((comment) => renderCommentThread(comment)) : !commentLoading && !commentError && <Text style={styles.emptyText}>No comments yet. Start the conversation.</Text>}
        {commentLoading && !!comments.length && <ActivityIndicator color={C.muted} style={{ marginVertical: 12 }} />}
        {!!commentCursor && <Pressable accessibilityRole="button" disabled={commentLoading} onPress={() => loadComments(selected.uri, commentCursor, true)} style={styles.loadCommentsButton}><Text style={styles.action}>{commentLoading ? 'LOADING…' : 'LOAD MORE COMMENTS'}</Text></Pressable>}
        <View style={styles.commentComposer}>
          {!!replyTarget && <View style={styles.replyingTo}><View style={{ flex: 1 }}><Text style={styles.fieldLabel}>REPLYING TO</Text><Text style={styles.commentAuthor}>{replyTarget.displayName || replyTarget.handle}</Text></View><Pressable accessibilityRole="button" onPress={() => setReplyTarget(null)}><Text style={styles.action}>CANCEL</Text></Pressable></View>}
          <Text style={styles.fieldLabel}>{account ? replyTarget ? 'WRITE A REPLY' : 'ADD TO THE CONVERSATION' : 'SIGN IN TO JOIN THE CONVERSATION'}</Text>
          <TextInput value={commentDraft} onChangeText={setCommentDraft} editable={Boolean(account) && !accountBusy} placeholder={account ? replyTarget ? 'Write a reply…' : 'Write a thoughtful comment…' : 'Sign in from the Account tab to comment'} placeholderTextColor={C.muted} multiline maxLength={3000} style={[styles.commentInput, !account && styles.disabledInput]} />
          <Pressable disabled={accountBusy || Boolean(account && !commentDraft.trim())} onPress={sendComment} style={[styles.primaryButton, (accountBusy || Boolean(account && !commentDraft.trim())) && styles.disabledButton]}><Text style={styles.primaryButtonText}>{accountBusy ? 'PUBLISHING…' : !account ? 'SIGN IN TO COMMENT' : replyTarget ? 'PUBLISH REPLY' : 'PUBLISH COMMENT'}</Text></Pressable>
        </View>
        <Pressable onPress={closeStory} style={styles.returnButton}><Text style={styles.action}>BACK TO LATEST STORIES</Text></Pressable>
      </ScrollView>
      : <View style={{ flex: 1, paddingBottom: TAB_BAR_HEIGHT }}>{tab === 'Latest' ? renderLatest() : tab === 'Archive' ? renderSearch() : tab === 'Forum' ? renderForum() : tab === 'Notifications' ? renderNotifications() : tab === 'Saved' ? renderSaved() : tab === 'Authors' ? renderAuthors() : renderAccount()}</View>}
    <Animated.View style={[styles.tabBar, styles.articleTabBar, selected && { height: navCompactProgress.interpolate({ inputRange: [0, 1], outputRange: [TAB_BAR_HEIGHT, 42] }) }]}>
      <TabButton label="Today" icon="newspaper.fill" active={tab === 'Latest' || tab === 'Authors'} onPress={() => selectMainTab('Latest')} compactProgress={selected ? navCompactProgress : null} />
      <TabButton label="Archive" icon="magnifyingglass" active={tab === 'Archive'} onPress={() => { selectMainTab('Archive'); if (!archiveLoaded) loadArchive(); }} compactProgress={selected ? navCompactProgress : null} />
      <TabButton label="Forum" icon="bubble.left.and.bubble.right.fill" active={tab === 'Forum'} onPress={() => selectMainTab('Forum')} compactProgress={selected ? navCompactProgress : null} />
      <TabButton label="Saved" icon="bookmark.fill" active={tab === 'Saved'} onPress={() => selectMainTab('Saved')} compactProgress={selected ? navCompactProgress : null} />
      <TabButton label="Account" icon="person.crop.circle.fill" imageUri={accountProfile?.avatar} badgeCount={notificationBadgeCount} active={tab === 'Account'} onPress={() => selectMainTab('Account')} compactProgress={selected ? navCompactProgress : null} />
    </Animated.View>
    <Modal visible={Boolean(followPrompt)} transparent animationType="fade" onRequestClose={() => setFollowPrompt(null)}>
      <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,.72)', alignItems: 'center', justifyContent: 'center', padding: 22 }}>
        <View style={[styles.accountCard, { width: '100%', maxWidth: 430, marginTop: 0 }]}>
          <Text style={styles.accountProfileName}>Follow {followPrompt?.author?.displayName || followPrompt?.author?.handle || 'this author'}?</Text>
          <Text style={styles.accountDescription}>Do you want to follow this author or just the user?</Text>
          {[['author', 'Author — new stories'], ['user', 'User — forum posts and replies']].map(([type, label]) => {
            const selectedType = Boolean(followPrompt?.selected?.[type]);
            return <Pressable key={type} accessibilityRole="checkbox" accessibilityState={{ checked: selectedType }} onPress={() => setFollowPrompt((current) => current && ({ ...current, selected: { ...current.selected, [type]: !current.selected[type] } }))} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 11 }}>
              <View style={{ width: 22, height: 22, borderWidth: 1, borderColor: selectedType ? C.muted : C.divider, backgroundColor: selectedType ? C.muted : 'transparent', marginRight: 10, alignItems: 'center', justifyContent: 'center' }}>{selectedType && <Text style={{ color: C.bg, fontWeight: '800' }}>✓</Text>}</View>
              <Text style={styles.accountIdentityValue}>{label}</Text>
            </Pressable>;
          })}
          <Pressable accessibilityRole="button" disabled={!followPrompt || !Object.values(followPrompt.selected).some(Boolean) || accountBusy} onPress={() => { const current = followPrompt; setFollowPrompt(null); void applyAuthorFollow(current.author, Object.entries(current.selected).filter(([, value]) => value).map(([type]) => type)); }} style={[styles.primaryButton, (!followPrompt || !Object.values(followPrompt.selected).some(Boolean) || accountBusy) && styles.disabledButton]}><Text style={styles.primaryButtonText}>FOLLOW</Text></Pressable>
          <Pressable accessibilityRole="button" disabled={accountBusy} onPress={() => setFollowPrompt(null)} style={styles.secondaryButton}><Text style={styles.action}>CANCEL</Text></Pressable>
        </View>
      </View>
    </Modal>
    {!!migrationPrompt && <View style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, backgroundColor: 'rgba(0,0,0,.72)', alignItems: 'center', justifyContent: 'center', padding: 22, zIndex: 30, elevation: 30 }}>
      <View style={[styles.accountCard, { width: '100%', maxWidth: 430, marginTop: 0 }]}>
        <Text style={styles.accountProfileName}>Lexicon Migration!</Text>
        <Text style={styles.accountDescription}>Looks like you have some old lexicons/records that we no longer use. Migrate to the new record/lexicon.</Text>
        <Text style={[styles.meta, { marginBottom: 16 }]}>{migrationPrompt.count} legacy {migrationPrompt.count === 1 ? 'record' : 'records'} can be moved to the new lexicons.</Text>
        {!!migrationPrompt.error && <Text accessibilityRole="alert" style={styles.error}>{migrationPrompt.error}</Text>}
        <Pressable accessibilityRole="button" disabled={migrationPrompt.busy} onPress={runLexiconMigration} style={[styles.primaryButton, migrationPrompt.busy && styles.disabledButton]}>
          <Text style={styles.primaryButtonText}>{migrationPrompt.busy ? 'MIGRATING…' : 'MIGRATE NOW'}</Text>
        </Pressable>
        <Pressable accessibilityRole="button" disabled={migrationPrompt.busy} onPress={() => setMigrationPrompt(null)} style={styles.secondaryButton}>
          <Text style={styles.action}>NOT NOW</Text>
        </Pressable>
      </View>
    </View>}
  </SafeAreaView>;
}
