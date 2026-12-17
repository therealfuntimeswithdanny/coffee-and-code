import { attachMentionComposer } from './mentions.js';
import { installMentionHover } from './mention-hover.js';

const styles = `
/* Font Awesome's stylesheet lives on the document and cannot reach the
   shadow root, so the icon classes are re-declared here against the
   already-loaded FA webfonts. Escape codes are double-backslashed to
   survive the template literal. */
.fa-solid,.fas { font-family:"Font Awesome 6 Free"; font-weight:900; font-style:normal; }
.fa-regular,.far { font-family:"Font Awesome 6 Free"; font-weight:400; font-style:normal; }
.fa-brands,.fab { font-family:"Font Awesome 6 Brands"; font-weight:400; font-style:normal; }
.fa-heart::before { content:'\\f004'; }
.fa-bluesky::before { content:'\\e671'; }
.fa-arrow-up-right-from-square::before { content:'\\f09e'; }
.fa-play::before { content:'\\f04b'; }
.fa-image::before { content:'\\f03e'; }
:host { display:block; color:var(--sequoia-fg-color,#1f2937); font-family:var(--sequoia-font-family,system-ui,sans-serif); line-height:1.5; }
* { box-sizing:border-box; }
.comments-header { display:flex; align-items:center; justify-content:space-between; gap:1rem; margin-bottom:1rem; }
.comments-title { margin:0; font-size:1.35rem; letter-spacing:-.02em; }
.comments-intro { margin:.2rem 0 0; color:var(--sequoia-secondary-color,#6b7280); font-size:.9rem; }
.status { border:1px solid var(--sequoia-border-color,#e5e7eb); color:var(--sequoia-secondary-color,#6b7280); padding:1rem; text-align:center; }
.comment-form { display:grid; gap:.5rem; margin:.75rem 0 1rem; }
.comment-form-row { display:flex; flex-wrap:wrap; align-items:center; gap:.6rem; }
.comment-form-row .comment-submit { margin-left:auto; }
.comment-bsky-toggle { display:inline-flex; align-items:center; gap:.4rem; color:var(--sequoia-secondary-color,#6b7280); font-size:.875rem; cursor:pointer; }
.comment-bsky-toggle .fa-bluesky { color:#0085ff; }
.comment-attachments { display:grid; gap:.5rem; }
.comment-attachment { display:flex; align-items:center; gap:.6rem; }
.comment-attachment img { width:3rem; height:3rem; flex:0 0 3rem; object-fit:cover; border:1px solid var(--sequoia-border-color,#e5e7eb); border-radius:6px; }
.comment-attachment input[type="text"] { flex:1; min-width:0; padding:.35rem .5rem; color:inherit; background:var(--sequoia-bg-color,#fff); border:1px solid var(--sequoia-border-color,#e5e7eb); border-radius:6px; font:inherit; font-size:.85rem; }
.comment-input { width:100%; min-height:5rem; padding:.75rem; resize:vertical; color:inherit; background:var(--sequoia-bg-color,#fff); border:1px solid var(--sequoia-border-color,#e5e7eb); border-radius:var(--sequoia-border-radius,8px); font:inherit; }
.comment-input:focus { border-color:var(--sequoia-accent-color,#2563eb); outline:2px solid color-mix(in srgb,var(--sequoia-accent-color,#2563eb) 20%,transparent); }
.comment-submit,.reply-button { border:0; background:var(--sequoia-accent-color,#2563eb); color:#fff; cursor:pointer; font:inherit; padding:.45rem .75rem; }
.comment-submit { justify-self:end; }
.comment-submit:disabled { opacity:.6; cursor:wait; }
.comments-list { display:grid; gap:0; }
.comments-more { justify-self:center; border:1px solid var(--sequoia-border-color,#e5e7eb); background:transparent; color:inherit; cursor:pointer; font:inherit; padding:.5rem .8rem; }
.comments-more:disabled { opacity:.6; cursor:wait; }
.comment { display:grid; grid-template-columns:2.5rem minmax(0,1fr); gap:.75rem; padding:1rem 0; border:0; border-radius:0; background:transparent; }
.comments-list > .comment + .comment { border-top:1px solid var(--sequoia-border-color,#e5e7eb); }
/* Replies stack flat, full-width like Bluesky's thread view — no per-level
   indentation, just a separator between them. */
.comment-children { display:grid; gap:0; margin:.75rem 0 0; }
/* Blocked authors: hidden outright, or reduced to their replies' container
   when other people have replied (see src/client/blockVisibility.ts). */
.comment[hidden] { display:none !important; }
.comment.is-blocked > :not(.comment-content), .comment.is-blocked > .comment-content > :not(.comment-children) { display:none !important; }
.comment.is-blocked { display:block; padding-top:0; }
.comment.is-blocked > .comment-content > .comment-children { margin-top:0; }
.comment-children > .comment { padding:.85rem 0 .25rem; border-top:1px solid var(--sequoia-border-color,#e5e7eb); }
.avatar,.avatar-placeholder { width:2.5rem; height:2.5rem; flex:0 0 2.5rem; border-radius:50%; object-fit:cover; background:var(--sequoia-border-color,#e5e7eb); }
.avatar-placeholder { display:flex; align-items:center; justify-content:center; color:var(--sequoia-secondary-color,#6b7280); }
.comment-content { min-width:0; flex:1; }
.comment-meta { display:flex; flex-wrap:wrap; align-items:baseline; gap:.5rem; }
.author { color:inherit; font-weight:600; text-decoration:none; }
.handle,.time { color:var(--sequoia-secondary-color,#6b7280); font-size:.875rem; }
.comment-text { margin:.45rem 0 0; white-space:pre-wrap; overflow-wrap:anywhere; }
.reply-button { margin-top:.4rem; font-size:.875rem; }
.comment-like { margin-top:.4rem; margin-right:.45rem; border:1px solid var(--sequoia-border-color,#e5e7eb); background:transparent; color:inherit; cursor:pointer; font:inherit; font-size:.875rem; padding:.35rem .55rem; }
.comment-like--static { display:inline-block; cursor:default; color:var(--sequoia-secondary-color,#6b7280); }
.comment-bsky-link { display:inline-block; margin-top:.45rem; color:var(--sequoia-secondary-color,#6b7280); font-size:.875rem; text-decoration:none; }
.comment-bsky-link:hover { color:var(--sequoia-accent-color,#2563eb); }
.handle .fa-bluesky { color:#0085ff; }
.comment-media { display:flex; flex-wrap:wrap; gap:.5rem; margin-top:.6rem; }
.comment-media a { display:block; }
.comment-media img { display:block; width:9rem; height:9rem; object-fit:cover; border:1px solid var(--sequoia-border-color,#e5e7eb); border-radius:var(--sequoia-border-radius,8px); }
.comment-media--single img { width:auto; max-width:min(100%,22rem); height:auto; max-height:16rem; }
.comment-media-video { position:relative; }
.comment-media-video .comment-media-video-badge { position:absolute; inset:auto .4rem .4rem auto; background:rgba(0,0,0,.7); color:#fff; font-size:.7rem; padding:.15rem .45rem; border-radius:999px; }
.comment-media-card { display:flex; gap:.6rem; align-items:center; margin-top:.6rem; padding:.5rem .7rem; border:1px solid var(--sequoia-border-color,#e5e7eb); border-radius:var(--sequoia-border-radius,8px); color:inherit; text-decoration:none; max-width:26rem; }
.comment-media-card:hover { border-color:var(--sequoia-accent-color,#2563eb); }
.comment-media-card img { width:3rem; height:3rem; flex:0 0 3rem; object-fit:cover; border-radius:4px; }
.comment-media-card strong { display:block; font-size:.875rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.comment-media-card span { display:block; color:var(--sequoia-secondary-color,#6b7280); font-size:.8rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.comment-like[aria-pressed="true"] { color:var(--sequoia-accent-color,#2563eb); }
.comment-actions { display:flex; flex-wrap:wrap; gap:.5rem; margin-top:.45rem; }
.comment-action { min-height:2rem; border:1px solid var(--sequoia-secondary-color,#6b7280); border-radius:var(--sequoia-border-radius,6px); background:var(--sequoia-bg-color,#fff); color:var(--sequoia-fg-color,#1f2937); cursor:pointer; font:inherit; font-size:.875rem; font-weight:600; padding:.3rem .65rem; }
.comment-action:hover { background:var(--sequoia-border-color,#e5e7eb); }
.comment-action:focus-visible { outline:2px solid var(--sequoia-accent-color,#2563eb); outline-offset:2px; }
.comment-action--danger { border-color:#b42318; color:#b42318; }
.comment-action--danger:hover { background:#fef3f2; }
.comment-action:disabled { opacity:.55; cursor:wait; }
.comment-edit-form { margin-top:.6rem; }
.comment-mention { color:var(--sequoia-accent-color,#2563eb); font-weight:600; text-decoration:none; }
.comment-mention:hover { text-decoration:underline; }
.comment-status { color:var(--sequoia-secondary-color,#6b7280); font-size:.875rem; }
.comment-verification { color:#3897f0; display:inline-block; height:1em; margin-left:.25em; vertical-align:-.12em; width:1em; }
@media (max-width:480px) { .comment { grid-template-columns:2rem minmax(0,1fr); gap:.55rem; padding:.8rem 0; }.avatar,.avatar-placeholder { width:2rem; height:2rem; flex-basis:2rem; } }
`;

function escapeHtml(value) {
  const element = document.createElement('div');
  element.textContent = value ?? '';
  return element.innerHTML;
}

// Remote records supply some of the URLs rendered below (link cards, embeds).
// HTML escaping does not make a URL scheme safe, so only http(s) values may
// become href/src attributes; anything else renders as inert text.
function safeHttpUrl(value) {
  if (typeof value !== 'string' || !value) return '';
  try {
    const url = new URL(value, 'https://bsky.app');
    return (url.protocol === 'https:' || url.protocol === 'http:') ? url.href : '';
  } catch {
    return '';
  }
}

function formatTime(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const days = Math.floor((Date.now() - date.getTime()) / 86400000);
  return days < 1 ? 'today' : days < 30 ? `${days}d ago` : date.toLocaleDateString();
}

function initials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
}

// Render comment text with mention facets as profile links; anything else
// stays escaped plain text. Facet offsets are UTF-8 byte positions.
function renderCommentText(text, facets) {
  const escaped = (value) => escapeHtml(value).replace(/\n/g, '<br>');
  const mentions = (Array.isArray(facets) ? facets : [])
    .map((facet) => ({
      start: facet?.index?.byteStart,
      end: facet?.index?.byteEnd,
      did: (facet?.features || []).find((f) => f?.$type === 'app.bsky.richtext.facet#mention' && /^did:/.test(f?.did || ''))?.did,
    }))
    .filter((span) => span.did && Number.isInteger(span.start) && Number.isInteger(span.end) && span.start < span.end)
    .sort((a, b) => a.start - b.start);
  if (!mentions.length) return escaped(text);
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder();
  let html = '';
  let cursor = 0;
  for (const span of mentions) {
    if (span.end > bytes.length || span.start < cursor) continue;
    html += escaped(decoder.decode(bytes.slice(cursor, span.start)));
    const label = decoder.decode(bytes.slice(span.start, span.end));
    html += `<a class="comment-mention" href="/user/${encodeURIComponent(span.did)}" data-mention-did="${escapeHtml(span.did)}">${escaped(label)}</a>`;
    cursor = span.end;
  }
  html += escaped(decoder.decode(bytes.slice(cursor)));
  return html;
}

// Coffee & Code blocks hide a blocked author's comments for the viewer. The
// auth module owns the block list and the hide rules (src/client/
// blockVisibility.ts); this component only tags each comment with its
// author's DID and asks for the filter after each render, since the
// document-level filter cannot see into this shadow root.
const blockAttribute = (did) => (typeof did === 'string' && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(did) ? ` data-block-author-did="${did}"` : '');

class SequoiaComments extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.shadowRoot.innerHTML = `<style>${styles}</style><div></div>`;
    installMentionHover(this.shadowRoot);
    this.container = this.shadowRoot.lastElementChild;
    this.comments = [];
    this.cursor = null;
    this.total = 0;
    this.bskyCursor = '0';
    this.bskyTotal = 0;
    this.viewerDid = undefined;
    this.bskyReplyTarget = null;
    this.canAttachImages = false;
    this.deletedUris = new Set();
    this.pendingEdits = new Map();
    this.pendingBskyLikes = new Map();
    this.loading = false;
    this.refreshTimer = null;
  }

  connectedCallback() {
    this.applyBlocks = () => window.coffeeAndCodeAuth?.applyBlockFilter?.(this.shadowRoot);
    window.addEventListener('coffee-and-code-blocks-changed', this.applyBlocks);
    window.addEventListener('coffee-and-code-auth-ready', this.applyBlocks);
    void this.load({ reset: true });
  }
  disconnectedCallback() {
    clearTimeout(this.refreshTimer);
    window.removeEventListener('coffee-and-code-blocks-changed', this.applyBlocks);
    window.removeEventListener('coffee-and-code-auth-ready', this.applyBlocks);
  }

  async load({ reset = false, quiet = false } = {}) {
    if (this.loading) return;
    this.loading = true;
    this.documentUri = this.getAttribute('document-uri');
    if (!this.documentUri) {
      this.loading = false;
      return this.show('Comments are not available for this post.');
    }
    if (reset) {
      this.cursor = null;
      this.total = 0;
      this.bskyCursor = '0';
      this.bskyTotal = 0;
      this.bskyReplyTarget = null;
      this.comments = [];
      if (!quiet) this.container.innerHTML = '<div class="status">Loading comments...</div>';
    }
    try {
      const did = await window.coffeeAndCodeAuth?.getDid();
      this.viewerDid = did;
      const query = new URLSearchParams({ subject: this.documentUri, limit: '40' });
      if (did) query.set('did', did);
      if (this.cursor) query.set('cursor', this.cursor);
      const fetches = [fetch(`/api/comments?${query}`, { cache: 'no-store' })];
      // Bluesky replies to posts linking this story fold into the same list,
      // paged 20 at a time behind the same Load-more button.
      if (this.bskyCursor !== null) {
        const bskyQuery = new URLSearchParams({ subject: this.documentUri, cursor: this.bskyCursor });
        if (did) bskyQuery.set('did', did);
        fetches.push(fetch(`/api/comments/bsky?${bskyQuery}`, { cache: 'no-store' }));
      }
      const responses = await Promise.all(fetches);
      const [response, bskyResponse] = responses;
      if (!response.ok) throw new Error('Unable to load comments.');
      const data = await response.json();
      const incoming = Array.isArray(data.records) ? data.records : [];
      if (bskyResponse && bskyResponse.ok) {
        const bskyData = await bskyResponse.json();
        incoming.push(...(Array.isArray(bskyData.records) ? bskyData.records : []));
        this.bskyCursor = typeof bskyData.cursor === 'string' && bskyData.cursor ? bskyData.cursor : null;
        this.bskyTotal = Number.isFinite(Number(bskyData.total)) ? Number(bskyData.total) : this.bskyTotal;
        // Only the first page carries the composer's Bluesky reply target.
        if (bskyData.replyTarget !== undefined) this.bskyReplyTarget = bskyData.replyTarget;
      } else {
        this.bskyCursor = null;
      }
      // Image attachments need a blob grant in the session scope (authors and
      // forum members hold one through their permission sets).
      const scope = await window.coffeeAndCodeAuth?.getScope?.().catch(() => undefined);
      this.canAttachImages = /(?:^| )blob:|authAuthor|authForum/.test(typeof scope === 'string' ? scope : '');
      const byUri = new Map(this.comments.map((comment) => [comment.uri, comment]));
      incoming.forEach((comment) => {
        if (!comment?.uri || this.deletedUris.has(comment.uri)) return;
        if (this.pendingEdits.has(comment.uri)) comment.text = this.pendingEdits.get(comment.uri);
        // A refresh can race the backlink index; keep the toggled heart until
        // verifyBskyLike sees the server-side state catch up.
        if (this.pendingBskyLikes.has(comment.uri)) comment.liked = this.pendingBskyLikes.get(comment.uri);
        byUri.set(comment.uri, comment);
      });
      this.comments = [...byUri.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.uri.localeCompare(b.uri));
      this.cursor = typeof data.cursor === 'string' && data.cursor ? data.cursor : null;
      this.total = (Number.isFinite(Number(data.total)) ? Number(data.total) : this.comments.length) + this.bskyTotal;
      this.render();
    } catch (error) {
      if (!this.comments.length) {
        this.comments = [];
        this.show(error instanceof Error ? error.message : 'Unable to load comments.');
      } else {
        this.render();
        const status = this.container.querySelector('[data-list-status]');
        if (status) status.textContent = 'Could not load more comments. Try again.';
      }
    } finally {
      this.loading = false;
    }
  }

  show(message) { this.container.innerHTML = `<div class="status">${escapeHtml(message)}</div>`; }

  renderComment(comment, childrenByParent) {
    const name = comment.displayName || comment.handle || comment.did;
    const avatar = comment.avatar
      ? `<img class="avatar" src="${escapeHtml(comment.avatar)}" alt="" loading="lazy">`
      : `<div class="avatar-placeholder" aria-hidden="true">${escapeHtml(initials(name))}</div>`;
    const replies = childrenByParent.get(comment.uri) || [];
    const likeCount = Number.isFinite(Number(comment.likeCount)) && Number(comment.likeCount) >= 0 ? Number(comment.likeCount) : 0;
    if (comment.bsky) {
      // Bluesky replies are read-only here; liking and replying happen on Bluesky.
      const bskyTag = ' <i class="fa-brands fa-bluesky" aria-hidden="true" title="Bluesky reply"></i>';
      const likeChip = `<button type="button" class="comment-like" data-like-bsky="${escapeHtml(comment.uri)}" data-bsky-cid="${escapeHtml(comment.cid || '')}" data-like-rkey="${escapeHtml(comment.likeRkey || '')}" aria-pressed="${String(Boolean(comment.liked))}" aria-label="${comment.liked ? 'Unlike this reply on Bluesky' : 'Like this reply on Bluesky'}" title="Like on Bluesky"><i class="${comment.liked ? 'fa-solid' : 'fa-regular'} fa-heart" aria-hidden="true"></i> <span>${likeCount.toLocaleString()}</span></button>`;
      const externalUrl = safeHttpUrl(comment.externalUrl);
      const bskyLink = externalUrl
        ? `<a class="comment-bsky-link" href="${escapeHtml(externalUrl)}" target="_blank" rel="noopener">Open on Bluesky <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a>`
        : '';
      const replyButton = comment.root && comment.root.uri
        ? `<button type="button" class="reply-button" data-reply-bsky="${escapeHtml(comment.uri)}">Reply</button>`
        : '';
      const media = comment.media || {};
      const mediaParts = [];
      if (Array.isArray(media.images) && media.images.length) {
        const tiles = media.images.map((image) => {
          const fullsize = safeHttpUrl(image.fullsize || image.src);
          const src = safeHttpUrl(image.src);
          if (!src) return '';
          const img = `<img src="${escapeHtml(src)}" alt="${escapeHtml(image.alt || '')}" loading="lazy">`;
          return fullsize ? `<a href="${escapeHtml(fullsize)}" target="_blank" rel="noopener">${img}</a>` : img;
        }).join('');
        if (tiles) mediaParts.push(`<div class="comment-media${media.images.length === 1 ? ' comment-media--single' : ''}">${tiles}</div>`);
      }
      if (media.video && media.video.thumbnail && safeHttpUrl(media.video.thumbnail)) {
        const poster = `<img src="${escapeHtml(safeHttpUrl(media.video.thumbnail))}" alt="${escapeHtml(media.video.alt || '')}" loading="lazy"><span class="comment-media-video-badge"><i class="fa-solid fa-play" aria-hidden="true"></i> Video</span>`;
        mediaParts.push(externalUrl
          ? `<div class="comment-media"><a class="comment-media-video" href="${escapeHtml(externalUrl)}" target="_blank" rel="noopener">${poster}</a></div>`
          : `<div class="comment-media">${poster}</div>`);
      }
      if (media.external && media.external.uri) {
        const cardUrl = safeHttpUrl(media.external.uri);
        const thumb = safeHttpUrl(media.external.thumb) ? `<img src="${escapeHtml(safeHttpUrl(media.external.thumb))}" alt="" loading="lazy">` : '';
        const title = media.external.title || media.external.uri;
        const description = media.external.description ? `<span>${escapeHtml(media.external.description)}</span>` : '';
        mediaParts.push(cardUrl
          ? `<a class="comment-media-card" href="${escapeHtml(cardUrl)}" target="_blank" rel="noopener">${thumb}<div><strong>${escapeHtml(title)}</strong>${description}</div></a>`
          : `<div class="comment-media-card">${thumb}<div><strong>${escapeHtml(title)}</strong>${description}</div></div>`);
      }
      return `<article class="comment" data-comment-uri="${escapeHtml(comment.uri)}"${blockAttribute(comment.did)}>${avatar}<div class="comment-content"><div class="comment-meta"><a class="author" href="${escapeHtml(externalUrl || `/user/${encodeURIComponent(comment.did)}`)}" ${externalUrl ? 'target="_blank" rel="noopener"' : ''}>${escapeHtml(name)}</a><span class="handle">@${escapeHtml(comment.handle || comment.did)}${bskyTag}</span><time class="time" datetime="${escapeHtml(comment.createdAt)}">${escapeHtml(formatTime(comment.createdAt))}</time></div><p class="comment-text">${renderCommentText(comment.text, comment.facets)}</p>${mediaParts.join('')}${likeChip}${replyButton}${bskyLink}<div class="comment-status" aria-live="polite"></div>${replies.length ? `<div class="comment-children">${replies.map((reply) => this.renderComment(reply, childrenByParent)).join('')}</div>` : ''}</div></article>`;
    }
    const ownActions = this.viewerDid && comment.did === this.viewerDid
      ? `<div class="comment-actions" aria-label="Your comment controls"><button type="button" class="comment-action" data-edit-comment="${escapeHtml(comment.uri)}">Edit comment</button><button type="button" class="comment-action comment-action--danger" data-delete-comment="${escapeHtml(comment.uri)}">Delete comment</button></div>`
      : '';
    return `<article class="comment" data-comment-uri="${escapeHtml(comment.uri)}"${blockAttribute(comment.did)}>${avatar}<div class="comment-content"><div class="comment-meta"><a class="author" data-author-verification-did="${escapeHtml(comment.did)}" href="/user/${encodeURIComponent(comment.did)}">${escapeHtml(name)}</a><span class="handle">@${escapeHtml(comment.handle || comment.did)}</span><time class="time" datetime="${escapeHtml(comment.createdAt)}">${escapeHtml(formatTime(comment.createdAt))}</time></div><p class="comment-text">${renderCommentText(comment.text, comment.facets)}</p><button type="button" class="comment-like" data-like-comment="${escapeHtml(comment.uri)}" data-like-rkey="${escapeHtml(comment.likeRkey || '')}" data-like-collection="${escapeHtml(comment.likeCollection || '')}" aria-pressed="${String(Boolean(comment.liked))}" aria-label="${comment.liked ? 'Unlike this comment' : 'Like this comment'}"><i class="${comment.liked ? 'fa-solid' : 'fa-regular'} fa-heart" aria-hidden="true"></i> <span>${likeCount.toLocaleString()}</span></button><button type="button" class="reply-button" data-reply-to="${escapeHtml(comment.uri)}">Reply</button>${ownActions}<div class="comment-status" aria-live="polite"></div>${replies.length ? `<div class="comment-children">${replies.map((reply) => this.renderComment(reply, childrenByParent)).join('')}</div>` : ''}</div></article>`;
  }

  async loadVerificationBadges() {
    const authorElements = [...this.container.querySelectorAll('[data-author-verification-did]')];
    const dids = [...new Set(authorElements.map((element) => element.dataset.authorVerificationDid).filter(Boolean))];
    if (!dids.length) return;
    const query = new URLSearchParams();
    dids.forEach((did) => query.append('did', did));
    const response = await fetch(`/api/verifications?${query}`, { cache: 'force-cache' });
    if (!response.ok) throw new Error('Could not load comment author verifications.');
    const result = await response.json();
    const verifiedDids = new Set(result.verifiedDids);
    authorElements.forEach((element) => {
      if (!verifiedDids.has(element.dataset.authorVerificationDid)) return;
      const badge = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      badge.setAttribute('class', 'comment-verification');
      badge.setAttribute('viewBox', '0 0 20 20');
      badge.setAttribute('fill', 'currentColor');
      badge.setAttribute('role', 'img');
      badge.setAttribute('aria-label', 'This author is a real human and has been verified by Coffee & Code');
      badge.title = 'This author is a real human and has been verified by Coffee & Code';
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', 'M10 1.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Zm4.1 6.2-4.7 5.6a1 1 0 0 1-1.5.1L5.8 11.4a1 1 0 0 1 1.4-1.4l1.3 1.3 4.1-4.9a1 1 0 0 1 1.5 1.3Z');
      badge.append(path);
      element.append(badge);
    });
  }

  render() {
    const childrenByParent = new Map();
    const knownUris = new Set(this.comments.map((comment) => comment.uri));
    const parentByChild = new Map();
    this.comments.forEach((comment) => {
      if (!comment.parentUri || !knownUris.has(comment.parentUri) || comment.parentUri === comment.uri) return;
      // Break malformed cycles from remote records so recursive rendering stays safe.
      let ancestor = comment.parentUri;
      const visited = new Set([comment.uri]);
      while (parentByChild.has(ancestor)) {
        if (visited.has(ancestor)) { ancestor = undefined; break; }
        visited.add(ancestor);
        ancestor = parentByChild.get(ancestor);
      }
      if (!ancestor || visited.has(ancestor)) return;
      const children = childrenByParent.get(comment.parentUri) || [];
      children.push(comment);
      childrenByParent.set(comment.parentUri, children);
      parentByChild.set(comment.uri, comment.parentUri);
    });
    const roots = this.comments
      .filter((comment) => !parentByChild.has(comment.uri))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.uri.localeCompare(a.uri));
    const hasMore = Boolean(this.cursor) || this.bskyCursor !== null;
    // When the publication has a Bluesky post linking this story the composer
    // defaults to replying to it on Bluesky; unchecking falls back to a
    // site-native cc.coffeencode.comment. Hidden entirely with no linker post.
    const bskyToggle = this.bskyReplyTarget?.uri
      ? `<label class="comment-bsky-toggle"><input type="checkbox" name="bsky" checked> Post as a Bluesky reply <i class="fa-brands fa-bluesky" aria-hidden="true"></i></label>`
      : '';
    const bskyAttach = this.bskyReplyTarget?.uri && this.canAttachImages
      ? `<button type="button" class="comment-action" data-attach-images><i class="fa-solid fa-image" aria-hidden="true"></i> Add image</button><input type="file" data-image-input accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>`
      : '';
    this.container.innerHTML = `<div class="comments-header"><div><h2 class="comments-title">Join the conversation${this.total ? ` <span>(${this.total.toLocaleString()})</span>` : ''}</h2><p class="comments-intro">Comments are shown in threads. Reply to keep a conversation together.</p></div></div><form class="comment-form" data-comment-form><textarea class="comment-input" name="text" maxlength="3000" placeholder="Share your thoughts..." aria-label="Write a comment"></textarea><div class="comment-attachments" data-attachments></div><div class="comment-form-row">${bskyAttach}${bskyToggle}<button class="comment-submit" type="submit">Post comment</button></div><span class="comment-status" aria-live="polite"></span></form>${roots.length ? `<div class="comments-list">${roots.map((comment) => this.renderComment(comment, childrenByParent)).join('')}</div>` : '<div class="status">No comments yet. Start the conversation.</div>'}${hasMore ? '<button type="button" class="comments-more">Load older comments</button>' : ''}<div class="comment-status" data-list-status aria-live="polite"></div>`;
    const commentForm = this.container.querySelector('[data-comment-form]');
    commentForm?.addEventListener('submit', (event) => this.submit(event, undefined));
    if (commentForm) {
      this.setupImageAttach(commentForm);
      commentForm._mentions = attachMentionComposer(commentForm.querySelector('textarea'), { format: 'facets', watchRoot: this.shadowRoot });
    }
    commentForm?.querySelector('[name="bsky"]')?.addEventListener('change', (event) => {
      // Attachments only make sense on a Bluesky reply — hiding the controls
      // while unchecked keeps the site-native path simple.
      const on = event.currentTarget.checked;
      commentForm.querySelector('[data-attach-images]').hidden = !on;
      commentForm.querySelector('[data-attachments]').hidden = !on;
    });
    this.container.querySelectorAll('[data-reply-to]').forEach((button) => button.addEventListener('click', () => this.openReply(button.dataset.replyTo)));
    this.container.querySelectorAll('[data-reply-bsky]').forEach((button) => button.addEventListener('click', () => this.openBskyReply(button.dataset.replyBsky)));
    this.container.querySelectorAll('[data-like-comment]').forEach((button) => button.addEventListener('click', () => this.toggleLike(button)));
    this.container.querySelectorAll('[data-like-bsky]').forEach((button) => button.addEventListener('click', () => this.toggleBskyLike(button)));
    this.container.querySelectorAll('[data-edit-comment]').forEach((button) => button.addEventListener('click', () => this.openEdit(button.dataset.editComment)));
    this.container.querySelectorAll('[data-delete-comment]').forEach((button) => button.addEventListener('click', () => this.deleteComment(button.dataset.deleteComment, button)));
    this.container.querySelector('.comments-more')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      button.textContent = 'Loading…';
      await this.load();
      const current = this.container.querySelector('.comments-more');
      if (current) { current.disabled = false; current.textContent = 'Load older comments'; }
    });
    this.applyBlocks?.();
    void this.loadVerificationBadges().catch((error) => console.error('Could not load comment author verification badges:', error));
  }

  async toggleLike(button) {
    const commentUri = button.dataset.likeComment;
    const isLiked = button.getAttribute('aria-pressed') === 'true';
    const status = button.closest('.comment-content')?.querySelector('.comment-status');
    button.disabled = true;
    try {
      const did = await window.coffeeAndCodeAuth?.getDid();
      if (!did) {
        const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        window.location.assign(`/auth?returnTo=${encodeURIComponent(returnTo)}`);
        return;
      }
      if (!window.coffeeAndCodeAuth?.toggleCommentLike) throw new Error('Sign-in is still initializing. Please try again.');
      const current = this.comments.find((item) => item.uri === commentUri);
      const likeRkey = await window.coffeeAndCodeAuth.toggleCommentLike(commentUri, isLiked, current?.likeRkey, current?.likeCollection);
      const count = button.querySelector('span');
      if (current) {
        current.liked = !isLiked;
        current.likeCount = Math.max(0, Number(current.likeCount || 0) + (isLiked ? -1 : 1));
        current.likeRkey = likeRkey;
        current.likeCollection = isLiked ? undefined : 'cc.coffeencode.link';
      }
      if (count && current) count.textContent = current.likeCount.toLocaleString();
      button.setAttribute('aria-pressed', String(!isLiked));
      button.setAttribute('aria-label', isLiked ? 'Like this comment' : 'Unlike this comment');
      button.dataset.likeRkey = likeRkey || '';
      button.dataset.likeCollection = isLiked ? '' : 'cc.coffeencode.link';
      const icon = button.querySelector('i');
      if (icon) icon.className = `${isLiked ? 'fa-regular' : 'fa-solid'} fa-heart`;
      if (status) status.textContent = isLiked ? 'Like removed.' : 'You liked this comment.';
      this.scheduleRefresh();
    } catch (error) {
      if (status) status.textContent = error instanceof Error ? error.message : 'Could not update this like.';
    } finally {
      button.disabled = false;
    }
  }

  async toggleBskyLike(button) {
    const postUri = button.dataset.likeBsky;
    const isLiked = button.getAttribute('aria-pressed') === 'true';
    button.disabled = true;
    try {
      const did = await window.coffeeAndCodeAuth?.getDid();
      if (!did) {
        const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        window.location.assign(`/auth?returnTo=${encodeURIComponent(returnTo)}`);
        return;
      }
      if (!window.coffeeAndCodeAuth?.toggleBskyLike) throw new Error('Sign-in is still initializing. Please try again.');
      const current = this.comments.find((item) => item.uri === postUri);
      const likeRkey = await window.coffeeAndCodeAuth.toggleBskyLike(postUri, current?.cid, isLiked, current?.likeRkey);
      if (current) {
        current.liked = !isLiked;
        current.likeCount = Math.max(0, Number(current.likeCount || 0) + (isLiked ? -1 : 1));
        current.likeRkey = likeRkey;
        current.likeCollection = isLiked ? undefined : 'app.bsky.feed.like';
      }
      const count = button.querySelector('span');
      if (count && current) count.textContent = current.likeCount.toLocaleString();
      button.setAttribute('aria-pressed', String(!isLiked));
      button.setAttribute('aria-label', isLiked ? 'Like this reply on Bluesky' : 'Unlike this reply on Bluesky');
      button.dataset.likeRkey = likeRkey || '';
      const icon = button.querySelector('i');
      if (icon) icon.className = `${isLiked ? 'fa-regular' : 'fa-solid'} fa-heart`;
      this.pendingBskyLikes.set(postUri, !isLiked);
      void this.verifyBskyLike(postUri, !isLiked);
    } catch (error) {
      const status = button.closest('.comment-content')?.querySelector('.comment-status');
      if (status) status.textContent = error instanceof Error ? error.message : 'Could not update this like.';
    } finally {
      button.disabled = false;
    }
  }

  // Re-check the server-confirmed like state on every pass after toggling:
  // the pressed heart only settles once the backlink index has seen (or
  // dropped) the reader's app.bsky.feed.like record.
  async verifyBskyLike(postUri, expected) {
    for (const delay of [1200, 1800, 2600, 4000, 6000]) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        let cursor = '0';
        let found;
        for (let page = 0; page < 5; page += 1) {
          const query = new URLSearchParams({ subject: this.documentUri, cursor });
          if (this.viewerDid) query.set('did', this.viewerDid);
          const response = await fetch(`/api/comments/bsky?${query}`, { cache: 'no-store' });
          if (!response.ok) break;
          const data = await response.json();
          found = (data.records || []).find((record) => record.uri === postUri);
          if (found || !data.cursor) break;
          cursor = data.cursor;
        }
        if (!found || Boolean(found.liked) !== expected) continue;
        this.pendingBskyLikes.delete(postUri);
        const current = this.comments.find((comment) => comment.uri === postUri);
        if (current) {
          current.liked = expected;
          current.likeRkey = found.likeRkey;
          if (Number.isFinite(Number(found.likeCount))) current.likeCount = Number(found.likeCount);
        }
        const article = [...this.container.querySelectorAll('[data-comment-uri]')].find((item) => item.dataset.commentUri === postUri);
        const button = article?.querySelector('[data-like-bsky]');
        if (button && current) {
          button.setAttribute('aria-pressed', String(expected));
          button.dataset.likeRkey = current.likeRkey || '';
          const count = button.querySelector('span');
          if (count) count.textContent = current.likeCount.toLocaleString();
          const icon = button.querySelector('i');
          if (icon) icon.className = `${expected ? 'fa-solid' : 'fa-regular'} fa-heart`;
        }
        return;
      } catch { /* Keep the optimistic state if the index is temporarily unavailable. */ }
    }
  }

  // Wire a form's hidden file input + attachment list. Each image gets an
  // object-URL preview, an alt-text field, and a remove button; the selected
  // Files live on form._images until collectImages reads them.
  setupImageAttach(form, max = 4) {
    const input = form.querySelector('[data-image-input]');
    const list = form.querySelector('[data-attachments]');
    const button = form.querySelector('[data-attach-images]');
    if (!input || !list || !button) return;
    form._images = [];
    const renderList = () => {
      list.innerHTML = form._images.map((item, index) => `<div class="comment-attachment"><img src="${escapeHtml(item.preview)}" alt=""><input type="text" data-alt-index="${index}" maxlength="1000" placeholder="Alt text for this image" value="${escapeHtml(item.alt)}"><button type="button" class="comment-action" data-remove-image="${index}">Remove</button></div>`).join('');
      list.hidden = !form._images.length;
      button.disabled = form._images.length >= max;
    };
    button.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      for (const file of input.files || []) {
        if (form._images.length >= max) break;
        form._images.push({ file, alt: '', preview: URL.createObjectURL(file) });
      }
      input.value = '';
      renderList();
    });
    list.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-remove-image]');
      if (!remove) return;
      const [removed] = form._images.splice(Number(remove.dataset.removeImage), 1);
      if (removed) URL.revokeObjectURL(removed.preview);
      renderList();
    });
    list.addEventListener('input', (event) => {
      const field = event.target.closest('[data-alt-index]');
      const item = field && form._images[Number(field.dataset.altIndex)];
      if (item) item.alt = field.value;
    });
  }

  collectImages(form) {
    return (form._images || []).map(({ file, alt }) => ({ file, alt }));
  }

  releaseImages(form) {
    (form._images || []).forEach((item) => URL.revokeObjectURL(item.preview));
    form._images = [];
  }

  async openBskyReply(postUri) {
    const comment = this.comments.find((item) => item.uri === postUri);
    const article = [...this.container.querySelectorAll('[data-comment-uri]')].find((item) => item.dataset.commentUri === postUri);
    if (!comment || !article || !comment.root?.uri) return;
    article.querySelector('.reply-form')?.remove();
    const form = document.createElement('form');
    form.className = 'comment-form reply-form';
    const attach = this.canAttachImages
      ? '<button type="button" class="comment-action" data-attach-images><i class="fa-solid fa-image" aria-hidden="true"></i> Add image</button><input type="file" data-image-input accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>'
      : '';
    form.innerHTML = `<textarea class="comment-input" name="text" maxlength="3000" placeholder="Reply on Bluesky..."></textarea><div class="comment-attachments" data-attachments hidden></div><div class="comment-form-row">${attach}<button class="comment-submit" type="submit">Post reply</button></div><span class="comment-status" aria-live="polite"></span>`;
    article.querySelector('.comment-content')?.append(form);
    this.setupImageAttach(form);
    form._mentions = attachMentionComposer(form.querySelector('textarea'), { format: 'facets', watchRoot: this.shadowRoot });
    form.addEventListener('submit', (event) => this.submitBskyReply(event, comment));
    form.querySelector('textarea')?.focus();
  }

  async submitBskyReply(event, comment) {
    event.preventDefault();
    const form = event.currentTarget;
    const text = new FormData(form).get('text')?.toString().trim();
    const images = this.collectImages(form);
    if (!text && !images.length) return;
    const status = form.querySelector('.comment-status');
    const button = form.querySelector('button[type="submit"]');
    try {
      const did = await window.coffeeAndCodeAuth?.getDid();
      if (!did) {
        const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        window.location.assign(`/auth?returnTo=${encodeURIComponent(returnTo)}`);
        return;
      }
      button.disabled = true;
      status.textContent = 'Posting to Bluesky…';
      if (!window.coffeeAndCodeAuth?.createBskyReply) throw new Error('Sign-in is still initializing. Please try again.');
      await window.coffeeAndCodeAuth.createBskyReply({
        text,
        parent: { uri: comment.uri, cid: comment.cid },
        root: { uri: comment.root.uri, cid: comment.root.cid },
        images,
        facets: form._mentions?.getFacets(),
      });
      this.releaseImages(form);
      form.reset();
      status.textContent = 'Reply posted to Bluesky. It may take a moment to appear here.';
      if (button) button.disabled = false;
      this.scheduleRefresh();
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'Could not post this reply.';
      if (button) button.disabled = false;
    }
  }

  async openReply(parentUri) {
    const article = [...this.container.querySelectorAll('[data-comment-uri]')].find((item) => item.dataset.commentUri === parentUri);
    if (!article) return;
    article.querySelector('.reply-form')?.remove();
    const form = document.createElement('form');
    form.className = 'comment-form reply-form';
    form.innerHTML = '<textarea class="comment-input" name="text" maxlength="3000" required placeholder="Write a reply..."></textarea><button class="comment-submit" type="submit">Post reply</button><span class="comment-status" aria-live="polite"></span>';
    article.querySelector('.comment-content')?.append(form);
    form._mentions = attachMentionComposer(form.querySelector('textarea'), { format: 'facets', watchRoot: this.shadowRoot });
    form.addEventListener('submit', (event) => this.submit(event, parentUri));
    form.querySelector('textarea')?.focus();
  }

  openEdit(uri) {
    const comment = this.comments.find((item) => item.uri === uri);
    const article = [...this.container.querySelectorAll('[data-comment-uri]')].find((item) => item.dataset.commentUri === uri);
    if (!comment || !article) return;
    article.querySelector('.reply-form, .comment-edit-form')?.remove();
    const form = document.createElement('form');
    form.className = 'comment-form comment-edit-form';
    form.innerHTML = `<textarea class="comment-input" name="text" maxlength="3000" required>${escapeHtml(comment.text)}</textarea><div><button class="comment-submit" type="submit">Save changes</button> <button class="comment-action" type="button" data-cancel-edit>Cancel</button></div><span class="comment-status" aria-live="polite"></span>`;
    article.querySelector('.comment-content')?.append(form);
    form._mentions = attachMentionComposer(form.querySelector('textarea'), { format: 'facets', watchRoot: this.shadowRoot });
    form._mentions?.seedFacets(comment.facets);
    form.addEventListener('submit', (event) => this.saveEdit(event, comment));
    form.querySelector('[data-cancel-edit]')?.addEventListener('click', () => form.remove());
    form.querySelector('textarea')?.focus();
  }

  async saveEdit(event, comment) {
    event.preventDefault();
    const form = event.currentTarget;
    const text = new FormData(form).get('text')?.toString().trim();
    if (!text) return;
    const button = form.querySelector('button[type="submit"]');
    const status = form.querySelector('.comment-status');
    try {
      button.disabled = true;
      status.textContent = 'Saving…';
      if (!window.coffeeAndCodeAuth?.editComment) throw new Error('Sign-in is still initializing. Please try again.');
      const facets = form._mentions?.getFacets();
      await window.coffeeAndCodeAuth.editComment(comment.uri, {
        subject: { uri: this.documentUri },
        ...(comment.parentUri ? { reply: { parent: { uri: comment.parentUri } } } : {}),
        text,
        ...(facets ? { facets } : {}),
        createdAt: comment.createdAt,
      });
      comment.text = text;
      comment.facets = facets;
      this.pendingEdits.set(comment.uri, text);
      this.render();
        void this.loadVerificationBadges().catch((error) => console.error(error));
      this.scheduleRefresh();
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'Could not save this edit.';
      button.disabled = false;
    }
  }

  async deleteComment(uri, button) {
    const comment = this.comments.find((item) => item.uri === uri);
    if (!comment || !window.confirm('Delete this comment? Replies will remain visible.')) return;
    const status = button.closest('.comment-content')?.querySelector('.comment-status');
    try {
      button.disabled = true;
      if (!window.coffeeAndCodeAuth?.deleteComment) throw new Error('Sign-in is still initializing. Please try again.');
      await window.coffeeAndCodeAuth.deleteComment(uri);
      this.deletedUris.add(uri);
      this.comments = this.comments.filter((item) => item.uri !== uri);
      this.total = Math.max(0, this.total - 1);
      this.render();
      this.scheduleRefresh();
    } catch (error) {
      if (status) status.textContent = error instanceof Error ? error.message : 'Could not delete this comment.';
      button.disabled = false;
    }
  }

  async submit(event, parentUri) {
    event.preventDefault();
    const form = event.currentTarget;
    const text = new FormData(form).get('text')?.toString().trim();
    const images = this.collectImages(form);
    // Checked (the default) posts a reply to the publication's Bluesky post;
    // unchecked writes a site-native cc.coffeencode.comment.
    const viaBsky = !parentUri && this.bskyReplyTarget?.uri && form.elements.bsky?.checked;
    if (!text && !(viaBsky && images.length)) return;
    const status = form.querySelector('.comment-status');
    const button = form.querySelector('button[type="submit"]');
    try {
      const did = await window.coffeeAndCodeAuth?.getDid();
      if (!did) {
        const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        window.location.assign(`/auth?returnTo=${encodeURIComponent(returnTo)}`);
        return;
      }
      button.disabled = true;
      if (viaBsky) {
        status.textContent = 'Posting to Bluesky…';
        if (!window.coffeeAndCodeAuth?.createBskyReply) throw new Error('Sign-in is still initializing. Please try again.');
        const target = this.bskyReplyTarget;
        await window.coffeeAndCodeAuth.createBskyReply({
          text,
          parent: { uri: target.uri, cid: target.cid },
          root: { uri: target.uri, cid: target.cid },
          images,
          facets: form._mentions?.getFacets(),
        });
        this.releaseImages(form);
        form.reset();
        form.querySelector('[data-attachments]')?.replaceChildren();
        status.textContent = 'Reply posted to Bluesky. It may take a moment to appear here.';
        if (button) button.disabled = false;
        this.scheduleRefresh();
        return;
      }
      status.textContent = 'Posting…';
      const facets = form._mentions?.getFacets();
      const record = {
        subject: { uri: this.documentUri },
        ...(parentUri ? { reply: { parent: { uri: parentUri } } } : {}),
        text,
        ...(facets ? { facets } : {}),
        createdAt: new Date().toISOString(),
      };
      if (!window.coffeeAndCodeAuth?.createComment) throw new Error('Sign-in is still initializing. Please try again.');
      await window.coffeeAndCodeAuth.createComment(record);
      form.reset();
      status.textContent = 'Comment posted. It may take a moment to appear.';
      if (button) button.disabled = false;
      this.scheduleRefresh();
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'Could not post this comment.';
      if (button) button.disabled = false;
    }
  }

  scheduleRefresh() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => { void this.load({ reset: true, quiet: true }); }, 1800);
  }
}

if (!customElements.get('sequoia-comments')) customElements.define('sequoia-comments', SequoiaComments);
