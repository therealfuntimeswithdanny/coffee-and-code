export interface Env {
  /** D1 database holding the DID → PDS cache (`did_cache`) and `meta`. */
  DB?: D1Database;
  /** Set to "false" to skip D1 even when DB is bound. */
  D1_CACHE_ENABLED?: string;
  /** imgproxy base URL; resizing is off without it. */
  IMGPROXY_URL?: string;
  /** Optional bearer token imgproxy expects (secret). */
  IMGPROXY_SECRET?: string;
  /** "true" to answer AVIF to browsers that accept it. */
  IMGPROXY_AVIF?: string;
  /** "true" to allow the wm= watermark options. */
  WATERMARK_ENABLED?: string;
  /** Comma-separated allowlist for /imgproxy/ (supports "*." wildcards). */
  PROXY_ALLOWED_HOSTS?: string;
  /** Bearer token for /clear (secret). */
  CLEAR_TOKEN?: string;
}

export interface ImgOptions {
  /** imgproxy processing options, e.g. ["rt:fit", "s:800:800", "f:webp"]. */
  opts: string[];
  /** opts joined: part of the cache key and the X-Imgproxy-Opts header. */
  key: string;
  hasSize: boolean;
  /** Whether imgproxy needs to run at all. */
  active: boolean;
}

/** What the URL alone says about an /img/ or /blob/ request. */
export interface ParsedRoute {
  format: 'img' | 'blob';
  /** /img/{type} */
  type: string | null;
  did: string;
  cid: string;
  /** /img/ @suffix, lower-cased */
  ext: string | null;
  /** /blob/{did}/{cid}/{preset} */
  preset: string | null;
}

/** A request being served, plus what happened while fetching it. */
export interface Route extends ParsedRoute {
  /** The CDN's own origin, for the imgproxy bridge URL. */
  origin: string;
  opt: ImgOptions | null;
  /** Sanitised download filename when ?download=1. */
  download: string | null;
  /** The original was served because resizing failed. */
  fellBack: boolean;
  /** A stale avatar/banner CID was answered with the current one. */
  substituted: boolean;
}
