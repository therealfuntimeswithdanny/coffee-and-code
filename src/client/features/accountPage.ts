import {
  accountPage,
  errorMessage,
  fetchUserProfileRecord,
  LEGACY_SAVE_COLLECTION,
  listOwnRepoCollection,
  listViewRecordsPage,
  repoRequest,
  requireSession,
  SAVE_COLLECTION,
  session,
  siteApiFetch,
  type OwnRepoRecord,
} from '../atproto-auth';
import { uploadAuthorImage } from '../authorMedia';
import { fetchPostMetadataRecord, POST_METADATA_COLLECTION, type PostMetadataValue } from '../postMetadata';
import {
  USER_PROFILE_COLLECTION,
  USER_PROFILE_RKEY,
  buildUserProfileRecord,
  isMissingRecordResponse,
  readUserProfileFields,
  validateUserProfileFields,
  type UserProfileFields,
} from '../../lib/userProfile';

// Account and author administration pages. These panels only exist on account
// routes, so they load after the lightweight authentication shell instead of
// being part of every reader's initial auth download.

let accountAuthorRecord: Record<string, unknown> | undefined;
let accountAuthorDid: string | undefined;
let accountUserProfileRecord: Record<string, unknown> | undefined;
let accountUserProfileDid: string | undefined;

type BlueskyProfileSummary = { avatar?: string; displayName?: string; handle?: string; description?: string };

function renderAccountProfileCard(bluesky: BlueskyProfileSummary, custom: UserProfileFields) {
  if (!accountPage) return;
  const profileName = accountPage.querySelector<HTMLElement>('[data-profile-name]');
  const profileHandle = accountPage.querySelector<HTMLElement>('[data-profile-handle]');
  const profilePronouns = accountPage.querySelector<HTMLElement>('[data-profile-pronouns]');
  const profileBio = accountPage.querySelector<HTMLElement>('[data-profile-bio]');
  const profileAvatar = accountPage.querySelector<HTMLImageElement>('[data-profile-avatar]');
  const profilePlaceholder = accountPage.querySelector<HTMLElement>('[data-profile-placeholder]');
  const name = custom.displayName || bluesky.displayName || bluesky.handle || 'Your account';
  if (profileName) profileName.textContent = name;
  if (profileHandle) profileHandle.textContent = bluesky.handle ? `@${bluesky.handle}` : '';
  if (profilePronouns) {
    profilePronouns.textContent = custom.pronouns || '';
    profilePronouns.hidden = !custom.pronouns;
  }
  if (profileBio) profileBio.textContent = custom.description || bluesky.description || '';
  if (profileAvatar && bluesky.avatar) {
    profileAvatar.src = bluesky.avatar;
    profileAvatar.alt = `${name} profile picture`;
    profileAvatar.hidden = false;
    if (profilePlaceholder) profilePlaceholder.hidden = true;
  }
}

export async function loadAccountProfile(did: string) {
  if (!accountPage) return;
  const form = accountPage.querySelector<HTMLFormElement>('[data-user-profile-form]');
  const editButton = accountPage.querySelector<HTMLButtonElement>('[data-edit-user-profile]');
  const cancelButton = accountPage.querySelector<HTMLButtonElement>('[data-cancel-user-profile]');
  const status = accountPage.querySelector<HTMLElement>('[data-user-profile-status]');
  const bluesky: BlueskyProfileSummary = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`)
    .then((response): Promise<BlueskyProfileSummary> | BlueskyProfileSummary => response.ok ? response.json() : {})
    .catch(() => ({} as BlueskyProfileSummary));
  if (session?.did !== did) return;
  renderAccountProfileCard(bluesky, {});

  let record: Record<string, unknown> | undefined;
  try {
    record = await fetchUserProfileRecord(did);
  } catch (error) {
    if (session?.did !== did) return;
    if (status) status.textContent = errorMessage(error);
    return;
  }
  if (session?.did !== did) return;
  accountUserProfileRecord = record;
  accountUserProfileDid = did;
  renderAccountProfileCard(bluesky, readUserProfileFields(record));
  if (!form || !editButton) return;

  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement;
  const closeEditor = () => {
    form.hidden = true;
    editButton.hidden = false;
    editButton.focus();
  };
  editButton.disabled = false;
  editButton.onclick = () => {
    if (accountUserProfileDid !== session?.did) return;
    const current = readUserProfileFields(accountUserProfileRecord);
    field('displayName').value = current.displayName || bluesky.displayName || '';
    field('pronouns').value = current.pronouns || '';
    field('description').value = current.description || bluesky.description || '';
    if (status) status.textContent = '';
    form.hidden = false;
    editButton.hidden = true;
    field('displayName').focus();
  };
  if (cancelButton) cancelButton.onclick = () => {
    if (status) status.textContent = '';
    closeEditor();
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (accountUserProfileDid !== session?.did) return;
    const fields: UserProfileFields = {
      displayName: field('displayName').value,
      pronouns: field('pronouns').value,
      description: field('description').value,
    };
    const invalid = validateUserProfileFields(fields);
    if (invalid) {
      if (status) status.textContent = invalid;
      return;
    }
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submit) submit.disabled = true;
    if (status) status.textContent = 'Saving your profile…';
    try {
      const next = buildUserProfileRecord(accountUserProfileRecord, fields);
      await repoRequest('com.atproto.repo.putRecord', {
        repo: did,
        collection: USER_PROFILE_COLLECTION,
        rkey: USER_PROFILE_RKEY,
        record: next,
      });
      if (session?.did !== did) return;
      accountUserProfileRecord = next;
      renderAccountProfileCard(bluesky, readUserProfileFields(next));
      if (status) status.textContent = 'Profile saved.';
      closeEditor();
    } catch (error) {
      if (status) status.textContent = errorMessage(error);
    } finally {
      if (submit) submit.disabled = false;
    }
  };
}


export async function loadAuthorNavLinks(did: string) {
  if (!accountPage) return;
  const links = accountPage.querySelectorAll<HTMLElement>('[data-author-settings-link]');
  if (!links.length) return;
  try {
    const response = await fetch(`/api/authors/check?handle=${encodeURIComponent(did)}`, { cache: 'no-store' });
    if (!response.ok || session?.did !== did) return;
    const result = await response.json() as { isAuthor?: unknown };
    if (result.isAuthor === true) {
      links.forEach((link) => { link.hidden = false; });
    }
  } catch {
    // Leave the author links hidden when the check is unavailable.
  }
}

function formatVideoQuotaBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${value >= 10 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${units[exponent]}`;
}

async function loadAuthorVideoQuota(did: string) {
  const quota = accountPage?.querySelector<HTMLElement>('[data-author-video-quota]');
  if (!quota) return;
  try {
    const response = await siteApiFetch('/api/video/quota');
    const result = await response.json().catch(() => null) as {
      usedBytes?: unknown;
      maxBytes?: unknown;
      maxVideoBytes?: unknown;
      dailyUploads?: unknown;
      dailyUploadLimit?: unknown;
      error?: string;
    } | null;
    if (!response.ok || session?.did !== did) {
      throw new Error(result?.error || `Could not load video storage quota (${response.status}).`);
    }
    const used = Number(result?.usedBytes) || 0;
    const max = Number(result?.maxBytes) || 0;
    const maxVideo = Number(result?.maxVideoBytes) || 0;
    const dailyUploads = Number(result?.dailyUploads) || 0;
    const dailyLimit = Number(result?.dailyUploadLimit) || 0;
    quota.textContent = `${formatVideoQuotaBytes(used)} of ${formatVideoQuotaBytes(max)} used · individual videos up to ${formatVideoQuotaBytes(maxVideo)} · ${dailyUploads}/${dailyLimit} uploads today.`;
    const meter = accountPage?.querySelector<HTMLElement>('[data-author-video-quota-meter]');
    if (meter && max > 0) meter.style.width = `${Math.min(100, Math.max(1, (used / max) * 100))}%`;

    const detail = accountPage?.querySelector<HTMLElement>('[data-author-video-detail]');
    if (detail) {
      type VideoRow = { key?: unknown; size?: unknown; uploadedAt?: unknown; url?: unknown };
      const videos = (Array.isArray((result as { videos?: unknown })?.videos) ? (result as { videos: VideoRow[] }).videos : [])
        .filter((video) => typeof video?.key === 'string' && Number(video?.size) > 0);
      const escapeVideo = (value: string) => value
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
      if (!videos.length) {
        detail.innerHTML = '<p class="account-author-stats__video-summary">No videos uploaded yet.</p>';
      } else {
        const totalSize = videos.reduce((sum, video) => sum + Number(video.size), 0);
        const largest = videos.reduce((biggest, video) => Math.max(biggest, Number(video.size)), 0);
        const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
        const recentUploads = videos.filter((video) => Date.parse(String(video.uploadedAt)) >= weekAgo).length;
        const parts: string[] = [];
        parts.push(`<p class="account-author-stats__video-summary">${videos.length.toLocaleString()} ${videos.length === 1 ? 'video' : 'videos'}`
          + ` · average ${formatVideoQuotaBytes(totalSize / videos.length)}`
          + ` · largest ${formatVideoQuotaBytes(largest)}`
          + ` · ${recentUploads.toLocaleString()} uploaded in the last 7 days</p>`);
        parts.push('<table class="account-author-stats__video-table"><thead><tr><th>Uploaded</th><th>Format</th><th>Size</th><th>Used in</th><th>Actions</th></tr></thead><tbody>');
        videos.slice(0, 25).forEach((video) => {
          const key = String(video.key);
          const url = typeof video.url === 'string' && /^https:\/\//.test(video.url) ? video.url : '';
          const format = (key.match(/\.([a-z0-9]+)$/i)?.[1] || '?').toUpperCase();
          const uploaded = Date.parse(String(video.uploadedAt));
          const date = Number.isFinite(uploaded)
            ? new Date(uploaded).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
            : '—';
          const actions = url
            ? `<button type="button" class="account-author-stats__video-copy" data-preview-video-url="${escapeVideo(url)}" data-preview-video-key="${escapeVideo(key)}" title="Preview video" aria-label="Preview video"><i class="fa-solid fa-play" aria-hidden="true"></i></button>`
              + ` <button type="button" class="account-author-stats__video-copy" data-copy-video-url="${escapeVideo(url)}" title="Copy video URL" aria-label="Copy video URL"><i class="fa-solid fa-copy" aria-hidden="true"></i></button>`
              + ` <button type="button" class="account-author-stats__video-copy account-author-stats__video-delete" data-delete-video-key="${escapeVideo(key)}" title="Delete video" aria-label="Delete video"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>`
            : '—';
          parts.push(`<tr><td>${escapeVideo(date)}</td><td>${escapeVideo(format)}</td><td>${formatVideoQuotaBytes(Number(video.size))}</td><td class="account-author-stats__video-used" data-video-used="${escapeVideo(key)}">…</td><td>${actions}</td></tr>`);
        });
        parts.push('</tbody></table>');
        if (videos.length > 25) {
          parts.push(`<p class="account-author-stats__video-summary">Showing the 25 most recent of ${videos.length.toLocaleString()} videos.</p>`);
        }
        detail.innerHTML = parts.join('');
        detail.querySelectorAll<HTMLButtonElement>('[data-copy-video-url]').forEach((button) => {
          button.addEventListener('click', async () => {
            try {
              await navigator.clipboard.writeText(button.dataset.copyVideoUrl || '');
              button.innerHTML = '<i class="fa-solid fa-check" aria-hidden="true"></i>';
              setTimeout(() => { button.innerHTML = '<i class="fa-solid fa-copy" aria-hidden="true"></i>'; }, 1500);
            } catch {
              // Clipboard unavailable — the preview button next to it still works.
            }
          });
        });

        // Preview opens a modal player built on demand — one dialog reused
        // across rows, closed before each reopen so playback never overlaps.
        let previewDialog: HTMLDialogElement | undefined;
        detail.querySelectorAll<HTMLButtonElement>('[data-preview-video-url]').forEach((button) => {
          button.addEventListener('click', () => {
            previewDialog?.close();
            previewDialog?.remove();
            const url = button.dataset.previewVideoUrl || '';
            if (!/^https:\/\//.test(url)) return;
            previewDialog = document.createElement('dialog');
            previewDialog.className = 'video-preview-dialog';
            const title = document.createElement('p');
            title.className = 'video-preview-dialog__title';
            title.textContent = button.dataset.previewVideoKey || '';
            const player = document.createElement('video');
            player.src = url;
            player.controls = true;
            player.preload = 'metadata';
            player.playsInline = true;
            const actions = document.createElement('div');
            actions.className = 'video-preview-dialog__actions';
            const close = document.createElement('button');
            close.type = 'button';
            close.className = 'auth-signout';
            close.textContent = 'Close';
            close.addEventListener('click', () => previewDialog?.close());
            previewDialog.addEventListener('close', () => { player.pause(); player.removeAttribute('src'); player.load(); });
            actions.append(close);
            previewDialog.append(title, player, actions);
            document.body.append(previewDialog);
            previewDialog.showModal();
          });
        });

        // Usage is scanned on the server against published stories; annotate
        // rows once it arrives. Delete confirmations use whatever usage state
        // is known at click time.
        const usageByKey = new Map<string, { path?: string; title?: string }[]>();
        let usageLoaded = false;
        void (async () => {
          try {
            const usageResponse = await siteApiFetch('/api/video/usage');
            const usageResult = await usageResponse.json().catch(() => null) as { usage?: Record<string, { path?: string; title?: string }[]> } | null;
            if (!usageResponse.ok || session?.did !== did || !usageResult?.usage) return;
            Object.entries(usageResult.usage).forEach(([key, matches]) => {
              if (Array.isArray(matches) && matches.length) usageByKey.set(key, matches);
            });
            usageLoaded = true;
            detail.querySelectorAll<HTMLElement>('[data-video-used]').forEach((cell) => {
              const matches = usageByKey.get(cell.dataset.videoUsed || '') || [];
              if (!matches.length) {
                cell.textContent = 'Not used';
                return;
              }
              cell.replaceChildren(...matches.slice(0, 3).map((match) => {
                const link = document.createElement('a');
                link.href = typeof match.path === 'string' && match.path.startsWith('/') ? match.path : '#';
                link.textContent = typeof match.title === 'string' && match.title.trim() ? match.title : 'Untitled';
                return link;
              }));
              if (matches.length > 3) cell.append(document.createTextNode(`+${matches.length - 3} more`));
            });
          } catch {
            detail.querySelectorAll<HTMLElement>('[data-video-used]').forEach((cell) => { cell.textContent = 'Unknown'; });
          }
        })();

        detail.querySelectorAll<HTMLButtonElement>('[data-delete-video-key]').forEach((button) => {
          button.addEventListener('click', async () => {
            const key = button.dataset.deleteVideoKey || '';
            if (!key) return;
            const matches = usageByKey.get(key) || [];
            const warning = matches.length
              ? `This video is embedded in ${matches.length} published ${matches.length === 1 ? 'story' : 'stories'} — deleting it breaks playback there. Delete anyway?`
              : usageLoaded
                ? 'This video is not used in any published story. Delete it?'
                : 'Usage information has not loaded yet — this video may be embedded in a published story. Delete anyway?';
            if (!window.confirm(warning)) return;
            button.disabled = true;
            try {
              const deleteResponse = await siteApiFetch('/api/video/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ did, key }),
              });
              if (!deleteResponse.ok) {
                const result = await deleteResponse.json().catch(() => null) as { error?: string } | null;
                throw new Error(result?.error || `Delete failed (${deleteResponse.status}).`);
              }
              void loadAuthorVideoQuota(did);
            } catch (error) {
              window.alert(error instanceof Error ? error.message : 'The video could not be deleted.');
              button.disabled = false;
            }
          });
        });
      }
    }
  } catch (error) {
    quota.textContent = error instanceof Error ? error.message : 'Could not load video storage quota.';
  }
}

async function loadAuthorStats(did: string) {
  const summary = accountPage?.querySelector<HTMLElement>('[data-author-views-summary]');
  const detail = accountPage?.querySelector<HTMLElement>('[data-author-views-detail]');
  const secondary = accountPage?.querySelector<HTMLElement>('[data-author-stats-secondary]');
  const chart = accountPage?.querySelector<HTMLElement>('[data-author-views-chart]');
  const totalEl = accountPage?.querySelector<HTMLElement>('[data-author-views-total]');
  if (!summary || !detail || !secondary || !chart || !totalEl) return;
  try {
    const response = await siteApiFetch('/api/author/stats');
    const result = await response.json().catch(() => null) as {
      posts?: unknown; totalViews?: unknown; totalLikes?: unknown; totalSaves?: unknown; totalComments?: unknown;
      topPosts?: { path?: unknown; title?: unknown; views?: unknown }[];
      engagement?: { path?: unknown; title?: unknown; likes?: unknown; saves?: unknown; comments?: unknown; views?: unknown }[];
      trending?: { path?: unknown; title?: unknown; newViews?: unknown; views?: unknown }[]; trendingWindowDays?: unknown;
      tags?: { tag?: unknown; posts?: unknown; views?: unknown; avgViews?: unknown }[];
      forum?: { posts?: unknown; replies?: unknown };
      audience?: { publicationSubscribers?: unknown; blueskyFollowers?: unknown };
      history?: { date?: unknown; views?: unknown; followers?: unknown; subscribers?: unknown }[];
      error?: string;
    } | null;
    if (!response.ok || session?.did !== did) throw new Error(result?.error || `Could not load author stats (${response.status}).`);
    const escapeStat = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const numberText = (value: unknown) => (Number(value) || 0).toLocaleString();
    const totalViews = Number(result?.totalViews) || 0;
    const posts = Number(result?.posts) || 0;
    totalEl.innerHTML = `${escapeStat(totalViews.toLocaleString())} <small>reads across ${escapeStat(posts.toLocaleString())} ${posts === 1 ? 'story' : 'stories'}</small>`;
    const hasEngagementTotals = [result?.totalLikes, result?.totalSaves, result?.totalComments].every((value) => typeof value === 'number' && Number.isFinite(value));
    summary.textContent = hasEngagementTotals ? `${numberText(result?.totalLikes)} likes · ${numberText(result?.totalSaves)} saves · ${numberText(result?.totalComments)} comments across your stories` : (posts ? '' : 'No published stories yet — stats appear once you publish.');
    summary.hidden = hasEngagementTotals || posts > 0;
    const history = Array.isArray(result?.history) ? result.history.filter((entry) => typeof entry?.date === 'string' && Number.isFinite(Number(entry.views))) : [];
    const dates = history.map((entry) => new Date(`${String(entry.date)}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }));
    if (history.length === 1) {
      chart.innerHTML = '<div class="account-author-stats__chart"><h3>Reads over time</h3><p class="account-author-stats__chart-note">Stats collection started today — check back as data accumulates.</p></div>';
    } else if (history.length > 1) {
      const values = history.map((entry) => Math.max(0, Number(entry.views) || 0));
      const max = Math.max(...values, 1);
      const points = values.map((value, index) => `${escapeStat(String(8 + (index * 384) / (values.length - 1)))} ${escapeStat(String(102 - (value / max) * 94))}`);
      const area = `8 102 ${points.join(' L ')} 392 102`;
      const weekBase = history[Math.max(0, history.length - 8)];
      const weekDelta = values[values.length - 1] - (Number(weekBase.views) || 0);
      const deltaLabel = weekDelta > 0 ? `<span class="account-author-stats__chart-delta">+${escapeStat(weekDelta.toLocaleString())} this week</span>` : '';
      chart.innerHTML = `<div class="account-author-stats__chart"><h3>Reads over time${deltaLabel}</h3><div class="account-author-stats__chart-wrap"><svg viewBox="0 0 400 128" role="img" aria-label="Reads over time"><line class="account-author-stats__chart-grid" x1="8" y1="30" x2="392" y2="30"></line><line class="account-author-stats__chart-grid" x1="8" y1="66" x2="392" y2="66"></line><line class="account-author-stats__chart-grid" x1="8" y1="102" x2="392" y2="102"></line><text class="account-author-stats__chart-label" x="8" y="25">${escapeStat(max.toLocaleString())}</text><text class="account-author-stats__chart-label" x="8" y="124">${escapeStat(dates[0])}</text><text class="account-author-stats__chart-label" x="392" y="124" text-anchor="end">${escapeStat(dates[dates.length - 1])}</text><path class="account-author-stats__chart-area" d="M ${area}"></path><path class="account-author-stats__chart-line" d="M ${points.join(' L ')}"></path><line data-chart-crosshair class="account-author-stats__chart-crosshair" x1="8" y1="8" x2="8" y2="102" hidden></line><rect data-chart-hover x="8" y="8" width="384" height="94" fill="transparent"></rect></svg><div data-chart-tooltip class="account-author-stats__chart-tooltip" hidden></div></div></div>`;
      const hover = chart.querySelector<SVGRectElement>('[data-chart-hover]');
      const crosshair = chart.querySelector<SVGLineElement>('[data-chart-crosshair]');
      const tooltip = chart.querySelector<HTMLElement>('[data-chart-tooltip]');
      hover?.addEventListener('mousemove', (event) => {
        if (!hover || !tooltip) return;
        const bounds = hover.getBoundingClientRect();
        const index = Math.max(0, Math.min(values.length - 1, Math.round(((event.clientX - bounds.left) / bounds.width) * (values.length - 1))));
        const previous = index > 0 ? values[index - 1] : undefined;
        const change = previous === undefined ? '' : ` · ${values[index] - previous >= 0 ? '+' : ''}${(values[index] - previous).toLocaleString()} vs prior day`;
        tooltip.innerHTML = `<strong>${escapeStat(dates[index])}</strong><br>${escapeStat(values[index].toLocaleString())} reads${escapeStat(change)}`;
        const x = 8 + (index * 384) / (values.length - 1);
        if (crosshair) { crosshair.setAttribute('x1', String(x)); crosshair.setAttribute('x2', String(x)); crosshair.removeAttribute('hidden'); }
        tooltip.style.left = `${((index / (values.length - 1)) * 100).toFixed(1)}%`;
        tooltip.style.top = `${((102 - (values[index] / max) * 94) / 128 * 100).toFixed(1)}%`;
        tooltip.hidden = false;
      });
      hover?.addEventListener('mouseleave', () => { if (tooltip) tooltip.hidden = true; if (crosshair) crosshair.setAttribute('hidden', ''); });
    }
    const readParts: string[] = [];
    const topPosts = Array.isArray(result?.topPosts) ? result.topPosts.filter((post) => Number(post?.views) > 0).slice(0, 5) : [];
    if (topPosts.length) {
      readParts.push('<h3>Most read</h3><ul class="account-author-stats__top">');
      topPosts.forEach((post) => { const path = typeof post.path === 'string' ? post.path : ''; const title = typeof post.title === 'string' && post.title.trim() ? post.title : 'Untitled'; if (path) readParts.push(`<li><a href="${escapeStat(path)}">${escapeStat(title)}</a><span>${escapeStat(numberText(post.views))}</span></li>`); });
      readParts.push('</ul>');
    }
    const trending = Array.isArray(result?.trending) ? result.trending.filter((post) => typeof post.path === 'string' && Number(post.newViews) > 0).slice(0, 5) : [];
    if (trending.length && Number(result?.trendingWindowDays) > 0) {
      readParts.push(`<h3>Trending this week</h3><ul class="account-author-stats__top">`);
      trending.forEach((post) => readParts.push(`<li><a href="${escapeStat(String(post.path))}">${escapeStat(typeof post.title === 'string' && post.title.trim() ? post.title : 'Untitled')}</a><span>+${escapeStat(numberText(post.newViews))}</span></li>`));
      readParts.push('</ul>');
    }
    const tags = Array.isArray(result?.tags) ? result.tags.filter((tag) => typeof tag?.tag === 'string') : [];
    if (tags.length) { const hasAvgViews = tags.some((tag) => typeof tag.avgViews === 'number' && Number.isFinite(tag.avgViews)); readParts.push(`<table class="account-author-stats__table"><thead><tr><th>Tag</th><th>Stories</th><th>Reads</th>${hasAvgViews ? '<th>Avg reads</th>' : ''}</tr></thead><tbody>`); tags.forEach((tag) => readParts.push(`<tr><td>${escapeStat(String(tag.tag))}</td><td>${escapeStat(numberText(tag.posts))}</td><td>${escapeStat(numberText(tag.views))}</td>${hasAvgViews ? `<td>${escapeStat(numberText(tag.avgViews))}</td>` : ''}</tr>`)); readParts.push('</tbody></table>'); }
    detail.innerHTML = readParts.join('');
    const secondaryParts: string[] = [];
    const audience = result?.audience;
    if (audience && typeof audience.publicationSubscribers === 'number' && typeof audience.blueskyFollowers === 'number') {
      let subscriberDelta = ''; let followerDelta = '';
      if (history.length > 1) { const latest = history[history.length - 1]; const cutoff = Date.parse(`${String(latest.date)}T00:00:00Z`) - 30 * 86400000; const baseline = history.find((entry) => Date.parse(`${String(entry.date)}T00:00:00Z`) >= cutoff) || history[0]; const subs = Number(latest.subscribers) - Number(baseline.subscribers); const followers = Number(latest.followers) - Number(baseline.followers); if (Number.isFinite(subs)) subscriberDelta = ` (${subs >= 0 ? '+' : ''}${subs.toLocaleString()} this month)`; if (Number.isFinite(followers)) followerDelta = ` (${followers >= 0 ? '+' : ''}${followers.toLocaleString()} this month)`; }
      secondaryParts.push(`<p class="account-author-stats__insight"><strong>Audience:</strong> ${escapeStat(Number(audience.blueskyFollowers).toLocaleString())} Bluesky followers${escapeStat(followerDelta)} · ${escapeStat(Number(audience.publicationSubscribers).toLocaleString())} publication subscribers${escapeStat(subscriberDelta)}</p>`);
    }
    const forum = result?.forum;
    if (forum && typeof forum.posts === 'number' && typeof forum.replies === 'number') secondaryParts.push(`<p class="account-author-stats__insight"><strong>Forum activity:</strong> ${escapeStat(forum.posts.toLocaleString())} posts · ${escapeStat(forum.replies.toLocaleString())} replies</p>`);
    const engagement = Array.isArray(result?.engagement) ? result.engagement.filter((post) => Number(post?.likes) + Number(post?.saves) + Number(post?.comments) > 0).slice(0, 5) : [];
    if (engagement.length) { secondaryParts.push('<h3>Most engaging</h3><ul class="account-author-stats__top">'); engagement.forEach((post) => { const path = typeof post.path === 'string' ? post.path : ''; if (path) secondaryParts.push(`<li><a href="${escapeStat(path)}">${escapeStat(typeof post.title === 'string' && post.title.trim() ? post.title : 'Untitled')}</a><span>${escapeStat(String(Number(post.likes) || 0))} <i class="fa-solid fa-heart" aria-hidden="true"></i> ${(Number(post.saves) || 0) ? `${escapeStat(String(Number(post.saves)))} <i class="fa-solid fa-bookmark" aria-hidden="true"></i> ` : ''}${escapeStat(String(Number(post.comments) || 0))} <i class="fa-solid fa-comment" aria-hidden="true"></i></span></li>`); }); secondaryParts.push('</ul>'); }
    secondary.innerHTML = secondaryParts.join('');
  } catch (error) {
    summary.textContent = error instanceof Error ? error.message : 'Could not load author stats.';
    totalEl.textContent = '';
  }
}

export async function loadAuthorProfileEditor(did: string) {
  if (!accountPage) return;
  const section = accountPage.querySelector<HTMLElement>('[data-author-settings]');
  const editButton = accountPage.querySelector<HTMLButtonElement>('[data-edit-author-profile]');
  const form = accountPage.querySelector<HTMLFormElement>('[data-author-profile-form]');
  const status = accountPage.querySelector<HTMLElement>('[data-author-profile-status]');
  const syncButton = accountPage.querySelector<HTMLButtonElement>('[data-sync-bluesky-profile]');
  const previewName = accountPage.querySelector<HTMLElement>('[data-author-preview-name]');
  const previewHandle = accountPage.querySelector<HTMLElement>('[data-author-preview-handle]');
  const previewPronouns = accountPage.querySelector<HTMLElement>('[data-author-preview-pronouns]');
  const previewBio = accountPage.querySelector<HTMLElement>('[data-author-preview-bio]');
  const previewAvatar = accountPage.querySelector<HTMLImageElement>('[data-author-preview-avatar]');
  const previewAvatarPlaceholder = accountPage.querySelector<HTMLElement>('[data-author-preview-avatar-placeholder]');
  const previewBanner = accountPage.querySelector<HTMLImageElement>('[data-author-preview-banner]');
  const previewBannerPlaceholder = accountPage.querySelector<HTMLElement>('[data-author-preview-banner-placeholder]');
  if (!section || !editButton || !form || !syncButton || !previewName || !previewHandle || !previewPronouns || !previewBio
    || !previewAvatar || !previewAvatarPlaceholder || !previewBanner || !previewBannerPlaceholder) return;
  const authorGate = accountPage.querySelector<HTMLElement>('[data-author-gate]');

  let syncedBlueskyProfile: { avatar?: unknown; banner?: unknown } | undefined;
  let previewAvatarUrl: string | undefined;
  let previewBannerUrl: string | undefined;
  const releasePreviewUrl = (url?: string) => {
    if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
  };
  const setPreviewImage = (image: HTMLImageElement, placeholder: HTMLElement, url?: string) => {
    if (image === previewAvatar) {
      releasePreviewUrl(previewAvatarUrl);
      previewAvatarUrl = url?.startsWith('blob:') ? url : undefined;
    } else {
      releasePreviewUrl(previewBannerUrl);
      previewBannerUrl = url?.startsWith('blob:') ? url : undefined;
    }
    if (url) {
      image.src = url;
      image.hidden = false;
      placeholder.hidden = true;
    } else {
      image.removeAttribute('src');
      image.hidden = true;
      placeholder.hidden = false;
    }
  };
  const previewBlob = async (blob: unknown, image: HTMLImageElement, placeholder: HTMLElement) => {
    if (!blob || typeof blob !== 'object' || !('ref' in blob) || !blob.ref || typeof blob.ref !== 'object'
      || !('$link' in blob.ref) || typeof blob.ref.$link !== 'string') {
      setPreviewImage(image, placeholder);
      return;
    }
    const activeSession = session;
    if (!activeSession || activeSession.did !== did) return;
    const query = new URLSearchParams({ did, cid: blob.ref.$link });
    const response = await activeSession.fetchHandler(`/xrpc/com.atproto.sync.getBlob?${query}`);
    if (!response.ok) throw new Error(`Could not load a profile image (${response.status}).`);
    const url = URL.createObjectURL(await response.blob());
    setPreviewImage(image, placeholder, url);
  };
  const updatePreview = () => {
    const displayName = form.elements.namedItem('displayName') as HTMLInputElement;
    const pronouns = form.elements.namedItem('pronouns') as HTMLInputElement;
    const description = form.elements.namedItem('description') as HTMLTextAreaElement;
    previewName.textContent = displayName.value.trim() || 'Your name';
    previewAvatar.alt = `${displayName.value.trim() || 'Your profile'} avatar`;
    previewPronouns.textContent = pronouns.value.trim();
    previewPronouns.hidden = !pronouns.value.trim();
    previewBio.textContent = description.value.trim();
    previewBio.hidden = !description.value.trim();
  };
  const previewSelectedFile = (inputName: 'avatar' | 'banner', image: HTMLImageElement, placeholder: HTMLElement) => {
    const input = form.elements.namedItem(inputName) as HTMLInputElement;
    const file = input.files?.[0];
    if (file) setPreviewImage(image, placeholder, URL.createObjectURL(file));
  };

  try {
    const query = new URLSearchParams({ repo: did, collection: 'cc.coffeencode.author.profile', rkey: 'self' });
    const activeSession = requireSession();
    const response = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query.toString()}`);
    let value: Record<string, unknown> | undefined;
    if (response.ok) {
      const result = await response.json() as { value?: Record<string, unknown> };
      value = result.value;
    } else {
      const payload = await response.json().catch(() => null) as { error?: string; message?: string } | null;
      const missingRecord = response.status === 404
        || (response.status === 400 && payload?.error === 'RecordNotFound');
      if (!missingRecord) {
        if (response.status === 401 || response.status === 403) {
          throw new Error('Your account needs updated author-profile permissions. Sign out, then sign in again and approve the requested permissions.');
        }
        const detail = [payload?.error, payload?.message].filter(Boolean).join(': ');
        throw new Error(detail || `Could not load your author profile (${response.status}).`);
      }
    }

    if (session?.did !== did) return;
    if (value && value.$type !== 'cc.coffeencode.author.profile') {
      throw new Error('Your author profile record has an unexpected record type.');
    }
    if (!value) {
      // No author profile record yet — only offer the editor when this account
      // is actually a Coffee & Code author (a registered publication owner or
      // an account with published stories).
      const authorResponse = await fetch(`/api/authors/check?handle=${encodeURIComponent(did)}`, { cache: 'no-store' });
      if (!authorResponse.ok) throw new Error(`Could not check your author status (${authorResponse.status}).`);
      const authorResult = await authorResponse.json() as { isAuthor?: unknown };
      if (session?.did !== did) return;
      if (authorResult.isAuthor !== true) {
        if (authorGate) authorGate.hidden = false;
        return;
      }
      value = { $type: 'cc.coffeencode.author.profile' };
    }

    accountAuthorRecord = value;
    accountAuthorDid = did;
    const publicProfile: { handle?: string } = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`)
      .then(async (profileResponse) => profileResponse.ok
        ? await profileResponse.json() as { handle?: string }
        : {})
      .catch(() => ({}));
    previewHandle.textContent = publicProfile.handle ? `@${publicProfile.handle}` : `@${did}`;
    section.hidden = false;
    if (authorGate) authorGate.hidden = true;
    // Site-owner-only shared-cache purge. The button is client-gated here and
    // the endpoint itself rejects every other DID, so it only ever works for
    // the publication owner.
    const SITE_ADMIN_DID = 'did:plc:l37td5yhxl2irrzrgvei4qay';
    const cacheBlock = accountPage.querySelector<HTMLElement>('[data-site-cache-purge]');
    const purgeButton = accountPage.querySelector<HTMLButtonElement>('[data-purge-site-cache]');
    const cacheStatus = accountPage.querySelector<HTMLElement>('[data-site-cache-status]');
    if (did === SITE_ADMIN_DID && cacheBlock && purgeButton) {
      cacheBlock.hidden = false;
      purgeButton.onclick = async () => {
        purgeButton.disabled = true;
        if (cacheStatus) cacheStatus.textContent = 'Purging site caches…';
        try {
          const response = await siteApiFetch('/api/author/cache/purge-shared', { method: 'POST' });
          const result = await response.json().catch(() => null) as { error?: string; kvDeleted?: number; zonePurged?: boolean } | null;
          if (!response.ok) throw new Error(result?.error || `Cache purge failed (${response.status}).`);
          if (cacheStatus) {
            const parts = [`Shared cache cleared${typeof result?.kvDeleted === 'number' ? ` (${result.kvDeleted} ${result.kvDeleted === 1 ? 'key' : 'keys'})` : ''}`];
            parts.push(result?.zonePurged ? 'zone cache purged' : 'zone purge not configured');
            cacheStatus.textContent = `${parts.join(' · ')}. Fully stale pages may still take a minute to refresh everywhere.`;
          }
        } catch (error) {
          if (cacheStatus) cacheStatus.textContent = errorMessage(error);
        } finally {
          purgeButton.disabled = false;
        }
      };
    }
    const statsSection = accountPage.querySelector<HTMLElement>('[data-author-stats]');
    if (statsSection) statsSection.hidden = false;
    void loadAuthorVideoQuota(did);
    void loadAuthorStats(did);
    void loadPostMetadataEditor(did);
    accountPage.querySelectorAll<HTMLElement>('[data-author-settings-link]').forEach((link) => {
      link.hidden = false;
    });
    editButton.hidden = false;
    editButton.onclick = () => {
      if (!accountAuthorRecord || accountAuthorDid !== session?.did) return;
      form.reset();
      syncedBlueskyProfile = undefined;
      const displayName = form.elements.namedItem('displayName') as HTMLInputElement;
      const pronouns = form.elements.namedItem('pronouns') as HTMLInputElement;
      const description = form.elements.namedItem('description') as HTMLTextAreaElement;
      displayName.value = typeof accountAuthorRecord.displayName === 'string' ? accountAuthorRecord.displayName : '';
      pronouns.value = typeof accountAuthorRecord.pronouns === 'string' ? accountAuthorRecord.pronouns : '';
      description.value = typeof accountAuthorRecord.description === 'string' ? accountAuthorRecord.description : '';
      if (status) status.textContent = '';
      form.hidden = false;
      editButton.hidden = true;
      updatePreview();
      void previewBlob(accountAuthorRecord.avatar, previewAvatar, previewAvatarPlaceholder).catch((error) => {
        if (status) status.textContent = error instanceof Error ? error.message : 'Could not load the author photo preview.';
      });
      void previewBlob(accountAuthorRecord.banner, previewBanner, previewBannerPlaceholder).catch((error) => {
        if (status) status.textContent = error instanceof Error ? error.message : 'Could not load the author banner preview.';
      });
      const currentPins = Array.isArray(accountAuthorRecord.pinnedPosts)
        ? accountAuthorRecord.pinnedPosts.filter((uri): uri is string => typeof uri === 'string')
        : [];
      void loadAuthorPostPicker(did, form, currentPins);
    };
    form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[name="displayName"], [name="pronouns"], [name="description"]')
      .forEach((input) => input.addEventListener('input', updatePreview));
    form.querySelector<HTMLInputElement>('input[name="avatar"]')?.addEventListener('change', () => previewSelectedFile('avatar', previewAvatar, previewAvatarPlaceholder));
    form.querySelector<HTMLInputElement>('input[name="banner"]')?.addEventListener('change', () => previewSelectedFile('banner', previewBanner, previewBannerPlaceholder));
    syncButton.onclick = async () => {
      if (accountAuthorDid !== session?.did) return;
      syncButton.disabled = true;
      if (status) status.textContent = 'Loading your Bluesky profile…';
      try {
        const query = new URLSearchParams({ repo: did, collection: 'app.bsky.actor.profile', rkey: 'self' });
        const response = await repoRequest(`com.atproto.repo.getRecord?${query}`);
        const result = await response.json() as { value?: Record<string, unknown> };
        const profile = result.value;
        if (!profile || profile.$type !== 'app.bsky.actor.profile') {
          throw new Error('Your Bluesky profile record could not be found.');
        }
        const displayName = form.elements.namedItem('displayName') as HTMLInputElement;
        const pronouns = form.elements.namedItem('pronouns') as HTMLInputElement;
        const description = form.elements.namedItem('description') as HTMLTextAreaElement;
        displayName.value = typeof profile.displayName === 'string' ? profile.displayName : '';
        pronouns.value = typeof profile.pronouns === 'string' ? profile.pronouns : '';
        description.value = typeof profile.description === 'string' ? profile.description : '';
        (form.elements.namedItem('avatar') as HTMLInputElement).value = '';
        (form.elements.namedItem('banner') as HTMLInputElement).value = '';
        (form.elements.namedItem('removeAvatar') as HTMLInputElement).checked = false;
        (form.elements.namedItem('removeBanner') as HTMLInputElement).checked = false;
        syncedBlueskyProfile = { avatar: profile.avatar, banner: profile.banner };
        await Promise.all([
          previewBlob(profile.avatar, previewAvatar, previewAvatarPlaceholder),
          previewBlob(profile.banner, previewBanner, previewBannerPlaceholder),
        ]);
        updatePreview();
        if (status) status.textContent = 'Bluesky profile synced. Review the preview, then save your author profile.';
      } catch (error) {
        if (status) status.textContent = error instanceof Error ? error.message : 'Could not sync your Bluesky profile.';
      } finally {
        syncButton.disabled = false;
      }
    };
    accountPage.querySelector<HTMLButtonElement>('[data-cancel-author-edit]')!.onclick = () => {
      form.reset();
      const displayName = form.elements.namedItem('displayName') as HTMLInputElement;
      const pronouns = form.elements.namedItem('pronouns') as HTMLInputElement;
      const description = form.elements.namedItem('description') as HTMLTextAreaElement;
      displayName.value = typeof accountAuthorRecord?.displayName === 'string' ? accountAuthorRecord.displayName : '';
      pronouns.value = typeof accountAuthorRecord?.pronouns === 'string' ? accountAuthorRecord.pronouns : '';
      description.value = typeof accountAuthorRecord?.description === 'string' ? accountAuthorRecord.description : '';
      form.hidden = true;
      editButton.hidden = false;
      syncedBlueskyProfile = undefined;
      updatePreview();
      void previewBlob(accountAuthorRecord?.avatar, previewAvatar, previewAvatarPlaceholder);
      void previewBlob(accountAuthorRecord?.banner, previewBanner, previewBannerPlaceholder);
      if (status) status.textContent = '';
    };
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (accountAuthorDid !== session?.did || !accountAuthorRecord) return;
      const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (!submit) return;
      const data = new FormData(form);
      if (form.dataset.authorPostsLoaded !== 'true') {
        if (status) status.textContent = 'Wait for your published stories to load before saving.';
        return;
      }
      // Read only checked controls from the picker. These values came from the
      // author's published-post list, so stale/malformed pins in an older
      // profile record cannot block a save.
      const pins = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="pinnedPost"]:checked'))
        .map((input) => input.value.trim())
        .filter(Boolean);
      const uniquePins = [...new Set(pins)];
      const next: Record<string, unknown> = { ...accountAuthorRecord, $type: 'cc.coffeencode.author.profile' };
      const optionalFields = {
        displayName: data.get('displayName')?.toString().trim(),
        pronouns: data.get('pronouns')?.toString().trim(),
        description: data.get('description')?.toString().trim(),
      };
      Object.entries(optionalFields).forEach(([key, value]) => {
        if (value) next[key] = value;
        else delete next[key];
      });
      next.pinnedPosts = uniquePins;

      const avatarInput = form.elements.namedItem('avatar') as HTMLInputElement;
      const bannerInput = form.elements.namedItem('banner') as HTMLInputElement;
      const removeAvatar = (form.elements.namedItem('removeAvatar') as HTMLInputElement).checked;
      const removeBanner = (form.elements.namedItem('removeBanner') as HTMLInputElement).checked;
      const avatarFile = avatarInput.files?.[0];
      const bannerFile = bannerInput.files?.[0];
      if ([avatarFile, bannerFile].some((file) => file && !file.type.startsWith('image/'))) {
        if (status) status.textContent = 'Choose image files for the photo and banner.';
        return;
      }

      submit.disabled = true;
      if (status) status.textContent = avatarFile || bannerFile ? 'Uploading images…' : 'Saving your author profile…';
      try {
        if (avatarFile) next.avatar = await uploadAuthorImage(avatarFile);
        else if (removeAvatar) delete next.avatar;
        else if (syncedBlueskyProfile) {
          if (syncedBlueskyProfile.avatar) next.avatar = syncedBlueskyProfile.avatar;
          else delete next.avatar;
        }
        if (bannerFile) next.banner = await uploadAuthorImage(bannerFile);
        else if (removeBanner) delete next.banner;
        else if (syncedBlueskyProfile) {
          if (syncedBlueskyProfile.banner) next.banner = syncedBlueskyProfile.banner;
          else delete next.banner;
        }
        if (status && (avatarFile || bannerFile)) status.textContent = 'Saving your author profile…';
        await repoRequest('com.atproto.repo.putRecord', {
          repo: did,
          collection: 'cc.coffeencode.author.profile',
          rkey: 'self',
          record: next,
        });
        accountAuthorRecord = next;
        if (status) status.textContent = 'Author profile saved.';
        form.hidden = true;
        editButton.hidden = false;
      } catch (error) {
        if (status) status.textContent = error instanceof Error ? error.message : 'Could not save your author profile.';
      } finally {
        submit.disabled = false;
      }
    };
  } catch (error) {
    console.error('Could not load author profile editor:', error);
    if (status) {
      form.hidden = false;
      status.textContent = error instanceof Error ? error.message : 'Could not load your author profile.';
    }
  }
}

async function loadAuthorPostPicker(did: string, form: HTMLFormElement, selectedUris: string[]) {
  const picker = form.querySelector<HTMLElement>('[data-author-post-picker]');
  const loadingStatus = form.querySelector<HTMLElement>('[data-author-posts-status]');
  const search = form.querySelector<HTMLInputElement>('[data-author-posts-search]');
  if (!picker || !loadingStatus) return;
  form.dataset.authorPostsLoaded = 'false';
  loadingStatus.textContent = 'Loading your published stories…';
  picker.replaceChildren();
  try {
    const response = await fetch(`/api/account/posts?author=${encodeURIComponent(did)}`, { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load your published stories.');
    const posts = await response.json() as Array<{ uri: string; title?: string; publishedAt?: string }>;
    if (session?.did !== did) return;
    const selectedNow = new Set(selectedUris);
    const postsByUri = new Map(posts.filter((post) => typeof post.uri === 'string' && post.uri).map((post) => [post.uri, post]));

    if (!postsByUri.size) {
      loadingStatus.textContent = 'No published stories are available to pin yet.';
      form.dataset.authorPostsLoaded = 'true';
      return;
    }

    const buildOption = (uri: string, post: { title?: string; publishedAt?: string }) => {
      const label = document.createElement('label');
      label.className = 'account-author-post-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.name = 'pinnedPost';
      checkbox.value = uri;
      checkbox.checked = selectedNow.has(uri);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selectedNow.add(uri);
        else selectedNow.delete(uri);
      });
      const copy = document.createElement('span');
      copy.className = 'account-author-post-option__title';
      copy.textContent = post.title || 'Untitled story';
      if (post.publishedAt) {
        const meta = document.createElement('small');
        meta.className = 'account-author-post-option__meta';
        const date = new Date(post.publishedAt);
        meta.textContent = Number.isFinite(date.getTime()) ? date.toLocaleDateString() : '';
        copy.append(meta);
      }
      label.append(checkbox, copy);
      return label;
    };

    const list = document.createElement('div');
    list.className = 'account-author-post-picker';
    picker.replaceChildren(list);

    const render = () => {
      const query = (search?.value || '').trim().toLowerCase();
      const pinned: Array<[string, { title?: string; publishedAt?: string }]> = [];
      const matches: typeof pinned = [];
      postsByUri.forEach((post, uri) => {
        if (selectedNow.has(uri)) {
          pinned.push([uri, post]);
        } else if (!query || (post.title || '').toLowerCase().includes(query)) {
          matches.push([uri, post]);
        }
      });
      const shown = query ? matches.slice(0, 15) : matches.slice(0, 8);
      list.replaceChildren();
      pinned.forEach(([uri, post]) => list.append(buildOption(uri, post)));
      shown.forEach(([uri, post]) => list.append(buildOption(uri, post)));
      loadingStatus.textContent = query
        ? (matches.length
          ? `${matches.length} ${matches.length === 1 ? 'story' : 'stories'} match${matches.length === 1 ? 'es' : ''}${matches.length > shown.length ? ` — showing the first ${shown.length}.` : '.'}`
          : 'No stories match your search.')
        : `Showing ${shown.length} of ${postsByUri.size} stories. Search to find others.`;
    };
    if (search) {
      let debounce: number | undefined;
      search.addEventListener('input', () => {
        window.clearTimeout(debounce);
        debounce = window.setTimeout(render, 150);
      });
    }
    render();
    form.dataset.authorPostsLoaded = 'true';
  } catch (error) {
    loadingStatus.textContent = error instanceof Error ? error.message : 'Could not load your published stories.';
  }
}


async function loadPostMetadataEditor(did: string) {
  if (!accountPage) return;
  const section = accountPage.querySelector<HTMLElement>('[data-post-metadata]');
  const list = accountPage.querySelector<HTMLElement>('[data-post-metadata-list]');
  const status = accountPage.querySelector<HTMLElement>('[data-post-metadata-status]');
  const search = accountPage.querySelector<HTMLInputElement>('[data-post-metadata-search]');
  if (!section || !list || !status) return;
  status.textContent = 'Loading your stories…';
  try {
    const response = await fetch(`/api/account/posts?author=${encodeURIComponent(did)}`, { cache: 'no-store' });
    if (!response.ok) throw new Error('Could not load your published stories.');
    const posts = (await response.json() as Array<{ uri?: string; path?: string; title?: string; publishedAt?: string }>)
      // Metadata records live in the same repository as the document, so only
      // stories stored in this account's repo can be edited here.
      .filter((post): post is { uri: string; path?: string; title?: string; publishedAt?: string } =>
        typeof post.uri === 'string' && post.uri.startsWith(`at://${did}/`))
      .sort((a, b) => (Date.parse(b.publishedAt || '') || 0) - (Date.parse(a.publishedAt || '') || 0));
    if (session?.did !== did) return;
    if (!posts.length) {
      status.textContent = 'Stories published in your repository will appear here.';
      return;
    }
    const itemCache = new Map<string, HTMLElement>();
    const render = () => {
      const query = (search?.value || '').trim().toLowerCase();
      const matches = query
        ? posts.filter((post) => (post.title || '').toLowerCase().includes(query)
          || (post.path || '').toLowerCase().includes(query))
        : posts;
      const shown = matches.slice(0, query ? 12 : 8);
      const fragment = document.createDocumentFragment();
      for (const post of shown) {
        let item = itemCache.get(post.uri);
        if (!item) {
          item = buildPostMetadataItem(did, post);
          itemCache.set(post.uri, item);
        }
        fragment.append(item);
      }
      list.replaceChildren(fragment);
      status.textContent = query
        ? (matches.length
          ? `${matches.length} ${matches.length === 1 ? 'story' : 'stories'} match${matches.length === 1 ? 'es' : ''}${matches.length > shown.length ? ` — showing the first ${shown.length}.` : '.'}`
          : `No stories match your search.`)
        : `Showing your ${shown.length} most recent stories. Search to find others.`;
    };
    if (search) {
      let debounce: number | undefined;
      search.addEventListener('input', () => {
        window.clearTimeout(debounce);
        debounce = window.setTimeout(render, 150);
      });
    }
    render();
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : 'Could not load your published stories.';
  }
}

function buildPostMetadataItem(did: string, post: { uri: string; path?: string; title?: string; publishedAt?: string }) {
  const rkey = post.uri.split('/').pop() || '';
  const item = document.createElement('li');
  item.className = 'account-post-metadata__item';

  const row = document.createElement('div');
  row.className = 'account-post-metadata__row';
  const title = document.createElement('span');
  title.className = 'account-post-metadata__title';
  if (post.path) {
    const link = document.createElement('a');
    link.href = post.path;
    link.textContent = post.title || 'Untitled story';
    title.append(link);
  } else {
    title.textContent = post.title || 'Untitled story';
  }
  const badges = document.createElement('span');
  badges.className = 'account-post-metadata__badges';
  const editButton = document.createElement('button');
  editButton.type = 'button';
  editButton.className = 'account-post-metadata__edit';
  editButton.textContent = 'Edit metadata';
  row.append(title, badges, editButton);

  const form = document.createElement('form');
  form.className = 'account-post-metadata__form';
  form.hidden = true;
  const sourcesLabel = document.createElement('label');
  sourcesLabel.textContent = 'Sources (one URL per line)';
  const sourcesInput = document.createElement('textarea');
  sourcesInput.name = 'sources';
  sourcesInput.rows = 3;
  sourcesInput.placeholder = 'https://example.com/article';
  sourcesLabel.append(sourcesInput);
  const backlinkLabel = document.createElement('label');
  backlinkLabel.textContent = 'Source document (URL or at:// URI, optional)';
  const backlinkInput = document.createElement('input');
  backlinkInput.name = 'backlink';
  backlinkInput.placeholder = 'https://docs.google.com/… or at://did:plc:…';
  backlinkLabel.append(backlinkInput);
  const actions = document.createElement('div');
  actions.className = 'account-post-metadata__form-actions';
  const saveButton = document.createElement('button');
  saveButton.type = 'submit';
  saveButton.className = 'account-post-metadata__save';
  saveButton.textContent = 'Save metadata';
  const cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.className = 'account-post-metadata__cancel';
  cancelButton.textContent = 'Cancel';
  actions.append(saveButton, cancelButton);
  const formStatus = document.createElement('p');
  formStatus.className = 'account-post-metadata__form-status';
  formStatus.setAttribute('role', 'status');
  form.append(sourcesLabel, backlinkLabel, actions, formStatus);
  item.append(row, form);

  let loaded = false;
  let existing: PostMetadataValue | undefined;
  const updateBadges = () => {
    badges.replaceChildren();
    const count = Array.isArray(existing?.sources) ? existing!.sources.length : 0;
    const parts: string[] = [];
    if (count) parts.push(`${count} ${count === 1 ? 'source' : 'sources'}`);
    if (existing?.backlink) parts.push('linked document');
    if (parts.length) {
      const badge = document.createElement('span');
      badge.className = 'account-post-metadata__badge';
      badge.textContent = parts.join(' · ');
      badges.append(badge);
    }
  };

  editButton.onclick = async () => {
    if (form.hidden && !loaded) {
      editButton.disabled = true;
      formStatus.textContent = 'Loading metadata…';
      form.hidden = false;
      try {
        existing = await fetchPostMetadataRecord(did, rkey);
        if (session?.did !== did) return;
        loaded = true;
        sourcesInput.value = Array.isArray(existing?.sources) ? existing!.sources.join('\n') : '';
        backlinkInput.value = typeof existing?.backlink === 'string' ? existing.backlink : '';
        formStatus.textContent = '';
        updateBadges();
      } catch (error) {
        formStatus.textContent = error instanceof Error ? error.message : 'Could not load post metadata.';
      } finally {
        editButton.disabled = false;
      }
      return;
    }
    form.hidden = !form.hidden;
  };
  cancelButton.onclick = () => {
    form.hidden = true;
    formStatus.textContent = '';
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (session?.did !== did) return;
    const sources = [...new Set(sourcesInput.value.split('\n').map((line) => line.trim()).filter(Boolean))];
    const invalidSource = sources.find((source) => {
      try {
        const url = new URL(source);
        return url.protocol !== 'https:' && url.protocol !== 'http:';
      } catch {
        return true;
      }
    });
    if (invalidSource) {
      formStatus.textContent = `"${invalidSource}" is not a valid http(s) URL.`;
      return;
    }
    const backlink = backlinkInput.value.trim();
    const isAtUri = /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9.]+\/[a-zA-Z0-9._~:-]+$/.test(backlink);
    const isHttpUrl = (() => {
      try {
        const url = new URL(backlink);
        return url.protocol === 'https:' || url.protocol === 'http:';
      } catch {
        return false;
      }
    })();
    if (backlink && !isAtUri && !isHttpUrl) {
      formStatus.textContent = 'The source document must be a valid URL or at:// URI.';
      return;
    }

    saveButton.disabled = true;
    formStatus.textContent = 'Saving metadata…';
    try {
      if (!sources.length && !backlink) {
        if (loaded && existing) {
          await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection: POST_METADATA_COLLECTION, rkey });
        }
        existing = undefined;
        formStatus.textContent = 'Metadata removed.';
      } else {
        const record: Record<string, unknown> = {
          $type: POST_METADATA_COLLECTION,
          createdAt: typeof existing?.createdAt === 'string' ? existing.createdAt : new Date().toISOString(),
        };
        if (sources.length) record.sources = sources;
        if (backlink) record.backlink = backlink;
        await repoRequest('com.atproto.repo.putRecord', {
          repo: did,
          collection: POST_METADATA_COLLECTION,
          rkey,
          record,
        });
        existing = record as PostMetadataValue;
        formStatus.textContent = 'Metadata saved. It will appear on the story page shortly.';
      }
      loaded = true;
      updateBadges();
    } catch (error) {
      formStatus.textContent = error instanceof Error ? error.message : 'Could not save post metadata.';
    } finally {
      saveButton.disabled = false;
    }
  };
  updateBadges();
  return item;
}

type AccountPostSummary = {
  uri: string;
  path: string;
  title?: string;
  description?: string;
  publishedAt?: string;
  cover?: string;
  author?: { did?: string; handle?: string; displayName?: string; avatar?: string };
};

// Bluesky-style card: avatar, author line, title, excerpt, and a cover thumb.
function storyCard(post: AccountPostSummary | undefined, fallbackHref: string, emptyTitle: string, metaText?: string) {
  const item = document.createElement('li');
  item.className = 'story-card';
  const avatar = document.createElement('span');
  avatar.className = 'story-card__avatar';
  if (post?.author?.avatar) {
    const img = document.createElement('img');
    img.src = post.author.avatar;
    img.alt = '';
    img.loading = 'lazy';
    avatar.append(img);
  } else {
    avatar.innerHTML = '<i class="fa-solid fa-user" aria-hidden="true"></i>';
  }
  item.append(avatar);

  const main = document.createElement('div');
  main.className = 'story-card__main';
  const byline = document.createElement('div');
  byline.className = 'story-card__byline';
  const authorHandle = post?.author?.handle;
  const authorName = post?.author?.displayName || authorHandle;
  if (authorName) {
    const authorLink = document.createElement('a');
    authorLink.className = 'story-card__author';
    authorLink.href = `/author/${encodeURIComponent(authorHandle || authorName)}`;
    authorLink.textContent = authorName;
    byline.append(authorLink);
    if (authorHandle) {
      const handle = document.createElement('span');
      handle.className = 'story-card__handle';
      handle.textContent = `@${authorHandle}`;
      byline.append(handle);
    }
    byline.append(document.createTextNode('·'));
  }
  if (post?.publishedAt && Number.isFinite(Date.parse(post.publishedAt))) {
    const time = document.createElement('time');
    time.dateTime = post.publishedAt;
    time.textContent = new Date(post.publishedAt).toLocaleDateString();
    byline.append(time);
  }
  main.append(byline);

  const link = document.createElement('a');
  link.className = 'story-card__story';
  link.href = post?.path || fallbackHref;
  const heading = document.createElement('h3');
  heading.textContent = post?.title || emptyTitle;
  link.append(heading);
  const excerpt = (post?.description || '').trim();
  if (excerpt) {
    const summary = document.createElement('p');
    summary.textContent = excerpt.length > 180 ? `${excerpt.slice(0, 177).trimEnd()}…` : excerpt;
    link.append(summary);
  }
  main.append(link);
  if (metaText) {
    const meta = document.createElement('small');
    meta.className = 'story-card__meta';
    meta.textContent = metaText;
    main.append(meta);
  }
  item.append(main);
  if (post?.cover) {
    const cover = document.createElement('img');
    cover.className = 'story-card__cover';
    cover.src = post.cover;
    cover.alt = '';
    cover.loading = 'lazy';
    item.append(cover);
  }
  return item;
}

export async function loadAccountViewedPosts(did: string) {
  if (!accountPage) return;
  const list = accountPage.querySelector<HTMLUListElement>('[data-viewed-posts]');
  const status = accountPage.querySelector<HTMLElement>('[data-viewed-status]');
  if (!list || !status) return;
  try {
    const [viewRecords, postsResponse] = await Promise.all([
      listViewRecordsPage(did),
      fetch('/api/account/posts', { cache: 'no-store' }),
    ]);
    if (!postsResponse.ok) throw new Error('Could not load published posts.');
    const posts = await postsResponse.json() as AccountPostSummary[];
    const postByUri = new Map(posts.map((post) => [post.uri, post]));
    const views = viewRecords
      .filter((record) => typeof record.value?.document === 'string' && (record.value.document as string).startsWith('at://'))
      .sort((a, b) => (Date.parse(String(b.value?.createdAt) || '') || 0) - (Date.parse(String(a.value?.createdAt) || '') || 0));
    const seen = new Set<string>();
    const viewed = views.filter((record) => {
      const uri = typeof record.value?.document === 'string' ? record.value.document : '';
      if (seen.has(uri)) return false;
      seen.add(uri);
      return true;
    }).slice(0, location.pathname === '/account' || location.pathname === '/account/' ? 5 : 50);
    if (!viewed.length) {
      status.textContent = 'Posts you view while signed in will appear here.';
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const record of viewed) {
      const uri = typeof record.value?.document === 'string' ? record.value.document : '';
      const post = postByUri.get(uri);
      const match = uri.match(/^at:\/\/([^/]+)\/[^/]+\/([^/]+)$/);
      const href = post?.path || (match ? `/${encodeURIComponent(match[1])}/${encodeURIComponent(match[2])}` : '/');
      const createdAt = typeof record.value?.createdAt === 'string' ? record.value.createdAt : '';
      const meta = createdAt && Number.isFinite(Date.parse(createdAt))
        ? `Viewed ${new Date(createdAt).toLocaleDateString()}`
        : 'Viewed recently';
      fragment.append(storyCard(post, href, 'Viewed story', meta));
    }
    list.replaceChildren(fragment);
    status.hidden = true;
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : 'Could not load your viewed posts.';
  }
}

export async function loadAccountSavedPosts(did: string) {
  if (!accountPage) return;
  const list = accountPage.querySelector<HTMLUListElement>('[data-saved-posts]');
  const status = accountPage.querySelector<HTMLElement>('[data-saved-status]');
  const count = accountPage.querySelector<HTMLElement>('[data-saved-count]');
  if (!list || !status) return;
  const renderCount = () => {
    if (count) count.textContent = list.children.length ? `${list.children.length} saved` : '';
  };
  try {
    const [currentRecords, legacyRecords, postsResponse] = await Promise.all([
      listOwnRepoCollection(SAVE_COLLECTION, did).catch(() => [] as OwnRepoRecord[]),
      listOwnRepoCollection(LEGACY_SAVE_COLLECTION, did).catch(() => [] as OwnRepoRecord[]),
      fetch('/api/account/posts', { cache: 'no-store' }),
    ]);
    if (!postsResponse.ok) throw new Error('Could not load published posts.');
    const posts = await postsResponse.json() as AccountPostSummary[];
    const postByUri = new Map(posts.map((post) => [post.uri, post]));
    // Current saves first: dedupe prefers them so the remove button targets the
    // new record when both a migrated save and an unmigrated legacy one exist.
    const saved = [...currentRecords, ...legacyRecords]
      .map((record) => {
        const match = record.uri.match(/^at:\/\/(did:[^/]+)\/([a-zA-Z0-9.]+)\/([a-zA-Z0-9._~:-]+)$/);
        if (!match || match[1] !== did) return undefined;
        const collection = match[2];
        if (collection !== SAVE_COLLECTION && collection !== LEGACY_SAVE_COLLECTION) return undefined;
        const uri = collection === SAVE_COLLECTION
          ? (typeof record.value.target === 'object' && record.value.target !== null && !Array.isArray(record.value.target)
            ? (record.value.target as { document?: unknown }).document
            : undefined)
          : record.value.document;
        return typeof uri === 'string' && uri.startsWith('at://')
          ? { rkey: match[3], collection, uri, createdAt: typeof record.value.createdAt === 'string' ? record.value.createdAt : undefined }
          : undefined;
      })
      .filter((record): record is { rkey: string; collection: string; uri: string; createdAt: string | undefined } => Boolean(record))
      .sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0));
    const unique = new Map<string, typeof saved[number]>();
    saved.forEach((record) => { if (!unique.has(record.uri)) unique.set(record.uri, record); });
    if (!unique.size) {
      status.textContent = 'Stories you save will appear here.';
      return;
    }

    const fragment = document.createDocumentFragment();
    unique.forEach(({ rkey, collection, uri, createdAt }) => {
      const post = postByUri.get(uri);
      const match = uri.match(/^at:\/\/([^/]+)\/[^/]+\/([^/]+)$/);
      const href = post?.path || (match ? `/${encodeURIComponent(match[1])}/${encodeURIComponent(match[2])}` : '/');
      const meta = createdAt && Number.isFinite(Date.parse(createdAt))
        ? `Saved ${new Date(createdAt).toLocaleDateString()}`
        : undefined;
      const item = storyCard(post, href, 'Saved story', meta);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'account-page__remove-save';
      const removeIcon = document.createElement('i');
      removeIcon.className = 'fa-solid fa-trash-can';
      removeIcon.setAttribute('aria-hidden', 'true');
      remove.append(removeIcon, document.createTextNode(' Remove'));
      const savedTitle = post?.title || 'Saved story';
      remove.setAttribute('aria-label', `Remove ${savedTitle} from your reading list`);
      remove.addEventListener('click', async () => {
        if (session?.did !== did) return;
        remove.disabled = true;
        try {
          await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection, rkey });
          item.remove();
          renderCount();
          status.hidden = false;
          status.textContent = list.children.length
            ? `Removed “${savedTitle}” from your reading list.`
            : 'Stories you save will appear here.';
        } catch (error) {
          status.hidden = false;
          status.textContent = errorMessage(error);
          remove.disabled = false;
        }
      });
      item.querySelector('.story-card__byline')?.append(remove);
      fragment.append(item);
    });
    list.replaceChildren(fragment);
    renderCount();
    status.hidden = true;
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : 'Could not load your reading list.';
  }
}
