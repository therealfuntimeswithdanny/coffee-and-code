import type { Env } from '../types';
import { fetchArticles, fetchAuthorProfile, getPdsEndpoint, proxyAvatarUrl } from './atproto';
import { findFollowedPostMatches } from './followedPosts';

export type NotificationType =
  | 'comment'
  | 'comment.reply'
  | 'comment.like'
  | 'post.like'
  | 'post.save'
  | 'post.view'
  | 'follow'
  | 'forum.post'
  | 'forum.reply'
  | 'followed.post';

export type Notification = {
  uri: string;
  type: NotificationType;
  actorDid: string;
  subjectUri: string;
  documentUri: string;
  documentTitle: string;
  documentPath: string;
  targetUri?: string;
  matchedTags?: string[];
  createdAt?: string;
  text?: string;
  targetText?: string;
  followType?: 'author' | 'user';
  actorName?: string;
  actorHandle?: string;
  actorAvatar?: string;
  // followed.post items carry the document body so email can include the story.
  documentContent?: string;
  documentFormat?: string;
  documentMimeType?: string;
};

type Backlink = { did: string; collection: string; rkey: string };
type Activity = Notification & { recordKey: string };

const DID_PATTERN = /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/;
const RKEY_PATTERN = /^[a-zA-Z0-9._~:-]+$/;

// AT Protocol records are public and immutable in normal use. Constellation
// indexes backlinks across repositories, so this produces a current activity
// feed without maintaining a separate copy of the firehose.
export async function loadNotificationsForUser(env: Env, did: string): Promise<Notification[]> {
  const cacheKey = `notifications:${did.toLowerCase()}`;
  const cached = await env.PUSH_TOKENS.get<Notification[]>(cacheKey, 'json').catch(() => null);
  if (cached) return cached;

  const mapInBatches = async <T, R>(items: T[], mapper: (item: T) => Promise<R>, batchSize = 8): Promise<R[]> => {
    const results: R[] = [];
    for (let offset = 0; offset < items.length; offset += batchSize) {
      results.push(...await Promise.all(items.slice(offset, offset + batchSize).map(mapper)));
    }
    return results;
  };
  const backlinkUrl = (subjectUri: string, source: string) => {
    const url = new URL('https://constellation.microcosm.blue/xrpc/blue.microcosm.links.getBacklinks');
    url.searchParams.set('subject', subjectUri);
    url.searchParams.set('source', source);
    url.searchParams.set('limit', '100');
    return url;
  };
  const fetchBacklinks = async (subjectUri: string, source: string, collection: string) => {
    const response = await fetch(backlinkUrl(subjectUri, source), {
      headers: { Accept: 'application/json', 'User-Agent': 'CoffeeAndCode (coffeencode.cc)' },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`Activity index returned ${response.status}`);
    const data = await response.json() as { records?: Backlink[] };
    return (data.records || []).filter((record) => record.collection === collection
      && DID_PATTERN.test(record.did)
      && RKEY_PATTERN.test(record.rkey));
  };
  const fetchCombinedBacklinks = async (subjectUri: string, sources: Array<{ source: string; collection: string }>) => {
    const pages = await Promise.all(sources.map(({ source, collection }) => fetchBacklinks(subjectUri, source, collection).catch(() => [])));
    const seen = new Set<string>();
    return pages.flat().filter((record) => {
      const key = `${record.did}/${record.collection}/${record.rkey}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const fetchRepoRecords = async (pds: string, collection: string, repoDid = did) => {
    const records: Array<{ uri?: string; value: Record<string, unknown> }> = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const url = new URL(`${pds}/xrpc/com.atproto.repo.listRecords`);
      url.searchParams.set('repo', repoDid);
      url.searchParams.set('collection', collection);
      url.searchParams.set('limit', '100');
      if (cursor) url.searchParams.set('cursor', cursor);
      const response = await fetch(url, { redirect: 'manual', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`Could not load ${collection} records (${response.status})`);
      const data = await response.json() as {
        records?: Array<{ uri?: unknown; value?: unknown }>;
        cursor?: unknown;
      };
      for (const record of data.records || []) {
        if (typeof record.value === 'object' && record.value !== null && !Array.isArray(record.value)) {
          records.push({
            ...(typeof record.uri === 'string' ? { uri: record.uri } : {}),
            value: record.value as Record<string, unknown>,
          });
        }
      }
      if (records.length > 10_000) throw new Error(`The ${collection} record list is too large to load.`);
      if (typeof data.cursor !== 'string' || !data.cursor) break;
      if (seenCursors.has(data.cursor)) throw new Error(`The account provider returned a repeated ${collection} cursor.`);
      seenCursors.add(data.cursor);
      cursor = data.cursor;
    } while (cursor && seenCursors.size < 10);
    return records;
  };

  const publicationPdsPromise = getPdsEndpoint(env.OWNER_DID, env.OWNER_PDS);
  const documentsPromise = publicationPdsPromise.then((pds) => fetchArticles(pds, env.OWNER_DID));
  const [loadedDocuments, ownPds] = await Promise.all([
    documentsPromise,
    getPdsEndpoint(did, env.OWNER_PDS),
  ]);
  const documents = loadedDocuments
    .sort((a, b) => (b.publishedAt || '').localeCompare(a.publishedAt || ''))
    .slice(0, 50);
  const [followRecords, legacyAuthorFollowRecords, tagFollowRecords, blueskyFollowRecords] = await Promise.all([
    fetchRepoRecords(ownPds, 'cc.coffeencode.follow'),
    fetchRepoRecords(ownPds, 'cc.coffeencode.author.follow'),
    fetchRepoRecords(ownPds, 'cc.coffeencode.tag.follow'),
    fetchRepoRecords(ownPds, 'app.bsky.graph.follow'),
  ]);
  const authorFollowedAt = new Map<string, number>();
  const userFollowedAt = new Map<string, number>();
  const userFollowDidByKey = new Map<string, string>();
  const tagFollowedAt = new Map<string, number>();
  const addFollow = (map: Map<string, number>, key: string, createdAt: unknown) => {
    const normalizedKey = key.toLocaleLowerCase();
    const timestamp = typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt))
      ? Date.parse(createdAt)
      : Number.NEGATIVE_INFINITY;
    map.set(normalizedKey, Math.min(map.get(normalizedKey) ?? Number.POSITIVE_INFINITY, timestamp));
  };
  for (const { value } of followRecords) {
    if (value.type === 'tag') {
      // Unified tag follows carry the tag in `tag`; very early records may
      // have used `subject` before the field split, so accept either.
      const tag = typeof value.tag === 'string' ? value.tag : typeof value.subject === 'string' && !DID_PATTERN.test(value.subject) ? value.subject : undefined;
      if (typeof tag === 'string' && tag.trim()) addFollow(tagFollowedAt, tag.trim(), value.createdAt);
      continue;
    }
    if (typeof value.subject === 'string' && DID_PATTERN.test(value.subject)) {
      if (value.type === 'author') addFollow(authorFollowedAt, value.subject, value.createdAt);
      if (value.type === 'user') {
        addFollow(userFollowedAt, value.subject, value.createdAt);
        const key = value.subject.toLocaleLowerCase();
        if (!userFollowDidByKey.has(key)) userFollowDidByKey.set(key, value.subject);
      }
    }
  }
  // Legacy author-follow records and Bluesky follows both keep their existing
  // meaning: the reader wants this person's new stories.
  for (const { value } of [...legacyAuthorFollowRecords, ...blueskyFollowRecords]) {
    if (typeof value.subject === 'string' && DID_PATTERN.test(value.subject)) {
      addFollow(authorFollowedAt, value.subject, value.createdAt);
    }
  }
  for (const { value } of tagFollowRecords) {
    const tag = typeof value.tag === 'string' ? value.tag : value.subject;
    if (typeof tag === 'string' && tag.trim()) addFollow(tagFollowedAt, tag.trim(), value.createdAt);
  }
  const documentUris = [...new Set(documents.map((document) => document.uri).filter(Boolean))];
  const documentByUri = new Map(documents.map((document) => [document.uri, document]));
  const userDocuments = documents.filter((document) =>
    document.author?.did.toLowerCase() === did.toLowerCase()
    || (!document.author && document.repoDid?.toLowerCase() === did.toLowerCase()));
  const commentsByDocument = await mapInBatches(documentUris, async (uri) => ({
    uri,
    records: await fetchBacklinks(uri, 'cc.coffeencode.comment:subject.uri', 'cc.coffeencode.comment'),
  }));
  const documentComments = commentsByDocument.flatMap(({ uri, records }) => records.map((record) => ({
    ...record,
    subjectUri: uri,
    documentTitle: documentByUri.get(uri)?.title || 'Untitled story',
    documentPath: documentByUri.get(uri)?.path || '/',
    uri: `at://${record.did}/cc.coffeencode.comment/${record.rkey}`,
  })))
    .sort((a, b) => b.rkey.localeCompare(a.rkey))
    .slice(0, 50);

  const ownComments = documentComments
    .filter((comment) => comment.did.toLowerCase() === did.toLowerCase())
    .slice(0, 50);
  const [commentLikes, repliesToOwnComments, postLikes, postSaves, postViews] = await Promise.all([
    mapInBatches(ownComments, async (comment) => ({
      comment,
      records: await fetchCombinedBacklinks(comment.uri, [
        { source: 'cc.coffeencode.comment.like:subject.uri', collection: 'cc.coffeencode.comment.like' },
        { source: 'cc.coffeencode.link:subject.uri', collection: 'cc.coffeencode.link' },
      ]),
    })),
    mapInBatches(ownComments, async (comment) => ({
      comment,
      records: await fetchBacklinks(comment.uri, 'cc.coffeencode.comment:reply.parent.uri', 'cc.coffeencode.comment'),
    })),
    mapInBatches(userDocuments, async (document) => ({
      document,
      records: await fetchCombinedBacklinks(document.uri, [
        { source: 'cc.coffeencode.interact.like:document', collection: 'cc.coffeencode.interact.like' },
        { source: 'cc.coffeencode.link:subject.uri', collection: 'cc.coffeencode.link' },
      ]),
    })),
    mapInBatches(userDocuments, async (document) => ({
      document,
      records: await fetchCombinedBacklinks(document.uri, [
        { source: 'cc.coffeencode.interact.save:document', collection: 'cc.coffeencode.interact.save' },
        { source: 'cc.coffeencode.save:target.document', collection: 'cc.coffeencode.save' },
      ]),
    })),
    mapInBatches(userDocuments, async (document) => ({
      document,
      records: await fetchCombinedBacklinks(document.uri, [
        { source: 'cc.coffeencode.interact.view:document', collection: 'cc.coffeencode.interact.view' },
        { source: 'cc.coffeencode.view:document', collection: 'cc.coffeencode.view' },
      ]),
    })),
  ]);

  const ownReplyUris = new Set(repliesToOwnComments.flatMap(({ records }) => records
    .filter((record) => record.did.toLowerCase() !== did.toLowerCase())
    .map((record) => `at://${record.did}/cc.coffeencode.comment/${record.rkey}`)));
  const activitiesByUri = new Map<string, Activity>();
  for (const comment of documentComments) {
    if (comment.did.toLowerCase() === did.toLowerCase() || ownReplyUris.has(comment.uri)) continue;
    if (!userDocuments.some((document) => document.uri === comment.subjectUri)) continue;
    activitiesByUri.set(comment.uri, {
      uri: comment.uri,
      type: 'comment',
      actorDid: comment.did,
      subjectUri: comment.subjectUri,
      documentUri: comment.subjectUri,
      documentTitle: comment.documentTitle,
      documentPath: comment.documentPath,
      recordKey: comment.rkey,
    });
  }
  for (const { comment, records } of repliesToOwnComments) {
    for (const record of records) {
      if (record.did.toLowerCase() === did.toLowerCase()) continue;
      const uri = `at://${record.did}/cc.coffeencode.comment/${record.rkey}`;
      activitiesByUri.set(uri, {
        uri,
        type: 'comment.reply',
        actorDid: record.did,
        subjectUri: comment.uri,
        documentUri: comment.subjectUri,
        documentTitle: comment.documentTitle,
        documentPath: comment.documentPath,
        targetUri: comment.uri,
        recordKey: record.rkey,
      });
    }
  }
  for (const { comment, records } of commentLikes) {
    // The legacy and migrated like records of one actor represent a single
    // like; count the actor once per target no matter how many sources match.
    const likedBy = new Set<string>();
    for (const record of records) {
      if (record.did.toLowerCase() === did.toLowerCase()) continue;
      const actor = record.did.toLowerCase();
      if (likedBy.has(actor)) continue;
      likedBy.add(actor);
      const uri = `at://${record.did}/${record.collection}/${record.rkey}`;
      activitiesByUri.set(uri, {
        uri,
        type: 'comment.like',
        actorDid: record.did,
        subjectUri: comment.uri,
        documentUri: comment.subjectUri,
        documentTitle: comment.documentTitle,
        documentPath: comment.documentPath,
        targetUri: comment.uri,
        recordKey: record.rkey,
      });
    }
  }
  for (const { document, records } of postLikes) {
    const likedBy = new Set<string>();
    for (const record of records) {
      if (record.did.toLowerCase() === did.toLowerCase()) continue;
      const actor = record.did.toLowerCase();
      if (likedBy.has(actor)) continue;
      likedBy.add(actor);
      const uri = `at://${record.did}/${record.collection}/${record.rkey}`;
      activitiesByUri.set(uri, {
        uri,
        type: 'post.like',
        actorDid: record.did,
        subjectUri: document.uri,
        documentUri: document.uri,
        documentTitle: document.title || 'Untitled story',
        documentPath: document.path,
        recordKey: record.rkey,
      });
    }
  }
  for (const { document, records } of postSaves) {
    // Legacy and migrated saves of one actor are a single logical save.
    const savedBy = new Set<string>();
    for (const record of records) {
      if (record.did.toLowerCase() === did.toLowerCase()) continue;
      const actor = record.did.toLowerCase();
      if (savedBy.has(actor)) continue;
      savedBy.add(actor);
      const uri = `at://${record.did}/${record.collection}/${record.rkey}`;
      activitiesByUri.set(uri, {
        uri,
        type: 'post.save',
        actorDid: record.did,
        subjectUri: document.uri,
        documentUri: document.uri,
        documentTitle: document.title || 'Untitled story',
        documentPath: document.path,
        recordKey: record.rkey,
      });
    }
  }
  for (const { document, records } of postViews) {
    for (const record of records) {
      if (record.did.toLowerCase() === did.toLowerCase()) continue;
      const uri = `at://${record.did}/${record.collection}/${record.rkey}`;
      activitiesByUri.set(uri, {
        uri,
        type: 'post.view',
        actorDid: record.did,
        subjectUri: document.uri,
        documentUri: document.uri,
        documentTitle: document.title || 'Untitled story',
        documentPath: document.path,
        recordKey: record.rkey,
      });
    }
  }
  // New followers: backlinks on the recipient's own DID. Both the unified
  // collection and the retired author-follow collection count — a follow is a
  // follow whether or not the follower has migrated yet. One notification per
  // actor no matter how many follow records they hold.
  const followBacklinks = await fetchCombinedBacklinks(did, [
    { source: 'cc.coffeencode.follow:subject', collection: 'cc.coffeencode.follow' },
    { source: 'cc.coffeencode.author.follow:subject', collection: 'cc.coffeencode.author.follow' },
  ]);
  const notifiedFollowers = new Set<string>();
  for (const record of followBacklinks) {
    if (record.did.toLowerCase() === did.toLowerCase()) continue;
    const actor = record.did.toLowerCase();
    if (notifiedFollowers.has(actor)) continue;
    notifiedFollowers.add(actor);
    const uri = `at://${record.did}/${record.collection}/${record.rkey}`;
    activitiesByUri.set(uri, {
      uri,
      type: 'follow',
      actorDid: record.did,
      subjectUri: did,
      documentUri: did,
      documentTitle: 'You',
      documentPath: `/user/${encodeURIComponent(record.did)}`,
      recordKey: record.rkey,
      ...(record.collection === 'cc.coffeencode.follow' ? {} : { followType: 'author' as const }),
    });
  }

  // Forum activity from user-followed accounts. Replies do not backlink to the
  // forum config, so the only complete source is the authors' own repos —
  // scanned directly, newest records first, filtered to activity after the
  // follow began. Scanning is bounded: follows are few and each repo read is
  // one page of recent records.
  const userFollows = [...userFollowedAt.entries()].map(([key, followedAt]) => ({
    did: userFollowDidByKey.get(key) || key,
    followedAt,
  }));
  const forumActivities = await mapInBatches(userFollows, async ({ did: followedDid, followedAt }) => {
    const results: Array<{
      kind: 'forum.post' | 'forum.reply';
      uri: string;
      rkey: string;
      rootUri?: string;
      title?: string;
      createdAt: string;
    }> = [];
    try {
      const theirPds = await getPdsEndpoint(followedDid, env.OWNER_PDS);
      for (const [collection, kind] of [['cc.coffeencode.forum.post', 'forum.post'], ['cc.coffeencode.forum.reply', 'forum.reply']] as const) {
        const records = await fetchRepoRecords(theirPds, collection, followedDid).catch(() => []);
        for (const record of records.slice(0, 50)) {
          const createdAt = typeof record.value.createdAt === 'string' ? record.value.createdAt : '';
          const timestamp = Date.parse(createdAt);
          if (!Number.isFinite(timestamp) || timestamp < followedAt) continue;
          if (!record.uri) continue;
          const rkey = record.uri.split('/').pop() || '';
          if (!rkey) continue;
          results.push({
            kind,
            uri: record.uri,
            rkey,
            ...(typeof record.value.title === 'string' ? { title: record.value.title } : {}),
            ...(kind === 'forum.reply' && typeof (record.value.root as { uri?: unknown })?.uri === 'string'
              ? { rootUri: (record.value.root as { uri: string }).uri }
              : {}),
            createdAt,
          });
        }
      }
    } catch { /* One unavailable repo must not silence every other follow. */ }
    return results.map((result) => ({ ...result, actorDid: followedDid }));
  });
  for (const activity of forumActivities.flat()) {
    if (activity.actorDid.toLowerCase() === did.toLowerCase()) continue;
    // Replies link to their thread root; posts link to themselves. The handle
    // segment accepts a DID and redirects to the canonical handle server-side.
    const linkTarget = activity.kind === 'forum.reply' && activity.rootUri ? activity.rootUri : activity.uri;
    const linkMatch = linkTarget.match(/^at:\/\/([^/]+)\/[^/]+\/([^/]+)$/);
    const documentPath = linkMatch
      ? `/forum/${encodeURIComponent(linkMatch[1])}/${encodeURIComponent(linkMatch[2])}`
      : '/forum';
    activitiesByUri.set(activity.uri, {
      uri: activity.uri,
      type: activity.kind,
      actorDid: activity.actorDid,
      subjectUri: linkTarget,
      documentUri: linkTarget,
      documentTitle: activity.title || (activity.kind === 'forum.post' ? 'Untitled discussion' : 'a forum thread'),
      documentPath,
      recordKey: activity.rkey,
      createdAt: activity.createdAt,
    });
  }

  for (const { document, actorDid, matchedTags } of findFollowedPostMatches(
    documents,
    authorFollowedAt,
    tagFollowedAt,
    did,
  )) {
    activitiesByUri.set(document.uri, {
      uri: document.uri,
      type: 'followed.post',
      actorDid,
      subjectUri: document.uri,
      documentUri: document.uri,
      documentTitle: document.title || 'Untitled story',
      documentPath: document.path,
      ...(matchedTags.length ? { matchedTags } : {}),
      ...(typeof document.content === 'string' && document.content ? {
        documentContent: document.content,
        ...(document.format ? { documentFormat: document.format } : {}),
        ...(document.mimeType ? { documentMimeType: document.mimeType } : {}),
      } : {}),
      recordKey: document.rkey,
      createdAt: document.publishedAt,
    });
  }
  const activities = [...activitiesByUri.values()];

  // Fetch the small activity window's records for displayable text and time.
  // TID record keys sort by creation time, providing a useful candidate
  // window before we fetch records for their timestamps.
  activities.sort((a, b) => b.recordKey.localeCompare(a.recordKey));
  const selectedActivities = activities.slice(0, 30);
  const records = await mapInBatches(selectedActivities, async (activity) => {
    if (activity.type === 'followed.post') {
      const { recordKey: _recordKey, ...notification } = activity;
      return notification;
    }
    try {
      const collection = activity.uri.match(/^at:\/\/[^/]+\/([^/]+)\//)?.[1]
        || (activity.type === 'post.view' ? 'cc.coffeencode.view' : 'cc.coffeencode.comment');
      const rkey = activity.recordKey;
      const actorPds = await getPdsEndpoint(activity.actorDid, env.OWNER_PDS);
      const recordUrl = new URL(`${actorPds}/xrpc/com.atproto.repo.getRecord`);
      recordUrl.searchParams.set('repo', activity.actorDid);
      recordUrl.searchParams.set('collection', collection);
      recordUrl.searchParams.set('rkey', rkey);
      const response = await fetch(recordUrl, { redirect: 'manual', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
      if (!response.ok) {
        const { recordKey: _recordKey, ...notification } = activity;
        return notification;
      }
      const data = await response.json() as { value?: { createdAt?: string; text?: string; document?: string; type?: string } };
      return {
        uri: activity.uri,
        type: activity.type,
        actorDid: activity.actorDid,
        subjectUri: activity.subjectUri,
        documentUri: activity.documentUri,
        documentTitle: activity.documentTitle,
        documentPath: activity.documentPath,
        ...(activity.targetUri ? { targetUri: activity.targetUri } : {}),
        ...(typeof data.value?.createdAt === 'string' ? { createdAt: data.value.createdAt } : activity.createdAt ? { createdAt: activity.createdAt } : {}),
        ...((activity.type === 'comment' || activity.type === 'comment.reply') && typeof data.value?.text === 'string' ? { text: data.value.text } : {}),
        // The follow record itself says what the follower subscribed to.
        ...(activity.type === 'follow'
          ? data.value?.type === 'author' || data.value?.type === 'user'
            ? { followType: data.value.type as 'author' | 'user' }
            : activity.followType ? { followType: activity.followType } : {}
          : {}),
      };
    } catch {
      const { recordKey: _recordKey, ...notification } = activity;
      return notification;
    }
  });

  const targetCommentUris = [...new Set(records
    .filter((activity) => activity.type === 'comment.like' && activity.targetUri)
    .map((activity) => activity.targetUri!))];
  const commentTextByUri = new Map<string, string>();
  await mapInBatches(targetCommentUris, async (uri) => {
    const match = uri.match(/^at:\/\/(did:[^/]+)\/cc\.coffeencode\.comment\/([a-zA-Z0-9._~:-]+)$/);
    if (!match || match[1].toLowerCase() !== did.toLowerCase()) return;
    try {
      const recordUrl = new URL(`${ownPds}/xrpc/com.atproto.repo.getRecord`);
      recordUrl.searchParams.set('repo', did);
      recordUrl.searchParams.set('collection', 'cc.coffeencode.comment');
      recordUrl.searchParams.set('rkey', match[2]);
      const response = await fetch(recordUrl, { redirect: 'manual', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
      if (!response.ok) return;
      const data = await response.json() as { value?: { text?: unknown } };
      if (typeof data.value?.text === 'string') commentTextByUri.set(uri, data.value.text);
    } catch { /* The like notification remains useful without the quoted comment. */ }
  });

  const actorDids = [...new Set(records.map((activity) => activity.actorDid))];
  const profiles = await mapInBatches(actorDids, async (actorDid): Promise<[string, { handle?: string; displayName?: string; avatar?: string }]> => {
    const profile = await fetchAuthorProfile(actorDid, env.OWNER_PDS).catch(() => undefined);
    return [actorDid, profile || {}];
  });
  const profileByDid = new Map(profiles);
  const notifications = records.map((activity) => {
    const profile = profileByDid.get(activity.actorDid);
    return {
      ...activity,
      ...(activity.targetUri && commentTextByUri.has(activity.targetUri) ? { targetText: commentTextByUri.get(activity.targetUri) } : {}),
      actorName: profile?.displayName || profile?.handle || activity.actorDid,
      ...(profile?.handle ? { actorHandle: profile.handle } : {}),
      ...(profile?.avatar ? { actorAvatar: proxyAvatarUrl(profile.avatar) } : {}),
    };
  });
  notifications.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') || b.uri.localeCompare(a.uri));
  await env.PUSH_TOKENS.put(cacheKey, JSON.stringify(notifications), { expirationTtl: 3 * 60 }).catch(() => {});
  return notifications;
}
