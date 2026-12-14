import {
  errorMessage,
  readNotificationsMarker,
  session,
  siteApiFetch,
} from '../atproto-auth';

// Notification badges and the notifications inbox. The auth shell asks for
// this module only after a signed-in session is restored, keeping the inbox UI
// out of the authentication download.

const notificationsPage = document.querySelector<HTMLElement>('[data-notifications-page]');
const notificationsInbox = notificationsPage?.querySelector<HTMLElement>('[data-notifications-inbox]');
const notificationsStatus = notificationsPage?.querySelector<HTMLElement>('[data-notifications-status]');
const notificationsRefresh = notificationsPage?.querySelector<HTMLButtonElement>('[data-notifications-refresh]');
const notificationBadges = document.querySelectorAll<HTMLElement>('[data-notifications-badge]');
let notificationBadgeDid: string | undefined;
let notificationBadgeRequestDid: string | undefined;
let notificationsAutoReadTimer: number | undefined;

type NotificationItem = {
  uri: string;
  type: 'comment' | 'comment.reply' | 'comment.like' | 'post.like' | 'post.save' | 'post.view' | 'followed.post' | 'follow' | 'forum.post' | 'forum.reply';
  followType?: 'author' | 'user';
  actorDid: string;
  actorName?: string;
  actorHandle?: string;
  actorAvatar?: string;
  subjectUri: string;
  documentUri: string;
  documentTitle: string;
  documentPath: string;
  createdAt?: string;
  text?: string;
  targetText?: string;
  matchedTags?: string[];
};

let notificationItems: NotificationItem[] = [];
let notificationLastRead: string | undefined;

async function markPageNotificationsRead() {
  const readStatus = notificationsPage?.querySelector<HTMLElement>('[data-notifications-read-status]');
  try {
    const lastRead = await window.coffeeAndCodeAuth?.markNotificationsRead();
    if (!lastRead) throw new Error('Could not save your notification read status.');
    notificationLastRead = lastRead;
    renderNotifications();
  } catch (error) {
    if (readStatus) readStatus.textContent = errorMessage(error);
  }
}

function unreadNotificationCount(items: NotificationItem[], lastRead?: string) {
  const cutoff = lastRead ? Date.parse(lastRead) : Number.NEGATIVE_INFINITY;
  return items.filter((item) => {
    const timestamp = typeof item.createdAt === 'string' ? Date.parse(item.createdAt) : Number.NaN;
    return !Number.isFinite(timestamp) || timestamp > cutoff;
  }).length;
}

function setNotificationBadgeCount(count: number) {
  notificationBadges.forEach((badge) => {
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.hidden = count < 1;
    const link = badge.closest<HTMLElement>('[data-notifications-link]');
    if (link) {
      const label = count > 0 ? `Notifications, ${count} unread` : 'Notifications';
      link.setAttribute('aria-label', label);
      link.setAttribute('title', label);
    }
  });
}

async function loadNotificationBadge(did: string) {
  if (notificationBadgeDid === did || notificationBadgeRequestDid === did) return;
  notificationBadgeRequestDid = did;
  try {
    const marker = await readNotificationsMarker();
    const query = new URLSearchParams({ did, count: '1' });
    if (marker.lastRead) query.set('lastRead', marker.lastRead);
    const response = await siteApiFetch(`/api/notifications?${query}`, {
      cache: 'no-store',
    });
    if (!response.ok) throw new Error(`Could not load notification count (${response.status}).`);
    const data = await response.json() as { unreadCount?: unknown };
    if (typeof data.unreadCount !== 'number' || !Number.isInteger(data.unreadCount) || data.unreadCount < 0) {
      throw new Error('The notification count response was invalid.');
    }
    if (session?.did !== did || notificationBadgeRequestDid !== did) return;
    notificationBadgeDid = did;
    setNotificationBadgeCount(data.unreadCount);
  } catch (error) {
    console.error('Could not load unread notification count:', error);
  } finally {
    if (notificationBadgeRequestDid === did) notificationBadgeRequestDid = undefined;
  }
}

function renderNotifications() {
  if (!notificationsPage) return;
  const unreadList = notificationsPage.querySelector<HTMLUListElement>('[data-notifications-unread]');
  const readList = notificationsPage.querySelector<HTMLUListElement>('[data-notifications-read]');
  const unreadCount = notificationsPage.querySelector<HTMLElement>('[data-notifications-unread-count]');
  const readCount = notificationsPage.querySelector<HTMLElement>('[data-notifications-read-count]');
  const unreadEmpty = notificationsPage.querySelector<HTMLElement>('[data-notifications-unread-empty]');
  const readEmpty = notificationsPage.querySelector<HTMLElement>('[data-notifications-read-empty]');
  if (!unreadList || !readList || !unreadCount || !readCount || !unreadEmpty || !readEmpty) return;

  const cutoff = notificationLastRead ? Date.parse(notificationLastRead) : Number.NEGATIVE_INFINITY;
  const hasValidTime = (item: NotificationItem) => typeof item.createdAt === 'string' && Number.isFinite(Date.parse(item.createdAt));
  const unread = notificationItems.filter((item) => !hasValidTime(item) || Date.parse(item.createdAt!) > cutoff);
  const read = notificationItems.filter((item) => hasValidTime(item) && Date.parse(item.createdAt!) <= cutoff);

  // Likes, views and follows collapse into "Alice, Bob and N others" rows
  // when the same target collects several inside a rolling 3-hour bucket;
  // comments and replies always stay individual since each carries its own
  // text.
  const GROUPABLE = new Set(['post.like', 'post.view', 'follow']);
  const GROUP_WINDOW_MS = 3 * 60 * 60 * 1000;
  const groupEntries = (items: NotificationItem[]) => {
    const entries: Array<{ item: NotificationItem } | { members: NotificationItem[] }> = [];
    const groups = new Map<string, { members: NotificationItem[] }>();
    for (const item of items) {
      if (!GROUPABLE.has(item.type)) { entries.push({ item }); continue; }
      const timestamp = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
      const bucket = Number.isFinite(timestamp) ? Math.floor(timestamp / GROUP_WINDOW_MS) : -1;
      const target = item.type === 'follow' ? (item.followType || 'account') : item.documentUri;
      const key = `${item.type}|${target}|${bucket}`;
      let group = groups.get(key);
      if (!group) {
        group = { members: [] };
        groups.set(key, group);
        entries.push(group);
      }
      group.members.push(item);
    }
    return entries;
  };

  const actorLink = (item: NotificationItem) => {
    const actor = document.createElement('a');
    actor.href = `/user/${encodeURIComponent(item.actorDid)}`;
    actor.className = 'notification-item__actor';
    actor.textContent = item.actorName || item.actorHandle || item.actorDid;
    return actor;
  };
  const avatarFor = (item: NotificationItem) => {
    if (item.actorAvatar) {
      const avatar = document.createElement('img');
      avatar.className = 'notification-item__avatar';
      avatar.src = item.actorAvatar;
      avatar.alt = '';
      avatar.width = 40;
      avatar.height = 40;
      avatar.loading = 'lazy';
      return avatar;
    }
    const placeholder = document.createElement('span');
    placeholder.className = 'notification-item__avatar notification-item__avatar--placeholder';
    placeholder.setAttribute('aria-hidden', 'true');
    placeholder.innerHTML = '<i class="fa-solid fa-user"></i>';
    return placeholder;
  };
  const storyLink = (item: NotificationItem) => {
    const story = document.createElement('a');
    story.className = 'notification-item__story';
    story.href = item.documentPath.startsWith('/') && !item.documentPath.startsWith('//') ? item.documentPath : '/';
    story.textContent = item.documentTitle || 'a story';
    return story;
  };
  const followAction = (followType: NotificationItem['followType'], plural: boolean) =>
    followType === 'author'
      ? (plural ? ' follow your stories' : ' follows your stories')
      : followType === 'user'
        ? (plural ? ' follow your forum activity' : ' follows your forum activity')
        : ' followed you';

  const fillList = (list: HTMLUListElement, items: NotificationItem[]) => {
    const fragment = document.createDocumentFragment();
    const appendRow = (row: HTMLLIElement) => fragment.appendChild(row);

    for (const entry of groupEntries(items)) {
      if ('members' in entry && entry.members.length > 1) {
        const members = entry.members;
        const first = members[0];
        const plural = members.length > 1;
        const row = document.createElement('li');
        row.className = 'notification-item notification-item--grouped';
        const icon = document.createElement('span');
        icon.className = `notification-item__icon${first.type.includes('like') ? ' notification-item__icon--like' : ''}`;
        icon.setAttribute('aria-hidden', 'true');
        const iconGlyph = document.createElement('i');
        iconGlyph.className = first.type === 'post.like'
          ? 'fa-solid fa-heart'
          : first.type === 'post.view'
            ? 'fa-regular fa-eye'
            : 'fa-solid fa-user-plus';
        icon.appendChild(iconGlyph);
        row.appendChild(icon);
        const avatars = document.createElement('span');
        avatars.className = 'notification-item__avatars';
        members.slice(0, 3).forEach((member) => avatars.appendChild(avatarFor(member)));
        row.appendChild(avatars);

        const content = document.createElement('div');
        content.className = 'notification-item__content';
        const summary = document.createElement('p');
        summary.className = 'notification-item__summary';
        const named = members.slice(0, 2);
        named.forEach((member, index) => {
          if (index) summary.appendChild(document.createTextNode(members.length - index > 1 ? ', ' : ' and '));
          summary.appendChild(actorLink(member));
        });
        const rest = members.length - named.length;
        if (rest > 0) summary.appendChild(document.createTextNode(` and ${rest} other${rest === 1 ? '' : 's'}`));
        summary.appendChild(document.createTextNode(
          first.type === 'post.like' ? ' like your post: '
            : first.type === 'post.view' ? ' viewed your story: '
            : followAction(first.followType, plural)));
        if (first.type !== 'follow') summary.appendChild(storyLink(first));
        content.appendChild(summary);
        const latest = members.map((member) => member.createdAt).filter((value): value is string => Boolean(value)).sort().pop();
        if (latest) {
          const time = document.createElement('time');
          time.dateTime = latest;
          time.textContent = relativeNotificationTime(latest);
          content.appendChild(time);
        }
        row.appendChild(content);
        appendRow(row);
        continue;
      }
      const item = 'members' in entry ? entry.members[0] : entry.item;
      const row = document.createElement('li');
      row.className = 'notification-item';
      const icon = document.createElement('span');
      icon.className = `notification-item__icon${item.type.includes('like') ? ' notification-item__icon--like' : ''}`;
      icon.setAttribute('aria-hidden', 'true');
      const iconGlyph = document.createElement('i');
      iconGlyph.className = item.type.includes('like')
        ? 'fa-solid fa-heart'
        : item.type === 'post.save'
          ? 'fa-solid fa-bookmark'
          : item.type === 'post.view'
          ? 'fa-regular fa-eye'
          : item.type === 'followed.post'
            ? 'fa-regular fa-newspaper'
            : item.type === 'follow'
              ? 'fa-solid fa-user-plus'
              : item.type === 'forum.post' || item.type === 'forum.reply'
                ? 'fa-regular fa-comments'
            : 'fa-regular fa-comment';
      icon.appendChild(iconGlyph);
      row.appendChild(icon);

      row.appendChild(avatarFor(item));

      const content = document.createElement('div');
      content.className = 'notification-item__content';
      const summary = document.createElement('p');
      summary.className = 'notification-item__summary';
      summary.appendChild(actorLink(item));
      const story = storyLink(item);
      const action = item.type === 'comment.like'
        ? ' likes your reply'
        : item.type === 'post.like'
          ? ' likes your post'
          : item.type === 'post.save'
            ? ' saved your story'
            : item.type === 'post.view'
            ? ' viewed your story'
            : item.type === 'followed.post'
              ? ' published a new post: '
            : item.type === 'follow'
              ? item.followType === 'author'
                ? ' follows your stories'
                : item.followType === 'user'
                  ? ' follows your forum activity'
                  : ' followed you'
            : item.type === 'forum.post'
              ? ' posted in the forum: '
            : item.type === 'forum.reply'
              ? ' replied in the forum thread '
            : item.type === 'comment.reply'
              ? ' Replied to you'
              : item.type === 'comment'
                ? ' Replied to '
                : ' commented on ';
      summary.appendChild(document.createTextNode(action));
      if (['comment', 'post.like', 'post.save', 'post.view', 'followed.post', 'forum.post', 'forum.reply'].includes(item.type)) summary.appendChild(story);
      if (item.type === 'followed.post' && item.matchedTags?.length) {
          summary.appendChild(document.createTextNode(` tagged ${item.matchedTags.map((tag) => `#${tag}`).join(', ')}`));
      }
      content.appendChild(summary);
      const quoteText = item.type === 'comment.like' ? item.targetText : item.text;
      if (quoteText) {
        const quote = document.createElement('blockquote');
        quote.className = 'notification-item__text';
        quote.textContent = `“${quoteText}”`;
        content.appendChild(quote);
      }
      if (item.createdAt) {
        const time = document.createElement('time');
        time.dateTime = item.createdAt;
        time.textContent = relativeNotificationTime(item.createdAt);
        content.appendChild(time);
      }
      row.appendChild(content);
      appendRow(row);
    }
    list.replaceChildren(fragment);
  };

  fillList(unreadList, unread);
  fillList(readList, read);
  unreadCount.textContent = String(unread.length);
  readCount.textContent = String(read.length);
  unreadEmpty.hidden = unread.length > 0;
  readEmpty.hidden = read.length > 0;
  const readStatus = notificationsPage.querySelector<HTMLElement>('[data-notifications-read-status]');
  if (readStatus) readStatus.textContent = notificationLastRead
    ? `Last read ${new Date(notificationLastRead).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.`
    : 'These notifications have not been marked read yet.';
  setNotificationBadgeCount(unread.length);
}

async function loadNotificationsPage(refresh = true) {
  if (!notificationsPage || !notificationsStatus || !notificationsInbox) return;
  window.clearTimeout(notificationsAutoReadTimer);
  notificationsAutoReadTimer = undefined;
  notificationsInbox.hidden = true;
  notificationsStatus.hidden = false;
  notificationsStatus.textContent = 'Loading notifications…';
  if (!session) {
    window.location.assign(`/auth?returnTo=${encodeURIComponent('/notifications')}`);
    return;
  }
  try {
    const did = session.did;
    const [response, marker] = await Promise.all([
      siteApiFetch(`/api/notifications?limit=30&did=${encodeURIComponent(did)}${refresh ? '&refresh=1' : ''}`, {
        cache: 'no-store',
      }),
      readNotificationsMarker(),
    ]);
    if (session?.did !== did) return;
    if (!response.ok) throw new Error('Notifications are temporarily unavailable. Please try again shortly.');
    const data = await response.json() as { notifications?: NotificationItem[] };
    notificationItems = Array.isArray(data.notifications) ? data.notifications : [];
    notificationLastRead = marker.lastRead;
    notificationBadgeDid = did;
    renderNotifications();
    notificationsStatus.hidden = true;
    notificationsInbox.hidden = false;
    if (unreadNotificationCount(notificationItems, notificationLastRead) > 0) {
      notificationsAutoReadTimer = window.setTimeout(() => {
        notificationsAutoReadTimer = undefined;
        if (session?.did === did) void markPageNotificationsRead();
      }, 5000);
    }
  } catch (error) {
    notificationsStatus.textContent = errorMessage(error);
  }
}

notificationsRefresh?.addEventListener('click', async () => {
  if (!notificationsRefresh) return;
  notificationsRefresh.disabled = true;
  notificationsRefresh.textContent = 'Refreshing…';
  try {
    await loadNotificationsPage(true);
  } finally {
    notificationsRefresh.disabled = false;
    notificationsRefresh.textContent = 'Refresh';
  }
});

function relativeNotificationTime(value: string) {
  const elapsedSeconds = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 1000));
  if (elapsedSeconds < 60) return 'now';
  if (elapsedSeconds < 3600) return `${Math.floor(elapsedSeconds / 60)}m`;
  if (elapsedSeconds < 86400) return `${Math.floor(elapsedSeconds / 3600)}h`;
  if (elapsedSeconds < 604800) return `${Math.floor(elapsedSeconds / 86400)}d`;
  return new Date(value).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const notificationPopover = document.querySelector<HTMLElement>('[data-notifications-popover]');
const notificationPopoverLink = notificationPopover?.querySelector<HTMLAnchorElement>('[data-notifications-link]');
const notificationPreview = notificationPopover?.querySelector<HTMLElement>('[data-notifications-preview]');
const notificationPreviewStatus = notificationPreview?.querySelector<HTMLElement>('[data-notifications-preview-status]');
const notificationPreviewList = notificationPreview?.querySelector<HTMLUListElement>('[data-notifications-preview-list]');
let notificationPreviewLoadedDid: string | undefined;
let notificationPreviewLoading: Promise<void> | undefined;

async function loadNotificationPreview() {
  if (!session || !notificationPreviewStatus || !notificationPreviewList) return;
  const did = session.did;
  if (notificationPreviewLoadedDid === did) return;
  if (notificationPreviewLoading) return notificationPreviewLoading;
  notificationPreviewStatus.hidden = false;
  notificationPreviewStatus.textContent = 'Loading notifications…';
  notificationPreviewList.replaceChildren();
  notificationPreviewLoading = (async () => {
    try {
      const response = await siteApiFetch(`/api/notifications?limit=3&did=${encodeURIComponent(did)}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('Notifications are temporarily unavailable.');
      const data = await response.json() as { notifications?: NotificationItem[] };
      if (session?.did !== did) return;
      const items = Array.isArray(data.notifications) ? data.notifications.slice(0, 3) : [];
      notificationPreviewList.replaceChildren(...items.map((item) => {
        const row = document.createElement('li');
        const link = document.createElement('a');
        link.href = item.documentPath?.startsWith('/') && !item.documentPath.startsWith('//') ? item.documentPath : '/notifications';
        const actor = item.actorName || item.actorHandle || 'Someone';
        const verb = item.type.includes('like') ? 'liked your post' : item.type === 'follow' ? 'followed you' : item.type.startsWith('forum.') ? 'posted in the forum' : item.type === 'post.save' ? 'saved your story' : item.type === 'post.view' ? 'viewed your story' : item.type === 'followed.post' ? 'published a post' : 'replied to you';
        link.textContent = `${actor} ${verb}${item.documentTitle ? `: ${item.documentTitle}` : ''}`;
        row.appendChild(link);
        return row;
      }));
      notificationPreviewStatus.textContent = items.length ? '' : 'No notifications yet.';
      notificationPreviewStatus.hidden = items.length > 0;
      notificationPreviewLoadedDid = did;
    } catch {
      notificationPreviewStatus.textContent = 'Notifications are temporarily unavailable.';
    } finally {
      notificationPreviewLoading = undefined;
    }
  })();
  return notificationPreviewLoading;
}

if (notificationPopover && notificationPopoverLink && notificationPreview && window.matchMedia('(min-width: 761px)').matches) {
  const showPreview = () => {
    notificationPreview.hidden = false;
    notificationPopoverLink.setAttribute('aria-expanded', 'true');
    void loadNotificationPreview();
  };
  const hidePreview = () => {
    if (notificationPopover.matches(':hover') || notificationPopover.contains(document.activeElement)) return;
    notificationPreview.hidden = true;
    notificationPopoverLink.setAttribute('aria-expanded', 'false');
  };
  notificationPopover.addEventListener('mouseenter', showPreview);
  notificationPopover.addEventListener('mouseleave', hidePreview);
  notificationPopoverLink.addEventListener('focus', showPreview);
  notificationPopover.addEventListener('focusout', () => window.setTimeout(hidePreview, 0));
}

export async function syncNotifications(did: string | undefined, authReady: boolean) {
  if (!did) {
    notificationBadgeDid = undefined;
    notificationBadgeRequestDid = undefined;
    notificationPreviewLoadedDid = undefined;
    setNotificationBadgeCount(0);
    return;
  }
  if (!authReady) return;
  if (notificationBadgeDid !== did) { setNotificationBadgeCount(0); notificationPreviewLoadedDid = undefined; }
  if (!notificationsPage) await loadNotificationBadge(did);
  if (notificationsPage) await loadNotificationsPage();
}
