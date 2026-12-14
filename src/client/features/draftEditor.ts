import {
  accountPage,
  createTid,
  DICTIONARY_COLLECTION,
  DICTIONARY_RKEY,
  errorMessage,
  LEGACY_DICTIONARY_COLLECTION,
  loadKnownAccounts,
  recordKeyFromUri,
  repoRequest,
  requireSession,
  session,
  siteApiFetch,
} from '../atproto-auth';
import { uploadAuthorImage } from '../authorMedia';
import { fetchPostMetadataRecord, POST_METADATA_COLLECTION } from '../postMetadata';
import { draftEscapeHtml } from '../html';

// Author drafts — cc.coffeencode.author.draft records whose `document` field
// holds a pub.leaflet.document built from pub.leaflet.blocks.* blocks.

const DRAFT_COLLECTION = 'cc.coffeencode.author.draft';
const DRAFT_SYNC_INTERVAL_MS = 15000;
const LEAFLET_FACET = 'pub.leaflet.richtext.facet';

type DraftFacetFeature = Record<string, unknown> & { $type: string };
type DraftFacet = { index: { byteStart: number; byteEnd: number }; features: DraftFacetFeature[] };
type DraftBlockType = 'text' | 'header' | 'blockquote' | 'code' | 'unorderedList' | 'orderedList'
  | 'horizontalRule' | 'image' | 'video' | 'button' | 'website' | 'bskyPost' | 'math' | 'embed';
// Timeline-hover previews for the full-controls player: one JPEG sprite plus
// the grid geometry needed to slice it. Generated in the author's browser at
// upload time and stored next to the video in R2.
type VideoStoryboard = {
  sprite: string;
  /** milliseconds between frames — integer, since ATProto has no float type */
  interval: number;
  /** sprite cell pixels — normally twice the displayed tooltip size for HiDPI */
  width: number;
  height: number;
  /** optional CSS display size; older sprites omit this and display 1:1 */
  displayWidth?: number;
  displayHeight?: number;
  cols: number;
  rows: number;
  frames: number;
};
type DraftBlock = {
  id: string;
  type: DraftBlockType;
  alignment?: string;
  level?: number;
  language?: string;
  image?: unknown;
  imageObjectUrl?: string;
  video?: string;
  videoObjectUrl?: string;
  playback?: string;
  storyboard?: VideoStoryboard;
  mimeType?: string;
  alt?: string;
  aspectRatio?: { width: number; height: number };
  height?: number;
  url?: string;
  label?: string;
  title?: string;
  description?: string;
  tex?: string;
  postRef?: { uri: string; cid: string };
};

// Videos upload directly from the browser to R2 using a short-lived presigned
// URL. This avoids sending large request bodies through the Worker proxy and
// avoids the PDS blob-size limit. The Worker only prepares and verifies uploads.
const VIDEO_MAX_BYTES = 1 * 1024 * 1024 * 1024;
async function uploadAuthorVideo(file: File): Promise<{ url: string; mimeType: string }> {
  if (file.size <= 0 || file.size > VIDEO_MAX_BYTES) {
    throw new Error('Video must be larger than zero and no larger than 1 GB.');
  }
  const mimeType = (file.type || 'video/mp4').split(';')[0].trim().toLowerCase();
  const activeSession = requireSession();
  const prepare = await siteApiFetch('/api/video/upload-url', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ did: activeSession.did, mimeType, size: file.size }),
  });
  const prepared = await prepare.json().catch(() => null) as {
    uploadUrl?: unknown;
    key?: unknown;
    error?: string;
  } | null;
  if (!prepare.ok || typeof prepared?.uploadUrl !== 'string' || typeof prepared.key !== 'string') {
    throw new Error(prepared?.error || `Could not prepare video upload (${prepare.status}).`);
  }

  const upload = await fetch(prepared.uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': mimeType },
    body: file,
  });
  if (!upload.ok) throw new Error(`R2 video upload failed (${upload.status}).`);

  const complete = await siteApiFetch('/api/video/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ did: activeSession.did, key: prepared.key }),
  });
  const result = await complete.json().catch(() => null) as {
    url?: unknown;
    mimeType?: unknown;
    error?: string;
  } | null;
  if (!complete.ok || typeof result?.url !== 'string') {
    throw new Error(result?.error || `Could not finalize video upload (${complete.status}).`);
  }
  return {
    url: result.url,
    mimeType: typeof result.mimeType === 'string' ? result.mimeType : mimeType,
  };
}

// Very large or long videos cost too much scrubbing time in the editor —
// those get a plain timeline instead of hover previews.
const STORYBOARD_SKIP_FILE_BYTES = 700 * 1024 * 1024;
const STORYBOARD_SKIP_DURATION_SECONDS = 30 * 60;
const STORYBOARD_TIMEOUT_MS = 120000;

// Scrubs a local video file with a hidden player and paints frames into a
// JPEG sprite grid. Returns null when skipped or the video can't be decoded.
async function generateVideoStoryboard(
  file: Blob,
  onProgress: (done: number, total: number) => void,
  shouldSkip: () => boolean,
): Promise<{ blob: Blob; meta: Omit<VideoStoryboard, 'sprite'> } | null> {
  const url = URL.createObjectURL(file);
  try {
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    video.src = url;
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error('Could not read the video for previews.'));
    });
    const duration = video.duration;
    if (!Number.isFinite(duration) || duration <= 0) return null;
    // Aim for one preview frame per second. Keep a frame cap so
    // long videos don't create impractically large sprite canvases.
    const frames = Math.max(2, Math.min(500, Math.ceil(duration)));
    const interval = duration / frames;
    // Capture at 2× the tooltip size so previews stay sharp on HiDPI screens.
    // Height is forced even, keeping the display size an exact integer half.
    const displayWidth = 160;
    const width = displayWidth * 2;
    const height = Math.max(2, Math.round(width * (video.videoHeight || 9) / (video.videoWidth || 16) / 2) * 2);
    const displayHeight = height / 2;
    const cols = Math.min(frames, 10);
    const rows = Math.ceil(frames / cols);
    const canvas = document.createElement('canvas');
    canvas.width = width * cols;
    canvas.height = height * rows;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const deadline = Date.now() + STORYBOARD_TIMEOUT_MS;
    const seekTo = (time: number) => new Promise<void>((resolve) => {
      const finish = () => {
        video.removeEventListener('seeked', finish);
        clearTimeout(fallback);
        resolve();
      };
      const fallback = window.setTimeout(finish, 3000);
      video.addEventListener('seeked', finish);
      video.currentTime = time;
    });
    for (let index = 0; index < frames; index++) {
      if (shouldSkip() || Date.now() > deadline) return null;
      await seekTo(Math.max(0, Math.min(duration - 0.05, interval * (index + 0.5))));
      try {
        ctx.drawImage(video, (index % cols) * width, Math.floor(index / cols) * height, width, height);
      } catch { return null; }
      onProgress(index + 1, frames);
    }
    // Higher-resolution cells need a higher JPEG quality to stay crisp, but
    // long videos can produce very large sheets. Step down only when needed to
    // stay comfortably below the worker's 3 MiB sprite limit.
    const encodeSprite = (quality: number) => new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
    let blob: Blob | null = null;
    for (const quality of [0.86, 0.78, 0.68, 0.58]) {
      blob = await encodeSprite(quality);
      if (!blob) return null;
      if (blob.size <= 2.8 * 1024 * 1024) break;
    }
    if (!blob || blob.size > 3 * 1024 * 1024) return null;
    // ATProto record values have no float type — the interval is stored as
    // integer milliseconds, and the player converts back to seconds.
    return { blob, meta: { interval: Math.round(interval * 1000), width, height, displayWidth, displayHeight, cols, rows, frames } };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Uploads the finished sprite next to the video and returns the storyboard
// metadata that gets serialized into the document.
async function uploadVideoStoryboard(videoUrl: string, blob: Blob, meta: Omit<VideoStoryboard, 'sprite'>): Promise<VideoStoryboard | null> {
  let videoKey = '';
  try {
    videoKey = new URL(videoUrl).pathname.replace(/^\/+/, '');
  } catch { return null; }
  if (!videoKey.startsWith('video/')) return null;
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('Could not read the preview sprite.'));
    reader.readAsDataURL(blob);
  });
  const activeSession = requireSession();
  const response = await siteApiFetch('/api/video/storyboard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ did: activeSession.did, videoKey, sprite: dataUrl }),
  });
  const result = await response.json().catch(() => null) as { url?: unknown; error?: string } | null;
  if (!response.ok || typeof result?.url !== 'string') {
    throw new Error(result?.error || `Could not store the timeline previews (${response.status}).`);
  }
  return { ...meta, sprite: result.url };
}

// Serialize a contenteditable element into plaintext + pub.leaflet.richtext.facet facets.
function serializeEditable(root: HTMLElement): { plaintext: string; facets: DraftFacet[] } {
  const encoder = new TextEncoder();
  let plaintext = '';
  const facets: DraftFacet[] = [];
  const byteLength = () => encoder.encode(plaintext).length;
  const featuresFor = (element: HTMLElement): DraftFacetFeature[] => {
    switch (element.tagName) {
      case 'B': case 'STRONG': return [{ $type: `${LEAFLET_FACET}#bold` }];
      case 'I': case 'EM': return [{ $type: `${LEAFLET_FACET}#italic` }];
      case 'U': case 'INS': return [{ $type: `${LEAFLET_FACET}#underline` }];
      case 'S': case 'STRIKE': case 'DEL': return [{ $type: `${LEAFLET_FACET}#strikethrough` }];
      case 'CODE': return [{ $type: `${LEAFLET_FACET}#code` }];
      case 'MARK': return [{ $type: `${LEAFLET_FACET}#highlight` }];
      case 'A': {
        const mentionDid = element.getAttribute('data-mention-did');
        if (mentionDid && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(mentionDid)) {
          return [{ $type: `${LEAFLET_FACET}#didMention`, did: mentionDid }];
        }
        const href = element.getAttribute('href');
        return href ? [{ $type: `${LEAFLET_FACET}#link`, uri: href }] : [];
      }
      default: return [];
    }
  };
  const walk = (node: Node, active: DraftFacetFeature[]) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent || '';
      if (!text) return;
      const byteStart = byteLength();
      plaintext += text;
      const byteEnd = byteLength();
      if (active.length && byteEnd > byteStart) {
        facets.push({ index: { byteStart, byteEnd }, features: [...active] });
      }
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    if (node.tagName === 'BR') { plaintext += '\n'; return; }
    const isContainer = node.tagName === 'DIV' || node.tagName === 'P';
    if (isContainer && plaintext && !plaintext.endsWith('\n')) plaintext += '\n';
    const added = featuresFor(node);
    const next = added.length ? [...active, ...added] : active;
    node.childNodes.forEach((child) => walk(child, next));
    if (isContainer && plaintext && !plaintext.endsWith('\n')) plaintext += '\n';
  };
  root.childNodes.forEach((child) => walk(child, []));
  return { plaintext, facets };
}

// Render plaintext + leaflet facets to escaped HTML for the preview.
function richTextToHtml(plaintext: string, facets?: DraftFacet[]): string {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bytes = encoder.encode(plaintext);
  const boundaries = new Set<number>([0, bytes.length]);
  const valid: DraftFacet[] = [];
  for (const facet of facets || []) {
    const { byteStart, byteEnd } = facet?.index || {};
    if (!Number.isInteger(byteStart) || !Number.isInteger(byteEnd)
      || byteStart < 0 || byteEnd <= byteStart || byteEnd > bytes.length
      || !Array.isArray(facet.features)) continue;
    valid.push(facet);
    boundaries.add(byteStart);
    boundaries.add(byteEnd);
  }
  const order = [...boundaries].sort((a, b) => a - b);
  let html = '';
  for (let index = 0; index + 1 < order.length; index += 1) {
    const start = order[index];
    const end = order[index + 1];
    let segment = draftEscapeHtml(decoder.decode(bytes.slice(start, end))).replace(/\n/g, '<br>');
    const active = new Set<string>();
    let link: string | undefined;
    let mentionDid: string | undefined;
    for (const facet of valid) {
      if (facet.index.byteStart <= start && facet.index.byteEnd >= end) {
        for (const feature of facet.features) {
          active.add(feature.$type);
          if (feature.$type === `${LEAFLET_FACET}#link` && typeof feature.uri === 'string') link = feature.uri;
          if (feature.$type === `${LEAFLET_FACET}#didMention` && typeof feature.did === 'string') mentionDid = feature.did;
        }
      }
    }
    if (active.has(`${LEAFLET_FACET}#bold`)) segment = `<strong>${segment}</strong>`;
    if (active.has(`${LEAFLET_FACET}#italic`)) segment = `<em>${segment}</em>`;
    if (active.has(`${LEAFLET_FACET}#underline`)) segment = `<u>${segment}</u>`;
    if (active.has(`${LEAFLET_FACET}#strikethrough`)) segment = `<s>${segment}</s>`;
    if (active.has(`${LEAFLET_FACET}#highlight`)) segment = `<mark>${segment}</mark>`;
    if (active.has(`${LEAFLET_FACET}#code`)) segment = `<code>${segment}</code>`;
    if (mentionDid) segment = `<a class="prose-mention draft-mention" href="/user/${draftEscapeHtml(mentionDid)}" data-mention-did="${draftEscapeHtml(mentionDid)}" contenteditable="false">${segment}</a>`;
    else if (link) segment = `<a href="${draftEscapeHtml(link)}" target="_blank" rel="noopener">${segment}</a>`;
    html += segment;
  }
  return html;
}

const DRAFT_TEXT_TYPES: DraftBlockType[] = ['text', 'header', 'blockquote', 'code'];
const draftBlockLabel: Record<DraftBlockType, string> = {
  text: 'Write something…',
  header: 'Heading',
  blockquote: 'Quote',
  code: 'Code',
  unorderedList: 'List item',
  orderedList: 'List item',
  horizontalRule: '',
  image: '',
  video: '',
  button: '',
  website: '',
  bskyPost: '',
  math: '',
  embed: '',
};

// Video blocks round-trip as pub.leaflet.blocks.iframe; on reload those pointing
// at a /video/ path or a video file extension map back to the editor's video
// block, and every other iframe URL hydrates as a website embed.
function isVideoEmbedUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    return url.pathname.startsWith('/video/') || /\.(mp4|webm|mov|m4v|ogv|mpg|3gp|3g2)$/i.test(url.pathname);
  } catch { return false; }
}

function draftBlockFromLeaflet(block: Record<string, unknown>, alignment?: string): DraftBlock | undefined {
  const type = typeof block.$type === 'string' ? block.$type.split('.').pop() || '' : '';
  const base: DraftBlock = { id: crypto.randomUUID(), type: 'text' };
  if (alignment && /^#textAlign(Left|Center|Right|Justify)$/.test(alignment)) base.alignment = alignment;
  switch (type) {
    case 'text': case 'blockquote': case 'math': case 'button': case 'website':
    case 'bskyPost': case 'horizontalRule': case 'unorderedList': case 'orderedList':
      break;
    case 'header': base.level = Number.isInteger(block.level) ? Math.min(6, Math.max(1, block.level as number)) : 2; break;
    case 'code': base.language = typeof block.language === 'string' ? block.language : ''; break;
    case 'image': {
      base.image = block.image;
      base.alt = typeof block.alt === 'string' ? block.alt : '';
      const ratio = block.aspectRatio as { width?: unknown; height?: unknown } | undefined;
      if (Number.isInteger(ratio?.width) && Number.isInteger(ratio?.height) && (ratio!.width as number) > 0) {
        base.aspectRatio = { width: ratio!.width as number, height: ratio!.height as number };
      }
      base.type = 'image';
      return base;
    }
    // pub.leaflet.blocks.iframe — uploaded videos hydrate back into video
    // blocks; everything else becomes a generic website embed.
    case 'iframe': {
      const url = typeof block.url === 'string' ? block.url : '';
      const ratio = block.aspectRatio as { width?: unknown; height?: unknown } | undefined;
      const validRatio = Number.isInteger(ratio?.width) && Number.isInteger(ratio?.height) && (ratio!.width as number) > 0
        ? { width: ratio!.width as number, height: ratio!.height as number }
        : undefined;
      if (isVideoEmbedUrl(url)) {
        base.video = url;
        base.videoObjectUrl = url;
        base.alt = typeof block.title === 'string' && block.title !== 'Embedded video' ? block.title : '';
        if (validRatio) base.aspectRatio = validRatio;
        base.playback = block.playback === 'controls' ? 'controls' : 'autoplay';
        const sb = block.storyboard as Record<string, unknown> | undefined;
        if (sb && typeof sb.sprite === 'string'
          && [sb.interval, sb.width, sb.height, sb.cols, sb.rows, sb.frames].every((value) => typeof value === 'number' && value > 0)) {
          base.storyboard = {
            sprite: sb.sprite,
            interval: sb.interval as number,
            width: sb.width as number,
            height: sb.height as number,
            displayWidth: Number.isInteger(sb.displayWidth) && (sb.displayWidth as number) > 0 && (sb.displayWidth as number) <= (sb.width as number) ? sb.displayWidth as number : undefined,
            displayHeight: Number.isInteger(sb.displayHeight) && (sb.displayHeight as number) > 0 && (sb.displayHeight as number) <= (sb.height as number) ? sb.displayHeight as number : undefined,
            cols: sb.cols as number,
            rows: sb.rows as number,
            frames: sb.frames as number,
          };
        }
        base.type = 'video';
        return base;
      }
      if (!url) return undefined;
      base.url = url;
      base.title = typeof block.title === 'string' && block.title !== 'Embedded website' ? block.title : '';
      if (Number.isInteger(block.height) && (block.height as number) >= 16 && (block.height as number) <= 1600) {
        base.height = block.height as number;
      }
      if (validRatio) base.aspectRatio = validRatio;
      base.type = 'embed';
      return base;
    }
    default: return undefined;
  }
  base.type = type as DraftBlockType;
  if (type === 'math') base.tex = typeof block.tex === 'string' ? block.tex : '';
  if (type === 'button') {
    base.label = typeof block.text === 'string' ? block.text : '';
    base.url = typeof block.url === 'string' ? block.url : '';
  }
  if (type === 'website') {
    base.url = typeof block.src === 'string' ? block.src : '';
    base.title = typeof block.title === 'string' ? block.title : '';
    base.description = typeof block.description === 'string' ? block.description : '';
  }
  if (type === 'bskyPost') {
    const ref = block.postRef as { uri?: unknown; cid?: unknown } | undefined;
    if (typeof ref?.uri === 'string' && typeof ref?.cid === 'string') {
      base.postRef = { uri: ref.uri, cid: ref.cid };
      base.url = ref.uri;
    }
  }
  return base;
}

export async function loadDraftListPage(did: string) {
  if (!accountPage) return;
  const section = accountPage.querySelector<HTMLElement>('[data-draft-list]');
  if (!section || section.dataset.draftLoaded === did) return;
  section.dataset.draftLoaded = did;
  const list = section.querySelector<HTMLElement>('[data-drafts-list]');
  const status = section.querySelector<HTMLElement>('[data-drafts-status]');
  const newButton = section.querySelector<HTMLButtonElement>('[data-draft-new]');
  const gate = accountPage.querySelector<HTMLElement>('[data-draft-gate]');
  if (!list || !status) return;

  newButton?.addEventListener('click', () => {
    window.location.assign(`/account/author/draft/${createTid()}`);
  });

  const showGate = async () => {
    try {
      const authorResponse = await fetch(`/api/authors/check?handle=${encodeURIComponent(did)}`, { cache: 'no-store' });
      const authorResult = authorResponse.ok
        ? await authorResponse.json() as { isAuthor?: unknown }
        : null;
      if (authorResult?.isAuthor === false) {
        section.hidden = true;
        if (gate) gate.hidden = false;
        return true;
      }
    } catch { /* fall through to the generic error */ }
    return false;
  };

  try {
    const query = new URLSearchParams({ repo: did, collection: DRAFT_COLLECTION, limit: '100' });
    const postsQuery = new URLSearchParams({ repo: did, collection: 'pub.leaflet.document', limit: '100' });
    const [response, postsResponse] = await Promise.all([
      repoRequest(`com.atproto.repo.listRecords?${query}`),
      // Leaflet documents predate the draft collection — list them too so they
      // can be imported for editing.
      repoRequest(`com.atproto.repo.listRecords?${postsQuery}`).catch(() => undefined),
    ]);
    const payload = await response.json() as {
      records?: Array<{ uri?: unknown; value?: Record<string, unknown> }>;
    };
    const postsPayload = postsResponse?.ok
      ? await postsResponse.json() as { records?: Array<{ uri?: unknown; value?: Record<string, unknown> }> }
      : { records: [] };
    if (session?.did !== did) return;
    const drafts = (payload.records || []).flatMap((record) => {
      if (typeof record.uri !== 'string' || !record.value || typeof record.value !== 'object') return [];
      const value = record.value;
      let rkey: string;
      try { rkey = recordKeyFromUri(record.uri); } catch { return []; }
      const doc = value.document as Record<string, unknown> | undefined;
      const title = (typeof value.title === 'string' && value.title.trim() ? value.title.trim() : '')
        || (typeof doc?.title === 'string' && doc.title.trim() ? doc.title.trim() : 'Untitled');
      const updatedAt = typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
        ? value.updatedAt
        : typeof value.createdAt === 'string' ? value.createdAt : '';
      const publishedUri = typeof value.publishedUri === 'string' ? value.publishedUri : '';
      const postUri = typeof value.postUri === 'string' ? value.postUri : '';
      const publishedAt = typeof value.publishedAt === 'string' && Number.isFinite(Date.parse(value.publishedAt))
        ? value.publishedAt
        : '';
      return [{ uri: record.uri, rkey, title, updatedAt, published: Boolean(publishedUri || postUri), publishedUri, publishedAt }];
    }).sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    const draftedUris = new Set(drafts.map((draft) => draft.publishedUri).filter(Boolean));
    const posts = (postsPayload.records || []).flatMap((record) => {
      if (typeof record.uri !== 'string' || !record.value || typeof record.value !== 'object') return [];
      // Drafts that already point at this post are listed above as drafts.
      if (draftedUris.has(record.uri)) return [];
      const value = record.value;
      const title = typeof value.title === 'string' && value.title.trim() ? value.title.trim() : 'Untitled';
      const publishedAt = typeof value.publishedAt === 'string' && Number.isFinite(Date.parse(value.publishedAt))
        ? value.publishedAt : '';
      return [{ uri: record.uri, title, publishedAt, value }];
    }).sort((a, b) => (Date.parse(b.publishedAt) || 0) - (Date.parse(a.publishedAt) || 0));

    const publishedBadge = (label = 'Published') => {
      const badge = document.createElement('span');
      badge.className = 'draft-list__badge';
      badge.textContent = label;
      return badge;
    };
    const isFuture = (iso: string) => Date.parse(iso) > Date.now();

    list.replaceChildren();
    for (const draft of drafts) {
      const item = document.createElement('li');
      item.className = 'draft-list__item';
      const link = document.createElement('a');
      link.href = `/account/author/draft/${encodeURIComponent(draft.rkey)}`;
      const title = document.createElement('span');
      title.className = 'draft-list__title';
      title.textContent = draft.title;
      const meta = document.createElement('span');
      meta.className = 'draft-list__meta';
      meta.textContent = draft.updatedAt
        ? `Updated ${new Date(draft.updatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`
        : 'Draft';
      if (draft.published) meta.prepend(publishedBadge(draft.publishedAt && isFuture(draft.publishedAt) ? 'Scheduled' : 'Published'), ' ');
      link.append(title, meta);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'auth-signout';
      remove.textContent = 'Delete';
      remove.addEventListener('click', async () => {
        if (!window.confirm(`Delete the draft “${draft.title}”?`)) return;
        remove.disabled = true;
        try {
          await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection: DRAFT_COLLECTION, rkey: draft.rkey });
          try { localStorage.removeItem(`cc:draft-backup:${did}:${draft.rkey}`); } catch {}
          item.remove();
          if (!list.children.length) status.textContent = 'You have no drafts yet.';
        } catch (error) {
          status.textContent = errorMessage(error);
          remove.disabled = false;
        }
      });
      item.append(link, remove);
      list.append(item);
    }
    for (const post of posts) {
      const item = document.createElement('li');
      item.className = 'draft-list__item';
      const link = document.createElement('a');
      link.href = '#';
      const title = document.createElement('span');
      title.className = 'draft-list__title';
      title.textContent = post.title;
      const meta = document.createElement('span');
      meta.className = 'draft-list__meta';
      const postScheduled = post.publishedAt && isFuture(post.publishedAt);
      meta.textContent = post.publishedAt
        ? `${postScheduled ? 'Scheduled for' : 'Published'} ${new Date(post.publishedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: postScheduled ? 'short' : undefined })}`
        : 'Published post';
      meta.prepend(publishedBadge(postScheduled ? 'Scheduled' : 'Published'), ' ');
      link.append(title, meta);
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'auth-signout';
      edit.textContent = 'Edit';
      const editPost = async () => {
        edit.disabled = true;
        link.removeAttribute('href');
        status.textContent = `Preparing “${post.title}” for editing…`;
        try {
          // Wrap the published Leaflet document in a draft record so the editor
          // can load it; the draft remembers which post it came from.
          const rkey = createTid();
          const now = new Date().toISOString();
          await repoRequest('com.atproto.repo.putRecord', {
            repo: did,
            collection: DRAFT_COLLECTION,
            rkey,
            record: {
              $type: DRAFT_COLLECTION,
              createdAt: now,
              updatedAt: now,
              title: post.title,
              publishedUri: post.uri,
              ...(post.publishedAt ? { publishedAt: post.publishedAt } : {}),
              document: post.value,
            },
          });
          window.location.assign(`/account/author/draft/${encodeURIComponent(rkey)}`);
        } catch (error) {
          status.textContent = errorMessage(error);
          edit.disabled = false;
        }
      };
      edit.addEventListener('click', () => { void editPost(); });
      link.addEventListener('click', (event) => { event.preventDefault(); void editPost(); });
      item.append(link, edit);
      list.append(item);
    }
    status.textContent = drafts.length || posts.length
      ? ''
      : 'You have no drafts yet. Start a new one.';
  } catch (error) {
    if (session?.did !== did) return;
    if (await showGate()) return;
    status.textContent = errorMessage(error);
  }
}

// Re-entering the draft editor installs a fresh document-level listener; abort
// the previous one so stale sessions don't accumulate.
let draftSpellAbort: AbortController | undefined;

export async function loadDraftEditor(did: string) {
  if (!accountPage) return;
  const page = accountPage.querySelector<HTMLElement>('[data-draft-editor]');
  if (!page || page.dataset.draftLoaded === did) return;
  page.dataset.draftLoaded = did;
  const rkey = page.dataset.draftRkey || '';
  if (!/^[a-zA-Z0-9._~:-]+$/.test(rkey)) return;
  const blocksEl = page.querySelector<HTMLElement>('[data-draft-blocks]');
  const previewEl = page.querySelector<HTMLElement>('[data-draft-preview]');
  const statusEl = page.querySelector<HTMLElement>('[data-draft-status]');
  const workspace = page.querySelector<HTMLElement>('[data-draft-workspace]');
  const gate = page.querySelector<HTMLElement>('[data-draft-gate]');
  const toolbar = page.querySelector<HTMLElement>('[data-draft-toolbar]');
  const saveButton = page.querySelector<HTMLButtonElement>('[data-draft-save]');
  const deleteButton = page.querySelector<HTMLButtonElement>('[data-draft-delete]');
  const publishButton = page.querySelector<HTMLButtonElement>('[data-draft-publish]');
  const publishedLink = page.querySelector<HTMLAnchorElement>('[data-draft-published-link]');
  const previewLinkButton = page.querySelector<HTMLButtonElement>('[data-draft-preview-link]');
  previewLinkButton?.addEventListener('click', async () => {
    // Draft records are public on the author's repo; this link renders the
    // unpublished draft on the site (noindexed) for anyone you share it with.
    const url = `${window.location.origin}/preview/draft/${encodeURIComponent(did)}/${encodeURIComponent(rkey)}`;
    try {
      await navigator.clipboard.writeText(url);
      const label = previewLinkButton.innerHTML;
      previewLinkButton.innerHTML = '<i class="fa-solid fa-check" aria-hidden="true"></i> Copied';
      window.setTimeout(() => { previewLinkButton.innerHTML = label; }, 2000);
    } catch {
      window.prompt('Copy the draft preview link', url);
    }
  });
  const metaForm = page.querySelector<HTMLElement>('.draft-editor__meta');
  const settingsButton = page.querySelector<HTMLButtonElement>('[data-draft-settings]');
  const settingsPanel = page.querySelector<HTMLDetailsElement>('[data-draft-settings-panel]');
  const importButton = page.querySelector<HTMLButtonElement>('[data-draft-import]');
  const importInput = page.querySelector<HTMLInputElement>('[data-draft-import-file]');
  settingsButton?.addEventListener('click', () => {
    if (!settingsPanel) return;
    settingsPanel.open = !settingsPanel.open;
    settingsButton.setAttribute('aria-expanded', String(settingsPanel.open));
  });
  if (!blocksEl || !previewEl || !statusEl || !workspace || !toolbar || !saveButton || !deleteButton || !publishButton || !metaForm) return;
  const titleInput = metaForm.querySelector<HTMLInputElement>('[data-draft-field="title"]')!;
  const descriptionInput = metaForm.querySelector<HTMLTextAreaElement>('[data-draft-field="description"]')!;
  const tagsInput = metaForm.querySelector<HTMLTextAreaElement>('[data-draft-field="tags"]')!;
  const publicationInput = metaForm.querySelector<HTMLSelectElement>('[data-draft-field="publication"]')!;
  const coverInput = metaForm.querySelector<HTMLInputElement>('[data-draft-field="cover"]')!;
  const coverPreview = metaForm.querySelector<HTMLImageElement>('[data-draft-cover-preview]');
  const coverRemoveInput = metaForm.querySelector<HTMLInputElement>('[data-draft-field="coverRemove"]')!;
  const sourcesInput = metaForm.querySelector<HTMLTextAreaElement>('[data-draft-field="sources"]')!;
  const backlinkInput = metaForm.querySelector<HTMLInputElement>('[data-draft-field="backlink"]')!;
  const coauthorsInput = metaForm.querySelector<HTMLInputElement>('[data-draft-field="coauthors"]');
  const coauthorTokens = () => (coauthorsInput?.value || '')
    .split(',')
    .map((token) => token.trim().replace(/^@/, ''))
    .filter(Boolean)
    .slice(0, 8);
  // Handles resolve through the public bsky API; DIDs pass through.
  const resolveCoauthorDids = async () => {
    const dids: string[] = [];
    for (const token of coauthorTokens()) {
      if (/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(token)) {
        if (token !== did && !dids.includes(token)) dids.push(token);
        continue;
      }
      if (!/^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(token)) {
        throw new Error(`“${token}” is not a handle or a DID.`);
      }
      const res = await fetch(`https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(token)}`);
      const data = await res.json().catch(() => ({})) as { did?: unknown };
      if (!res.ok || typeof data.did !== 'string') {
        throw new Error(`Could not resolve the co-author “${token}”.`);
      }
      if (data.did !== did && !dids.includes(data.did)) dids.push(data.did);
    }
    return dids;
  };

  const state = {
    blocks: [] as DraftBlock[],
    blockElements: new Map<string, HTMLElement>(),
    createdAt: undefined as string | undefined,
    cover: undefined as unknown,
    coverObjectUrl: undefined as string | undefined,
    version: 0,
    savedVersion: -1,
    syncing: false,
    exists: false,
    publishedUri: undefined as string | undefined,
    publishedAt: undefined as string | undefined,
    postUri: undefined as string | undefined,
    metadataExisted: false,
    metadataCreatedAt: undefined as string | undefined,
  };

  // R2 cleanup: removing or replacing a video only queues deletion. The object
  // is deleted once the draft syncs — or, if the live published story still
  // references it, once a publish/update removes that reference too.
  const pendingVideoDeletions = new Set<string>();
  const publishedVideoUrls = new Set<string>();
  const collectVideoUrls = (node: unknown, output = new Set<string>()): Set<string> => {
    if (Array.isArray(node)) {
      node.forEach((child) => collectVideoUrls(child, output));
      return output;
    }
    if (!node || typeof node !== 'object') return output;
    const record = node as Record<string, unknown>;
    if (record.$type === 'pub.leaflet.blocks.iframe' && typeof record.url === 'string' && isVideoEmbedUrl(record.url)) {
      output.add(record.url);
    }
    Object.values(record).forEach((child) => collectVideoUrls(child, output));
    return output;
  };
  const currentVideoUrls = () => new Set(state.blocks.map((block) => block.video).filter((url): url is string => typeof url === 'string' && url.length > 0));
  const videoKeyFromUrl = (url: string) => {
    try {
      const key = new URL(url).pathname.replace(/^\/+/, '');
      return key.startsWith(`video/${did}/`) && key.length <= 300 && !/[^A-Za-z0-9/_.:%-]/.test(key) ? key : '';
    } catch { return ''; }
  };
  const queueVideoDeletion = (url?: string) => {
    if (url && videoKeyFromUrl(url)) pendingVideoDeletions.add(url);
  };
  const deleteVideoUrl = async (url: string) => {
    const key = videoKeyFromUrl(url);
    if (!key) return;
    const response = await siteApiFetch('/api/video/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ did, key }),
    });
    if (!response.ok) throw new Error(`Could not delete video storage (${response.status}).`);
  };
  const cleanupDraftVideoDeletions = async () => {
    const current = currentVideoUrls();
    for (const url of [...pendingVideoDeletions]) {
      if (current.has(url)) {
        pendingVideoDeletions.delete(url);
        continue;
      }
      // A published story may still use this object until the author updates it.
      if (publishedVideoUrls.has(url)) continue;
      try {
        await deleteVideoUrl(url);
        pendingVideoDeletions.delete(url);
      } catch { /* Retry on the next sync. */ }
    }
  };
  const cleanupPublishedVideoDeletions = async (priorPublishedVideos: Set<string>) => {
    const current = currentVideoUrls();
    publishedVideoUrls.clear();
    current.forEach((url) => publishedVideoUrls.add(url));
    const candidates = new Set([...pendingVideoDeletions, ...priorPublishedVideos]);
    for (const url of candidates) {
      if (current.has(url)) {
        pendingVideoDeletions.delete(url);
        continue;
      }
      try {
        await deleteVideoUrl(url);
        pendingVideoDeletions.delete(url);
      } catch { /* Storage cleanup must never fail a publish. */ }
    }
  };

  // Local backup: unsynced changes are mirrored to localStorage so losing the
  // session (expired app-password sign-in, closed tab, dead connection) never
  // loses writing. A successful sync clears it; on the next load a backup
  // newer than the PDS record is restored and synced once signed in again.
  const backupKey = `cc:draft-backup:${did}:${rkey}`;
  const writeBackup = () => {
    try {
      const draftDocument = serializeDraft();
      const draftSourceList = draftSources();
      const draftBacklinkValue = draftBacklink();
      localStorage.setItem(backupKey, JSON.stringify({
        savedAt: Date.now(),
        record: {
          $type: DRAFT_COLLECTION,
          createdAt: state.createdAt,
          updatedAt: new Date().toISOString(),
          title: draftDocument.title,
          ...(typeof draftDocument.description === 'string' ? { description: draftDocument.description } : {}),
          ...(draftSourceList.length ? { sources: draftSourceList } : {}),
          ...(draftBacklinkValue ? { backlink: draftBacklinkValue } : {}),
          ...(state.publishedUri ? { publishedUri: state.publishedUri } : {}),
          ...(state.postUri ? { postUri: state.postUri } : {}),
          ...(state.publishedAt ? { publishedAt: state.publishedAt } : {}),
          ...(coauthorTokens().length ? { coauthors: coauthorTokens() } : {}),
          document: draftDocument,
        },
      }));
    } catch { /* A draft that can't serialize yet isn't worth backing up. */ }
  };
  const loadBackup = (): { savedAt: number; record: Record<string, unknown> } | undefined => {
    try {
      const parsed = JSON.parse(localStorage.getItem(backupKey) || 'null') as { savedAt?: unknown; record?: unknown } | null;
      if (!parsed || typeof parsed.savedAt !== 'number' || !parsed.record || typeof parsed.record !== 'object') return undefined;
      return { savedAt: parsed.savedAt, record: parsed.record as Record<string, unknown> };
    } catch { return undefined; }
  };
  const clearBackup = () => { try { localStorage.removeItem(backupKey); } catch {} };
  let backupTimer: number | undefined;
  const queueBackup = () => {
    if (backupTimer) window.clearTimeout(backupTimer);
    backupTimer = window.setTimeout(writeBackup, 1000);
  };

  const markDirty = () => { state.version += 1; queueBackup(); };

  const currentBlockElement = (): HTMLElement | undefined => {
    const node = window.getSelection()?.anchorNode;
    const element = node instanceof HTMLElement ? node : node?.parentElement;
    return element?.closest<HTMLElement>('[data-block-id]') ?? undefined;
  };
  const blockFor = (element: HTMLElement) => state.blocks.find((block) => block.id === element.dataset.blockId);

  const serializeBlock = (block: DraftBlock, element: HTMLElement): Record<string, unknown> | undefined => {
    const editable = element.querySelector<HTMLElement>('.draft-block__editable');
    switch (block.type) {
      case 'text': case 'blockquote': {
        const { plaintext, facets } = editable ? serializeEditable(editable) : { plaintext: '', facets: [] };
        const out: Record<string, unknown> = { $type: `pub.leaflet.blocks.${block.type}`, plaintext };
        if (facets.length) out.facets = facets;
        return out;
      }
      case 'header': {
        const { plaintext, facets } = editable ? serializeEditable(editable) : { plaintext: '', facets: [] };
        const out: Record<string, unknown> = { $type: 'pub.leaflet.blocks.header', level: block.level || 2, plaintext };
        if (facets.length) out.facets = facets;
        return out;
      }
      case 'code': {
        const out: Record<string, unknown> = { $type: 'pub.leaflet.blocks.code', plaintext: editable?.textContent || '' };
        const language = element.querySelector<HTMLInputElement>('[data-field="language"]')?.value.trim();
        if (language) out.language = language;
        return out;
      }
      case 'unorderedList': case 'orderedList': {
        const rows = [...element.querySelectorAll<HTMLElement>('.draft-block__item-editable')];
        const children = rows.map((row) => {
          const { plaintext, facets } = serializeEditable(row);
          const content: Record<string, unknown> = { $type: 'pub.leaflet.blocks.text', plaintext };
          if (facets.length) content.facets = facets;
          return { content };
        }).filter((item) => (item.content.plaintext as string).trim().length > 0);
        if (!children.length) return undefined;
        const out: Record<string, unknown> = { $type: `pub.leaflet.blocks.${block.type}`, children };
        if (block.type === 'orderedList' && block.level) out.startIndex = block.level;
        return out;
      }
      case 'horizontalRule': return { $type: 'pub.leaflet.blocks.horizontalRule' };
      case 'image': {
        if (!block.image || !block.aspectRatio) return undefined;
        const alt = element.querySelector<HTMLInputElement>('[data-field="alt"]')?.value.trim();
        const out: Record<string, unknown> = {
          $type: 'pub.leaflet.blocks.image',
          image: block.image,
          aspectRatio: block.aspectRatio,
        };
        if (alt) out.alt = alt;
        return out;
      }
      case 'video': {
        if (!block.video) return undefined;
        const alt = element.querySelector<HTMLInputElement>('[data-field="alt"]')?.value.trim();
        const out: Record<string, unknown> = { $type: 'pub.leaflet.blocks.iframe', url: block.video };
        if (block.aspectRatio) out.aspectRatio = block.aspectRatio;
        out.title = alt || 'Embedded video';
        const playback = element.querySelector<HTMLSelectElement>('[data-field="playback"]')?.value || block.playback || 'autoplay';
        out.playback = playback === 'controls' ? 'controls' : 'autoplay';
        if (block.storyboard) {
          // Migrate any storyboard generated before intervals moved from
          // seconds to integer milliseconds; ATProto rejects floats. Legacy
          // intervals are always well under 30s, while millisecond intervals
          // below 30ms are not useful for hover previews.
          const interval = block.storyboard.interval <= 30
            ? Math.round(block.storyboard.interval * 1000)
            : Math.round(block.storyboard.interval);
          block.storyboard = { ...block.storyboard, interval };
          out.storyboard = block.storyboard;
        }
        return out;
      }
      case 'button': {
        const label = element.querySelector<HTMLInputElement>('[data-field="label"]')?.value.trim() || '';
        const url = element.querySelector<HTMLInputElement>('[data-field="url"]')?.value.trim() || '';
        if (!label || !url) return undefined;
        return { $type: 'pub.leaflet.blocks.button', text: label, url };
      }
      case 'embed': {
        const url = element.querySelector<HTMLInputElement>('[data-field="url"]')?.value.trim() || block.url || '';
        if (!url) return undefined;
        const out: Record<string, unknown> = {
          $type: 'pub.leaflet.blocks.iframe',
          url,
          title: element.querySelector<HTMLInputElement>('[data-field="title"]')?.value.trim() || 'Embedded website',
        };
        const height = Number(element.querySelector<HTMLInputElement>('[data-field="height"]')?.value);
        if (Number.isInteger(height) && height >= 16 && height <= 1600) out.height = height;
        else if (block.aspectRatio) out.aspectRatio = block.aspectRatio;
        return out;
      }
      case 'website': {
        const url = element.querySelector<HTMLInputElement>('[data-field="url"]')?.value.trim() || '';
        if (!url) return undefined;
        const out: Record<string, unknown> = { $type: 'pub.leaflet.blocks.website', src: url };
        const title = element.querySelector<HTMLInputElement>('[data-field="title"]')?.value.trim();
        const description = element.querySelector<HTMLInputElement>('[data-field="description"]')?.value.trim();
        if (title) out.title = title;
        if (description) out.description = description;
        return out;
      }
      case 'bskyPost': {
        if (!block.postRef) return undefined;
        const out: Record<string, unknown> = { $type: 'pub.leaflet.blocks.bskyPost', postRef: block.postRef };
        out.clientHost = 'coffeencode.cc';
        return out;
      }
      case 'math': {
        const tex = element.querySelector<HTMLInputElement>('[data-field="tex"]')?.value.trim() || block.tex || '';
        if (!tex) return undefined;
        return { $type: 'pub.leaflet.blocks.math', tex };
      }
      default: return undefined;
    }
  }

  // Keys of `${block.id}:${input}` for Bluesky post lookups already fired, so
  // a failed or in-flight resolution doesn't retrigger on every preview pass.
  const bskyPreviewResolutions = new Set<string>();

  const renderPreview = () => {
    if (coverPreview) {
      coverPreview.src = state.coverObjectUrl || '';
      coverPreview.hidden = !state.coverObjectUrl;
    }
    const title = titleInput.value.trim();
    const description = descriptionInput.value.trim();
    const parts: string[] = [];
    if (state.coverObjectUrl) parts.push(`<img class="draft-preview__cover" src="${state.coverObjectUrl}" alt="">`);
    parts.push(`<h1 class="draft-preview__title">${draftEscapeHtml(title || 'Untitled')}</h1>`);
    if (description) parts.push(`<p class="draft-preview__description">${draftEscapeHtml(description)}</p>`);
    let body = '';
    for (const block of state.blocks) {
      const element = state.blockElements.get(block.id);
      if (!element) continue;
      const align = block.alignment && block.alignment !== '#textAlignLeft'
        ? ` style="text-align:${block.alignment.slice(10).toLowerCase()}"` : '';
      const editable = element.querySelector<HTMLElement>('.draft-block__editable');
      const rich = () => {
        const { plaintext, facets } = editable ? serializeEditable(editable) : { plaintext: '', facets: [] };
        return richTextToHtml(plaintext, facets);
      };
      switch (block.type) {
        case 'text': body += `<p${align}>${rich()}</p>`; break;
        case 'header': {
          const level = Math.min(3, Math.max(1, block.level || 2));
          body += `<h${level}${align}>${rich()}</h${level}>`;
          break;
        }
        case 'blockquote': body += `<blockquote${align}>${rich()}</blockquote>`; break;
        case 'code': body += `<pre><code>${draftEscapeHtml(editable?.textContent || '')}</code></pre>`; break;
        case 'unorderedList': case 'orderedList': {
          const tag = block.type === 'unorderedList' ? 'ul' : 'ol';
          const rows = [...element.querySelectorAll<HTMLElement>('.draft-block__item-editable')]
            .map((row) => {
              const { plaintext, facets } = serializeEditable(row);
              return `<li>${richTextToHtml(plaintext, facets)}</li>`;
            }).join('');
          body += `<${tag}${align}>${rows}</${tag}>`;
          break;
        }
        case 'horizontalRule': body += '<hr>'; break;
        case 'image': {
          if (!block.imageObjectUrl) break;
          const alt = element.querySelector<HTMLInputElement>('[data-field="alt"]')?.value.trim() || '';
          body += `<figure><img src="${block.imageObjectUrl}" alt="${draftEscapeHtml(alt)}">${alt ? `<figcaption>${draftEscapeHtml(alt)}</figcaption>` : ''}</figure>`;
          break;
        }
        case 'video': {
          const src = block.videoObjectUrl || block.video;
          if (!src) break;
          const alt = element.querySelector<HTMLInputElement>('[data-field="alt"]')?.value.trim() || '';
          const ratio = block.aspectRatio ? ` style="aspect-ratio:${block.aspectRatio.width}/${block.aspectRatio.height}"` : '';
          body += `<figure><video src="${draftEscapeHtml(src)}" controls preload="metadata" playsinline${ratio}></video>${alt ? `<figcaption>${draftEscapeHtml(alt)}</figcaption>` : ''}</figure>`;
          break;
        }
        case 'button': {
          const label = element.querySelector<HTMLInputElement>('[data-field="label"]')?.value.trim() || 'Button';
          const url = element.querySelector<HTMLInputElement>('[data-field="url"]')?.value.trim() || '#';
          body += `<a class="draft-preview__button" href="${draftEscapeHtml(url)}">${draftEscapeHtml(label)}</a><br>`;
          break;
        }
        case 'website': {
          const url = element.querySelector<HTMLInputElement>('[data-field="url"]')?.value.trim() || '#';
          const title = element.querySelector<HTMLInputElement>('[data-field="title"]')?.value.trim() || url;
          const description = element.querySelector<HTMLInputElement>('[data-field="description"]')?.value.trim() || '';
          body += `<a class="draft-preview__card" href="${draftEscapeHtml(url)}"><strong>${draftEscapeHtml(title)}</strong>${description ? `<span>${draftEscapeHtml(description)}</span>` : ''}<span>${draftEscapeHtml(url)}</span></a>`;
          break;
        }
        case 'bskyPost': {
          const url = element.querySelector<HTMLInputElement>('[data-field="url"]')?.value.trim() || block.url || '';
          // The embed endpoint needs the post's DID, which is only known once
          // the input has been resolved to an at:// URI. Resolve handle URLs
          // once per input value in the background and re-render when done.
          const atUri = block.postRef?.uri
            || (/^at:\/\/did:[^/]+\/app\.bsky\.feed\.post\/[^/]+$/.test(url) ? url : '');
          const match = atUri.match(/^at:\/\/(did:[^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/);
          if (match) {
            const embedId = `ccbsky${Math.random().toString(36).slice(2, 10)}`;
            const embedSrc = `https://embed.bsky.app/embed/${match[1]}/app.bsky.feed.post/${match[2]}?colorMode=system&id=${embedId}`;
            body += `<figure class="prose-bsky-embed"><iframe data-bluesky-id="${embedId}" src="${draftEscapeHtml(embedSrc)}" scrolling="no" loading="lazy" title="Embedded Bluesky post" style="border:0;display:block;width:100%;height:220px;overflow:hidden"></iframe></figure>`;
            break;
          }
          const resolveKey = `${block.id}:${url}`;
          if (url && !bskyPreviewResolutions.has(resolveKey)) {
            bskyPreviewResolutions.add(resolveKey);
            resolveBskyPostRef(url)
              .then((ref) => { block.postRef = ref; })
              .catch(() => {})
              .finally(() => queuePreview());
          }
          body += `<div class="draft-preview__embed"><i class="fa-brands fa-bluesky" aria-hidden="true"></i> Bluesky post${url ? ` — ${draftEscapeHtml(url)}` : ''}</div>`;
          break;
        }
        case 'math': {
          const tex = element.querySelector<HTMLInputElement>('[data-field="tex"]')?.value.trim() || '';
          body += `<div class="draft-preview__math">${draftEscapeHtml(tex)}</div>`;
          break;
        }
        case 'embed': {
          const url = element.querySelector<HTMLInputElement>('[data-field="url"]')?.value.trim() || block.url || '';
          if (!url) break;
          const title = element.querySelector<HTMLInputElement>('[data-field="title"]')?.value.trim() || 'Embedded website';
          const height = Number(element.querySelector<HTMLInputElement>('[data-field="height"]')?.value);
          const sizing = Number.isInteger(height) && height >= 16 && height <= 1600
            ? `height:${height}px;`
            : block.aspectRatio
              ? `aspect-ratio:${block.aspectRatio.width}/${block.aspectRatio.height};height:auto;`
              : 'aspect-ratio:16/9;height:auto;';
          body += `<iframe class="draft-preview__embed-frame" title="${draftEscapeHtml(title)}" src="${draftEscapeHtml(url)}" sandbox="allow-scripts allow-forms allow-presentation" referrerpolicy="no-referrer" loading="lazy" style="width:100%;${sizing}"></iframe>`;
          break;
        }
      }
    }
    parts.push(body || '<p class="draft-preview__empty">Start writing to see a preview.</p>');
    const previewSources = draftSources();
    const previewBacklink = draftBacklink();
    if (previewSources.length || previewBacklink) {
      const items = previewSources.map((source) => `<li><a href="${draftEscapeHtml(source)}">${draftEscapeHtml(draftSourceLabel(source))}</a></li>`);
      if (previewBacklink) items.push(`<li><a href="${draftEscapeHtml(previewBacklink.startsWith('at://') ? `https://pdsls.dev/${previewBacklink}` : previewBacklink)}">${previewBacklink.startsWith('at://') ? 'Original document' : `Source document`}</a> <span>${draftEscapeHtml(draftSourceLabel(previewBacklink))}</span></li>`);
      parts.push(`<section class="draft-preview__sources"><h2>Sources</h2><ul>${items.join('')}</ul></section>`);
    }
    previewEl.innerHTML = parts.join('');
  }

  let previewQueued = false;
  const queuePreview = () => {
    if (previewQueued) return;
    previewQueued = true;
    requestAnimationFrame(() => { previewQueued = false; renderPreview(); });
  };
  const changed = () => { markDirty(); queuePreview(); };

  // --- Spell & grammar checking (Harper, runs locally via WASM) ---
  // Underlines are painted with the Custom Highlight API so the contenteditable
  // DOM is never mutated by the checker. Lints, the personal dictionary and
  // ignored-lint hashes all stay on-device (localStorage + WASM).
  type HarperLint = import('harper.js').Lint;
  type HarperLinter = import('harper.js').Linter;
  type SpellSuggestion = { kind: number; text: string };
  type SpellLint = {
    start: number;
    end: number;
    message: string;
    kind: string;
    suggestions: SpellSuggestion[];
    raw: HarperLint;
  };
  const SPELL_PREF_KEY = 'cc:draft-spellcheck';
  const SPELL_WORDS_KEY = 'cc:harper-words';
  const SPELL_IGNORED_KEY = 'cc:harper-ignored';
  let spellEnabled = (() => {
    try { return localStorage.getItem(SPELL_PREF_KEY) !== 'off'; } catch { return true; }
  })();
  const highlightRegistry = typeof CSS !== 'undefined' && 'highlights' in CSS ? CSS.highlights : undefined;
  const spellButton = toolbar.querySelector<HTMLButtonElement>('[data-spellcheck]');
  const lintStore = new Map<HTMLElement, { version: number; lints: SpellLint[] }>();
  const lintTimers = new Map<HTMLElement, number>();
  let linterPromise: Promise<HarperLinter | undefined> | undefined;
  let popoverLint: { editable: HTMLElement; lint: SpellLint } | undefined;

  const spellPopover = document.createElement('div');
  spellPopover.className = 'draft-spell-pop';
  spellPopover.hidden = true;
  spellPopover.addEventListener('mousedown', (event) => event.preventDefault());
  page.append(spellPopover);

  const getLinter = (): Promise<HarperLinter | undefined> => {
    linterPromise ??= (async () => {
      try {
        const { LocalLinter, Dialect, createBinaryModuleFromUrl } = await import('harper.js');
        const linter = new LocalLinter({
          binary: createBinaryModuleFromUrl('/components/harper_wasm_slim_bg.wasm', 'slim'),
          dialect: Dialect.American,
        });
        await linter.setup();
        try {
          const words = JSON.parse(localStorage.getItem(SPELL_WORDS_KEY) || '[]') as unknown;
          if (Array.isArray(words)) {
            await linter.importWords(words.filter((word): word is string => typeof word === 'string'));
          }
        } catch { /* A corrupt word list is not worth blocking the linter for. */ }
        try {
          const ignored = localStorage.getItem(SPELL_IGNORED_KEY);
          if (ignored) await linter.importIgnoredLints(ignored);
        } catch { /* Same for ignored-lint hashes. */ }
        // The personal dictionary lives as a record on the author's repo so it
        // follows them across browsers; localStorage is just the offline cache.
        // Authors from before the collection rename may still only have the
        // legacy record, which the next dictionary write moves over.
        try {
          let response = await repoRequest(`com.atproto.repo.getRecord?${new URLSearchParams({
            repo: did,
            collection: DICTIONARY_COLLECTION,
            rkey: DICTIONARY_RKEY,
          })}`);
          if (!response.ok) {
            response = await repoRequest(`com.atproto.repo.getRecord?${new URLSearchParams({
              repo: did,
              collection: LEGACY_DICTIONARY_COLLECTION,
              rkey: DICTIONARY_RKEY,
            })}`);
          }
          if (response.ok) {
            const payload = await response.json() as { value?: { words?: unknown; ignored?: unknown } };
            const remoteWords = Array.isArray(payload.value?.words)
              ? payload.value.words.filter((word): word is string => typeof word === 'string')
              : [];
            if (remoteWords.length) {
              await linter.importWords(remoteWords);
              const merged = [...new Set([...(await linter.exportWords()), ...remoteWords])];
              try { localStorage.setItem(SPELL_WORDS_KEY, JSON.stringify(merged)); } catch { /* cache only */ }
            }
            if (typeof payload.value?.ignored === 'string' && payload.value.ignored) {
              await linter.importIgnoredLints(payload.value.ignored);
            }
          }
        } catch { /* Missing record or pre-permission session — local only. */ }
        return linter as HarperLinter;
      } catch {
        // Offline or the WASM failed to load — checking silently stays off.
        return undefined;
      }
    })();
    return linterPromise;
  };

  const textNodesOf = (editable: HTMLElement) => {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(editable, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
    return nodes;
  };
  const rangeForOffsets = (editable: HTMLElement, start: number, end: number) => {
    const nodes = textNodesOf(editable);
    const range = document.createRange();
    let offset = 0;
    let started = false;
    for (const node of nodes) {
      const next = offset + node.data.length;
      if (!started && start <= next) {
        range.setStart(node, Math.max(0, start - offset));
        started = true;
      }
      if (started && end <= next) {
        range.setEnd(node, Math.max(0, end - offset));
        return range;
      }
      offset = next;
    }
    if (!started || !nodes.length) return undefined;
    const last = nodes[nodes.length - 1];
    range.setEnd(last, last.data.length);
    return range;
  };
  const offsetAt = (editable: HTMLElement, container: Node, offset: number) => {
    const probe = document.createRange();
    probe.selectNodeContents(editable);
    probe.setEnd(container, offset);
    return probe.toString().length;
  };

  const refreshHighlights = () => {
    if (!highlightRegistry) return;
    const spelling: Range[] = [];
    const grammar: Range[] = [];
    if (spellEnabled) {
      for (const [editable, entry] of lintStore) {
        if (!editable.isConnected) { lintStore.delete(editable); continue; }
        for (const lint of entry.lints) {
          const range = rangeForOffsets(editable, lint.start, lint.end);
          if (!range) continue;
          (lint.kind === 'Spelling' ? spelling : grammar).push(range);
        }
      }
    }
    highlightRegistry.set('draft-spell', new Highlight(...spelling));
    highlightRegistry.set('draft-grammar', new Highlight(...grammar));
  };

  // Persist the dictionary locally and to the author's repo (debounced — the
  // record is the source of truth across devices, localStorage the cache).
  let dictionaryTimer: number | undefined;
  const syncDictionary = () => {
    if (dictionaryTimer) window.clearTimeout(dictionaryTimer);
    dictionaryTimer = window.setTimeout(() => {
      dictionaryTimer = undefined;
      void (async () => {
        const linter = await getLinter();
        if (!linter) return;
        const [words, ignored] = await Promise.all([linter.exportWords(), linter.exportIgnoredLints()]);
        try {
          localStorage.setItem(SPELL_WORDS_KEY, JSON.stringify(words));
          localStorage.setItem(SPELL_IGNORED_KEY, ignored);
        } catch { /* cache only */ }
        await repoRequest('com.atproto.repo.putRecord', {
          repo: did,
          collection: DICTIONARY_COLLECTION,
          rkey: DICTIONARY_RKEY,
          record: { $type: DICTIONARY_COLLECTION, words, ignored, updatedAt: new Date().toISOString() },
        }).then(() => {
          // The write migrated the dictionary — retire the legacy copy so it
          // does not come back as a stale fallback on the next read.
          void repoRequest('com.atproto.repo.deleteRecord', {
            repo: did,
            collection: LEGACY_DICTIONARY_COLLECTION,
            rkey: DICTIONARY_RKEY,
          }).catch(() => { /* No legacy record, or a pre-migration session. */ });
        }).catch(() => { /* Sessions before the dictionary scope stay local. */ });
      })();
    }, 1500);
  };

  const hidePopover = () => {
    spellPopover.hidden = true;
    popoverLint = undefined;
  };

  const applySuggestion = async (editable: HTMLElement, lint: SpellLint, suggestion: SpellSuggestion) => {
    const range = rangeForOffsets(editable, lint.start, lint.end);
    if (!range) return;
    const selection = window.getSelection();
    if (suggestion.kind === 1) {
      // SuggestionKind.Remove — delete the flagged span entirely.
      range.deleteContents();
      range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
    } else {
      // Replace selects the flagged span; InsertAfter collapses to its end.
      // insertText goes through the native editing pipeline so the fix is
      // undoable with Cmd/Ctrl+Z; fall back to a manual insert if it declines.
      if (suggestion.kind === 2) range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
      const beforeLength = (editable.textContent || '').length;
      const expectedLength = suggestion.kind === 2
        ? beforeLength + suggestion.text.length
        : beforeLength - (lint.end - lint.start) + suggestion.text.length;
      const insertedNatively = document.execCommand('insertText', false, suggestion.text);
      // execCommand can report success yet leave the DOM untouched.
      if (!insertedNatively || (editable.textContent || '').length !== expectedLength) {
        if (suggestion.kind !== 2) range.deleteContents();
        else range.collapse(false);
        const inserted = document.createTextNode(suggestion.text);
        range.insertNode(inserted);
        const caret = document.createRange();
        caret.setStartAfter(inserted);
        caret.collapse(true);
        selection?.removeAllRanges();
        selection?.addRange(caret);
      }
    }
    hidePopover();
    editable.focus();
    changed();
    scheduleLint(editable, 250);
  };

  const refreshPopover = () => {
    if (!spellEnabled) { hidePopover(); return; }
    const selection = window.getSelection();
    const anchor = selection?.anchorNode ?? null;
    const host = anchor instanceof HTMLElement ? anchor : anchor?.parentElement;
    const editable = host?.closest<HTMLElement>('.draft-block__editable');
    if (!selection?.rangeCount || !editable || !page.contains(editable)) { hidePopover(); return; }
    const entry = lintStore.get(editable);
    if (!entry?.lints.length) { hidePopover(); return; }
    const range = selection.getRangeAt(0);
    if (!editable.contains(range.startContainer) || !editable.contains(range.endContainer)) { hidePopover(); return; }
    const start = offsetAt(editable, range.startContainer, range.startOffset);
    const end = offsetAt(editable, range.endContainer, range.endOffset);
    const lo = Math.min(start, end);
    const hi = Math.max(start, end);
    const lint = entry.lints.find((item) => lo <= item.end && hi >= item.start);
    if (!lint) { hidePopover(); return; }
    popoverLint = { editable, lint };

    spellPopover.replaceChildren();
    const kind = document.createElement('span');
    kind.className = 'draft-spell-pop__kind';
    kind.textContent = lint.kind === 'Spelling' ? 'Spelling' : 'Grammar';
    const message = document.createElement('p');
    message.className = 'draft-spell-pop__message';
    message.textContent = lint.message;
    spellPopover.append(kind, message);
    for (const suggestion of lint.suggestions.slice(0, 5)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'draft-spell-pop__suggestion';
      const problem = (editable.textContent || '').slice(lint.start, lint.end);
      button.textContent = suggestion.kind === 1 ? `Remove “${problem}”` : suggestion.text;
      button.addEventListener('click', () => void applySuggestion(editable, lint, suggestion));
      spellPopover.append(button);
    }
    const actions = document.createElement('div');
    actions.className = 'draft-spell-pop__actions';
    const minor = (label: string, run: () => void) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'draft-spell-pop__minor';
      button.textContent = label;
      button.addEventListener('click', run);
      actions.append(button);
    };
    if (lint.kind === 'Spelling') {
      minor('Add to dictionary', () => void (async () => {
        const word = (editable.textContent || '').slice(lint.start, lint.end).trim();
        const linter = await getLinter();
        if (!linter || !word) return;
        await linter.importWords([word]);
        syncDictionary();
        hidePopover();
        void runLint(editable);
      })());
    }
    minor('Ignore', () => void (async () => {
      const linter = await getLinter();
      if (!linter) return;
      await linter.ignoreLint(editable.textContent || '', lint.raw);
      syncDictionary();
      hidePopover();
      void runLint(editable);
    })());
    spellPopover.append(actions);

    const rect = rangeForOffsets(editable, lint.start, lint.end)?.getBoundingClientRect();
    if (!rect) { hidePopover(); return; }
    spellPopover.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 316))}px`;
    spellPopover.style.top = `${Math.min(rect.bottom + 8, window.innerHeight - 10)}px`;
    spellPopover.hidden = false;
  };

  const runLint = async (editable: HTMLElement) => {
    if (!spellEnabled || !editable.isConnected) return;
    const element = editable.closest<HTMLElement>('[data-block-id]');
    const owner = element ? blockFor(element) : undefined;
    if (!owner || owner.type === 'code') {
      lintStore.delete(editable);
      refreshHighlights();
      return;
    }
    const entry = lintStore.get(editable) || { version: 0, lints: [] };
    entry.version += 1;
    lintStore.set(editable, entry);
    const version = entry.version;
    const linter = await getLinter();
    if (!linter || lintStore.get(editable)?.version !== version) return;
    try {
      const lints = await linter.lint(editable.textContent || '', {
        language: 'plaintext',
        ...(owner.type === 'header' ? { forceAllHeadings: true } : {}),
      });
      if (lintStore.get(editable)?.version !== version) return;
      entry.lints = lints.map((lint) => {
        const span = lint.span();
        return {
          start: span.start,
          end: span.end,
          message: lint.message(),
          kind: lint.lint_kind(),
          suggestions: lint.suggestions().map((item) => ({ kind: item.kind(), text: item.get_replacement_text() })),
          raw: lint,
        };
      });
      refreshHighlights();
      if (popoverLint?.editable === editable) refreshPopover();
    } catch { /* A failed pass keeps the previous marks. */ }
  };
  const scheduleLint = (editable: HTMLElement, delay = 600) => {
    const existing = lintTimers.get(editable);
    if (existing) window.clearTimeout(existing);
    lintTimers.set(editable, window.setTimeout(() => {
      lintTimers.delete(editable);
      void runLint(editable);
    }, delay));
  };
  const lintAll = (delay = 900) => {
    page.querySelectorAll<HTMLElement>('.draft-block__editable').forEach((editable) => scheduleLint(editable, delay));
  };
  const setSpellEnabled = (on: boolean) => {
    spellEnabled = on;
    try { localStorage.setItem(SPELL_PREF_KEY, on ? 'on' : 'off'); } catch { /* preference is best effort */ }
    spellButton?.setAttribute('aria-pressed', String(on));
    page.querySelectorAll<HTMLElement>('.draft-block__editable').forEach((editable) => {
      // While Harper is off the editables fall back to the browser's checker.
      editable.spellcheck = !on;
    });
    if (on) {
      lintAll(150);
      void getLinter();
    } else {
      lintStore.clear();
      refreshHighlights();
      hidePopover();
    }
  };
  spellButton?.setAttribute('aria-pressed', String(spellEnabled));
  spellButton?.addEventListener('click', () => setSpellEnabled(!spellEnabled));
  draftSpellAbort?.abort();
  draftSpellAbort = new AbortController();
  document.addEventListener('selectionchange', refreshPopover, { signal: draftSpellAbort.signal });
  document.addEventListener('scroll', hidePopover, { capture: true, passive: true, signal: draftSpellAbort.signal });
  if (spellEnabled && 'requestIdleCallback' in window) {
    window.requestIdleCallback(() => { void getLinter(); }, { timeout: 4000 });
  }

  // --- Slash commands ---
  // Typing "/" in an editable opens a filterable menu of block commands; Enter
  // deletes the "/query" text and inserts the chosen block below.
  type SlashCommand = { name: string; keywords: string; icon: string; apply: (after: HTMLElement) => void };
  const insertSlashBlock = (after: HTMLElement, type: DraftBlockType, level?: number) => {
    const element = insertBlock({ id: crypto.randomUUID(), type, level }, after);
    const hasEditable = Boolean(element.querySelector('.draft-block__editable'));
    // Structural blocks get a fresh paragraph underneath to keep writing.
    if (!hasEditable) insertBlock({ id: crypto.randomUUID(), type: 'text' }, element);
    // The block the "/" was typed in is usually empty once the command text is
    // deleted — drop it so no stray "Write something…" block sits above.
    removeIfEmptyTextBlock(after);
    const target = element.querySelector<HTMLElement>('.draft-block__editable') || element.querySelector<HTMLElement>('input');
    if (target) { placeCaretAtEnd(target); target.focus(); }
    changed();
  };
  const slashCommands: SlashCommand[] = [
    { name: 'Paragraph', keywords: 'text p', icon: 'fa-solid fa-paragraph', apply: (after) => insertSlashBlock(after, 'text') },
    { name: 'Heading 1', keywords: 'h1 title', icon: '', apply: (after) => insertSlashBlock(after, 'header', 1) },
    { name: 'Heading 2', keywords: 'h2 subtitle', icon: '', apply: (after) => insertSlashBlock(after, 'header', 2) },
    { name: 'Heading 3', keywords: 'h3 section', icon: '', apply: (after) => insertSlashBlock(after, 'header', 3) },
    { name: 'Quote', keywords: 'blockquote callout', icon: 'fa-solid fa-quote-left', apply: (after) => insertSlashBlock(after, 'blockquote') },
    { name: 'Code block', keywords: 'code pre', icon: 'fa-solid fa-file-code', apply: (after) => insertSlashBlock(after, 'code') },
    { name: 'Bulleted list', keywords: 'list bullet ul', icon: 'fa-solid fa-list-ul', apply: (after) => insertSlashBlock(after, 'unorderedList') },
    { name: 'Numbered list', keywords: 'list number ol', icon: 'fa-solid fa-list-ol', apply: (after) => insertSlashBlock(after, 'orderedList') },
    { name: 'Divider', keywords: 'hr rule line separator', icon: 'fa-solid fa-minus', apply: (after) => insertSlashBlock(after, 'horizontalRule') },
    { name: 'Image', keywords: 'picture photo img', icon: 'fa-solid fa-image', apply: (after) => insertSlashBlock(after, 'image') },
    { name: 'Video', keywords: 'film movie', icon: 'fa-solid fa-film', apply: (after) => insertSlashBlock(after, 'video') },
    { name: 'Website embed', keywords: 'embed iframe site', icon: 'fa-solid fa-window-restore', apply: (after) => insertSlashBlock(after, 'embed') },
    { name: 'Link card', keywords: 'website url card link', icon: 'fa-solid fa-globe', apply: (after) => insertSlashBlock(after, 'website') },
    { name: 'Button', keywords: 'cta link button', icon: 'fa-solid fa-square-check', apply: (after) => insertSlashBlock(after, 'button') },
    { name: 'Bluesky post', keywords: 'bsky skeet bluesky', icon: 'fa-brands fa-bluesky', apply: (after) => insertSlashBlock(after, 'bskyPost') },
    { name: 'Math', keywords: 'tex equation formula sum', icon: '', apply: (after) => insertSlashBlock(after, 'math') },
    { name: 'Spell check', keywords: 'check spelling grammar harper', icon: 'fa-solid fa-spell-check', apply: () => setSpellEnabled(!spellEnabled) },
  ];
  const slashMenu = document.createElement('div');
  slashMenu.className = 'draft-slash-menu';
  slashMenu.hidden = true;
  slashMenu.addEventListener('mousedown', (event) => event.preventDefault());
  page.append(slashMenu);
  let slashState: { editable: HTMLElement; slashOffset: number; items: SlashCommand[]; index: number } | undefined;

  const closeSlashMenu = () => {
    slashState = undefined;
    slashMenu.hidden = true;
  };
  const caretTextOffset = (editable: HTMLElement) => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !selection.isCollapsed) return -1;
    const range = selection.getRangeAt(0);
    if (!editable.contains(range.startContainer)) return -1;
    return offsetAt(editable, range.startContainer, range.startOffset);
  };
  const renderSlashMenu = () => {
    const state = slashState;
    if (!state) { closeSlashMenu(); return; }
    slashMenu.replaceChildren();
    if (!state.items.length) {
      const empty = document.createElement('p');
      empty.className = 'draft-slash-menu__empty';
      empty.textContent = 'No matching blocks';
      slashMenu.append(empty);
    }
    state.items.forEach((command, itemIndex) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'draft-slash-menu__item';
      item.setAttribute('aria-selected', String(itemIndex === state.index));
      const icon = document.createElement('i');
      icon.className = command.icon || 'fa-solid fa-heading';
      icon.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.textContent = command.name;
      item.append(icon, label);
      item.addEventListener('click', () => applySlashCommand(command));
      slashMenu.append(item);
    });
    // Anchor the menu under the caret.
    const selection = window.getSelection();
    const caretRange = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : undefined;
    caretRange?.collapse(true);
    const rect = caretRange?.getClientRects()[0] || state.editable.getBoundingClientRect();
    slashMenu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 268))}px`;
    slashMenu.style.top = `${Math.min(rect.bottom + 8, window.innerHeight - 320)}px`;
    slashMenu.hidden = false;
  };
  const updateSlashMenu = (editable: HTMLElement) => {
    const element = editable.closest<HTMLElement>('[data-block-id]');
    const owner = element ? blockFor(element) : undefined;
    if (!owner || owner.type === 'code') { closeSlashMenu(); return; }
    const caret = caretTextOffset(editable);
    if (caret < 0) { closeSlashMenu(); return; }
    const before = (editable.textContent || '').slice(0, caret);
    const match = before.match(/(?:^|\s)\/([a-z0-9]*)$/i);
    if (!match) { closeSlashMenu(); return; }
    const query = match[1].toLowerCase();
    const items = slashCommands.filter((command) =>
      `${command.name} ${command.keywords}`.toLowerCase().includes(query));
    const slashOffset = caret - query.length - 1;
    if (slashState?.editable === editable && slashState.slashOffset === slashOffset) {
      slashState.items = items;
      if (slashState.index >= items.length) slashState.index = 0;
    } else {
      slashState = { editable, slashOffset, items, index: 0 };
    }
    renderSlashMenu();
  };
  const applySlashCommand = (command: SlashCommand) => {
    const state = slashState;
    if (!state) return;
    const caret = caretTextOffset(state.editable);
    if (caret >= 0) {
      const range = rangeForOffsets(state.editable, state.slashOffset, caret);
      range?.deleteContents();
      changed();
      scheduleLint(state.editable, 200);
    }
    const element = state.editable.closest<HTMLElement>('[data-block-id]');
    closeSlashMenu();
    if (element) command.apply(element);
  };
  // Returns true when the keydown was consumed by the open menu — callers should
  // stopImmediatePropagation so Enter doesn't also split the block.
  const slashMenuKeydown = (event: KeyboardEvent): boolean => {
    if (!slashState) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const count = slashState.items.length;
      if (count) slashState.index = (slashState.index + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
      renderSlashMenu();
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      const command = slashState.items[slashState.index];
      if (command) applySlashCommand(command);
      return true;
    }
    if (event.key === 'Escape') { closeSlashMenu(); return true; }
    // Caret moved away by mouse/keys — recompute on next selectionchange.
    return false;
  };
  document.addEventListener('selectionchange', () => {
    if (!slashState) return;
    const editable = slashState.editable;
    const caret = caretTextOffset(editable);
    // Keep the menu only while the caret sits inside the "/query" text.
    if (caret <= slashState.slashOffset || caret < 0) closeSlashMenu(); else updateSlashMenu(editable);
  }, { signal: draftSpellAbort.signal });
  document.addEventListener('scroll', closeSlashMenu, { capture: true, passive: true, signal: draftSpellAbort.signal });

  // --- Document keyboard shortcuts (Google Docs-style) ---
  // Cmd/Ctrl+B/I/U/Z already come free with contenteditable; these add the rest.
  const docShortcut = (editable: HTMLElement, event: KeyboardEvent): boolean => {
    const mod = event.metaKey || event.ctrlKey;
    if (!mod) return false;
    const element = editable.closest<HTMLElement>('[data-block-id]');
    const inline = (command: string) => { document.execCommand(command); changed(); return true; };
    const convert = (type: DraftBlockType, level?: number) => {
      if (!element) return false;
      convertBlock(element, type, level);
      return true;
    };
    const align = (alignment: string) => {
      const block = element ? blockFor(element) : undefined;
      if (!block || !element) return false;
      block.alignment = block.alignment === alignment ? undefined : alignment;
      element.dataset.align = block.alignment || '';
      changed();
      return true;
    };
    if (event.altKey) {
      // Cmd/Ctrl+Alt+0..3 — paragraph / headings.
      const level = { Digit0: 0, Digit1: 1, Digit2: 2, Digit3: 3 }[event.code];
      if (level !== undefined) return convert(level === 0 ? 'text' : 'header', level || undefined);
      return false;
    }
    if (event.shiftKey) {
      switch (event.code) {
        case 'KeyX': return inline('strikeThrough');
        case 'Digit7': return convert('orderedList');
        case 'Digit8': return convert('unorderedList');
        case 'KeyL': return align('#textAlignLeft');
        case 'KeyE': return align('#textAlignCenter');
        case 'KeyR': return align('#textAlignRight');
        case 'KeyJ': return align('#textAlignJustify');
        default: return false;
      }
    }
    if (event.code === 'Backslash') {
      clearFormattingForSelection();
      return true;
    }
    if (event.code === 'KeyK') {
      const url = window.prompt('Link URL (leave empty to remove a link):');
      if (url === null) return true;
      if (url.trim()) document.execCommand('createLink', false, url.trim());
      else document.execCommand('unlink');
      changed();
      return true;
    }
    return false;
  };

  // --- Arrow-key block navigation ---
  // Up on the first visual line / Down on the last (and Left/Right at the
  // edges) moves the caret into the adjacent block's editable.
  const focusEditableAt = (editable: HTMLElement, atStart: boolean) => {
    const range = document.createRange();
    range.selectNodeContents(editable);
    range.collapse(atStart);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    editable.focus();
  };
  const caretLineEdge = (editable: HTMLElement, edge: 'first' | 'last') => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !selection.isCollapsed) return false;
    const caretRect = selection.getRangeAt(0).getClientRects()[0]
      || selection.getRangeAt(0).getBoundingClientRect();
    const length = (editable.textContent || '').length;
    if (!length) return true;
    const edgeRect = rangeForOffsets(editable, edge === 'first' ? 0 : length - 1, edge === 'first' ? 1 : length)
      ?.getClientRects()[0];
    if (!caretRect || !edgeRect) return false;
    return Math.abs(caretRect.top - edgeRect.top) < 4;
  };
  const blockNavKeydown = (editable: HTMLElement, event: KeyboardEvent): boolean => {
    const editables = [...page.querySelectorAll<HTMLElement>('.draft-block__editable')];
    const index = editables.indexOf(editable);
    if (index < 0) return false;
    const caret = caretTextOffset(editable);
    const length = (editable.textContent || '').length;
    if (event.key === 'ArrowUp' && caretLineEdge(editable, 'first')) {
      const target = editables[index - 1];
      if (target) focusEditableAt(target, false);
      return Boolean(target);
    }
    if (event.key === 'ArrowDown' && caretLineEdge(editable, 'last')) {
      const target = editables[index + 1];
      if (target) focusEditableAt(target, true);
      return Boolean(target);
    }
    if (event.key === 'ArrowLeft' && caret === 0) {
      const target = editables[index - 1];
      if (target) focusEditableAt(target, false);
      return Boolean(target);
    }
    if (event.key === 'ArrowRight' && caret === length) {
      const target = editables[index + 1];
      if (target) focusEditableAt(target, true);
      return Boolean(target);
    }
    return false;
  };

  const caretAtStart = (editable: HTMLElement) => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !selection.isCollapsed) return false;
    const range = selection.getRangeAt(0).cloneRange();
    range.selectNodeContents(editable);
    range.setEnd(selection.getRangeAt(0).startContainer, selection.getRangeAt(0).startOffset);
    return range.toString().length === 0;
  }

  const placeCaretAtEnd = (editable: HTMLElement) => {
    const range = document.createRange();
    range.selectNodeContents(editable);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }

  type MentionActor = { did: string; handle: string; displayName?: string; avatar?: string };

  // "@" in a text block opens the handle typeahead; picking an actor drops a
  // non-editable mention chip whose data-mention-did serializes to a
  // pub.leaflet.richtext.facet#didMention facet.
  const attachMentionTypeahead = (editable: HTMLElement) => {
    if (editable.dataset.ccMention === '1') return;
    editable.dataset.ccMention = '1';
    const list = document.createElement('ul');
    list.className = 'mention-picker';
    list.hidden = true;
    list.setAttribute('role', 'listbox');
    document.body.append(list);
    let actors: MentionActor[] = [];
    let activeIndex = -1;
    let debounce = 0;
    let queryRange: Range | undefined;

    const close = () => { list.hidden = true; list.replaceChildren(); actors = []; activeIndex = -1; queryRange = undefined; };

    const activeQuery = (): { query: string; range: Range } | undefined => {
      const selection = window.getSelection();
      if (!selection?.rangeCount || !selection.isCollapsed) return undefined;
      const node = selection.anchorNode;
      if (!node || node.nodeType !== Node.TEXT_NODE || !editable.contains(node)) return undefined;
      const before = (node.textContent || '').slice(0, selection.anchorOffset);
      const match = before.match(/(^|[\s(>])@([a-zA-Z0-9.-]{1,40})$/);
      if (!match || !match[2] || match[2].includes('..')) return undefined;
      const range = document.createRange();
      range.setStart(node, selection.anchorOffset - match[2].length - 1);
      range.setEnd(node, selection.anchorOffset);
      return { query: match[2], range };
    };

    const render = () => {
      list.replaceChildren();
      actors.forEach((actor, index) => {
        const item = document.createElement('li');
        item.className = 'mention-picker__item';
        item.setAttribute('role', 'option');
        if (index === activeIndex) item.classList.add('is-active');
        if (typeof actor.avatar === 'string' && actor.avatar.startsWith('https://')) {
          const img = document.createElement('img');
          img.src = actor.avatar;
          img.alt = '';
          img.className = 'mention-picker__avatar';
          item.append(img);
        }
        const name = document.createElement('strong');
        name.textContent = actor.displayName || actor.handle;
        const handle = document.createElement('span');
        handle.className = 'mention-picker__handle';
        handle.textContent = `@${actor.handle}`;
        item.append(name, handle);
        item.addEventListener('pointerdown', (event) => { event.preventDefault(); pick(actor); });
        list.append(item);
      });
    };

    const pick = (actor: MentionActor) => {
      if (!queryRange) return;
      queryRange.deleteContents();
      const chip = document.createElement('a');
      chip.className = 'prose-mention draft-mention';
      chip.contentEditable = 'false';
      chip.href = `/user/${actor.did}`;
      chip.dataset.mentionDid = actor.did;
      chip.textContent = `@${actor.handle}`;
      const space = document.createTextNode(' ');
      queryRange.insertNode(chip);
      chip.after(space);
      const caret = document.createRange();
      caret.setStartAfter(space);
      caret.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(caret);
      editable.dispatchEvent(new Event('input', { bubbles: true }));
      close();
      editable.focus();
    };

    const search = async (query: string) => {
      try {
        const response = await fetch(`/api/typeahead/searchActorsTypeahead?q=${encodeURIComponent(query)}&limit=6`);
        if (!response.ok) throw new Error('typeahead failed');
        const payload = await response.json() as { actors?: MentionActor[] };
        actors = (payload.actors || []).filter((actor) => actor && /^did:/.test(actor.did || '') && typeof actor.handle === 'string');
        activeIndex = actors.length ? 0 : -1;
        if (!actors.length) { close(); return; }
        render();
        const rect = (queryRange?.getBoundingClientRect().width ? queryRange.getBoundingClientRect() : editable.getBoundingClientRect());
        list.style.top = `${rect.bottom + window.scrollY + 4}px`;
        list.style.left = `${rect.left + window.scrollX}px`;
        list.hidden = false;
      } catch { close(); }
    };

    editable.addEventListener('input', () => {
      const found = activeQuery();
      if (!found) { close(); return; }
      queryRange = found.range;
      window.clearTimeout(debounce);
      debounce = window.setTimeout(() => { if (queryRange === found.range) void search(found.query); }, 140);
    });
    editable.addEventListener('keydown', (event) => {
      if (list.hidden) return;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopImmediatePropagation();
        activeIndex = (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + actors.length) % actors.length;
        render();
      } else if (event.key === 'Enter' && activeIndex >= 0) {
        event.preventDefault();
        event.stopImmediatePropagation();
        pick(actors[activeIndex]);
      } else if (event.key === 'Escape' || event.key === 'Tab') {
        close();
      }
    });
    editable.addEventListener('blur', () => window.setTimeout(close, 120));
    document.addEventListener('click', (event) => {
      const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
      if (!path.includes(editable) && !path.includes(list)) close();
    });
    // Editable blocks are recreated on structure edits — remove the orphaned
    // picker list when this one leaves the tree.
    const detachObserver = new MutationObserver(() => {
      if (!editable.isConnected) { close(); list.remove(); detachObserver.disconnect(); }
    });
    detachObserver.observe(page, { childList: true, subtree: true });
  };

  const makeEditable = (block: DraftBlock, itemHtml = '', className = 'draft-block__editable') => {
    const editable = document.createElement('div');
    editable.className = className;
    editable.contentEditable = 'true';
    editable.spellcheck = !spellEnabled;
    editable.dataset.placeholder = draftBlockLabel[block.type];
    editable.innerHTML = itemHtml;
    // Registered before the other keydown handlers so picker navigation can
    // stopImmediatePropagation while the mention list is open.
    if (block.type !== 'code') attachMentionTypeahead(editable);
    editable.addEventListener('input', changed);
    editable.addEventListener('input', () => scheduleLint(editable));
    editable.addEventListener('input', () => updateSlashMenu(editable));
    // Pasted markdown source is converted into formatted blocks/inline text.
    editable.addEventListener('paste', (event) => {
      const text = event.clipboardData?.getData('text/plain') || '';
      if (!text || !looksLikeMarkdown(text)) return;
      event.preventDefault();
      void pasteMarkdownBlocks(editable, text);
    });
    editable.addEventListener('blur', () => window.setTimeout(hidePopover, 120));
    editable.addEventListener('blur', () => window.setTimeout(closeSlashMenu, 120));
    scheduleLint(editable, 1500);
    editable.addEventListener('keydown', (event) => {
      if (slashMenuKeydown(event)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (docShortcut(editable, event)) { event.preventDefault(); return; }
      if (blockNavKeydown(editable, event)) event.preventDefault();
    });
    editable.addEventListener('keydown', (event) => {
      const element = editable.closest<HTMLElement>('[data-block-id]');
      const owner = element ? blockFor(element) : undefined;
      if (!element || !owner) return;
      if (event.key === 'Enter' && !event.shiftKey && owner.type !== 'code') {
        event.preventDefault();
        const selection = window.getSelection();
        const fragment = document.createDocumentFragment();
        if (selection?.rangeCount) {
          const range = selection.getRangeAt(0);
          const post = range.cloneRange();
          post.selectNodeContents(editable);
          post.setStart(range.endContainer, range.endOffset);
          fragment.append(post.extractContents());
        }
        if (editable.classList.contains('draft-block__item-editable')) {
          const row = document.createElement('div');
          row.className = 'draft-block__item-row';
          const next = makeEditable(owner, '', 'draft-block__editable draft-block__item-editable');
          next.append(fragment);
          row.append(next);
          editable.closest('.draft-block__item-row')?.after(row);
          placeCaretAtEnd(next);
          next.focus();
        } else {
          const next = insertBlock({ id: crypto.randomUUID(), type: 'text' }, element);
          const nextEditable = next.querySelector<HTMLElement>('.draft-block__editable');
          nextEditable?.append(fragment);
          if (nextEditable) { nextEditable.focus(); }
        }
        changed();
        return;
      }
      if (event.key === 'Backspace' && selectionAtStart(editable)) {
        if (editable.classList.contains('draft-block__item-editable')) {
          const rows = element.querySelectorAll('.draft-block__item-editable');
          if (rows.length <= 1) {
            event.preventDefault();
            convertBlock(element, 'text');
            return;
          }
          const row = editable.closest<HTMLElement>('.draft-block__item-row');
          const previous = row?.previousElementSibling?.querySelector<HTMLElement>('.draft-block__item-editable');
          if (previous && (editable.textContent || '') === '') {
            event.preventDefault();
            row?.remove();
            placeCaretAtEnd(previous);
            previous.focus();
            changed();
          }
          return;
        }
        const previous = element.previousElementSibling as HTMLElement | null;
        if ((editable.textContent || '') === '') {
          event.preventDefault();
          if (state.blocks.length > 1) {
            removeBlock(element);
            const target = previous?.querySelector<HTMLElement>('.draft-block__editable:not(.draft-block__item-editable)')
              || previous?.querySelector<HTMLElement>('.draft-block__item-editable');
            if (target) { placeCaretAtEnd(target); target.focus(); }
          }
          return;
        }
        if (previous && caretAtStart(editable)) {
          const previousEditable = previous.querySelector<HTMLElement>('.draft-block__editable:not(.draft-block__item-editable)')
            || previous.querySelector<HTMLElement>('.draft-block__item-editable');
          if (!previousEditable) return;
          event.preventDefault();
          const marker = previousEditable.childNodes.length;
          previousEditable.append(...editable.childNodes);
          removeBlock(element);
          const range = document.createRange();
          const target = previousEditable.childNodes[marker - 1] || previousEditable;
          range.setStartAfter(target);
          range.collapse(true);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
          previousEditable.focus();
          changed();
        }
      }
    });
    const selectionAtStart = (el: HTMLElement) => {
      const selection = window.getSelection();
      if (!selection?.rangeCount || !selection.isCollapsed) return false;
      return caretAtStart(el);
    };
    return editable;
  };

  const removeBlock = (element: HTMLElement) => {
    const block = blockFor(element);
    if (block) {
      if (block.type === 'video') queueVideoDeletion(block.video);
      state.blocks = state.blocks.filter((item) => item !== block);
      state.blockElements.delete(block.id);
    }
    element.remove();
    changed();
  }

  // Remove a text-type block left empty after inserting another block next to
  // it, so no orphaned placeholder block lingers. Never removes the last block.
  const removeIfEmptyTextBlock = (element: HTMLElement | undefined) => {
    if (!element || state.blocks.length <= 1) return;
    const block = blockFor(element);
    if (!block) return;
    const textual = DRAFT_TEXT_TYPES.includes(block.type) || block.type === 'unorderedList' || block.type === 'orderedList';
    if (!textual) return;
    const editables = element.querySelectorAll<HTMLElement>('.draft-block__editable');
    if (!editables.length) return;
    const empty = [...editables].every((editable) => !(editable.textContent || '').trim());
    if (empty) removeBlock(element);
  }

  const createField = (label: string, field: string, value: string, placeholder = '') => {
    const input = document.createElement('input');
    input.dataset.field = field;
    input.value = value;
    input.placeholder = placeholder || label;
    input.setAttribute('aria-label', label);
    input.addEventListener('input', changed);
    return input;
  }

  const createBlockElement = (block: DraftBlock, innerHtml = ''): HTMLElement => {
    const element = document.createElement('div');
    element.className = 'draft-block';
    element.dataset.blockId = block.id;
    element.dataset.type = block.type;
    if (block.level) element.dataset.level = String(block.level);
    if (block.alignment) element.dataset.align = block.alignment;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'draft-block__remove';
    remove.textContent = '×';
    remove.title = 'Remove block';
    remove.addEventListener('click', () => removeBlock(element));
    element.append(remove);

    if (DRAFT_TEXT_TYPES.includes(block.type)) {
      element.append(makeEditable(block, innerHtml));
      if (block.type === 'code') {
        const language = createField('Code language (optional)', 'language', block.language || '', 'Language');
        element.append(language);
      }
      return element;
    }
    if (block.type === 'unorderedList' || block.type === 'orderedList') {
      const rows = innerHtml ? [innerHtml] : [''];
      for (const html of rows) {
        const row = document.createElement('div');
        row.className = 'draft-block__item-row';
        row.append(makeEditable(block, html, 'draft-block__editable draft-block__item-editable'));
        element.append(row);
      }
      return element;
    }
    if (block.type === 'horizontalRule') {
      const rule = document.createElement('hr');
      rule.className = 'draft-block__hr';
      element.append(rule);
      return element;
    }
    const fields = document.createElement('div');
    fields.className = 'draft-block__fields';
    if (block.type === 'image') {
      const preview = document.createElement('div');
      preview.className = 'draft-block__image';
      const show = (url?: string) => {
        preview.replaceChildren();
        if (url) {
          const img = document.createElement('img');
          img.src = url;
          img.alt = '';
          preview.append(img);
        }
      };
      show(block.imageObjectUrl);
      const file = document.createElement('input');
      file.type = 'file';
      file.accept = 'image/*';
      file.setAttribute('aria-label', 'Block image');
      file.addEventListener('change', async () => {
        const picked = file.files?.[0];
        if (!picked) return;
        statusEl.textContent = 'Uploading image…';
        try {
          block.image = await uploadAuthorImage(picked);
          const url = URL.createObjectURL(picked);
          block.imageObjectUrl = url;
          const dims = await new Promise<{ width: number; height: number }>((resolve) => {
            const img = new Image();
            img.onload = () => resolve({ width: img.naturalWidth || 1, height: img.naturalHeight || 1 });
            img.onerror = () => resolve({ width: 1, height: 1 });
            img.src = url;
          });
          block.aspectRatio = dims;
          show(url);
          statusEl.textContent = '';
          changed();
        } catch (error) {
          statusEl.textContent = errorMessage(error);
        }
      });
      const alt = createField('Alt text', 'alt', block.alt || '', 'Describe this image');
      fields.append(file, preview, alt);
      element.append(fields);
      return element;
    }
    if (block.type === 'video') {
      const preview = document.createElement('div');
      preview.className = 'draft-block__video';
      const show = (url?: string) => {
        preview.replaceChildren();
        if (url) {
          const player = document.createElement('video');
          player.src = url;
          player.controls = true;
          player.preload = 'metadata';
          player.playsInline = true;
          preview.append(player);
        }
      };
      show(block.videoObjectUrl || block.video);
      const file = document.createElement('input');
      file.type = 'file';
      file.accept = 'video/*';
      file.setAttribute('aria-label', 'Block video');
      file.addEventListener('change', async () => {
        const picked = file.files?.[0];
        if (!picked) return;
        statusEl.textContent = 'Uploading video…';
        try {
          const replacedVideoUrl = block.video;
          const uploaded = await uploadAuthorVideo(picked);
          block.video = uploaded.url;
          block.mimeType = uploaded.mimeType;
          block.storyboard = undefined;
          if (replacedVideoUrl && replacedVideoUrl !== uploaded.url) queueVideoDeletion(replacedVideoUrl);
          const url = URL.createObjectURL(picked);
          block.videoObjectUrl = url;
          let duration = 0;
          block.aspectRatio = await new Promise<{ width: number; height: number }>((resolve) => {
            const probe = document.createElement('video');
            probe.preload = 'metadata';
            probe.onloadedmetadata = () => {
              duration = probe.duration || 0;
              resolve({ width: probe.videoWidth || 16, height: probe.videoHeight || 9 });
            };
            probe.onerror = () => resolve({ width: 16, height: 9 });
            probe.src = url;
          });
          show(url);
          changed();
          // Timeline-hover previews, captured from the local file while it's
          // still warm. Skippable — the full-controls player falls back to a
          // plain timestamp tooltip without them.
          const tooBig = picked.size > STORYBOARD_SKIP_FILE_BYTES
            || (Number.isFinite(duration) && duration > STORYBOARD_SKIP_DURATION_SECONDS);
          if (tooBig) {
            statusEl.textContent = 'Video uploaded — timeline previews skipped for a video this large.';
            return;
          }
          let skipRequested = false;
          statusEl.textContent = '';
          const previewStatus = document.createElement('span');
          previewStatus.textContent = 'Generating timeline previews…';
          const skipButton = document.createElement('button');
          skipButton.type = 'button';
          skipButton.className = 'auth-signout';
          skipButton.textContent = 'Skip';
          skipButton.addEventListener('click', () => { skipRequested = true; });
          statusEl.append(previewStatus, ' ', skipButton);
          try {
            const generated = await generateVideoStoryboard(
              picked,
              (done, total) => { previewStatus.textContent = `Generating timeline previews… ${done}/${total}`; },
              () => skipRequested,
            );
            if (generated) {
              const uploadedStoryboard = await uploadVideoStoryboard(uploaded.url, generated.blob, generated.meta);
              if (uploadedStoryboard) {
                block.storyboard = uploadedStoryboard;
                changed();
              }
            }
          } catch { /* previews are optional — a failure never blocks the video */ }
          statusEl.textContent = '';
        } catch (error) {
          statusEl.textContent = errorMessage(error);
        }
      });
      const alt = createField('Video description', 'alt', block.alt || '', 'Describe this video');
      const playback = document.createElement('select');
      playback.dataset.field = 'playback';
      playback.setAttribute('aria-label', 'Video playback style');
      [
        ['autoplay', 'Auto play — loops muted, minimal controls'],
        ['controls', 'Viewer controls — timeline, volume, fullscreen'],
      ].forEach(([value, label]) => {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        playback.append(option);
      });
      playback.value = block.playback === 'controls' ? 'controls' : 'autoplay';
      playback.addEventListener('change', () => {
        block.playback = playback.value;
        changed();
      });
      fields.append(file, preview, alt, playback);
      // Timeline previews for a video uploaded before the feature existed —
      // the bytes come back down from R2 (needs GET in the bucket CORS rules),
      // then the same browser-side capture runs as for a fresh upload.
      if (block.video) {
        const regen = document.createElement('button');
        regen.type = 'button';
        regen.className = 'auth-signout';
        regen.textContent = block.storyboard ? 'Regenerate timeline previews' : 'Generate timeline previews';
        regen.addEventListener('click', async () => {
          regen.disabled = true;
          try {
            statusEl.textContent = 'Downloading video…';
            const response = await fetch(block.video!, { mode: 'cors' });
            if (!response.ok) throw new Error(`Could not download the video (${response.status}).`);
            const bytes = await response.blob();
            let skipRequested = false;
            statusEl.textContent = '';
            const previewStatus = document.createElement('span');
            previewStatus.textContent = 'Generating timeline previews…';
            const skipButton = document.createElement('button');
            skipButton.type = 'button';
            skipButton.className = 'auth-signout';
            skipButton.textContent = 'Skip';
            skipButton.addEventListener('click', () => { skipRequested = true; });
            statusEl.append(previewStatus, ' ', skipButton);
            const generated = await generateVideoStoryboard(
              bytes,
              (done, total) => { previewStatus.textContent = `Generating timeline previews… ${done}/${total}`; },
              () => skipRequested,
            );
            if (generated) {
              const uploadedStoryboard = await uploadVideoStoryboard(block.video!, generated.blob, generated.meta);
              if (uploadedStoryboard) {
                block.storyboard = uploadedStoryboard;
                changed();
                regen.remove();
              }
            }
            statusEl.textContent = '';
          } catch (error) {
            statusEl.textContent = error instanceof TypeError
              ? 'Could not download the video — the storage bucket CORS rules need GET access for coffeencode.cc.'
              : errorMessage(error);
          } finally {
            regen.disabled = false;
          }
        });
        fields.append(regen);
      }
      element.append(fields);
      return element;
    }
    if (block.type === 'button') {
      fields.append(
        createField('Button text', 'label', block.label || '', 'Button text'),
        createField('Button link URL', 'url', block.url || '', 'https://…'),
      );
      element.append(fields);
      return element;
    }
    if (block.type === 'website') {
      fields.append(
        createField('Link URL', 'url', block.url || '', 'https://…'),
        createField('Card title (optional)', 'title', block.title || '', 'Title'),
        createField('Card description (optional)', 'description', block.description || '', 'Description'),
      );
      element.append(fields);
      return element;
    }
    if (block.type === 'bskyPost') {
      fields.append(createField('Bluesky post URL or at:// URI', 'url', block.url || '', 'https://bsky.app/profile/…/post/…'));
      element.append(fields);
      return element;
    }
    if (block.type === 'embed') {
      const height = createField('Height in px (optional)', 'height', block.height ? String(block.height) : '', 'Default 16:9');
      height.inputMode = 'numeric';
      fields.append(
        createField('Embed URL', 'url', block.url || '', 'https://…'),
        createField('Embed title (optional)', 'title', block.title || '', 'Embedded website'),
        height,
      );
      element.append(fields);
      return element;
    }
    if (block.type === 'math') {
      fields.append(createField('TeX expression', 'tex', block.tex || '', 'e = mc^2'));
      element.append(fields);
      return element;
    }
    return element;
  }

  const insertBlock = (block: DraftBlock, after: HTMLElement | undefined, innerHtml = ''): HTMLElement => {
    const element = createBlockElement(block, innerHtml);
    state.blockElements.set(block.id, element);
    const index = state.blocks.length;
    state.blocks.push(block);
    if (after && after.parentElement === blocksEl) {
      const afterBlock = blockFor(after);
      if (afterBlock) {
        const afterIndex = state.blocks.indexOf(afterBlock);
        state.blocks.splice(index, 1);
        state.blocks.splice(afterIndex + 1, 0, block);
      }
      after.after(element);
    } else {
      blocksEl.append(element);
    }
    return element;
  }

  const convertBlock = (element: HTMLElement, type: DraftBlockType, level?: number) => {
    const block = blockFor(element);
    if (!block) return;
    const editable = element.querySelector<HTMLElement>('.draft-block__editable');
    const html = editable?.innerHTML || '';
    block.type = type;
    block.level = level;
    const replacement = createBlockElement(block, html);
    state.blockElements.set(block.id, replacement);
    element.replaceWith(replacement);
    const target = replacement.querySelector<HTMLElement>('.draft-block__editable');
    if (target) { target.focus(); placeCaretAtEnd(target); }
    changed();
  }

  // --- Import (Markdown / Word) ---
  // Reduce imported HTML to the inline tags the editor's facet serializer
  // understands: everything else is unwrapped, scripts/media dropped.
  const sanitizeImportedHtml = (root: HTMLElement) => {
    const allowed = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'INS', 'S', 'STRIKE', 'DEL', 'CODE', 'MARK', 'A', 'BR']);
    const dropped = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'IMG', 'VIDEO', 'AUDIO', 'SVG', 'TEMPLATE']);
    const clean = (node: ChildNode) => {
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      // SVG and other foreign-namespace elements are not HTML and can carry
      // active markup (script, event attributes) into the innerHTML sink.
      // Drop them outright instead of trusting the tag-name lists below.
      if (!(node instanceof HTMLElement)) { node.remove(); return; }
      const tag = node.tagName;
      if (dropped.has(tag)) { node.remove(); return; }
      [...node.childNodes].forEach(clean);
      if (allowed.has(tag)) {
        if (tag === 'A') {
          const href = node.getAttribute('href') || '';
          if (/^https?:\/\//i.test(href) || /^mailto:/i.test(href)) {
            [...node.attributes].forEach((attr) => { if (attr.name !== 'href') node.removeAttribute(attr.name); });
          } else {
            node.replaceWith(...node.childNodes);
          }
        } else {
          [...node.attributes].forEach((attr) => node.removeAttribute(attr.name));
        }
      } else {
        node.replaceWith(...node.childNodes);
      }
    };
    [...root.childNodes].forEach(clean);
  };

  // Strip pasted formatting (backgrounds, font sizes, foreign spans) back to
  // the editor's inline vocabulary. Applies to the selection when there is
  // one, otherwise the whole block.
  const clearFormatting = (editable: HTMLElement) => {
    const selection = window.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    if (range && !range.collapsed
      && editable.contains(range.startContainer) && editable.contains(range.endContainer)) {
      const probe = document.createElement('div');
      probe.append(range.extractContents());
      sanitizeImportedHtml(probe);
      const inserted = [...probe.childNodes];
      const fragment = document.createDocumentFragment();
      fragment.append(...inserted);
      range.insertNode(fragment);
      if (inserted.length) {
        const reselect = document.createRange();
        reselect.setStartBefore(inserted[0]);
        reselect.setEndAfter(inserted[inserted.length - 1]);
        selection?.removeAllRanges();
        selection?.addRange(reselect);
      }
    } else {
      sanitizeImportedHtml(editable);
      editable.normalize();
    }
    changed();
    scheduleLint(editable, 200);
  };
  const clearFormattingForSelection = () => {
    const anchor = window.getSelection()?.anchorNode;
    const host = anchor instanceof HTMLElement ? anchor : anchor?.parentElement;
    const editable = host?.closest<HTMLElement>('.draft-block__editable');
    if (editable && page.contains(editable)) clearFormatting(editable);
  };

  type ImportedBlock = { model: DraftBlock; html?: string; rows?: string[] };
  const draftBlocksFromHtml = (html: string): ImportedBlock[] => {
    const container = document.createElement('div');
    container.innerHTML = html;
    sanitizeImportedHtml(container);
    const out: ImportedBlock[] = [];
    const pushText = (inner: string, type: DraftBlockType = 'text') => {
      const probe = document.createElement('div');
      probe.innerHTML = inner;
      if (!(probe.textContent || '').trim()) return;
      out.push({ model: { id: crypto.randomUUID(), type }, html: inner });
    };
    const visit = (element: Element) => {
      const tag = element.tagName;
      if (/^H[1-6]$/.test(tag)) {
        out.push({ model: { id: crypto.randomUUID(), type: 'header', level: Number(tag[1]) }, html: element.innerHTML });
      } else if (tag === 'P') {
        pushText(element.innerHTML);
      } else if (tag === 'BLOCKQUOTE') {
        // Flatten nested paragraphs inside quotes into line breaks.
        const probe = element.cloneNode(true) as HTMLElement;
        probe.querySelectorAll('p').forEach((p) => p.replaceWith(...p.childNodes, document.createElement('br')));
        pushText(probe.innerHTML, 'blockquote');
      } else if (tag === 'PRE') {
        const code = element.querySelector('code') || element;
        const language = (code.getAttribute('class') || '').match(/language-([a-zA-Z0-9#+_-]{1,40})/)?.[1] || '';
        const plaintext = code.textContent || '';
        if (plaintext.trim()) {
          out.push({ model: { id: crypto.randomUUID(), type: 'code', language }, html: draftEscapeHtml(plaintext) });
        }
      } else if (tag === 'UL' || tag === 'OL') {
        const rows = [...element.children]
          .filter((item) => item.tagName === 'LI')
          .map((item) => item.innerHTML)
          .filter((inner) => {
            const probe = document.createElement('div');
            probe.innerHTML = inner;
            return (probe.textContent || '').trim().length > 0;
          });
        if (rows.length) {
          out.push({ model: { id: crypto.randomUUID(), type: tag === 'OL' ? 'orderedList' : 'unorderedList' }, rows });
        }
      } else if (tag === 'HR') {
        out.push({ model: { id: crypto.randomUUID(), type: 'horizontalRule' } });
      } else if (tag === 'DIV' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'MAIN' || tag === 'BODY') {
        [...element.children].forEach(visit);
      } else {
        pushText(element.innerHTML || element.textContent || '');
      }
    };
    [...container.children].forEach(visit);
    return out;
  };

  const insertImportedBlock = ({ model, html = '', rows }: ImportedBlock, after?: HTMLElement) => {
    const isList = model.type === 'unorderedList' || model.type === 'orderedList';
    const element = insertBlock(model, after, isList ? (rows?.[0] || '') : html);
    if (isList) {
      for (const rowHtml of (rows || []).slice(1)) {
        const row = document.createElement('div');
        row.className = 'draft-block__item-row';
        row.append(makeEditable(model, rowHtml, 'draft-block__editable draft-block__item-editable'));
        element.append(row);
      }
    }
    return element;
  };

  // Sniff pasted plain text for markdown syntax: block-level markers at line
  // starts, links, or inline emphasis/code. Conservative enough that ordinary
  // prose (or a lone hyphen) doesn't trigger conversion.
  const looksLikeMarkdown = (text: string): boolean => (
    /^ {0,3}#{1,6} \S/m.test(text)
    || /^ {0,3}```/m.test(text)
    || /^ {0,3}(?:[-+*]|\d{1,9}[.)]) \S/m.test(text)
    || /^ {0,3}> ?\S/m.test(text)
    || /^ {0,3}(?:[-*_]\s*){3,}$/m.test(text)
    || /\[[^\]\n]+\]\((?:https?:\/\/|mailto:)[^)\s]+\)/.test(text)
    || /(^|[\s(])\*\*[^*\n]+\*\*/.test(text)
    || /(^|[\s(])__[^_\n]+__/.test(text)
    || /`[^`\n]+`/.test(text)
  );

  // Paste handler for markdown source: inline-only markdown pastes at the
  // caret as formatted text; anything with block structure becomes real
  // editor blocks below the current one, replacing it when it was empty.
  const pasteMarkdownBlocks = async (editable: HTMLElement, text: string) => {
    let imported: ImportedBlock[] = [];
    try {
      const { marked } = await import('marked');
      imported = draftBlocksFromHtml(await marked.parse(text));
    } catch {
      return;
    }
    if (!imported.length) return;
    if (imported.length === 1 && imported[0].model.type === 'text' && imported[0].html) {
      editable.focus();
      document.execCommand('insertHTML', false, imported[0].html);
      changed();
      scheduleLint(editable, 200);
      return;
    }
    const host = editable.closest<HTMLElement>('[data-block-id]');
    let after: HTMLElement | undefined = host || undefined;
    let last: HTMLElement | undefined;
    for (const item of imported) {
      last = insertImportedBlock(item, after);
      after = last;
    }
    if (host) removeIfEmptyTextBlock(host);
    const target = last?.querySelector<HTMLElement>('.draft-block__editable:not(.draft-block__item-editable)')
      || last?.querySelector<HTMLElement>('.draft-block__item-editable')
      || last?.querySelector<HTMLElement>('input');
    if (target) { placeCaretAtEnd(target); target.focus(); }
    changed();
  };

  const importFile = async (file: File) => {
    statusEl.textContent = `Importing ${file.name}…`;
    let html = '';
    if (/\.docx$/i.test(file.name)) {
      await import('mammoth/mammoth.browser.js');
      const mammoth = (window as { mammoth?: { convertToHtml: (input: { arrayBuffer: ArrayBuffer }) => Promise<{ value: string }> } }).mammoth;
      if (!mammoth) throw new Error('The Word importer failed to load.');
      html = (await mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() })).value;
    } else {
      const { marked } = await import('marked');
      html = await marked.parse(await file.text());
    }
    const imported = draftBlocksFromHtml(html);
    if (!imported.length) throw new Error('Nothing importable was found in that file.');
    // Replace the lone empty starter block rather than appending below it.
    if (state.blocks.length === 1) {
      const only = state.blocks[0];
      const onlyElement = state.blockElements.get(only.id);
      if (only.type === 'text' && onlyElement && !(onlyElement.textContent || '').trim()) removeBlock(onlyElement);
    }
    imported.forEach((item) => insertImportedBlock(item));
    if (!titleInput.value.trim()) {
      titleInput.value = file.name.replace(/\.(md|markdown|mdx|docx)$/i, '');
    }
    changed();
    statusEl.textContent = `Imported ${file.name}.`;
  };
  importButton?.addEventListener('click', () => importInput?.click());
  importInput?.addEventListener('change', () => {
    const file = importInput.files?.[0];
    importInput.value = '';
    if (!file) return;
    importFile(file).catch((error) => {
      statusEl.textContent = errorMessage(error);
    });
  });

  const toggleInlineCode = () => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const ancestor = range.commonAncestorContainer;
    const host = ancestor instanceof HTMLElement ? ancestor : ancestor.parentElement;
    const code = host?.closest('code');
    if (code && code.parentElement) {
      const parent = code.parentElement;
      while (code.firstChild) parent.insertBefore(code.firstChild, code);
      parent.removeChild(code);
      parent.normalize();
    } else {
      const element = document.createElement('code');
      try {
        range.surroundContents(element);
      } catch {
        element.append(range.extractContents());
        range.insertNode(element);
      }
    }
    changed();
  }

  toolbar.addEventListener('mousedown', (event) => event.preventDefault());
  toolbar.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!button) return;
    if (button.hasAttribute('data-clear-format')) { clearFormattingForSelection(); return; }
    const command = button.dataset.cmd;
    if (command === 'inlineCode') { toggleInlineCode(); return; }
    if (command === 'link') {
      const url = window.prompt('Link URL (leave empty to remove a link):');
      if (url === null) return;
      if (url.trim()) document.execCommand('createLink', false, url.trim());
      else document.execCommand('unlink');
      changed();
      return;
    }
    if (command) {
      document.execCommand(command);
      changed();
      return;
    }
    const align = button.dataset.align;
    const current = currentBlockElement();
    if (align) {
      const block = current ? blockFor(current) : undefined;
      if (block && current) {
        block.alignment = block.alignment === align ? undefined : align;
        current.dataset.align = block.alignment || '';
        changed();
      }
      return;
    }
    const blockSpec = button.dataset.block;
    if (!blockSpec) return;
    const [type, level] = blockSpec.split(':') as [DraftBlockType, string?];
    const structural: DraftBlockType[] = ['horizontalRule', 'image', 'video', 'button', 'website', 'bskyPost', 'math', 'embed'];
    if (DRAFT_TEXT_TYPES.includes(type) || type === 'unorderedList' || type === 'orderedList') {
      if (current) convertBlock(current, type, level ? Number(level) : undefined);
      else {
        const element = insertBlock({ id: crypto.randomUUID(), type, level: level ? Number(level) : undefined }, undefined);
        element.querySelector<HTMLElement>('.draft-block__editable')?.focus();
      }
      return;
    }
    if (structural.includes(type)) {
      const block: DraftBlock = { id: crypto.randomUUID(), type };
      const element = insertBlock(block, current);
      // Leave a fresh paragraph underneath so writing can continue.
      insertBlock({ id: crypto.randomUUID(), type: 'text' }, element);
      // Drop the empty paragraph the block was inserted under, if there is one.
      removeIfEmptyTextBlock(current);
      element.querySelector('input')?.focus();
      changed();
    }
  });

  // --- Floating selection toolbar ---
  // A small formatting bar that hovers above any non-collapsed selection
  // inside a block editable: bold / italic / underline / strikethrough /
  // inline code / link. mousedown is swallowed so clicking a button never
  // collapses the selection it acts on.
  const selectMenu = document.createElement('div');
  selectMenu.className = 'draft-select-menu';
  selectMenu.hidden = true;
  selectMenu.setAttribute('role', 'toolbar');
  selectMenu.setAttribute('aria-label', 'Text formatting');
  const selectButtons: Array<{ cmd: string; icon: string; label: string }> = [
    { cmd: 'bold', icon: 'fa-solid fa-bold', label: 'Bold' },
    { cmd: 'italic', icon: 'fa-solid fa-italic', label: 'Italic' },
    { cmd: 'underline', icon: 'fa-solid fa-underline', label: 'Underline' },
    { cmd: 'strikeThrough', icon: 'fa-solid fa-strikethrough', label: 'Strikethrough' },
    { cmd: 'inlineCode', icon: 'fa-solid fa-code', label: 'Inline code' },
    { cmd: 'link', icon: 'fa-solid fa-link', label: 'Link' },
  ];
  selectButtons.forEach(({ cmd, icon, label }, index) => {
    if (index === 4) {
      const sep = document.createElement('span');
      sep.className = 'draft-select-menu__sep';
      sep.setAttribute('aria-hidden', 'true');
      selectMenu.append(sep);
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.cmd = cmd;
    button.title = label;
    button.setAttribute('aria-label', label);
    const iconEl = document.createElement('i');
    iconEl.className = icon;
    iconEl.setAttribute('aria-hidden', 'true');
    button.append(iconEl);
    selectMenu.append(button);
  });
  selectMenu.addEventListener('mousedown', (event) => event.preventDefault());
  page.append(selectMenu);

  const refreshSelectMenuState = () => {
    selectMenu.querySelectorAll<HTMLButtonElement>('button[data-cmd]').forEach((button) => {
      const cmd = button.dataset.cmd || '';
      if (['bold', 'italic', 'underline', 'strikeThrough'].includes(cmd)) {
        try { button.setAttribute('aria-pressed', String(document.queryCommandState(cmd))); } catch { /* unsupported */ }
      }
    });
  };
  const hideSelectMenu = () => { selectMenu.hidden = true; };
  const updateSelectMenu = () => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !selection.toString()) { hideSelectMenu(); return; }
    const range = selection.getRangeAt(0);
    const ancestor = range.commonAncestorContainer;
    const host = ancestor instanceof HTMLElement ? ancestor : ancestor.parentElement;
    const editable = host?.closest<HTMLElement>('.draft-block__editable');
    if (!editable || !page.contains(editable)) { hideSelectMenu(); return; }
    const rect = range.getBoundingClientRect();
    if (!rect.width && !rect.height) { hideSelectMenu(); return; }
    selectMenu.hidden = false;
    const menuWidth = selectMenu.offsetWidth;
    const menuHeight = selectMenu.offsetHeight;
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - menuWidth / 2, window.innerWidth - menuWidth - 8));
    const above = rect.top - menuHeight - 8;
    const top = above >= 8 ? above : rect.bottom + 8;
    selectMenu.style.left = `${left}px`;
    selectMenu.style.top = `${top}px`;
    refreshSelectMenuState();
  };
  document.addEventListener('selectionchange', updateSelectMenu, { signal: draftSpellAbort.signal });
  document.addEventListener('scroll', () => { if (!selectMenu.hidden) updateSelectMenu(); }, { capture: true, passive: true, signal: draftSpellAbort.signal });
  selectMenu.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    if (!button) return;
    const command = button.dataset.cmd;
    if (command === 'inlineCode') { toggleInlineCode(); refreshSelectMenuState(); return; }
    if (command === 'link') {
      const url = window.prompt('Link URL (leave empty to remove a link):');
      if (url === null) return;
      if (url.trim()) document.execCommand('createLink', false, url.trim());
      else document.execCommand('unlink');
      changed();
      return;
    }
    if (command) {
      document.execCommand(command);
      changed();
      refreshSelectMenuState();
    }
  });

  [titleInput, descriptionInput, tagsInput, publicationInput, sourcesInput, backlinkInput, ...(coauthorsInput ? [coauthorsInput] : [])]
    .forEach((input) => input.addEventListener('input', changed));
  coverInput.addEventListener('change', async () => {
    const picked = coverInput.files?.[0];
    if (!picked) return;
    statusEl.textContent = 'Uploading cover image…';
    try {
      state.cover = await uploadAuthorImage(picked);
      if (state.coverObjectUrl) URL.revokeObjectURL(state.coverObjectUrl);
      state.coverObjectUrl = URL.createObjectURL(picked);
      coverRemoveInput.checked = false;
      statusEl.textContent = '';
      changed();
    } catch (error) {
      statusEl.textContent = errorMessage(error);
    }
  });
  coverRemoveInput.addEventListener('change', () => {
    if (coverRemoveInput.checked) {
      state.cover = undefined;
      if (state.coverObjectUrl) { URL.revokeObjectURL(state.coverObjectUrl); state.coverObjectUrl = undefined; }
    }
    changed();
  });

  const resolveBskyPostRef = async (input: string): Promise<{ uri: string; cid: string }> => {
    let uri = input.trim();
    const web = uri.match(/^https?:\/\/(?:www\.)?bsky\.app\/profile\/([^/]+)\/post\/([a-zA-Z0-9._~:-]+)/);
    if (web) {
      const profile: { did?: string } = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(web[1])}`)
        .then(async (response): Promise<{ did?: string }> => response.ok ? await response.json() as { did?: string } : {});
      if (!profile.did) throw new Error(`Could not resolve the Bluesky account "${web[1]}".`);
      uri = `at://${profile.did}/app.bsky.feed.post/${web[2]}`;
    }
    if (!/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/app\.bsky\.feed\.post\/[a-zA-Z0-9._~:-]+$/.test(uri)) {
      throw new Error('A Bluesky post block needs a bsky.app post link or an at:// post URI.');
    }
    const posts: { posts?: Array<{ cid?: string }> } = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent(uri)}`)
      .then(async (response): Promise<{ posts?: Array<{ cid?: string }> }> => response.ok ? await response.json() as { posts?: Array<{ cid?: string }> } : {});
    const cid = posts.posts?.[0]?.cid;
    if (!cid) throw new Error('That Bluesky post could not be found.');
    return { uri, cid };
  }

  const serializeDraft = () => {
    const document: Record<string, unknown> = {
      $type: 'pub.leaflet.document',
      author: did,
      title: titleInput.value.trim() || 'Untitled',
      pages: [{
        $type: 'pub.leaflet.pages.linearDocument',
        blocks: state.blocks.flatMap((block) => {
          const element = state.blockElements.get(block.id);
          if (!element) return [];
          const serialized = serializeBlock(block, element);
          if (!serialized) return [];
          return [{ block: serialized, ...(block.alignment && block.alignment !== '#textAlignLeft' ? { alignment: block.alignment } : {}) }];
        }),
      }],
    };
    const description = descriptionInput.value.trim();
    if (description) document.description = description;
    const tags = tagsInput.value.split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 25);
    if (tags.length) document.tags = tags;
    const publication = publicationInput.value.trim();
    if (publication) {
      if (!/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/(pub\.leaflet\.publication|site\.standard\.publication)\/[a-zA-Z0-9._~:-]+$/.test(publication)) {
        throw new Error('The publication must be an at:// URI of a pub.leaflet.publication or site.standard.publication record.');
      }
      document.publication = publication;
    }
    if (state.cover) document.coverImage = state.cover;
    return document;
  }

  let cachedAuthorHandle: string | undefined;
  const draftAuthorHandle = async (): Promise<string> => {
    if (cachedAuthorHandle) return cachedAuthorHandle;
    const known = loadKnownAccounts().find((account) => account.did === did)?.handle;
    if (known) {
      cachedAuthorHandle = known;
      return known;
    }
    try {
      const response = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`);
      if (response.ok) {
        const profile = await response.json() as { handle?: unknown };
        if (typeof profile.handle === 'string' && profile.handle) {
          cachedAuthorHandle = profile.handle;
          return profile.handle;
        }
      }
    } catch { /* Fall through to the publication path hint. */ }
    return did;
  };
  // Lists pasted URL-encoded arrive as one line of %0A-joined URLs — split
  // those too so each link lands as its own source.
  const draftSources = () => [...new Set(
    sourcesInput.value.split('\n')
      .flatMap((line) => line.split(/%0a/i))
      .map((line) => line.trim())
      .filter(Boolean),
  )];
  const draftBacklink = () => backlinkInput.value.trim();
  const draftSourceLabel = (value: string) => {
    if (value.startsWith('at://')) return value;
    try { return new URL(value).hostname.replace(/^www\./, ''); } catch { return value; }
  };
  const isHttpUrl = (value: string) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' || url.protocol === 'http:';
    } catch {
      return false;
    }
  };
  const metadataValidationError = () => {
    const invalid = draftSources().find((source) => !isHttpUrl(source));
    if (invalid) return `"${invalid}" is not a valid http(s) URL.`;
    const backlink = draftBacklink();
    if (backlink && !isHttpUrl(backlink) && !/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9.]+\/[a-zA-Z0-9._~:-]+$/.test(backlink)) {
      return 'The source document must be a valid URL or at:// URI.';
    }
    return '';
  };

  let lastWrittenMetadata = '';
  const syncPostMetadata = async () => {
    const postRkey = state.postUri?.split('/').pop() || '';
    if (!postRkey) return;
    const sources = draftSources();
    const backlink = draftBacklink();
    const key = JSON.stringify({ postRkey, sources, backlink });
    if (key === lastWrittenMetadata) return;
    if (!sources.length && !backlink) {
      if (state.metadataExisted) {
        await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection: POST_METADATA_COLLECTION, rkey: postRkey });
      }
      state.metadataExisted = false;
      state.metadataCreatedAt = undefined;
      lastWrittenMetadata = key;
      return;
    }
    state.metadataCreatedAt = state.metadataCreatedAt || new Date().toISOString();
    const record: Record<string, unknown> = { $type: POST_METADATA_COLLECTION, createdAt: state.metadataCreatedAt };
    if (sources.length) record.sources = sources;
    if (backlink) record.backlink = backlink;
    await repoRequest('com.atproto.repo.putRecord', { repo: did, collection: POST_METADATA_COLLECTION, rkey: postRkey, record });
    state.metadataExisted = true;
    lastWrittenMetadata = key;
  };

  const publicationUrls = new Map<string, string>();
  const loadDraftPublications = async () => {
    const publications: Array<{ uri: string; label: string }> = [];
    for (const collection of ['site.standard.publication', 'pub.leaflet.publication'] as const) {
      try {
        const query = new URLSearchParams({ repo: did, collection, limit: '100' });
        const response = await repoRequest(`com.atproto.repo.listRecords?${query}`);
        const payload = await response.json() as {
          records?: Array<{ uri?: unknown; value?: Record<string, unknown> }>;
        };
        for (const record of payload.records || []) {
          if (typeof record.uri !== 'string') continue;
          const value = record.value || {};
          if (typeof value.url === 'string' && value.url) publicationUrls.set(record.uri, value.url);
          const name = typeof value.name === 'string' && value.name.trim() ? value.name.trim()
            : typeof value.title === 'string' && value.title.trim() ? value.title.trim()
            : record.uri.split('/').pop() || record.uri;
          publications.push({ uri: record.uri, label: name });
        }
      } catch { /* A missing collection just means no publications of that type. */ }
    }
    const previous = publicationInput.value;
    publicationInput.replaceChildren();
    const none = document.createElement('option');
    none.value = '';
    none.textContent = publications.length ? 'No publication' : 'No publications found in your repository';
    publicationInput.append(none);
    for (const publication of publications) {
      const option = document.createElement('option');
      option.value = publication.uri;
      option.textContent = publication.label;
      publicationInput.append(option);
    }
    if (previous && !publications.some((publication) => publication.uri === previous)) {
      const option = document.createElement('option');
      option.value = previous;
      option.textContent = previous;
      publicationInput.append(option);
    }
    publicationInput.value = previous;
    return publications;
  };

  const resolvePendingPostRefs = async () => {
    for (const block of state.blocks) {
      if (block.type === 'bskyPost' && !block.postRef) {
        const element = state.blockElements.get(block.id);
        const input = element?.querySelector<HTMLInputElement>('[data-field="url"]')?.value.trim();
        if (input) block.postRef = await resolveBskyPostRef(input);
      }
    }
  };

  const draftPlainText = (pages: unknown): string => {
    const texts: string[] = [];
    const read = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(read); return; }
      const record = node as Record<string, unknown>;
      if (typeof record.plaintext === 'string' && record.plaintext.trim()) texts.push(record.plaintext.trim());
      read(record.children);
      read(record.content);
      read(record.block);
      read(record.pages);
      read(record.blocks);
    };
    read(pages);
    return texts.join('\n\n').slice(0, 30000);
  };

  const showPublishedLink = () => {
    publishButton.innerHTML = state.publishedUri
      ? '<i class="fa-solid fa-rotate" aria-hidden="true"></i> Update'
      : '<i class="fa-solid fa-paper-plane" aria-hidden="true"></i> Publish';
    if (!publishedLink) return;
    const postMatch = state.postUri?.match(/^at:\/\/[^/]+\/site\.standard\.document\/([a-zA-Z0-9._~:-]+)$/);
    if (postMatch) {
      const postRkey = postMatch[1];
      publishedLink.href = `/author/${encodeURIComponent(cachedAuthorHandle || did)}/${encodeURIComponent(postRkey)}`;
      publishedLink.hidden = false;
      publishedLink.removeAttribute('target');
      publishedLink.removeAttribute('rel');
      // Swap the DID for the reader-facing handle once it resolves — the
      // canonical story URL is /author/{handle}/{rkey}.
      void draftAuthorHandle().then((handle) => {
        if (handle !== did && state.postUri?.endsWith(`/${postRkey}`)) {
          publishedLink.href = `/author/${encodeURIComponent(handle)}/${encodeURIComponent(postRkey)}`;
        }
      });
      return;
    }
    if (state.publishedUri) {
      publishedLink.href = `https://pdsls.dev/${state.publishedUri}`;
      publishedLink.hidden = false;
      publishedLink.target = '_blank';
      publishedLink.rel = 'noopener';
      return;
    }
    publishedLink.hidden = true;
    publishedLink.removeAttribute('href');
  };

  const sync = async (manual = false) => {
    if (state.syncing) return;
    state.syncing = true;
    const versionAtStart = state.version;
    saveButton.disabled = true;
    statusEl.textContent = 'Syncing draft…';
    try {
      await resolvePendingPostRefs();
      const now = new Date().toISOString();
      state.createdAt = state.createdAt || now;
      const draftDocument = serializeDraft();
      const draftSourceList = draftSources();
      const draftBacklinkValue = draftBacklink();
      await repoRequest('com.atproto.repo.putRecord', {
        repo: did,
        collection: DRAFT_COLLECTION,
        rkey,
        record: {
          $type: DRAFT_COLLECTION,
          createdAt: state.createdAt,
          updatedAt: now,
          title: draftDocument.title,
          ...(typeof draftDocument.description === 'string' ? { description: draftDocument.description } : {}),
          ...(draftSourceList.length ? { sources: draftSourceList } : {}),
          ...(draftBacklinkValue ? { backlink: draftBacklinkValue } : {}),
          ...(state.publishedUri ? { publishedUri: state.publishedUri } : {}),
          ...(state.postUri ? { postUri: state.postUri } : {}),
          ...(state.publishedAt ? { publishedAt: state.publishedAt } : {}),
          ...(coauthorTokens().length ? { coauthors: coauthorTokens() } : {}),
          document: draftDocument,
        },
      });
      // The draft record now matches the editor, so videos removed from an
      // unpublished draft can leave the bucket. Published-story videos wait for
      // the next successful update so the live post never loses its bytes.
      void cleanupDraftVideoDeletions();
      if (state.postUri && !metadataValidationError()) {
        // The published story's sources card lives in a separate record keyed
        // by the post rkey; keep it in step with the draft fields.
        try {
          await syncPostMetadata();
        } catch (error) { // Metadata sync must not fail the draft sync.
          console.warn('Post metadata could not be synced:', error);
        }
      }
      state.exists = true;
      // A synced draft record is previewable by link.
      if (previewLinkButton) previewLinkButton.hidden = false;
      state.savedVersion = versionAtStart;
      // If edits arrived mid-sync the backup holds them; only clear when clean.
      if (state.version === state.savedVersion) clearBackup();
      statusEl.textContent = `Synced at ${new Date().toLocaleTimeString(undefined, { timeStyle: 'short' })}.`;
    } catch (error) {
      // Preserve everything locally so a lost session never loses the draft.
      writeBackup();
      statusEl.textContent = error instanceof Error ? error.message : 'The draft could not be synced.';
      if (manual) throw error;
    } finally {
      state.syncing = false;
      saveButton.disabled = false;
    }
  }

  saveButton.addEventListener('click', () => { void sync(true).catch(() => {}); });
  deleteButton.addEventListener('click', async () => {
    if (!window.confirm('Delete this draft? This cannot be undone.')) return;
    deleteButton.disabled = true;
    try {
      if (state.exists) {
        await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection: DRAFT_COLLECTION, rkey });
      }
      clearBackup();
      state.savedVersion = state.version;
      window.location.assign('/account/author/draft');
    } catch (error) {
      statusEl.textContent = errorMessage(error);
      deleteButton.disabled = false;
    }
  });
  const publishDialog = page.querySelector<HTMLDialogElement>('[data-draft-publish-dialog]');
  const publishPreview = publishDialog?.querySelector<HTMLElement>('[data-draft-publish-preview]');
  const publishConfirm = publishDialog?.querySelector<HTMLButtonElement>('[data-draft-publish-confirm]');
  const scheduleInput = publishDialog?.querySelector<HTMLInputElement>('[data-draft-schedule]');
  const updateNoteRow = publishDialog?.querySelector<HTMLElement>('[data-draft-update-note-row]');
  const updateNoteInput = publishDialog?.querySelector<HTMLInputElement>('[data-draft-update-note]');
  // datetime-local wants "YYYY-MM-DDTHH:mm" in local time.
  const toLocalInputValue = (date: Date) => {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  };
  const scheduledFromInput = () => {
    const value = scheduleInput?.value ? new Date(scheduleInput.value) : undefined;
    return value && Number.isFinite(value.getTime()) && value.getTime() > Date.now() + 30000 ? value : undefined;
  };
  const refreshPublishConfirmLabel = (updating: boolean) => {
    if (!publishConfirm) return;
    publishConfirm.innerHTML = scheduledFromInput()
      ? '<i class="fa-regular fa-clock" aria-hidden="true"></i> Schedule'
      : updating
        ? '<i class="fa-solid fa-rotate" aria-hidden="true"></i> Update'
        : '<i class="fa-solid fa-paper-plane" aria-hidden="true"></i> Publish';
  };
  const publishDraft = async () => {
    state.syncing = true;
    publishButton.disabled = true;
    saveButton.disabled = true;
    statusEl.textContent = 'Publishing…';
    try {
      await resolvePendingPostRefs();
      const now = new Date().toISOString();
      const draftDocument = serializeDraft();
      const publication = publicationInput.value.trim();
      const site = /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/site\.standard\.publication\/[a-zA-Z0-9._~:-]+$/.test(publication)
        ? publication
        : undefined;
      // A future "Publish at" schedules the story: the record is written now
      // with a future publishedAt, the site keeps it out of listings until the
      // time passes, and its URL works as a preview link immediately.
      const scheduleValue = scheduleInput?.value ? new Date(scheduleInput.value) : undefined;
      const scheduledFor = scheduleValue && Number.isFinite(scheduleValue.getTime())
        && scheduleValue.getTime() > Date.now() + 30000
        ? scheduleValue.toISOString()
        : undefined;
      // Republishing updates the records in place — the document URIs, and so
      // the story's canonical path, stay the same.
      const existingDocRkey = state.publishedUri
        ?.match(/^at:\/\/[^/]+\/pub\.leaflet\.document\/([a-zA-Z0-9._~:-]+)$/)?.[1];
      const existingPostRkey = state.postUri
        ?.match(/^at:\/\/[^/]+\/site\.standard\.document\/([a-zA-Z0-9._~:-]+)$/)?.[1];
      // Capture the live Leaflet document's video references before replacing
      // it. After the write succeeds, anything missing from the new document is
      // safe to remove from R2 — even if the edit happened in another session.
      const priorPublishedVideos = new Set<string>();
      if (existingDocRkey) {
        try {
          const priorQuery = new URLSearchParams({ repo: did, collection: 'pub.leaflet.document', rkey: existingDocRkey });
          const priorResponse = await repoRequest(`com.atproto.repo.getRecord?${priorQuery}`);
          if (priorResponse.ok) {
            const priorRecord = await priorResponse.json() as { value?: unknown };
            collectVideoUrls(priorRecord.value, priorPublishedVideos);
          }
        } catch { /* Cleanup falls back to removals tracked in this editor. */ }
      }
      // Keep the original publishedAt for stories already live; a cleared
      // schedule field on a scheduled story means "publish now".
      const publishedAt = scheduledFor
        || (state.publishedAt && Date.parse(state.publishedAt) <= Date.now() ? state.publishedAt : now);

      let postRef: { uri: string; cid: string } | undefined;
      if (site) {
        // site.standard.document.path joins with the publication's url to form
        // the document's canonical web URL — standard.site readers and
        // verification rely on it resolving to this site's rendered page.
        const docRkey = existingPostRkey || createTid();
        // A republish only swaps the record's `site`. The rkey — and normally the
        // stored path — stay exactly as first published, so the story's link never
        // changes when it moves between publications. (A stored path that can't
        // resolve to this page gets repaired below.)
        let documentPath = '';
        let priorUpdates: Array<{ at: string; note?: string }> = [];
        if (existingPostRkey) {
          try {
            const existingResponse = await repoRequest(`com.atproto.repo.getRecord?${new URLSearchParams({ repo: did, collection: 'site.standard.document', rkey: existingPostRkey })}`);
            if (existingResponse.ok) {
              const existingValue = (await existingResponse.json() as { value?: { path?: unknown; updates?: unknown } }).value;
              if (typeof existingValue?.path === 'string' && existingValue.path) documentPath = existingValue.path;
              if (Array.isArray(existingValue?.updates)) {
                priorUpdates = existingValue.updates.filter(
                  (entry): entry is { at: string; note?: string } => Boolean(entry) && typeof (entry as { at?: unknown }).at === 'string',
                );
              }
            }
          } catch { /* Update history is best-effort — the record still writes. */ }
        }
        // Cardyb (Bluesky's link card service) verifies a page by checking
        // publication.url + document.path against the pasted URL, so the path
        // must be the page's path minus the publication url's path. Resolve the
        // publication url even when it isn't in the loaded dropdown — a typed
        // at:// URI otherwise falls back to a full path that can't verify.
        if (!publicationUrls.has(site)) {
          try {
            const parts = site.split('/');
            const pubResponse = await repoRequest(`com.atproto.repo.getRecord?${new URLSearchParams({ repo: parts[2], collection: parts[3], rkey: parts[4] })}`);
            if (pubResponse.ok) {
              const pubValue = (await pubResponse.json() as { value?: { url?: unknown } }).value;
              if (typeof pubValue?.url === 'string' && pubValue.url) publicationUrls.set(site, pubValue.url);
            }
          } catch { /* Unresolvable publication urls fall back to the full path. */ }
        }
        let basePath = '';
        let publicationOrigin = '';
        try {
          const pubUrl = new URL(publicationUrls.get(site) || '');
          basePath = pubUrl.pathname.replace(/\/+$/, '');
          publicationOrigin = pubUrl.origin;
        } catch { /* Publications without a resolvable url keep the full path. */ }
        let authorHandle = await draftAuthorHandle();
        if (authorHandle === did) {
          // Last resort: publications mounted at /author/{handle} already carry
          // the handle in their url, so reuse it rather than writing a DID path
          // that won't match the site's canonical /author/{handle}/{rkey} URL.
          const hinted = basePath.match(/^\/author\/([^/]+)/)?.[1];
          if (hinted) authorHandle = decodeURIComponent(hinted);
        }
        const pagePath = `/author/${encodeURIComponent(authorHandle)}/${encodeURIComponent(docRkey)}`;
        const expectedPath = basePath && pagePath.startsWith(`${basePath}/`)
          ? pagePath.slice(basePath.length)
          : pagePath;
        if (!documentPath) {
          documentPath = expectedPath;
        } else if (documentPath !== expectedPath && publicationOrigin === window.location.origin) {
          // Repair a stored path that no longer resolves to this page — stale
          // paths (e.g. a full /author/... path under an /author/{handle}
          // publication) make cardyb mark the record unverified, so pasted
          // links render as plain link cards instead of standard.site cards.
          documentPath = expectedPath;
        }
        const standardRecord: Record<string, unknown> = {
          $type: 'site.standard.document',
          site,
          path: documentPath,
          title: draftDocument.title,
          publishedAt,
          author: did,
          content: { $type: 'pub.leaflet.content', pages: draftDocument.pages },
        };
        const coAuthorDids = await resolveCoauthorDids();
        if (coAuthorDids.length) standardRecord.authors = [did, ...coAuthorDids];
        if (existingPostRkey) {
          // Republishes stamp updatedAt; an update note appends to the update
          // history readers see under the headline.
          standardRecord.updatedAt = now;
          const note = updateNoteInput?.value.trim() || '';
          if (note) {
            standardRecord.updates = [...priorUpdates, { at: now, note }].slice(-20);
            standardRecord.updateNote = note;
          } else if (priorUpdates.length) {
            standardRecord.updates = priorUpdates;
          }
        }
        const textContent = draftPlainText(draftDocument.pages);
        const description = typeof draftDocument.description === 'string' && draftDocument.description.trim()
          ? draftDocument.description.trim()
          : textContent.slice(0, 300).trim();
        if (description) standardRecord.description = description;
        if (Array.isArray(draftDocument.tags)) standardRecord.tags = draftDocument.tags;
        if (draftDocument.coverImage) standardRecord.coverImage = draftDocument.coverImage;
        if (textContent) standardRecord.textContent = textContent;
        const standardResponse = await repoRequest('com.atproto.repo.putRecord', {
          repo: did,
          collection: 'site.standard.document',
          rkey: docRkey,
          record: standardRecord,
        });
        const standardResult = await standardResponse.json() as { uri?: unknown; cid?: unknown };
        if (typeof standardResult.uri !== 'string' || typeof standardResult.cid !== 'string') {
          throw new Error('The account provider did not return the published story record.');
        }
        state.postUri = standardResult.uri;
        postRef = { uri: standardResult.uri, cid: standardResult.cid };
      }

      const leafRecord = { ...draftDocument, publishedAt, ...(postRef ? { postRef } : {}) };
      const response = existingDocRkey
        ? await repoRequest('com.atproto.repo.putRecord', {
          repo: did,
          collection: 'pub.leaflet.document',
          rkey: existingDocRkey,
          record: leafRecord,
        })
        : await repoRequest('com.atproto.repo.createRecord', {
          repo: did,
          collection: 'pub.leaflet.document',
          record: leafRecord,
        });
      const result = await response.json() as { uri?: unknown };
      if (typeof result.uri !== 'string') throw new Error('The account provider did not return the published document URI.');
      state.publishedUri = result.uri;
      state.publishedAt = publishedAt;
      // The live story now references exactly the current editor videos. Delete
      // everything the update removed, plus any draft-only removals waiting for
      // this publish because the old live story still needed them.
      await cleanupPublishedVideoDeletions(priorPublishedVideos);
      showPublishedLink();
      // Drop the edge-cached story/post lists so readers see the new version
      // right away instead of waiting out the cache TTL.
      const publishedPostRkey = state.postUri?.split('/').pop() || '';
      if (publishedPostRkey) {
        void (async () => {
          const handle = await draftAuthorHandle();
          await siteApiFetch('/api/author/cache/purge', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              did,
              rkey: publishedPostRkey,
              ...(site ? { site } : {}),
              path: `/author/${encodeURIComponent(handle)}/${encodeURIComponent(publishedPostRkey)}`,
            }),
          });
        })().catch(() => { /* A failed purge just means the cache ages out. */ });
      }
      state.syncing = false;
      await sync();
      if (updateNoteInput) updateNoteInput.value = '';
      statusEl.textContent = scheduledFor
        ? `Scheduled for ${scheduleValue!.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} — the story link works as a preview now and the story lists itself when the time comes.`
        : existingDocRkey
          ? 'Updated the published post — same link, latest content.'
          : state.postUri
            ? 'Published to Coffee & Code. The story link is live next to the Save button.'
            : 'Published as a Leaflet document. Add a site.standard.publication URI in metadata to also publish it to Coffee & Code.';
    } catch (error) {
      state.syncing = false;
      statusEl.textContent = error instanceof Error ? error.message : 'The draft could not be published.';
    } finally {
      publishButton.disabled = false;
      saveButton.disabled = false;
    }
  };

  const openPublishDialog = async () => {
    if (!publishDialog || !publishPreview || !publishConfirm) {
      await publishDraft();
      return;
    }
    const title = titleInput.value.trim() || 'Untitled';
    const description = descriptionInput.value.trim();
    const handle = await draftAuthorHandle();
    const updating = Boolean(state.publishedUri);
    const dialogTitle = publishDialog.querySelector<HTMLElement>('#draft-publish-dialog-title');
    if (dialogTitle) dialogTitle.textContent = updating ? 'Update post' : 'Publish post';
    const dialogIntro = publishDialog.querySelector<HTMLElement>('.draft-publish-dialog__intro');
    if (dialogIntro) {
      dialogIntro.textContent = updating
        ? 'This will update the existing record on your account — the link stays the same and the Coffee & Code home page will show the latest version.'
        : 'Publishing this post will publish it as a record on your account, and it will be shown on the Coffee & Code home page.';
    }
    if (scheduleInput) {
      scheduleInput.min = toLocalInputValue(new Date(Date.now() + 5 * 60 * 1000));
      // Prefill with the existing schedule when the story is still scheduled.
      scheduleInput.value = state.publishedAt && Date.parse(state.publishedAt) > Date.now()
        ? toLocalInputValue(new Date(state.publishedAt))
        : '';
      scheduleInput.oninput = () => refreshPublishConfirmLabel(updating);
    }
    refreshPublishConfirmLabel(updating);
    // Update notes only apply to stories already on the site.
    if (updateNoteRow) updateNoteRow.hidden = !(updating && state.postUri);
    publishPreview.replaceChildren();
    if (state.coverObjectUrl) {
      const image = document.createElement('img');
      image.className = 'draft-share-card__image';
      image.src = state.coverObjectUrl;
      image.alt = '';
      publishPreview.append(image);
    }
    const cardBody = document.createElement('div');
    cardBody.className = 'draft-share-card__body';
    const cardTitle = document.createElement('span');
    cardTitle.className = 'draft-share-card__title';
    cardTitle.textContent = title;
    cardBody.append(cardTitle);
    if (description) {
      const cardDescription = document.createElement('p');
      cardDescription.className = 'draft-share-card__description';
      cardDescription.textContent = description;
      cardBody.append(cardDescription);
    }
    const cardMeta = document.createElement('span');
    cardMeta.className = 'draft-share-card__meta';
    cardMeta.textContent = `${handle === did ? did : `@${handle}`} · coffeencode.cc`;
    cardBody.append(cardMeta);
    publishPreview.append(cardBody);
    publishConfirm.disabled = false;
    publishDialog.showModal();
  };
  publishDialog?.querySelector<HTMLButtonElement>('[data-draft-publish-cancel]')
    ?.addEventListener('click', () => publishDialog.close());
  publishDialog?.addEventListener('click', (event) => {
    if (event.target === publishDialog) publishDialog.close();
  });
  publishConfirm?.addEventListener('click', () => {
    publishDialog?.close();
    void publishDraft();
  });
  publishButton.addEventListener('click', () => {
    if (state.syncing) return;
    const metaError = metadataValidationError();
    if (metaError) { statusEl.textContent = metaError; return; }
    void openPublishDialog();
  });
  const shortcutsDialog = page.querySelector<HTMLDialogElement>('[data-draft-shortcuts-dialog]');
  toolbar.querySelector<HTMLButtonElement>('[data-draft-shortcuts]')
    ?.addEventListener('click', () => shortcutsDialog?.showModal());
  shortcutsDialog?.querySelector<HTMLButtonElement>('[data-draft-shortcuts-close]')
    ?.addEventListener('click', () => shortcutsDialog.close());
  shortcutsDialog?.addEventListener('click', (event) => {
    if (event.target === shortcutsDialog) shortcutsDialog.close();
  });
  window.addEventListener('beforeunload', (event) => {
    if (state.version !== state.savedVersion && !state.syncing) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  const timer = window.setInterval(() => {
    if (state.version !== state.savedVersion) void sync();
  }, DRAFT_SYNC_INTERVAL_MS);
  window.addEventListener('pagehide', () => {
    window.clearInterval(timer);
    // Last-chance flush: anything still unsynced lands in localStorage.
    if (state.version !== state.savedVersion) writeBackup();
  }, { once: true });

  // Load the existing record (if any) and hydrate the editor. A local backup
  // newer than the stored record wins — it holds changes that never synced.
  let restoredFromBackup = false;
  const syncedDraftVideoUrls = new Set<string>();
  try {
    await loadDraftPublications();
    const query = new URLSearchParams({ repo: did, collection: DRAFT_COLLECTION, rkey });
    const activeSession = requireSession();
    const hydrateDraft = async (value: Record<string, unknown>) => {
      if (typeof value.createdAt === 'string' && !state.createdAt) state.createdAt = value.createdAt;
      const doc = value.document as Record<string, unknown> | undefined;
      titleInput.value = typeof doc?.title === 'string' ? doc.title : '';
      descriptionInput.value = typeof doc?.description === 'string' ? doc.description : '';
      tagsInput.value = Array.isArray(doc?.tags) ? doc.tags.filter((tag): tag is string => typeof tag === 'string').join(', ') : '';
      const storedPublication = typeof doc?.publication === 'string' ? doc.publication : '';
      if (storedPublication && ![...publicationInput.options].some((option) => option.value === storedPublication)) {
        const option = document.createElement('option');
        option.value = storedPublication;
        option.textContent = storedPublication;
        publicationInput.append(option);
      }
      publicationInput.value = storedPublication;
      if (Array.isArray(value.sources)) {
        sourcesInput.value = value.sources.filter((source): source is string => typeof source === 'string').join('\n');
      }
      if (typeof value.backlink === 'string') backlinkInput.value = value.backlink;
      if (coauthorsInput) {
        coauthorsInput.value = Array.isArray(value.coauthors)
          ? value.coauthors.filter((token): token is string => typeof token === 'string').join(', ')
          : '';
      }
      if (state.postUri) {
        // Older drafts may predate stored sources — hydrate from the published
        // story's metadata record so the fields match what readers see.
        try {
          const postRkey = state.postUri.split('/').pop() || '';
          const meta = postRkey ? await fetchPostMetadataRecord(did, postRkey) : undefined;
          state.metadataExisted = Boolean(meta);
          state.metadataCreatedAt = typeof meta?.createdAt === 'string' ? meta.createdAt : undefined;
          if (!sourcesInput.value.trim() && Array.isArray(meta?.sources)) sourcesInput.value = meta.sources.join('\n');
          if (!backlinkInput.value.trim() && typeof meta?.backlink === 'string') backlinkInput.value = meta.backlink;
          // Only skip the next sync when a record exists to compare against.
          // Seeding the key while the record is missing would make
          // syncPostMetadata believe it already wrote these fields.
          if (meta) {
            lastWrittenMetadata = JSON.stringify({ postRkey, sources: draftSources(), backlink: draftBacklink() });
          } else if (draftSources().length || draftBacklink()) {
            // A published story whose metadata record is missing self-heals on
            // load — drafts that stored sources only on the draft itself would
            // otherwise wait for the next save before readers see them.
            void syncPostMetadata().catch((error) => console.warn('Post metadata could not be synced:', error));
          }
        } catch { /* Missing metadata is fine; the fields just stay as stored. */ }
      }
      if (doc?.coverImage && typeof doc.coverImage === 'object') {
        state.cover = doc.coverImage;
        const cid = (doc.coverImage as { ref?: { $link?: unknown } }).ref?.$link;
        if (typeof cid === 'string') {
          const blobResponse = await activeSession.fetchHandler(`/xrpc/com.atproto.sync.getBlob?${new URLSearchParams({ did, cid })}`);
          if (blobResponse.ok) state.coverObjectUrl = URL.createObjectURL(await blobResponse.blob());
        }
      }
      const pages = Array.isArray(doc?.pages) ? doc.pages : [];
      const linear = pages.find((entry): entry is Record<string, unknown> => Boolean(entry)
        && typeof entry === 'object' && (entry as Record<string, unknown>).$type === 'pub.leaflet.pages.linearDocument'
        && Array.isArray((entry as Record<string, unknown>).blocks));
      for (const wrapper of (linear?.blocks as Array<Record<string, unknown>> | undefined) || []) {
        const raw = wrapper?.block as Record<string, unknown> | undefined;
        if (!raw || typeof raw !== 'object') continue;
        const alignment = typeof wrapper?.alignment === 'string' ? wrapper.alignment : undefined;
        const model = draftBlockFromLeaflet(raw, alignment);
        if (!model) continue;
        let inner = '';
        if (model.type === 'unorderedList' || model.type === 'orderedList') {
          const flatten = (children: unknown): string[] => {
            if (!Array.isArray(children)) return [];
            return children.flatMap((child) => {
              const item = child as { content?: { plaintext?: unknown; facets?: DraftFacet[] }; children?: unknown; orderedListChildren?: { children?: unknown }; unorderedListChildren?: { children?: unknown } };
              const text = typeof item?.content?.plaintext === 'string'
                ? richTextToHtml(item.content.plaintext, Array.isArray(item.content.facets) ? item.content.facets : undefined)
                : '';
              return [text, ...flatten(item?.children), ...flatten(item?.orderedListChildren?.children), ...flatten(item?.unorderedListChildren?.children)];
            });
          };
          const rows = flatten((raw as { children?: unknown }).children);
          insertBlock(model, undefined, rows[0] || '');
          const element = state.blockElements.get(model.id)!;
          for (const html of rows.slice(1)) {
            const row = document.createElement('div');
            row.className = 'draft-block__item-row';
            row.append(makeEditable(model, html, 'draft-block__editable draft-block__item-editable'));
            element.append(row);
          }
          continue;
        }
        if (DRAFT_TEXT_TYPES.includes(model.type) && typeof raw.plaintext === 'string') {
          inner = model.type === 'code'
            ? draftEscapeHtml(raw.plaintext)
            : richTextToHtml(raw.plaintext, Array.isArray(raw.facets) ? raw.facets as DraftFacet[] : undefined);
        }
        if (model.type === 'image' && model.image && typeof model.image === 'object') {
          const cid = (model.image as { ref?: { $link?: unknown } }).ref?.$link;
          if (typeof cid === 'string') {
            const blobResponse = await activeSession.fetchHandler(`/xrpc/com.atproto.sync.getBlob?${new URLSearchParams({ did, cid })}`);
            if (blobResponse.ok) model.imageObjectUrl = URL.createObjectURL(await blobResponse.blob());
          }
        }
        insertBlock(model, undefined, inner);
      }
    };

    const response = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query.toString()}`);
    if (response.ok) {
      const payload = await response.json() as { value?: Record<string, unknown> };
      const remoteValue = payload.value;
      collectVideoUrls(remoteValue?.document, syncedDraftVideoUrls);
      if (session?.did !== did) return;
      state.exists = true;
      if (previewLinkButton) previewLinkButton.hidden = false;
      state.createdAt = typeof remoteValue?.createdAt === 'string' ? remoteValue.createdAt : undefined;
      if (typeof remoteValue?.publishedAt === 'string') {
        state.publishedAt = remoteValue.publishedAt;
      }
      if (typeof remoteValue?.publishedUri === 'string' && /^at:\/\//.test(remoteValue.publishedUri)) {
        state.publishedUri = remoteValue.publishedUri;
      }
      if (typeof remoteValue?.postUri === 'string' && /^at:\/\//.test(remoteValue.postUri)) {
        state.postUri = remoteValue.postUri;
      }
      const backup = loadBackup();
      const remoteUpdatedAt = Date.parse(typeof remoteValue?.updatedAt === 'string' ? remoteValue.updatedAt : '') || 0;
      if (backup && backup.savedAt > remoteUpdatedAt) {
        restoredFromBackup = true;
        await hydrateDraft(backup.record);
      } else {
        await hydrateDraft(remoteValue || {});
      }
    } else {
      const payload = await response.json().catch(() => null) as { error?: string } | null;
      const missing = response.status === 404 || (response.status === 400 && payload?.error === 'RecordNotFound');
      if (!missing) {
        if (response.status === 401 || response.status === 403) {
          statusEl.textContent = 'Your account needs author permissions for drafts. Sign out, then sign in again and approve the requested permissions.';
          if (gate) gate.hidden = false;
          return;
        }
        throw new Error(payload?.error || `Could not load the draft (${response.status}).`);
      }
      // Nothing on the PDS yet — a local backup may still hold the draft.
      const backup = loadBackup();
      if (backup) {
        restoredFromBackup = true;
        await hydrateDraft(backup.record);
      }
    }
  } catch (error) {
    statusEl.textContent = error instanceof Error ? error.message : 'Could not load the draft.';
    return;
  }

  // If a restored backup or another browser already removed a video from the
  // synced draft, queue that object for cleanup now rather than waiting for the
  // user to remove it again. Until the exact live record is read at publish
  // time, treat videos in a published draft as potentially live — deleting them
  // early would break the public story.
  const loadedVideoUrls = currentVideoUrls();
  syncedDraftVideoUrls.forEach((url) => {
    if (!loadedVideoUrls.has(url)) queueVideoDeletion(url);
  });
  if (state.publishedUri) loadedVideoUrls.forEach((url) => publishedVideoUrls.add(url));

  if (!state.blocks.length) insertBlock({ id: crypto.randomUUID(), type: 'text' }, undefined);
  if (restoredFromBackup) {
    // Leave the draft dirty so the autosync pushes the restored copy back up
    // now that the user is signed in again.
    markDirty();
    void sync();
  } else {
    state.savedVersion = state.version;
  }
  workspace.hidden = false;
  showPublishedLink();
  statusEl.textContent = restoredFromBackup
    ? 'Restored unsaved changes from this browser — syncing…'
    : state.exists ? 'Draft loaded.' : 'New draft — it will sync automatically.';
  renderPreview();
}
