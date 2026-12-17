// Sign-in on Cloudflare preview deployments.
//
// AT Protocol OAuth ties a client to the origin its client_id is served from,
// and production's client_id is https://coffeencode.cc/oauth-client-metadata.json.
// Preview builds of this worker (one per branch or commit) live on their own
// workers.dev hostnames, so they serve a twin of the production metadata from
// their own origin: same scopes and settings, only the origin-bound URLs
// change. Only hostnames of this project's previews qualify.

export const PREVIEW_METADATA_PATH = '/oauth-client-metadata-preview.json';

// <branch-or-version>-coffeencode.madebydannyuk.workers.dev
const PREVIEW_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?-coffeencode\.madebydannyuk\.workers\.dev$/;

export function isPreviewOrigin(origin: string): boolean {
  let url: URL;
  try { url = new URL(origin); } catch { return false; }
  return url.protocol === 'https:' && !url.port && url.origin === origin && PREVIEW_HOST.test(url.hostname);
}

type ClientMetadata = Record<string, unknown> & { client_id: string; redirect_uris: string[] };

export function previewClientMetadata<T extends ClientMetadata>(production: T, origin: string): T {
  if (!isPreviewOrigin(origin)) throw new Error('Not a preview origin.');
  return {
    ...production,
    client_id: `${origin}${PREVIEW_METADATA_PATH}`,
    client_name: 'Coffee & Code (preview)',
    client_uri: origin,
    logo_uri: `${origin}/favicon.png`,
    tos_uri: `${origin}/terms`,
    policy_uri: `${origin}/privacy`,
    // Web sign-in only; the app's custom-scheme callback belongs to production.
    redirect_uris: [`${origin}/auth`],
  };
}
