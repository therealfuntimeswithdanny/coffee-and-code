import { requireSession, siteApiFetch } from '../../atproto-auth';
import { uploadAuthorImage } from '../../authorMedia';

// Media uploads for the editor: images go to the author's PDS as blobs,
// videos straight to R2 through presigned URLs, and pasted web images are
// fetched through the site's image proxy first.

// Timeline-hover previews for the full-controls player: one JPEG sprite plus
// the grid geometry needed to slice it. Generated in the author's browser at
// upload time and stored next to the video in R2.
export type VideoStoryboard = {
  sprite: string;
  /** milliseconds between frames — integer, since ATProto has no float type */
  interval: number;
  width: number;
  height: number;
  displayWidth?: number;
  displayHeight?: number;
  cols: number;
  rows: number;
  frames: number;
};

// Videos upload directly from the browser to R2 using a short-lived presigned
// URL. This avoids sending large request bodies through the Worker proxy and
// avoids the PDS blob-size limit. The Worker only prepares and verifies uploads.
const VIDEO_MAX_BYTES = 1 * 1024 * 1024 * 1024;
export async function uploadAuthorVideo(file: File): Promise<{ url: string; mimeType: string }> {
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
export const STORYBOARD_SKIP_FILE_BYTES = 700 * 1024 * 1024;
export const STORYBOARD_SKIP_DURATION_SECONDS = 30 * 60;
const STORYBOARD_TIMEOUT_MS = 120000;

// Scrubs a local video file with a hidden player and paints frames into a
// JPEG sprite grid. Returns null when skipped or the video can't be decoded.
export async function generateVideoStoryboard(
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
export async function uploadVideoStoryboard(videoUrl: string, blob: Blob, meta: Omit<VideoStoryboard, 'sprite'>): Promise<VideoStoryboard | null> {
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


export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;

export const imageDimensions = (url: string) => new Promise<{ width: number; height: number }>((resolve) => {
  const img = new Image();
  img.onload = () => resolve({ width: img.naturalWidth || 1, height: img.naturalHeight || 1 });
  img.onerror = () => resolve({ width: 1, height: 1 });
  img.src = url;
});

export const videoMetadata = (url: string) => new Promise<{ width: number; height: number; duration: number }>((resolve) => {
  const probe = document.createElement('video');
  probe.preload = 'metadata';
  probe.onloadedmetadata = () => resolve({ width: probe.videoWidth || 16, height: probe.videoHeight || 9, duration: probe.duration || 0 });
  probe.onerror = () => resolve({ width: 16, height: 9, duration: 0 });
  probe.src = url;
});

// Copy an image from another site: the Worker fetches it (browsers can't
// read most cross-origin images) and hands the bytes back for a PDS upload.
export async function fetchRemoteImage(src: string): Promise<File> {
  if (src.startsWith('data:image/')) {
    const response = await fetch(src);
    const blob = await response.blob();
    if (blob.size > IMAGE_MAX_BYTES) throw new Error('That image is larger than 20 MB.');
    return new File([blob], 'pasted-image', { type: blob.type || 'image/png' });
  }
  const activeSession = requireSession();
  const response = await siteApiFetch('/api/author/image-proxy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ did: activeSession.did, url: src }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(payload?.error || `Could not copy the image (${response.status}).`);
  }
  const blob = await response.blob();
  return new File([blob], 'pasted-image', { type: blob.type || 'image/jpeg' });
}

export type UploadKind = 'image' | 'video';
export type UploadResult =
  | { kind: 'image'; blob: unknown; width: number; height: number }
  | { kind: 'video'; url: string; mimeType: string; width: number; height: number; duration: number; file: File };
type UploadEntry = {
  id: string;
  kind: UploadKind;
  objectUrl?: string;
  status: 'uploading' | 'done' | 'error';
  result?: UploadResult;
  error?: string;
  retry: () => void;
};

// Tracks in-flight uploads by id. Editor nodes carry only the id while a file
// uploads; when it lands the editor swaps the result into the node outside the
// undo history, so undo/redo never strands a half-uploaded block.
export class UploadRegistry {
  private entries = new Map<string, UploadEntry>();
  private listeners = new Set<(entry: UploadEntry) => void>();
  // Local object URLs for blobs uploaded this session, keyed by CID, so the
  // editor never has to download an image it just sent.
  readonly blobUrls = new Map<string, string>();

  get(id: string) { return this.entries.get(id); }
  onChange(listener: (entry: UploadEntry) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private emit(entry: UploadEntry) { this.listeners.forEach((listener) => listener(entry)); }

  start(kind: UploadKind, source: File | (() => Promise<File>)): string {
    const id = typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    const entry: UploadEntry = { id, kind, status: 'uploading', retry: () => {} };
    const run = async () => {
      entry.status = 'uploading';
      entry.error = undefined;
      this.emit(entry);
      try {
        const file = typeof source === 'function' ? await source() : source;
        if (!entry.objectUrl) entry.objectUrl = URL.createObjectURL(file);
        if (kind === 'image') {
          if (!file.type.startsWith('image/')) throw new Error('That file is not an image.');
          if (file.size > IMAGE_MAX_BYTES) throw new Error('Images must be 20 MB or smaller.');
          const [blob, dims] = await Promise.all([uploadAuthorImage(file), imageDimensions(entry.objectUrl)]);
          const cid = (blob as { ref?: { $link?: unknown } })?.ref?.$link;
          if (typeof cid === 'string') this.blobUrls.set(cid, entry.objectUrl);
          entry.result = { kind: 'image', blob, ...dims };
        } else {
          const [uploaded, meta] = await Promise.all([uploadAuthorVideo(file), videoMetadata(entry.objectUrl)]);
          entry.result = { kind: 'video', url: uploaded.url, mimeType: uploaded.mimeType, ...meta, file };
        }
        entry.status = 'done';
      } catch (error) {
        entry.status = 'error';
        entry.error = error instanceof Error ? error.message : String(error);
      }
      this.emit(entry);
    };
    entry.retry = () => { void run(); };
    this.entries.set(id, entry);
    if (source instanceof File) entry.objectUrl = URL.createObjectURL(source);
    void run();
    return id;
  }
}
