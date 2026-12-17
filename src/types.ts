export type Env = {
  PUB_NAME: string;
  PUB_DESCRIPTION: string;
  OWNER_DID: string;
  OWNER_PDS: string;
  PUSH_TOKENS: KVNamespace;
  // Shared cross-colo cache for expensive upstream lookups (backlink crawls,
  // PDS/profile resolution). Optional so dev works without the binding.
  CC_CACHE?: KVNamespace;
  // PDS maintenance mode ("1"/"true"): serve every cached lookup for the
  // length of the outage — expired edge/KV entries count as fresh instead of
  // being re-fetched. Normal failures already fall back to stale values; the
  // flag additionally suppresses reload attempts against a known-down PDS.
  PDS_MAINTENANCE?: string;
  // Web Push (VAPID) credentials. PUBLIC is a var; PRIVATE is a secret.
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  // R2 bucket holding author-uploaded videos under video/<did>/<cid>.<ext>.
  STORAGE?: R2Bucket;
  // Public origin serving the bucket (custom domain), no trailing slash.
  STORAGE_PUBLIC_URL?: string;
  // R2 S3 API credentials used only to sign direct browser uploads.
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  // Optional upstream override for the handle typeahead API.
  TYPEAHEAD_UPSTREAM?: string;
  // How likes on linking Bluesky posts are counted and merged into the site
  // like total: 'appview' reads likeCount from app.bsky.feed.getPosts,
  // 'backlinks' counts app.bsky.feed.like backlink records via Constellation,
  // 'off' disables the merge. Defaults to 'appview' when unset.
  BSKY_LIKE_MODE?: string;
  // Comma-separated extra DIDs whose linking Bluesky posts count toward the
  // merged like total, on top of the publication-owner DIDs.
  BSKY_LIKE_EXTRA_DIDS?: string;
  // Cloudflare AI Search namespace (open beta) — .get('coffeencode') reaches the
  // instance indexing this site, powering the archive page's AI search button.
  CC_AI_SEARCH?: AiSearchNamespace;
  // Canonical public origin of the site (e.g. https://coffeencode.cc). Used to
  // rebuild the story URLs that Bluesky posts embed; when unset the request
  // origin is used, which only matches on the production host itself.
  SITE_ORIGIN?: string;
  // Better Stack (Better Uptime) API token for /api/pds-status; secret, optional.
  BETTERSTACK_TOKEN?: string;
  // Optional Cloudflare zone credentials. When set, updating a published post
  // also purges the story URL from the zone cache via the Cloudflare API.
  CF_ZONE_ID?: string;
  CF_API_TOKEN?: string;
  // Privo API key (links:write scope) used by /api/shortlink to create
  // per-story short links. Secret, optional — short links 503 without it.
  PRIVO_API_KEY?: string;
  // Google Identity Services web client ID used for Google account signup.
  // This is a public OAuth client identifier, not a secret.
  GOOGLE_CLIENT_ID?: string;
  // GitHub OAuth app credentials used for GitHub account signup. The client ID
  // is public; the secret must be configured with `wrangler secret put`.
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  // Workers Version Metadata binding — id/tag/timestamp of the deployment
  // currently serving the request. Rendered in the site footer.
  CF_VERSION_METADATA?: {
    id: string;
    tag: string;
    timestamp: string | number;
  };
  // Cloudflare Browser Rendering binding used by /api/browser-run to
  // screenshot pages for link cards.
  BROWSER?: Fetcher;
  // HMAC key that signs /api/browser-run URLs; only signed URLs render.
  // Secret: wrangler secret put BROWSER_RUN_SIGNING_KEY
  BROWSER_RUN_SIGNING_KEY?: string;
  // Optional Cloudflare Email Sending (`send_email`) binding.
  EMAIL?: {
    send(message: EmailMessage): Promise<void>;
  };
};

export interface StandardDocument {
  uri: string;
  cid: string;
  rkey: string;
  title: string;
  content: string;
  publishedAt: string;
  path: string;
  tags?: string[];
  pinnedOrder?: number;
  alternatePaths?: string[];
  description?: string;
  cover?: string;
  format?: string; // Content format: 'markdown', 'html', 'plaintext', 'richtext'
  mimeType?: string; // MIME type of the content
  record?: Record<string, unknown>;
  repoDid?: string;
  pdsUrl?: string;
  publicationUri?: string;
  author?: AuthorProfile;
  metadata?: PostMetadata;
  /** True when publishedAt is in the future — the story is scheduled and stays unlisted until then. */
  scheduled?: boolean;
  /** Additional author DIDs from the document's `authors` array (excluding the primary author). */
  coAuthorDids?: string[];
}

export interface PostMetadata {
  uri: string;
  cid: string;
  sources: string[];
  backlink?: string;
  createdAt?: string;
}

export interface AuthorProfile {
  did: string;
  handle: string;
  displayName?: string;
  avatar?: string;
  banner?: string;
  description?: string;
  pronouns?: string;
  pinnedPosts?: string[];
}
