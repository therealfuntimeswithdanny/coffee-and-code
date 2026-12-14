import type { Env } from '../types';
import { loadNotificationsForUser } from './notifications';
import type { Notification, NotificationType } from './notifications';
import { activityDigestEmail, followedPostsEmail, sendEmail, verificationEmail } from './email';

// Email subscription records live in the PUSH_TOKENS KV namespace alongside
// the push data:
//   email:settings:<did>  -> EmailSettings     opted-in account preferences
//   email:verify:<token>  -> PendingVerify     address awaiting confirmation
//   email:seen:<did>      -> { seen: string[] } notification URIs already mailed
const SETTINGS_PREFIX = 'email:settings:';
const VERIFY_PREFIX = 'email:verify:';
const SEEN_PREFIX = 'email:seen:';
const PENDING_PREFIX = 'email:pending:';
const MAX_SEEN_URIS = 200;
const MAX_PENDING_ITEMS = 50;
const DIGEST_BATCH = 25;
// Each queued item gets up to this many delivery attempts per recipient
// (initial send plus retries on later cron runs) before it is dropped.
const MAX_SEND_ATTEMPTS = 4;
const VERIFY_TTL_SECONDS = 24 * 60 * 60;
const VERIFY_COOLDOWN_SECONDS = 15 * 60;
const VERIFY_COOLDOWN_PREFIX = 'email:verify-cooldown:';
const SITE_ORIGIN = 'https://coffeencode.cc';

export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type EmailFrequency = 'instant' | 'daily' | 'weekly';

export type SubscribedEmail = {
  address: string;
  verified: boolean;
  account: boolean; // true when the address came from the account's PDS session
  addedAt: string;
  // Optional routing: when either list is non-empty the address only receives
  // stories matching one of its tags or one of its authors (did or handle).
  tags?: string[];
  authors?: string[];
};

export type EmailSettings = {
  enabled: boolean;
  frequency: EmailFrequency;
  manageToken: string;
  emails: SubscribedEmail[];
};

type PendingVerify = { did: string; email: string };

const sanitizeFilters = (values: unknown, maxLength: number): string[] | undefined => {
  if (!Array.isArray(values)) return undefined;
  const cleaned = [...new Set(values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value && value.length <= maxLength))].slice(0, 20);
  return cleaned.length ? cleaned : undefined;
};

const defaultSettings = (): EmailSettings => ({
  enabled: false,
  frequency: 'instant',
  manageToken: crypto.randomUUID(),
  emails: [],
});

export function normalizeEmail(address: string) {
  return address.trim().toLowerCase();
}

async function verificationCooldownKey(did: string, email: string) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${did}:${normalizeEmail(email)}`),
  );
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${VERIFY_COOLDOWN_PREFIX}${hex}`;
}

export async function loadEmailSettings(env: Env, did: string): Promise<EmailSettings> {
  const stored = await env.PUSH_TOKENS.get<EmailSettings>(`${SETTINGS_PREFIX}${did}`, 'json');
  if (!stored || !Array.isArray(stored.emails)) return defaultSettings();
  const frequency: EmailFrequency = stored.frequency === 'daily' || stored.frequency === 'weekly' ? stored.frequency : 'instant';
  return {
    enabled: stored.enabled === true,
    frequency,
    manageToken: typeof stored.manageToken === 'string' && stored.manageToken ? stored.manageToken : crypto.randomUUID(),
    emails: stored.emails
      .filter((entry) => entry && typeof entry.address === 'string' && EMAIL_PATTERN.test(entry.address))
      .map((entry) => ({
        address: normalizeEmail(entry.address),
        verified: entry.verified === true,
        account: entry.account === true,
        addedAt: typeof entry.addedAt === 'string' ? entry.addedAt : new Date().toISOString(),
        tags: sanitizeFilters(entry.tags, 32),
        authors: sanitizeFilters(entry.authors, 253),
      })),
  };
}

export async function saveEmailSettings(env: Env, did: string, settings: EmailSettings) {
  await env.PUSH_TOKENS.put(`${SETTINGS_PREFIX}${did}`, JSON.stringify(settings));
}

/**
 * Re-read immediately before each settings write and apply only the requested
 * change to that fresh record. KV has no compare-and-swap, so two writes that
 * overlap after this read can still lose the later write; this narrows that
 * window and prevents unrelated fields from being overwritten by stale data.
 */
async function updateEmailSettings(
  env: Env,
  did: string,
  update: (settings: EmailSettings) => void,
): Promise<EmailSettings> {
  const latest = await loadEmailSettings(env, did);
  update(latest);
  await saveEmailSettings(env, did, latest);
  return latest;
}

// Every address must complete the confirmation flow. A signed-in AT Protocol
// session proves control of the DID, not control of an arbitrary email string
// supplied by the client.

// Other addresses require a confirmation email before they receive anything.
export async function requestEmailVerification(env: Env, did: string, address: string) {
  const normalized = normalizeEmail(address);
  let settings = await loadEmailSettings(env, did);
  let entry = settings.emails.find((item) => item.address === normalized);
  if (!entry) {
    settings = await updateEmailSettings(env, did, (latest) => {
      if (!latest.emails.some((item) => item.address === normalized)) {
        latest.emails.push({ address: normalized, verified: false, account: false, addedAt: new Date().toISOString() });
      }
    });
    entry = settings.emails.find((item) => item.address === normalized);
  }
  if (entry?.verified) return { alreadyVerified: true as const, sent: false, rateLimited: false };
  const cooldownKey = await verificationCooldownKey(did, normalized);
  if (await env.PUSH_TOKENS.get(cooldownKey)) {
    return { alreadyVerified: false as const, sent: false, rateLimited: true };
  }
  const token = crypto.randomUUID();
  await env.PUSH_TOKENS.put(cooldownKey, '1', { expirationTtl: VERIFY_COOLDOWN_SECONDS });
  await env.PUSH_TOKENS.put(`${VERIFY_PREFIX}${token}`, JSON.stringify({ did, email: normalized } satisfies PendingVerify), {
    expirationTtl: VERIFY_TTL_SECONDS,
  });
  const verifyUrl = `${SITE_ORIGIN}/email/verify?token=${encodeURIComponent(token)}`;
  const message = verificationEmail(env, verifyUrl);
  const sent = await sendEmail(env, { to: normalized, ...message });
  if (!sent) await env.PUSH_TOKENS.delete(cooldownKey);
  return { alreadyVerified: false as const, sent, rateLimited: false };
}

export async function confirmEmailVerification(env: Env, token: string) {
  const pending = await env.PUSH_TOKENS.get<PendingVerify>(`${VERIFY_PREFIX}${token}`, 'json');
  if (!pending || !pending.did || !EMAIL_PATTERN.test(pending.email || '')) return false;
  // The address must still be present in the account's settings. Removing an
  // address withdraws the pending verification; an outstanding link must not
  // be able to restore it as a verified recipient.
  let restored = false;
  await updateEmailSettings(env, pending.did, (settings) => {
    const normalized = normalizeEmail(pending.email);
    const entry = settings.emails.find((item) => item.address === normalized);
    if (!entry) return;
    entry.verified = true;
    restored = true;
  });
  if (!restored) return false;
  await env.PUSH_TOKENS.delete(`${VERIFY_PREFIX}${token}`);
  return true;
}

export async function removeEmail(env: Env, did: string, address: string) {
  const normalized = normalizeEmail(address);
  return updateEmailSettings(env, did, (settings) => {
    settings.emails = settings.emails.filter((entry) => entry.address !== normalized);
  });
}

export async function setEmailEnabled(env: Env, did: string, enabled: boolean) {
  return updateEmailSettings(env, did, (settings) => {
    settings.enabled = enabled;
  });
}

export async function setEmailFrequency(env: Env, did: string, frequency: EmailFrequency) {
  return updateEmailSettings(env, did, (settings) => {
    settings.frequency = frequency;
  });
}

export async function setEmailFilters(env: Env, did: string, address: string, filters: { tags?: string[]; authors?: string[] }) {
  const normalized = normalizeEmail(address);
  let updated = false;
  const settings = await updateEmailSettings(env, did, (latest) => {
    const entry = latest.emails.find((item) => item.address === normalized);
    if (!entry) return;
    entry.tags = sanitizeFilters(filters.tags, 32);
    entry.authors = sanitizeFilters(filters.authors, 253);
    updated = true;
  });
  return updated ? settings : null;
}

export function manageUrlFor(settings: EmailSettings, did: string) {
  return `${SITE_ORIGIN}/email/manage?did=${encodeURIComponent(did)}&token=${encodeURIComponent(settings.manageToken)}`;
}

export function unsubscribeUrlFor(settings: EmailSettings, did: string) {
  return `${SITE_ORIGIN}/email/unsubscribe?did=${encodeURIComponent(did)}&token=${encodeURIComponent(settings.manageToken)}`;
}

export async function unsubscribeByToken(env: Env, did: string, token: string) {
  let valid = false;
  const settings = await updateEmailSettings(env, did, (latest) => {
    if (latest.manageToken !== token) return;
    latest.enabled = false;
    valid = true;
  });
  return valid ? settings : null;
}

export function checkManageToken(settings: EmailSettings, token: string | undefined) {
  return typeof token === 'string' && token === settings.manageToken;
}

async function listSubscribedDids(env: Env) {
  const dids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.PUSH_TOKENS.list({ prefix: SETTINGS_PREFIX, cursor });
    for (const key of page.keys) dids.push(key.name.slice(SETTINGS_PREFIX.length));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return dids;
}

// Notification types that go out by email. Likes, saves and views are excluded
// — high volume and low signal for an inbox.
const EMAILED_TYPES: ReadonlySet<NotificationType> = new Set([
  'followed.post',
  'comment',
  'comment.reply',
  'follow',
  'forum.post',
  'forum.reply',
]);

type PendingDigestItem = {
  uri: string;
  type: NotificationType;
  title: string;
  path: string;
  matchedTags?: string[];
  actorDid?: string;
  actorHandle?: string;
  actorName?: string;
  text?: string;
  targetText?: string;
  followType?: 'author' | 'user';
  content?: string;
  format?: string;
  mimeType?: string;
  // Delivery state: addresses that already received the item, and the number
  // of failed dispatch rounds. Items are dropped once every matching
  // recipient has them or the attempt budget is exhausted.
  sentTo?: string[];
  attempts?: number;
};

type PendingDigest = { items: PendingDigestItem[]; lastSent?: string };

// An address with no filters gets everything; filtered addresses only get the
// stories matching one of their tags or authors. Filters apply to stories
// only — activity notifications are about the account itself, so every
// verified address receives them.
function matchesFilters(item: PendingDigestItem, entry: SubscribedEmail) {
  if (item.type !== 'followed.post') return true;
  const tags = entry.tags || [];
  const authors = entry.authors || [];
  if (!tags.length && !authors.length) return true;
  const itemTags = (item.matchedTags || []).map((tag) => tag.toLowerCase());
  if (tags.some((tag) => itemTags.includes(tag))) return true;
  const authorKeys = [item.actorDid, item.actorHandle]
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.toLowerCase());
  return authors.some((author) => authorKeys.includes(author));
}

const DIGEST_INTERVAL_MS: Record<Exclude<EmailFrequency, 'instant'>, number> = {
  daily: 24 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
};

// Cron entry point: for each account with email notifications on, diff the
// notification feed for new items and mail them to the verified addresses.
// New stories respect each address's tag/author filters; account activity
// (comments, replies, followers, forum threads) goes to every verified
// address. 'instant' sends every run; 'daily' and 'weekly' queue items and
// send a brief when the interval has elapsed. The first poll only seeds the
// seen set so a new subscription does not send a backlog.
export async function dispatchEmailNotifications(env: Env) {
  const dids = await listSubscribedDids(env);
  for (const did of dids) {
    try {
      const settings = await loadEmailSettings(env, did);
      const recipients = settings.emails.filter((entry) => entry.verified);
      if (!settings.enabled || !recipients.length) continue;
      const notifications = await loadNotificationsForUser(env, did);
      const state = await env.PUSH_TOKENS.get<{ seen?: string[] }>(`${SEEN_PREFIX}${did}`, 'json');
      const seen = new Set(state?.seen || []);
      const fresh = notifications.filter((notification) => EMAILED_TYPES.has(notification.type) && !seen.has(notification.uri));
      for (const notification of notifications.filter((item) => EMAILED_TYPES.has(item.type)).slice(0, MAX_SEEN_URIS)) {
        seen.add(notification.uri);
      }
      await env.PUSH_TOKENS.put(`${SEEN_PREFIX}${did}`, JSON.stringify({ seen: [...seen].slice(0, MAX_SEEN_URIS) }));
      if (!state) continue; // first run only seeds the seen set

      const digest = await env.PUSH_TOKENS.get<PendingDigest>(`${PENDING_PREFIX}${did}`, 'json') || { items: [] };
      const pendingUris = new Set(digest.items.map((item) => item.uri));
      for (const notification of fresh) {
        if (pendingUris.has(notification.uri)) continue;
        digest.items.push({
          uri: notification.uri,
          type: notification.type,
          title: notification.documentTitle || 'Untitled story',
          path: notification.documentPath || '/',
          matchedTags: notification.matchedTags,
          actorDid: notification.actorDid,
          actorHandle: notification.actorHandle,
          actorName: notification.actorName,
          text: notification.text,
          targetText: notification.targetText,
          followType: notification.followType,
          content: notification.documentContent,
          format: notification.documentFormat,
          mimeType: notification.documentMimeType,
        });
      }
      digest.items = digest.items.slice(-MAX_PENDING_ITEMS);
      if (!digest.items.length) {
        await env.PUSH_TOKENS.put(`${PENDING_PREFIX}${did}`, JSON.stringify(digest));
        continue;
      }

      if (settings.frequency !== 'instant') {
        const interval = DIGEST_INTERVAL_MS[settings.frequency];
        const lastSent = digest.lastSent ? Date.parse(digest.lastSent) : 0;
        if (Date.now() - lastSent < interval) {
          await env.PUSH_TOKENS.put(`${PENDING_PREFIX}${did}`, JSON.stringify(digest));
          continue;
        }
      }

      const toNotification = (item: PendingDigestItem): Notification => ({
        uri: item.uri,
        type: item.type,
        actorDid: item.actorDid || '',
        subjectUri: '',
        documentUri: '',
        documentTitle: item.title,
        documentPath: item.path,
        matchedTags: item.matchedTags,
        actorName: item.actorName,
        actorHandle: item.actorHandle,
        text: item.text,
        targetText: item.targetText,
        followType: item.followType,
        documentContent: item.content,
        documentFormat: item.format,
        documentMimeType: item.mimeType,
      });
      const batch = digest.items
        .filter((item) => (item.attempts || 0) < MAX_SEND_ATTEMPTS)
        .slice(0, DIGEST_BATCH);
      const unsubscribeUrl = unsubscribeUrlFor(settings, did);
      const manageUrl = manageUrlFor(settings, did);
      const digestLabel = settings.frequency === 'daily' ? 'daily brief' : settings.frequency === 'weekly' ? 'weekly brief' : undefined;
      const failed = new Set<PendingDigestItem>();
      await Promise.all(recipients.map(async (entry) => {
        const due = batch.filter((item) => !(item.sentTo || []).includes(entry.address)
          && matchesFilters(item, entry));
        const stories = due.filter((item) => item.type === 'followed.post');
        const activity = due.filter((item) => item.type !== 'followed.post');
        const deliver = async (items: PendingDigestItem[], build: () => Promise<{ subject: string; html: string; text: string }>) => {
          if (!items.length) return;
          const message = await build();
          const sent = await sendEmail(env, { to: entry.address, ...message });
          for (const item of items) {
            if (sent) item.sentTo = [...(item.sentTo || []), entry.address];
            else failed.add(item);
          }
        };
        // Stories and account activity go out as separate emails so a reader
        // can tell a new story apart from a new comment at a glance.
        await deliver(stories, () => followedPostsEmail(env, stories.map(toNotification), unsubscribeUrl, manageUrl, { label: digestLabel }));
        await deliver(activity, () => activityDigestEmail(env, activity.map(toNotification), unsubscribeUrl, manageUrl, { label: digestLabel }));
      }));
      for (const item of failed) item.attempts = (item.attempts || 0) + 1;
      // Drop an item once every matching recipient received it or its failed
      // attempts are exhausted; anything else stays queued for the next run.
      digest.items = digest.items.filter((item) => (item.attempts || 0) < MAX_SEND_ATTEMPTS
        && recipients.some((entry) => !(item.sentTo || []).includes(entry.address)
          && matchesFilters(item, entry)));
      digest.lastSent = new Date().toISOString();
      await env.PUSH_TOKENS.put(`${PENDING_PREFIX}${did}`, JSON.stringify(digest));
    } catch (error) {
      console.error(`Email dispatch failed for ${did}:`, error);
    }
  }
}
