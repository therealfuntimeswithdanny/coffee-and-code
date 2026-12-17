import {
  BrowserOAuthClient,
  FetchRequestError,
  OAuthCallbackError,
  OAuthResponseError,
  type OAuthClientMetadataInput,
  type OAuthSession,
} from '@atproto/oauth-client-browser';
import rawClientMetadata from '../../media/oauth-client-metadata.json';
import { isPreviewOrigin, previewClientMetadata } from '../lib/previewOAuth';
import {
  USER_PROFILE_COLLECTION,
  USER_PROFILE_RKEY,
  buildUserProfileRecord,
  isMissingRecordResponse,
  readUserProfileFields,
  validateUserProfileFields,
  type UserProfileFields,
} from '../lib/userProfile';
import {
  missingRepoPermissions,
  repoScopeRequirements,
  type RepoPermissionRequirement,
} from '../lib/oauthRepoScopes';

type ForumImageInput = { file: File; alt: string };
type ForumStrongRef = { uri: string; cid: string };
type UserListSummary = { uri: string; rkey: string; title: string; about?: string; icon?: string; createdAt: string };
type ListMembership = UserListSummary & { inList: boolean };
type ListInput = { title: string; about?: string; icon?: string };
// Cloudflare preview builds sign in with a twin client served from their own
// origin (see src/lib/previewOAuth.ts); everywhere else uses production's.
const oauthMetadata = (isPreviewOrigin(window.location.origin)
  ? previewClientMetadata(rawClientMetadata, window.location.origin)
  : rawClientMetadata) as OAuthClientMetadataInput;
const authorScope = 'include:cc.coffeencode.authAuthor';
const sharedScope = rawClientMetadata.scope;
if (!sharedScope || !sharedScope.split(' ').includes(authorScope)) {
  throw new Error('Shared OAuth client metadata must include the author scope.');
}
const memberScope = sharedScope.split(' ').filter((scope) => scope !== authorScope).join(' ');
// Handle resolution goes through Bluesky's public AppView — same resolver the
// app-password path uses — rather than the site's own PDS, so sign-in keeps
// working even when the PDS moves hosts or is briefly down.
export const handleResolver = 'https://public.api.bsky.app';

function accountAvatarUrl(imageUrl: string): string | undefined {
  try {
    const url = new URL(imageUrl);
    const match = url.pathname.match(/^\/img\/[^/]+\/plain\/([^/]+)\/([^/]+)$/i);
    if (!match) return undefined;
    const did = decodeURIComponent(match[1]);
    const blob = decodeURIComponent(match[2]);
    return `https://cdn.coffeencode.cc/blob/${encodeURIComponent(did)}/${blob}/avatar_thumb`;
  } catch {
    return undefined;
  }
}

// The surface the site needs from a sign-in session. OAuth sessions satisfy
// this; app-password sessions implement it with bearer tokens instead.
export type AuthSession = Pick<OAuthSession, 'did' | 'fetchHandler' | 'signOut'>;

let client: BrowserOAuthClient | undefined;
export let session: AuthSession | undefined;
let initializationError: unknown;
export let oauthInitialized = false;
let callbackState: string | null | undefined;
const clientInitializations = new WeakMap<BrowserOAuthClient, Promise<Awaited<ReturnType<BrowserOAuthClient['init']>>>>();

const OAUTH_SUB_STORAGE_KEY = '@@atproto/oauth-client-browser(sub)';
const PENDING_OAUTH_SIGNIN_KEY = 'cc:oauth-pending-signin';
const OAUTH_AUTHORIZE_TIMEOUT_MS = 15_000;
const OAUTH_GET_TIMEOUT_MS = 12_000;
const PENDING_OAUTH_SIGNIN_MAX_AGE_MS = 30 * 60_000;

async function fetchWithTimeout(input: RequestInfo | URL, init: RequestInit | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const sourceSignal = init?.signal || (input instanceof Request ? input.signal : null);
  const abortFromSource = () => controller.abort();
  if (sourceSignal?.aborted) controller.abort();
  else sourceSignal?.addEventListener('abort', abortFromSource, { once: true });
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await globalThis.fetch(input, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timeout);
    sourceSignal?.removeEventListener('abort', abortFromSource);
  }
}

async function canSafelyTimeOutPost(input: RequestInfo | URL, init?: RequestInit) {
  try {
    let body = typeof init?.body === 'string' ? init.body : '';
    if (!body && input instanceof Request
      && input.headers.get('content-type')?.includes('application/x-www-form-urlencoded')) {
      body = await input.clone().text();
    }
    if (!body) return false;
    // A refresh-token request is the dangerous one: if the server consumed the
    // single-use token but the response was lost, retrying cannot recover the
    // session. Authorization-code, PAR, revocation, and ordinary API requests
    // can be restarted without that trap.
    return new URLSearchParams(body).get('grant_type') !== 'refresh_token';
  } catch {
    return false;
  }
}

// Discovery and metadata requests are safe to time out because they are
// idempotent GETs. Most POSTs can also be bounded, but refresh-token rotation
// is deliberately excluded because refresh tokens are single-use and aborting
// one after the server may have consumed it would make recovery worse.
export async function oauthNetworkFetch(input: RequestInfo | URL, init?: RequestInit) {
  const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    if (method !== 'POST' || !(await canSafelyTimeOutPost(input, init))) return globalThis.fetch(input, init);
  }
  return fetchWithTimeout(input, init, OAUTH_GET_TIMEOUT_MS);
}

type PendingOAuthSignIn = {
  target: string;
  scope: string;
  returnPath: string;
  retryCount: number;
  startedAt: number;
};

function loadStoredOAuthDid() {
  try {
    const did = window.localStorage.getItem(OAUTH_SUB_STORAGE_KEY);
    return did?.startsWith('did:') ? did : undefined;
  } catch {
    return undefined;
  }
}

function savePendingOAuthSignIn(pending: PendingOAuthSignIn) {
  try {
    window.sessionStorage.setItem(PENDING_OAUTH_SIGNIN_KEY, JSON.stringify(pending));
  } catch {
    // The redirect can continue without retry metadata when storage is blocked.
  }
}

function loadPendingOAuthSignIn(): PendingOAuthSignIn | undefined {
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(PENDING_OAUTH_SIGNIN_KEY) || 'null') as unknown;
    if (!parsed || typeof parsed !== 'object') return undefined;
    const candidate = parsed as Partial<PendingOAuthSignIn>;
    if (typeof candidate.target !== 'string' || !candidate.target
      || typeof candidate.scope !== 'string' || !candidate.scope
      || typeof candidate.returnPath !== 'string'
      || typeof candidate.retryCount !== 'number'
      || typeof candidate.startedAt !== 'number'
      || Date.now() - candidate.startedAt > PENDING_OAUTH_SIGNIN_MAX_AGE_MS) {
      return undefined;
    }
    return candidate as PendingOAuthSignIn;
  } catch {
    return undefined;
  }
}

function clearPendingOAuthSignIn() {
  try {
    window.sessionStorage.removeItem(PENDING_OAUTH_SIGNIN_KEY);
  } catch {}
}

function isTransientOAuthError(error: unknown, depth = 0): boolean {
  if (!error || depth > 4) return false;
  if (error instanceof FetchRequestError) return true;
  if (error instanceof OAuthResponseError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  if (error instanceof DOMException && (error.name === 'AbortError' || error.name === 'TimeoutError')) return true;
  if (error instanceof AggregateError) return error.errors.some((cause) => isTransientOAuthError(cause, depth + 1));
  if (error instanceof Error && error.cause) return isTransientOAuthError(error.cause, depth + 1);
  return false;
}

function wait(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

let oauthRecoveryRunning = false;
// While a restore is in flight — initial load or background recovery after a
// transient failure — account surfaces show a restoring hint instead of the
// sign-in prompt.
let oauthRecoveryPending = false;

// A laptop closing, a train tunnel, or a short PDS outage should not turn a
// valid stored grant into a signed-out page. initRestore() only removes its
// current-account pointer on failure; the grant itself remains in IndexedDB,
// so retry it briefly in the background and reattach the UI if it succeeds.
function recoverOAuthSessionInBackground(did: string) {
  if (oauthRecoveryRunning) return;
  oauthRecoveryRunning = true;
  oauthRecoveryPending = true;
  renderAccount();
  let attempts = 0;
  const finish = () => {
    oauthRecoveryRunning = false;
    oauthRecoveryPending = false;
    renderAccount();
  };
  const attempt = async () => {
    if (!client || session || lastAuthMethod() === 'password') {
      finish();
      return;
    }
    attempts += 1;
    try {
      const restored = await client.restore(did, false);
      if (!session && lastAuthMethod() !== 'password') {
        session = restored;
        initializationError = undefined;
        clearAuthError();
        setLastAuthMethod('oauth');
        rememberAccount(restored.did);
        renderAccount();
        void restored.getTokenInfo().catch((error) => {
          console.warn('Could not refresh the recovered OAuth session:', error);
        });
      }
      finish();
    } catch (error) {
      if (!isTransientOAuthError(error) || attempts >= 5) {
        finish();
        return;
      }
      const retry = () => void attempt();
      if (navigator.onLine === false) {
        window.addEventListener('online', retry, { once: true });
      } else {
        window.setTimeout(retry, Math.min(2_000 * attempts, 10_000));
      }
    }
  };
  if (navigator.onLine === false) {
    window.addEventListener('online', () => void attempt(), { once: true });
  } else {
    window.setTimeout(() => void attempt(), 2_000);
  }
}

let activeOAuthRedirectAbort: AbortController | undefined;

function oauthRedirectAbortError(timedOut: boolean) {
  const error = new Error(timedOut
    ? 'Your account provider took too long to respond. Check your connection and try again.'
    : 'Sign-in was canceled.');
  error.name = timedOut ? 'TimeoutError' : 'AbortError';
  return error;
}

// Build the authorization URL ourselves instead of using signInRedirect().
// signInRedirect() intentionally never resolves after navigation, which makes
// cancellation, timeouts, and error recovery impossible to distinguish from a
// slow provider. This version can be canceled and always resolves before the
// browser leaves the page.
async function beginOAuthRedirect(
  activeClient: BrowserOAuthClient,
  target: string,
  options: { scope: string; state: string; prompt?: 'consent'; retryCount?: number; timeoutMs?: number; controller?: AbortController },
) {
  const controller = options.controller ?? new AbortController();
  activeOAuthRedirectAbort = controller;
  let timedOut = false;
  let timeout = 0;
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(oauthRedirectAbortError(timedOut)), { once: true });
  });
  try {
    const authorizationRequest = activeClient.authorize(target, {
      scope: options.scope,
      state: options.state,
      prompt: options.prompt,
      signal: controller.signal,
    });
    timeout = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs ?? OAUTH_AUTHORIZE_TIMEOUT_MS);
    const authorizationUrl = await Promise.race([authorizationRequest, aborted]);
    if (controller.signal.aborted) throw oauthRedirectAbortError(timedOut);
    savePendingOAuthSignIn({
      target,
      scope: options.scope,
      returnPath: options.state,
      retryCount: options.retryCount ?? 0,
      startedAt: Date.now(),
    });
    window.location.assign(authorizationUrl.href);
  } finally {
    window.clearTimeout(timeout);
    if (activeOAuthRedirectAbort === controller) activeOAuthRedirectAbort = undefined;
  }
}

function shouldRetryOAuthCallback(error: unknown) {
  if (!(error instanceof OAuthCallbackError)) return isTransientOAuthError(error);
  // A provider-side error (access_denied, consent_required, …) is usually a
  // definitive answer from the authorization server. server_error and
  // temporarily_unavailable are the two exceptions worth one fresh attempt.
  const providerError = error.params.get('error');
  if (providerError && providerError !== 'server_error' && providerError !== 'temporarily_unavailable') return false;
  if (providerError) return true;
  // State is only kept for ten minutes. Restarting is the only useful recovery
  // when someone approves the consent screen after that window, or when a
  // browser evicted the state store during the round trip.
  if (/Unknown authorization session/i.test(error.message)) return true;
  return isTransientOAuthError(error.cause || error);
}

async function retryOAuthSignInAfterCallbackError(activeClient: BrowserOAuthClient, error: unknown) {
  const pending = loadPendingOAuthSignIn();
  if (!pending || pending.retryCount >= 1 || !shouldRetryOAuthCallback(error)) return false;
  showAuthWaiting('The secure sign-in connection was interrupted. Trying once more…');
  try {
    await beginOAuthRedirect(activeClient, pending.target, {
      scope: pending.scope,
      state: pending.returnPath,
      retryCount: pending.retryCount + 1,
    });
    return true;
  } catch {
    hideAuthWaiting();
    return false;
  }
}

async function isAuthorAccount(did: string) {
  const response = await fetch(`/api/authors/check?handle=${encodeURIComponent(did)}`, { cache: 'no-store' });
  if (!response.ok) return false;
  const result = await response.json() as { isAuthor?: unknown };
  return result.isAuthor === true;
}

// Provider-button sign-ins (Bluesky, Eurosky, …) start before the account is
// known, so they can only request the reader scope. When the callback reveals
// the account is actually an author, restart the redirect once with the full
// scope — the provider still has the sign-in warm, so this is a consent screen,
// not another login. A localStorage marker keeps a declined upgrade from
// looping on every visit.
async function maybeUpgradeAuthorScope(): Promise<boolean> {
  if (!session || !client) return false;
  const activeSession = session as unknown as { getTokenInfo?: () => Promise<{ scope?: string }> };
  if (typeof activeSession.getTokenInfo !== 'function') {
    // App-password sessions carry full repo access; there is nothing to upgrade.
    return false;
  }
  const did = session.did;
  const attemptKey = `coffee-and-code:author-scope-upgrade:v2:${did}`;
  try {
    if (window.localStorage.getItem(attemptKey)) return false;
    const info = await activeSession.getTokenInfo();
    const granted = typeof info?.scope === 'string' && info.scope ? info.scope.split(' ') : [];
    const missingAuthorPermissions = missingRepoPermissions(
      granted.join(' '),
      repoScopeRequirements(sharedScope),
    );
    if (!granted.length || !missingAuthorPermissions.length || !(await isAuthorAccount(did))) return false;
    window.localStorage.setItem(attemptKey, new Date().toISOString());
    const returnPath = safeReturnPath(callbackState !== undefined
      ? callbackState
      : new URLSearchParams(window.location.search).get('returnTo'));
    await beginOAuthRedirect(client, did, { state: returnPath, scope: sharedScope, prompt: 'consent' });
    return true;
  } catch {
    return false;
  }
}

// The bundled client metadata is the site's current permission ask. A session
// minted before a metadata change keeps working for what it already covers,
// but anything new — e.g. Bluesky likes — fails until re-auth. Compare the
// session's granted scope to the metadata's repo requirements on every page
// load and offer the upgrade as a consent-screen redirect. "Not now" is
// remembered per missing-set, so a different later change re-arms the prompt.
const SCOPE_UPDATE_DISMISSED_KEY = 'cc:scope-update-dismissed';
async function maybePromptScopeUpdate(): Promise<void> {
  if (!session || !client) return;
  const activeSession = session as unknown as { getTokenInfo?: () => Promise<{ scope?: string }> };
  if (typeof activeSession.getTokenInfo !== 'function') {
    // App-password sessions carry full repo access; there is nothing to upgrade.
    return;
  }
  try {
    const info = await activeSession.getTokenInfo();
    const granted = typeof info?.scope === 'string' ? info.scope : '';
    const grantedScopes = granted.split(' ');
    // Permission-set scopes are expanded in token info, so author status
    // cannot be inferred from the include: label alone.
    const isAuthor = grantedScopes.includes(authorScope) || await isAuthorAccount(session.did);
    const expectedScope = isAuthor ? sharedScope : memberScope;
    const missing = missingRepoPermissions(granted, repoScopeRequirements(expectedScope));
    if (!missing.length) return;
    const missingKey = missing.map((requirement) => `${requirement.collection}:${requirement.action}`).sort().join(',');
    const dismissedKey = `${SCOPE_UPDATE_DISMISSED_KEY}:${session.did}`;
    if (window.localStorage.getItem(dismissedKey) === missingKey) return;
    const dialog = document.querySelector<HTMLDialogElement>('[data-scope-update-dialog]');
    if (!dialog || dialog.open) return;
    const status = dialog.querySelector<HTMLElement>('[data-scope-update-status]');
    dialog.querySelector<HTMLButtonElement>('[data-scope-update-later]')?.addEventListener('click', () => {
      try { window.localStorage.setItem(dismissedKey, missingKey); } catch {}
      dialog.close();
    }, { once: true });
    dialog.querySelector<HTMLButtonElement>('[data-scope-update-accept]')?.addEventListener('click', async () => {
      try {
        if (status) status.textContent = 'Redirecting to sign-in…';
        // Author sessions keep their wider scope; member sessions re-request
        // the reader scope, which now includes the new permissions.
        const scope = isAuthor ? sharedScope : memberScope;
        const returnPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
        await beginOAuthRedirect(client, session!.did, { state: returnPath, scope, prompt: 'consent' });
      } catch (error) {
        if (status) status.textContent = `Could not start sign-in: ${errorMessage(error)}`;
      }
    }, { once: true });
    dialog.showModal();
  } catch {
    // A token-info failure should not interrupt reading; retries next load.
  }
}

export function safeReturnPath(value: string | null | undefined) {
  if (!value || !value.startsWith('/') || value.startsWith('//')) return '/';

  try {
    const target = new URL(value, window.location.origin);
    if (target.origin !== window.location.origin || target.pathname === '/auth') return '/';
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return '/';
  }
}

// `?service=drive` turns this page into an account picker for C&C Notes. The
// central site may verify or create the account, but the final OAuth grant is
// always started on drive.coffeencode.cc so tokens never cross origins.
const driveServiceMode = window.location.pathname === '/auth'
  && new URLSearchParams(window.location.search).get('service') === 'drive';

function safeDriveReturnPath(value: string | null | undefined) {
  const fallback = '/docs/app';
  if (!value || !value.startsWith('/') || value.startsWith('//')) return fallback;
  try {
    const target = new URL(value, 'https://drive.coffeencode.cc');
    if (target.origin !== 'https://drive.coffeencode.cc') return fallback;
    if (target.pathname !== '/docs/app' && !target.pathname.startsWith('/docs/app/')) return fallback;
    return target.pathname;
  } catch {
    return fallback;
  }
}

function driveHandoffUrl(input: { handle?: string; provider?: 'coffee'; create?: boolean }) {
  const params = new URLSearchParams(window.location.search);
  const url = new URL('https://drive.coffeencode.cc/docs/auth');
  url.searchParams.set('auto', '1');
  url.searchParams.set('returnTo', safeDriveReturnPath(params.get('driveReturnTo')));
  const handle = (input.handle || '').trim().replace(/^@/, '');
  if (handle) url.searchParams.set('handle', handle);
  if (input.provider === 'coffee') url.searchParams.set('provider', 'coffee');
  if (input.create) url.searchParams.set('create', '1');
  return url;
}

export function errorMessage(error: unknown) {
  if (error instanceof OAuthCallbackError) {
    const description = error.params.get('error_description');
    return description || error.message || 'Sign-in was canceled or could not be completed.';
  }
  return error instanceof Error ? error.message : 'An unexpected sign-in error occurred.';
}

// Cached profile details for the currently signed-in account.
type KnownAccount = { did: string; handle?: string; displayName?: string; avatar?: string; profileFetchedAt?: number };
const KNOWN_ACCOUNTS_KEY = 'cc:known-accounts';

export function loadKnownAccounts(): KnownAccount[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KNOWN_ACCOUNTS_KEY) || '[]') as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is KnownAccount =>
      Boolean(entry) && typeof entry === 'object'
      && typeof (entry as KnownAccount).did === 'string'
      && (entry as KnownAccount).did.startsWith('did:'));
  } catch {
    return [];
  }
}

function saveKnownAccounts(accounts: KnownAccount[]) {
  try {
    localStorage.setItem(KNOWN_ACCOUNTS_KEY, JSON.stringify(accounts.slice(0, 1)));
  } catch {
    // Storage can be unavailable in private browsing; the switcher just won't persist.
  }
}

function rememberAccount(did: string, patch: Partial<KnownAccount> = {}) {
  const accounts = loadKnownAccounts();
  const existing = accounts.find((account) => account.did === did);
  if (existing) {
    Object.assign(existing, patch);
  } else {
    accounts.unshift({ did, ...patch });
  }
  saveKnownAccounts(accounts);
}

function forgetAccount(did: string) {
  saveKnownAccounts(loadKnownAccounts().filter((account) => account.did !== did));
}

// ---- App-password sign-in -------------------------------------------------
// App passwords skip OAuth entirely: the site talks to the account's PDS with
// bearer tokens from com.atproto.server.createSession. Only one app-password
// session is stored at a time; OAuth sessions keep their own storage.
type StoredPasswordSession = {
  pds: string;
  did: AuthSession['did'];
  handle?: string;
  accessJwt: string;
  refreshJwt: string;
};
const PASSWORD_SESSION_KEY = 'cc:pds-session';

function loadStoredPasswordSession(): StoredPasswordSession | undefined {
  try {
    const parsed = JSON.parse(localStorage.getItem(PASSWORD_SESSION_KEY) || 'null') as unknown;
    if (!parsed || typeof parsed !== 'object') return undefined;
    const candidate = parsed as Partial<StoredPasswordSession>;
    if (typeof candidate.pds !== 'string' || !candidate.pds.startsWith('https://')
      || typeof candidate.did !== 'string' || !candidate.did.startsWith('did:')
      || typeof candidate.accessJwt !== 'string' || typeof candidate.refreshJwt !== 'string') {
      return undefined;
    }
    return {
      pds: candidate.pds,
      did: candidate.did as AuthSession['did'],
      handle: typeof candidate.handle === 'string' ? candidate.handle : undefined,
      accessJwt: candidate.accessJwt,
      refreshJwt: candidate.refreshJwt,
    };
  } catch {
    return undefined;
  }
}

function savePasswordSession(stored: StoredPasswordSession) {
  try {
    localStorage.setItem(PASSWORD_SESSION_KEY, JSON.stringify(stored));
  } catch {
    // Private browsing without storage: the session still works until reload.
  }
}

function clearPasswordSession() {
  try {
    localStorage.removeItem(PASSWORD_SESSION_KEY);
  } catch {}
}

// A sign-in for a different DID replaces the previous identity everywhere. The
// revocation attempts are deliberately best-effort: a provider outage must not
// prevent the new account from signing in.
async function clearPreviousSession(nextDid: string, previousOAuthDid?: string) {
  const previous = session;
  if (previous?.did && previous.did !== nextDid) {
    try { await previous.signOut(); } catch {}
    clearSiteCapability(previous.did);
    forgetAccount(previous.did);
  }

  const storedPassword = loadStoredPasswordSession();
  if (storedPassword?.did && storedPassword.did !== nextDid) {
    clearPasswordSession();
    forgetAccount(storedPassword.did);
  }

  if (previousOAuthDid && previousOAuthDid !== nextDid && (!previous || previous.did !== previousOAuthDid) && client) {
    try {
      const previousOAuth = await client.restore(previousOAuthDid, false);
      if (previousOAuth.did !== nextDid) await previousOAuth.signOut();
    } catch {}
  }
}

// When both an OAuth session and an app-password session are stored, this flag
// decides which one becomes active on the next load.
const LAST_AUTH_METHOD_KEY = 'cc:last-auth-method';

function lastAuthMethod() {
  try {
    return localStorage.getItem(LAST_AUTH_METHOD_KEY);
  } catch {
    return null;
  }
}

function setLastAuthMethod(method?: 'oauth' | 'password') {
  try {
    if (method) localStorage.setItem(LAST_AUTH_METHOD_KEY, method);
    else localStorage.removeItem(LAST_AUTH_METHOD_KEY);
  } catch {}
}

export async function resolveSignInPds(identifier: string) {
  let did = identifier;
  if (!did.startsWith('did:')) {
    const response = await fetch(`https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(did)}`);
    if (!response.ok) throw new Error('Could not resolve that handle. Check the spelling and try again.');
    const result = await response.json() as { did?: unknown };
    if (typeof result.did !== 'string' || !result.did.startsWith('did:')) {
      throw new Error('That handle did not resolve to an account.');
    }
    did = result.did;
  }

  let documentUrl: string;
  if (did.startsWith('did:plc:')) {
    documentUrl = `https://plc.coffeencode.cc/${did}`;
  } else if (did.startsWith('did:web:')) {
    const webId = did.slice('did:web:'.length).replace(/%3A/gi, ':').split(':').join('/');
    documentUrl = `https://${webId}/.well-known/did.json`;
  } else {
    throw new Error('This DID method is not supported for app-password sign-in.');
  }
  const docResponse = await fetch(documentUrl);
  if (!docResponse.ok) throw new Error('Could not load the account’s identity document.');
  const doc = await docResponse.json() as {
    service?: Array<{ id?: unknown; type?: unknown; serviceEndpoint?: unknown }>;
  };
  const endpoint = (doc.service || []).find((service) =>
    service.id === '#atproto_pds'
    || (typeof service.id === 'string' && service.id.endsWith('#atproto_pds'))
    || service.type === 'AtprotoPersonalDataServer')?.serviceEndpoint;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) {
    throw new Error('Could not find the account provider for that account.');
  }
  return { did, pds: endpoint };
}

// Decode the access token's `exp` claim so the session can refresh itself
// before it expires instead of waiting for a request to bounce off a 401.
function accessTokenExpiryMs(jwt: string): number {
  try {
    const segment = jwt.split('.')[1] || '';
    const payload = JSON.parse(atob(segment.replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function createPasswordSession(stored: StoredPasswordSession): AuthSession {
  let accessJwt = stored.accessJwt;
  let refreshJwt = stored.refreshJwt;
  let refreshPromise: Promise<void> | undefined;
  let refreshTimer: number | undefined;

  const refresh = () => {
    if (!refreshPromise) {
      refreshPromise = (async () => {
        const response = await fetch(`${stored.pds}/xrpc/com.atproto.server.refreshSession`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${refreshJwt}` },
        });
        if (!response.ok) {
          // Only a real auth rejection ends the session; network and server
          // errors keep it so a hiccup doesn't sign the user out mid-draft.
          if (response.status === 400 || response.status === 401) {
            clearPasswordSession();
            throw new Error('Your saved sign-in expired. Sign in again with your app password.');
          }
          throw new Error(`Could not refresh your sign-in (${response.status}). Retrying shortly.`);
        }
        const data = await response.json() as { accessJwt?: unknown; refreshJwt?: unknown };
        if (typeof data.accessJwt !== 'string' || typeof data.refreshJwt !== 'string') {
          throw new Error('The account provider returned an invalid session refresh.');
        }
        accessJwt = data.accessJwt;
        refreshJwt = data.refreshJwt;
        savePasswordSession({ ...stored, accessJwt, refreshJwt });
      })().finally(() => {
        refreshPromise = undefined;
      });
    }
    return refreshPromise;
  };

  // Keep the access token fresh: renew a minute before its `exp`, and retry
  // every minute after a failed attempt so the session survives being idle
  // far longer than the access token's short lifetime.
  const scheduleRefresh = (delayMs?: number) => {
    if (refreshTimer) window.clearTimeout(refreshTimer);
    let delay = delayMs;
    if (delay === undefined) {
      const exp = accessTokenExpiryMs(accessJwt);
      if (!exp) return;
      delay = Math.max(exp - Date.now() - 60_000, 5_000);
    }
    refreshTimer = window.setTimeout(() => {
      void refresh()
        .then(() => scheduleRefresh())
        .catch(() => scheduleRefresh(60_000));
    }, delay);
  };
  const refreshIfExpiringSoon = () => {
    const exp = accessTokenExpiryMs(accessJwt);
    if (exp && exp - Date.now() < 5 * 60_000) {
      void refresh().then(() => scheduleRefresh()).catch(() => scheduleRefresh(60_000));
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshIfExpiringSoon();
  });
  window.addEventListener('focus', refreshIfExpiringSoon);
  scheduleRefresh();

  const fetchHandler: AuthSession['fetchHandler'] = async (path, init = {}) => {
    const send = (token: string) => {
      const headers = new Headers(init.headers);
      headers.set('Authorization', `Bearer ${token}`);
      return fetch(`${stored.pds}${path}`, { ...init, headers });
    };
    let response = await send(accessJwt);
    if (response.status === 401) {
      const payload = await response.clone().json().catch(() => null) as { error?: string } | null;
      if (payload?.error === 'ExpiredToken' || payload?.error === 'InvalidToken') {
        await refresh();
        response = await send(accessJwt);
      }
    }
    return response;
  };

  return {
    did: stored.did,
    fetchHandler,
    signOut: async () => {
      try {
        await fetch(`${stored.pds}/xrpc/com.atproto.server.deleteSession`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${refreshJwt}` },
        });
      } catch {
        // Signing out locally matters more than revoking server-side.
      }
      clearPasswordSession();
    },
  };
}

async function signInWithAppPassword(identifier: string, password: string) {
  const { did, pds } = await resolveSignInPds(identifier);
  const response = await fetch(`${pds}/xrpc/com.atproto.server.createSession`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier, password }),
  });
  if (!response.ok) {
    const payload = await response.json().catch(() => null) as { error?: string; message?: string } | null;
    if (payload?.error === 'AuthenticationRequired' && payload.message?.includes('app password')) {
      throw new Error('That account requires an app password. Create one in your account provider’s settings.');
    }
    const detail = [payload?.error, payload?.message].filter(Boolean).join(': ');
    throw new Error(detail || 'Sign-in failed. Check your handle and app password.');
  }
  const data = await response.json() as {
    did?: unknown; handle?: unknown; accessJwt?: unknown; refreshJwt?: unknown;
  };
  if (typeof data.did !== 'string' || !data.did.startsWith('did:')
    || typeof data.accessJwt !== 'string' || typeof data.refreshJwt !== 'string') {
    throw new Error('The account provider returned an invalid session.');
  }
  const stored: StoredPasswordSession = {
    pds,
    did: (data.did || did) as AuthSession['did'],
    handle: typeof data.handle === 'string' ? data.handle : undefined,
    accessJwt: data.accessJwt,
    refreshJwt: data.refreshJwt,
  };
  await clearPreviousSession(stored.did);
  savePasswordSession(stored);
  session = createPasswordSession(stored);
  setLastAuthMethod('password');
  rememberAccount(stored.did, { ...(stored.handle ? { handle: stored.handle } : {}) });
}


let authWelcomeShown = false;

const authForm = document.querySelector<HTMLFormElement>('[data-auth-form]');
const providerButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-provider]'));
const handleInput = document.querySelector<HTMLInputElement>('#auth-handle');
const handleLabel = document.querySelector<HTMLElement>('[data-handle-label]');
const handleHint = document.querySelector<HTMLElement>('[data-handle-hint]');
const appPasswordForm = document.querySelector<HTMLFormElement>('[data-app-password-form]');
const authOptions = document.querySelector<HTMLElement>('[data-auth-options]');
const authWaiting = document.querySelector<HTMLElement>('[data-auth-waiting]');
const authWaitingDetail = document.querySelector<HTMLElement>('[data-auth-waiting-detail]');
const authWaitingCancel = document.querySelector<HTMLButtonElement>('[data-auth-waiting-cancel]');
const welcomeBlock = document.querySelector<HTMLElement>('[data-auth-welcome]');
const welcomeAvatar = document.querySelector<HTMLImageElement>('[data-welcome-avatar]');
const welcomePlaceholder = document.querySelector<HTMLElement>('[data-welcome-placeholder]');
const welcomeName = document.querySelector<HTMLElement>('[data-welcome-name]');
const welcomeHandle = document.querySelector<HTMLElement>('[data-welcome-handle]');
const welcomePronouns = document.querySelector<HTMLElement>('[data-welcome-pronouns]');
const welcomePronounsValue = document.querySelector<HTMLElement>('[data-welcome-pronouns-value]');
const welcomeNextTime = document.querySelector<HTMLElement>('[data-welcome-next-time]');
const welcomeContinue = document.querySelector<HTMLAnchorElement>('[data-welcome-continue]');
const signedOutBlock = document.querySelector<HTMLElement>('[data-auth-signedout]');
const signedOutContinue = document.querySelector<HTMLAnchorElement>('[data-signedout-continue]');
const authAccount = document.querySelector<HTMLElement>('[data-auth-account]');
const authName = document.querySelector<HTMLElement>('[data-auth-name]');
const authError = document.querySelector<HTMLElement>('[data-auth-error]');
const createCoffeeAccountButton = document.querySelector<HTMLButtonElement>('[data-create-coffee-account]');
const createCoffeeAccountLabel = (createCoffeeAccountButton?.querySelector<HTMLElement>('strong') || createCoffeeAccountButton) as HTMLElement;
const inviteStatus = document.querySelector<HTMLElement>('[data-invite-status]');
const invitePanel = document.querySelector<HTMLElement>('[data-invite-panel]');
const inviteCodeElement = document.querySelector<HTMLElement>('[data-invite-code]');
const copyInviteButton = document.querySelector<HTMLButtonElement>('[data-copy-invite]');
const googleButton = document.querySelector<HTMLButtonElement>('[data-google-button]');
const githubButton = document.querySelector<HTMLButtonElement>('[data-github-button]');
const googleSignup = document.querySelector<HTMLElement>('[data-google-signup]');
const googleStepDetails = document.querySelector<HTMLElement>('[data-google-step-details]');
const googleStepReview = document.querySelector<HTMLElement>('[data-google-step-review]');
const googleStepExisting = document.querySelector<HTMLElement>('[data-google-step-existing]');
const googleExistingHandle = document.querySelector<HTMLElement>('[data-google-existing-handle]');
const googleExistingProvider = document.querySelector<HTMLElement>('[data-google-existing-provider]');
const googleExistingCoffee = document.querySelector<HTMLButtonElement>('[data-google-existing-coffee]');
const googleExistingHandleSignin = document.querySelector<HTMLButtonElement>('[data-google-existing-handle-signin]');
const googleExistingCancel = document.querySelector<HTMLButtonElement>('[data-google-existing-cancel]');
const googlePasswordForm = document.querySelector<HTMLFormElement>('[data-google-password-form]');
const googleReviewForm = document.querySelector<HTMLFormElement>('[data-google-review-form]');
const googleCancelButton = document.querySelector<HTMLButtonElement>('[data-google-cancel]');
const googleBackButton = document.querySelector<HTMLButtonElement>('[data-google-back]');
const googleSummaryAvatar = document.querySelector<HTMLImageElement>('[data-google-summary-avatar]');
const googleSummaryPlaceholder = document.querySelector<HTMLElement>('[data-google-summary-placeholder]');
const googleSummaryName = document.querySelector<HTMLElement>('[data-google-summary-name]');
const googleSummaryEmail = document.querySelector<HTMLElement>('[data-google-summary-email]');
const googleSummaryHandle = document.querySelector<HTMLElement>('[data-google-summary-handle]');
const googleReviewAvatar = document.querySelector<HTMLImageElement>('[data-google-review-avatar]');
const googleReviewPlaceholder = document.querySelector<HTMLElement>('[data-google-review-placeholder]');
const signupProviderName = document.querySelector<HTMLElement>('[data-signup-provider-name]');
const signoutButtons = document.querySelectorAll<HTMLButtonElement>('[data-auth-signout]');
const headerAccount = document.querySelector<HTMLElement>('[data-account-link]');
const accountMenuButton = document.querySelector<HTMLButtonElement>('[data-account-menu-button]');
const accountMenu = document.querySelector<HTMLElement>('[data-account-menu]');
const headerAccountAvatar = document.querySelector<HTMLImageElement>('[data-account-avatar]');
const headerAccountPlaceholder = document.querySelector<HTMLElement>('[data-account-placeholder]');
const mobileAccountLinks = document.querySelectorAll<HTMLAnchorElement>('[data-mobile-account-link]');
export const accountPage = document.querySelector<HTMLElement>('[data-account-page]');
const signedOutAccount = document.querySelector<HTMLElement>('[data-account-signed-out]');
let signedOutIntroDefault: string | undefined;
// Any stored credential counts as a session hint: while one exists, a missing
// `session` is "still restoring", not "signed out".
function hasStoredSessionHint() {
  return Boolean(loadStoredOAuthDid())
    || loadKnownAccounts().length > 0
    || Boolean(loadStoredPasswordSession());
}
const notificationLinks = document.querySelectorAll<HTMLElement>('[data-notifications-link]');
const feedLinks = document.querySelectorAll<HTMLElement>('[data-feed-client-picker]');
let signupInviteCode: string | undefined;
export const blockCollection = 'cc.coffeencode.block';
export const LEGACY_BLOCK_COLLECTION = 'cc.coffeencode.user.block';
export const FOLLOW_COLLECTION = 'cc.coffeencode.follow';
export const LEGACY_AUTHOR_FOLLOW_COLLECTION = 'cc.coffeencode.author.follow';
export const LEGACY_TAG_FOLLOW_COLLECTION = 'cc.coffeencode.tag.follow';
export const LINK_COLLECTION = 'cc.coffeencode.link';
export const LEGACY_COMMENT_LIKE_COLLECTION = 'cc.coffeencode.comment.like';
export const LEGACY_POST_LIKE_COLLECTION = 'cc.coffeencode.interact.like';
export const SAVE_COLLECTION = 'cc.coffeencode.save';
export const LEGACY_SAVE_COLLECTION = 'cc.coffeencode.interact.save';
export const VIEW_COLLECTION = 'cc.coffeencode.view';
export const LEGACY_VIEW_COLLECTION = 'cc.coffeencode.interact.view';
export const DICTIONARY_COLLECTION = 'cc.coffeencode.dictionary';
export const LEGACY_DICTIONARY_COLLECTION = 'cc.coffeencode.author.dictionary';
export const DICTIONARY_RKEY = 'self';
const LEGACY_LINK_COLLECTIONS = [LEGACY_COMMENT_LIKE_COLLECTION, LEGACY_POST_LIKE_COLLECTION] as const;
// Dislikes are retired rather than migrated: the migration only deletes them.
export const LEGACY_DISLIKE_COLLECTION = 'cc.coffeencode.interact.dislike';
export const LEGACY_MIGRATION_COLLECTIONS = [...LEGACY_LINK_COLLECTIONS, LEGACY_DISLIKE_COLLECTION, LEGACY_SAVE_COLLECTION, LEGACY_BLOCK_COLLECTION, LEGACY_VIEW_COLLECTION, LEGACY_DICTIONARY_COLLECTION, LEGACY_AUTHOR_FOLLOW_COLLECTION, LEGACY_TAG_FOLLOW_COLLECTION] as const;
export const PREFERENCES_COLLECTION = 'cc.coffeencode.preferences';
export const PREFERENCES_RKEY = 'self';
export const listCollection = 'cc.coffeencode.list';
export const listItemCollection = 'cc.coffeencode.list.item';
export const listUriPattern = /^at:\/\/(did:[a-z0-9]+:[a-zA-Z0-9._:%-]+)\/cc\.coffeencode\.list\/([a-zA-Z0-9._~:-]+)$/;
type UserBlockRecord = { uri: string; rkey: string; collection: string; subject: string; createdAt: string };
let blockedRecords: UserBlockRecord[] = [];
let blockedRecordsDid: string | undefined;
let blockedRecordsPromise: Promise<UserBlockRecord[]> | undefined;
let activeBlockedDids = new Set<string>();

if (driveServiceMode) {
  // App-password sessions cannot carry the AT Protocol Spaces scopes C&C
  // Notes needs, so that fallback is not offered in drive mode.
  appPasswordForm?.closest('details')?.setAttribute('hidden', '');
}

if (accountMenuButton && accountMenu && headerAccount) {
  accountMenu.querySelectorAll('a').forEach((link) => {
    if (link.getAttribute('href') === window.location.pathname) link.setAttribute('aria-current', 'page');
  });
  const setMenuOpen = (open: boolean) => {
    accountMenu.hidden = !open;
    accountMenuButton.setAttribute('aria-expanded', String(open));
  };
  accountMenuButton.addEventListener('click', () => setMenuOpen(accountMenu.hidden));
  accountMenu.addEventListener('click', () => setMenuOpen(false));
  document.addEventListener('click', (event) => {
    if (!accountMenu.hidden && (!(event.target instanceof Node) || !headerAccount.contains(event.target))) {
      setMenuOpen(false);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !accountMenu.hidden) {
      setMenuOpen(false);
      accountMenuButton.focus();
    }
  });
}

type FontChoice = 'sans' | 'serif' | 'monospace' | 'system' | 'atkinson' | 'merriweather' | 'fraunces' | 'inter';

type ReaderPreferences = {
  theme: 'system' | 'dark' | 'light';
  uiFont: FontChoice;
  postFont: FontChoice;
  postFontSize?: number;
};

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient: (config: {
            client_id: string;
            scope: string;
            callback: (response: { access_token?: string; error?: string; error_description?: string }) => void;
            error_callback?: (error: { type?: string }) => void;
          }) => { requestAccessToken: (options?: { prompt?: string }) => void };
        };
      };
    };
    coffeeAndCodePreferences?: {
      get: () => ReaderPreferences;
      apply: (prefs: { theme?: unknown; uiFont?: unknown; postFont?: unknown; postFontSize?: unknown }) => void;
    };
    coffeeAndCodeAuth?: {
      getDid: () => Promise<string | undefined>;
      fetchSiteApi: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
      getNotificationsReadAt: () => Promise<string | undefined>;
      markNotificationsRead: () => Promise<string>;
      getFeedSkeleton: (cursor?: string | null) => Promise<{ feed?: Array<{ post?: string; reason?: unknown }>; cursor?: string } | undefined>;
      blockUser: (did: string, alsoOnBluesky: boolean) => Promise<void>;
      unblockUser: (did: string) => Promise<void>;
      createComment: (record: { subject: { uri: string }; reply?: { parent: { uri: string } }; text: string; facets?: unknown[]; createdAt: string }) => Promise<void>;
      editComment: (uri: string, record: { subject: { uri: string }; reply?: { parent: { uri: string } }; text: string; facets?: unknown[]; createdAt: string }) => Promise<void>;
      deleteComment: (uri: string) => Promise<void>;
      toggleCommentLike: (commentUri: string, isLiked: boolean, likeRkey?: string, likeCollection?: string) => Promise<string | undefined>;
      toggleBskyLike: (postUri: string, postCid: string | undefined, isLiked: boolean, likeRkey?: string) => Promise<string | undefined>;
      createBskyReply: (input: { text: string; parent: { uri: string; cid?: string }; root: { uri: string; cid?: string }; images?: Array<{ file: File; alt: string }>; facets?: Array<{ index: { byteStart: number; byteEnd: number }; features: Array<Record<string, unknown>> }> }) => Promise<void>;
      getScope: () => Promise<string | undefined>;
      createForumPost: (forumUri: string, title: string, content: string, tags: string[], images: ForumImageInput[]) => Promise<void>;
      createForumReply: (root: ForumStrongRef, parent: ForumStrongRef, content: string, images: ForumImageInput[]) => Promise<void>;
      getForumVotes: (subjectUris: string[]) => Promise<Record<string, 'up' | 'down'>>;
      setForumVote: (subject: ForumStrongRef, direction: 'up' | 'down' | undefined) => Promise<void>;
      createForumModeration: (forumUri: string, subject: ForumStrongRef, action: string, moderators: string[]) => Promise<void>;
      getLists: () => Promise<UserListSummary[]>;
      createList: (input: ListInput) => Promise<string>;
      updateList: (listUri: string, input: ListInput) => Promise<void>;
      deleteList: (listUri: string) => Promise<void>;
      getListsWithMembership: (documentUri: string) => Promise<ListMembership[]>;
      setListItem: (listUri: string, documentUri: string, inList: boolean) => Promise<void>;
    };
  }
}

function showAuthError(message: string) {
  if (!authError) return;
  authError.hidden = false;
  authError.textContent = message;
}

function clearAuthError() {
  if (!authError) return;
  authError.hidden = true;
  authError.textContent = '';
}

async function initializeOAuthClientWithRecovery(oauthClient: BrowserOAuthClient) {
  const processingCallback = Boolean(oauthClient.readCallbackParams() || readFragmentOAuthCallbackParams());
  const storedDid = loadStoredOAuthDid();
  try {
    // Restoring without forcing a refresh avoids blocking every page load on
    // token rotation and issuer discovery. OAuthSession.fetchHandler still
    // refreshes automatically before the first authenticated request.
    if (processingCallback) {
      return await oauthClient.initCallback(
        oauthClient.readCallbackParams() || readFragmentOAuthCallbackParams(),
        oauthClient.findRedirectUrl(),
      );
    }
    return await oauthClient.initRestore(false);
  } catch (error) {
    // initRestore() removes the library's current-account pointer before it
    // rethrows, even when the stored OAuth session itself is still valid. For a
    // transient network/provider failure, restore that same DID once more
    // instead of leaving the user apparently signed out.
    if (!processingCallback && storedDid && isTransientOAuthError(error)) {
      await wait(750);
      const restored = await oauthClient.restore(storedDid, false);
      return { session: restored };
    }
    throw error;
  }
}

function initializeOAuthClient(oauthClient: BrowserOAuthClient) {
  let initialized = clientInitializations.get(oauthClient);
  if (!initialized) {
    initialized = initializeOAuthClientWithRecovery(oauthClient);
    clientInitializations.set(oauthClient, initialized);
    // Do not cache a transient failure forever; a later user action may be able
    // to retry after the network or provider recovers.
    initialized.catch(() => {
      if (clientInitializations.get(oauthClient) === initialized) clientInitializations.delete(oauthClient);
    });
  }
  return initialized;
}

// Some authorization servers ignore response_mode=fragment and return the code
// in the query string anyway. Request query mode explicitly, and still accept a
// fragment callback so a round trip started by an older deployed client can be
// completed instead of silently dropping the authorization response.
function readFragmentOAuthCallbackParams() {
  const params = new URLSearchParams(window.location.hash.slice(1));
  if (!params.has('state') || !(params.has('code') || params.has('error'))) return null;
  return params;
}

async function requestedScope(handle: string | undefined, signal?: AbortSignal) {
  if (!handle) return memberScope;
  const query = new URLSearchParams({ handle });
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 5_000);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const authorResponse = await fetch(`/api/authors/check?${query}`, { cache: 'no-store', signal: controller.signal });
    if (!authorResponse.ok) return memberScope;
    const authorResult = await authorResponse.json() as { isAuthor?: unknown };
    // A failed author check must not block sign-in. Authors can still be
    // upgraded to the wider scope after the callback by maybeUpgradeAuthorScope.
    return authorResult.isAuthor === true ? sharedScope : memberScope;
  } catch (error) {
    if (signal?.aborted) throw error;
    return memberScope;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    window.clearTimeout(timeout);
  }
}

export function subscribedToAllSitePublications() {
  return navSubscriptionStateReady
    && navPublicationUris.length > 0
    && navPublicationUris.every((uri) => navSubscribedPublications.has(uri));
}

export function updateNavSubscribeVisibility() {
  const navSubscribes = [...document.querySelectorAll<HTMLElement>('[data-nav-subscribe]')];
  // Keep the nav action available while signed out, and for signed-in readers
  // until they are subscribed to every publication on the site.
  const subscribedToAll = subscribedToAllSitePublications();
  navSubscribes.forEach((el) => {
    el.hidden = Boolean(session) && subscribedToAll;
    el.dataset.subscriptionState = subscribedToAll ? 'subscribed' : 'unsubscribed';
    const button = el.querySelector<HTMLButtonElement>('[data-publication-subscribe-button]');
    if (button) {
      button.textContent = subscribedToAll ? 'Subscribed' : 'Subscribe';
      button.setAttribute('aria-pressed', String(subscribedToAll));
    }
  });
  updateNavCookie();
}

// cc_nav: a client-written hint cookie the server paints the nav chrome from —
// signed-in account button + avatar, notifications/feed links, and the
// subscribe state — so the header doesn't swap once auth resolves. It is a
// display hint only: it grants nothing, and the client re-verifies the session
// on every load and corrects a stale hint.
const NAV_COOKIE_NAME = 'cc_nav';
function updateNavCookie() {
  try {
    // Until the session question is settled a stored grant may still be
    // restoring — wiping the cookie then would flash signed-out chrome on the
    // next page load for someone who is, in fact, signed in.
    if (!oauthInitialized) return;
    if (!session) {
      document.cookie = `${NAV_COOKIE_NAME}=; Max-Age=0; Path=/; SameSite=Lax`;
      return;
    }
    const account = loadKnownAccounts().find((entry) => entry.did === session.did);
    const payload = JSON.stringify({
      d: session.did,
      a: account?.avatar || '',
      n: (account?.displayName || account?.handle || '').slice(0, 80),
      s: subscribedToAllSitePublications() ? 1 : 0,
    });
    document.cookie = `${NAV_COOKIE_NAME}=${encodeURIComponent(payload)}; Max-Age=2592000; Path=/; SameSite=Lax`;
  } catch { /* A non-settable cookie just keeps the client-side hint path. */ }
}

function setAccountChromeName(name?: string) {
  const label = name ? `Account for ${name}` : 'Your account';
  if (headerAccount) {
    headerAccount.setAttribute('aria-label', label);
    headerAccount.title = label;
  }
  if (accountMenuButton) {
    accountMenuButton.setAttribute('aria-label', label);
    accountMenuButton.title = label;
  }
  mobileAccountLinks.forEach((link) => {
    // The dropdown menu entry shows the signed-in name; compact entries (tab bar)
    // keep their fixed label.
    if (!link.querySelector('i')) link.textContent = name ? `Account (${name})` : 'Account';
  });
}

function renderAccount() {
  const loginLinks = document.querySelectorAll<HTMLElement>('[data-login-link]');
  const cachedAccountAtRender = session ? loadKnownAccounts().find((account) => account.did === session?.did) : undefined;
  const accountName = cachedAccountAtRender?.displayName || cachedAccountAtRender?.handle;
  const returnTo = safeReturnPath(`${window.location.pathname}${window.location.search}${window.location.hash}`);
  loginLinks.forEach((link) => {
    link.hidden = Boolean(session);
    link.setAttribute('href', `/auth?returnTo=${encodeURIComponent(returnTo)}`);
  });
  if (session) {
    void loadNavSubscriptionState(session.did);
  } else {
    navSubscriptionStateDid = undefined;
    navSubscriptionStateReady = false;
    navSubscribedPublications = new Set();
  }
  updateNavSubscribeVisibility();
  if (headerAccount) headerAccount.hidden = !session;
  setAccountChromeName(session ? accountName : undefined);
  mobileAccountLinks.forEach((link) => {
    link.hidden = !session;
  });
  notificationLinks.forEach((link) => { link.hidden = !session; });
  feedLinks.forEach((link) => { link.hidden = !session; });
  if (session && oauthInitialized) {
    const did = session.did;
    void import('./features/notifications')
      .then((module) => module.syncNotifications(did, true))
      .catch((error) => console.error('Could not load notifications:', error));
  } else if (!session) {
    document.querySelectorAll<HTMLElement>('[data-notifications-badge]').forEach((badge) => {
      badge.textContent = '0';
      badge.hidden = true;
      const link = badge.closest<HTMLElement>('[data-notifications-link]');
      if (link) {
        link.setAttribute('aria-label', 'Notifications');
        link.setAttribute('title', 'Notifications');
      }
    });
    if (oauthInitialized && !oauthRecoveryPending && document.querySelector('[data-notifications-page]')) {
      window.location.assign(`/auth?returnTo=${encodeURIComponent('/notifications')}`);
    }
  }
  if (session) {
    void import('./features/interactions')
      .then((module) => module.maybeScanLexiconMigration())
      .catch((error) => console.error('Could not load interaction tools:', error));
    const activeDid = session.did;
    void import('./features/userTools')
      .then((module) => module.loadReaderPreferences(activeDid))
      .catch((error) => console.error('Could not load reader preferences:', error));
    void loadUserBlocks(activeDid).then(() => renderBlockManager(activeDid)).catch((error) => {
      console.error('Could not load the signed-in user’s block list:', error);
      const status = accountPage?.querySelector<HTMLElement>('[data-blocks-status]');
      if (status) status.textContent = errorMessage(error);
    });
    renderBlockButtons(new Set(blockedRecords.map((record) => record.subject)));
  } else {
    blockedRecords = [];
    blockedRecordsDid = undefined;
    blockedRecordsPromise = undefined;
    document.querySelectorAll<HTMLButtonElement>('[data-block-user-did]').forEach((button) => {
      button.hidden = true;
      button.disabled = true;
    });
    applyBlockedUserFilter(new Set());
  }

  // /auth?state=completed / ?state=signed-out keep the card visible to show
  // their panels; otherwise a signed-in user sees the account summary.
  const authParams = new URLSearchParams(window.location.search);
  const authState = window.location.pathname === '/auth' ? authParams.get('state') : null;
  const welcomeActive = authState === 'completed' || authState === 'signed-out';
  if (session && !driveServiceMode) {
    if (authOptions) authOptions.hidden = !welcomeActive;
    if (authAccount) authAccount.hidden = welcomeActive ? true : false;
    if (authName) authName.textContent = 'Your account';
  } else {
    if (authOptions) authOptions.hidden = false;
    if (authAccount) authAccount.hidden = true;
    if (authName) authName.textContent = '';
  }

  // The publication creator carries its own OAuth session — run it whether or
  // not the main site session is signed in. It is rare account-administration
  // UI, so keep its implementation out of the reader's auth bundle.
  if (document.querySelector('[data-publication-create]')) {
    void import('./features/publicationCreate')
      .then((module) => module.loadCreatePublication())
      .catch((error) => console.error('Could not load the publication creator:', error));
  }

  if (accountPage) {
    if (signedOutAccount) {
      // Hold the sign-in prompt until the session question is settled: a stored
      // grant may still be restoring (initial load) or recovering after a
      // transient failure. Show a neutral message in the meantime instead of
      // flashing "Sign in" at someone who is, in fact, signed in.
      const restoring = !session
        && (oauthRecoveryPending || (!oauthInitialized && hasStoredSessionHint()));
      signedOutAccount.hidden = Boolean(session);
      const intro = signedOutAccount.querySelector('p');
      if (intro) {
        if (!signedOutIntroDefault && intro.textContent) signedOutIntroDefault = intro.textContent;
        intro.textContent = restoring ? 'Restoring your sign-in…' : (signedOutIntroDefault || intro.textContent);
      }
      const signedOutLogin = signedOutAccount.querySelector<HTMLElement>('[data-login-link]');
      if (restoring) {
        signedOutAccount.hidden = false;
        if (signedOutLogin) signedOutLogin.hidden = true;
      }
    }
    if (session) {
      const did = session.did;
      void import('./features/accountPage')
        .then((module) => Promise.all([
          module.loadAccountProfile(did),
          module.loadAccountViewedPosts(did),
          module.loadAccountSavedPosts(did),
          module.loadAuthorProfileEditor(did),
          module.loadAuthorNavLinks(did),
        ]))
        .catch((error) => console.error('Could not load account settings:', error));
      void import('./features/interactions')
        .then((module) => module.loadAccountLists(did))
        .catch((error) => console.error('Could not load lists:', error));
      void renderTagFollows(did);
      if (accountPage.querySelector('[data-email-settings], [data-email-routing], [data-push-settings]')) {
        void import('./features/emailPush')
          .then((module) => Promise.all([
            module.loadEmailSettings(did),
            module.loadEmailRouting(did),
            module.loadPushSettings(did),
          ]))
          .catch((error) => console.error('Could not load email and push settings:', error));
      }
      if (accountPage.querySelector('[data-draft-list], [data-draft-editor]')) {
        void import('./features/draftEditor')
          .then((module) => Promise.all([
            module.loadDraftListPage(did),
            module.loadDraftEditor(did),
          ]))
          .catch((error) => console.error('Could not load the draft editor:', error));
      }
    }

  }

  if (!session) {
    if (headerAccountAvatar) { headerAccountAvatar.hidden = true; headerAccountAvatar.removeAttribute('src'); }
    if (headerAccountPlaceholder) headerAccountPlaceholder.hidden = false;
    document.querySelectorAll<HTMLImageElement>('[data-tab-avatar]').forEach((img) => {
      img.hidden = true;
      img.removeAttribute('src');
    });
    document.querySelectorAll<HTMLElement>('[data-tab-avatar-placeholder]').forEach((el) => { el.hidden = false; });
    return;
  }

  const did = session.did;
  void loadHeaderAuthorLink(did);
  const cachedAccount = loadKnownAccounts().find((account) => account.did === did);
  if (cachedAccount?.avatar && headerAccountAvatar) {
    headerAccountAvatar.src = cachedAccount.avatar;
    headerAccountAvatar.alt = `${cachedAccount.displayName || cachedAccount.handle || 'Account'} profile picture`;
    headerAccountAvatar.hidden = false;
    if (headerAccountPlaceholder) headerAccountPlaceholder.hidden = true;
  }
  fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`)
    .then((response) => response.ok ? response.json() : Promise.reject(new Error('Profile unavailable')))
    .then((profile: { avatar?: string; displayName?: string; handle?: string }) => {
      if (session?.did !== did) return;
      const avatar = profile.avatar ? accountAvatarUrl(profile.avatar) : undefined;
      rememberAccount(did, {
        ...(profile.handle ? { handle: profile.handle } : {}),
        ...(profile.displayName ? { displayName: profile.displayName } : {}),
        ...(avatar ? { avatar } : {}),
        profileFetchedAt: Date.now(),
      });
      updateNavCookie();
      setAccountChromeName(profile.displayName || profile.handle);
      if (headerAccountAvatar && avatar) {
        headerAccountAvatar.src = avatar;
        headerAccountAvatar.alt = `${profile.displayName || profile.handle || 'Account'} profile picture`;
        headerAccountAvatar.hidden = false;
        if (headerAccountPlaceholder) headerAccountPlaceholder.hidden = true;
      }
      if (avatar) {
        document.querySelectorAll<HTMLImageElement>('[data-tab-avatar]').forEach((img) => {
          img.src = avatar;
          img.alt = '';
          img.hidden = false;
        });
        document.querySelectorAll<HTMLElement>('[data-tab-avatar-placeholder]').forEach((el) => { el.hidden = true; });
      }
    })
    .catch(() => {});
}

export function validBlockDid(value: unknown): value is string {
  return typeof value === 'string' && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(value);
}

async function loadUserBlocks(did: string): Promise<UserBlockRecord[]> {
  if (blockedRecordsDid === did && blockedRecordsPromise) return blockedRecordsPromise;
  blockedRecordsDid = did;
  blockedRecords = [];
  blockedRecordsPromise = (async () => {
    const records: UserBlockRecord[] = [];
    // Blocks live in cc.coffeencode.block now. Read the legacy user.block
    // collection too so unmigrated accounts keep their blocks until the
    // migration moves them; new records win the per-subject dedupe below.
    // Sessions signed in before the rename cannot read one of the two
    // collections. As long as either read succeeds, use what loaded; only fail
    // when neither collection is readable.
    let firstError: unknown;
    let loadedAny = false;
    for (const collection of [LEGACY_BLOCK_COLLECTION, blockCollection]) {
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      try {
        do {
          const query = new URLSearchParams({ repo: did, collection, limit: '100' });
          if (cursor) query.set('cursor', cursor);
          const response = await repoRequest(`com.atproto.repo.listRecords?${query}`);
          const page = await response.json() as {
            records?: Array<{ uri?: unknown; value?: { subject?: unknown; createdAt?: unknown } }>;
            cursor?: unknown;
          };
          for (const record of page.records || []) {
            if (typeof record.uri !== 'string' || typeof record.value?.subject !== 'string'
              || !validBlockDid(record.value.subject) || typeof record.value.createdAt !== 'string'
              || !Number.isFinite(Date.parse(record.value.createdAt))) continue;
            try {
              records.push({
                uri: record.uri,
                rkey: recordKeyFromUri(record.uri),
                collection,
                subject: record.value.subject,
                createdAt: record.value.createdAt,
              });
            } catch { continue; }
          }
          if (typeof page.cursor !== 'string' || !page.cursor) break;
          if (seenCursors.has(page.cursor)) throw new Error('The account provider returned a repeated block-list cursor.');
          seenCursors.add(page.cursor);
          if (seenCursors.size > 1000) throw new Error('Your block list is too large to load.');
          cursor = page.cursor;
        } while (cursor);
        loadedAny = true;
      } catch (error) {
        if (!firstError) firstError = error;
      }
    }
    if (!loadedAny) throw firstError;
    if (session?.did !== did) return [];
    blockedRecords = [...new Map(records.map((record) => [record.subject, record])).values()];
    applyBlockedUserFilter(new Set(blockedRecords.map((record) => record.subject)));
    return blockedRecords;
  })();
  return blockedRecordsPromise;
}

function applyBlockedUserFilter(blocked: Set<string>) {
  activeBlockedDids = blocked;
  renderBlockButtons(blocked);
  document.querySelectorAll<HTMLElement>('.forum-post-card[data-block-author-did], .forum-thread[data-block-author-did], .forum-reply[data-block-author-did], .user-forum-post[data-block-author-did]').forEach((element) => {
    updateBlockVisibility(element, blocked);
  });
}

function updateBlockVisibility(element: HTMLElement, blocked: Set<string>) {
  const isBlocked = blocked.has(element.dataset.blockAuthorDid || '');
  if (element.matches('.forum-reply')) {
    element.hidden = false;
    element.classList.toggle('is-blocked', isBlocked);
    return;
  }
  element.hidden = isBlocked;
}

function renderBlockButtons(blocked: Set<string>) {
  document.querySelectorAll<HTMLButtonElement>('[data-block-user-did]').forEach((button) => {
    const did = button.dataset.blockUserDid || '';
    const isOwnAccount = did === session?.did;
    const isBlocked = blocked.has(did);
    button.hidden = !session || isOwnAccount;
    button.disabled = isOwnAccount || isBlocked;
    button.textContent = isBlocked ? 'Blocked' : 'Block user';
  });
}

new MutationObserver((mutations) => {
  mutations.forEach((mutation) => mutation.addedNodes.forEach((node) => {
    if (!(node instanceof HTMLElement)) return;
    const selector = '.forum-post-card[data-block-author-did], .forum-thread[data-block-author-did], .forum-reply[data-block-author-did], .user-forum-post[data-block-author-did]';
    const candidates = [
      ...(node.matches(selector) ? [node] : []),
      ...node.querySelectorAll<HTMLElement>(selector),
    ];
    candidates.forEach((element) => {
      updateBlockVisibility(element, activeBlockedDids);
    });
  }));
}).observe(document.documentElement, { childList: true, subtree: true });

export async function renderBlockManager(did: string) {
  if (!accountPage) return;
  const list = accountPage.querySelector<HTMLElement>('[data-blocks-list]');
  const status = accountPage.querySelector<HTMLElement>('[data-blocks-status]');
  if (!list || !status) return;
  status.textContent = 'Loading your blocked accounts…';
  try {
    const records = await loadUserBlocks(did);
    if (session?.did !== did) return;
    list.replaceChildren();
    records.forEach((record) => {
      const item = document.createElement('li');
      const profileLink = document.createElement('a');
      profileLink.href = `/user/${encodeURIComponent(record.subject)}`;
      profileLink.textContent = record.subject;
      const unblock = document.createElement('button');
      unblock.type = 'button';
      unblock.className = 'auth-signout';
      unblock.textContent = 'Unblock';
      unblock.addEventListener('click', async () => {
        unblock.disabled = true;
        status.textContent = `Unblocking ${record.subject}…`;
        try {
          await window.coffeeAndCodeAuth?.unblockUser(record.subject);
          await renderBlockManager(did);
        } catch (error) {
          status.textContent = errorMessage(error);
          unblock.disabled = false;
        }
      });
      item.append(profileLink, unblock);
      list.append(item);
    });
    status.textContent = records.length ? `${records.length} ${records.length === 1 ? 'account' : 'accounts'} blocked on Coffee & Code.` : 'You have not blocked any accounts.';
  } catch (error) {
    status.textContent = errorMessage(error);
  }
}

type TagFollowRecord = { uri: string; rkey: string; tag: string; createdAt: string };

const tagFollowCollection = 'cc.coffeencode.tag.follow';

export async function listTagFollows(did: string): Promise<TagFollowRecord[]> {
  // Unified cc.coffeencode.follow records carry type 'tag'; the retired
  // cc.coffeencode.tag.follow collection still counts until migration moves it.
  const valid = (uri: unknown, tag: unknown, createdAt: unknown): tag is string =>
    typeof uri === 'string' && typeof tag === 'string' && Boolean(tag.trim())
    && typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt as string));
  const pick = (records: OwnRepoRecord[], unified: boolean): TagFollowRecord[] => records.flatMap((record) => {
    const tag = unified
      ? (record.value.type === 'tag' && typeof record.value.tag === 'string' ? record.value.tag : undefined)
      : record.value.tag;
    const createdAt = record.value.createdAt;
    if (!valid(record.uri, tag, createdAt)) return [];
    return [{
      uri: record.uri,
      rkey: recordKeyFromUri(record.uri),
      tag: (tag as string).trim(),
      createdAt: createdAt as string,
    }];
  });
  const [unified, legacy] = await Promise.all([
    listOwnRepoCollection(FOLLOW_COLLECTION, did).catch(() => [] as OwnRepoRecord[]),
    listOwnRepoCollection(tagFollowCollection, did).catch(() => [] as OwnRepoRecord[]),
  ]);
  // Unified records win over legacy duplicates of the same tag so unfollowing
  // targets the current collection first; duplicate legacy copies collapse.
  const byTag = new Map<string, TagFollowRecord>();
  for (const record of [...pick(legacy, false), ...pick(unified, true)]) {
    byTag.set(record.tag.toLocaleLowerCase(), record);
  }
  return [...byTag.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function renderTagFollowPosts(records: TagFollowRecord[], postsList: HTMLElement) {
  postsList.replaceChildren();
  if (!records.length) return;
  const followedAt = new Map(records.map((record) => [record.tag.toLocaleLowerCase(), Date.parse(record.createdAt)]));
  const response = await fetch('/api/documents?limit=100', { cache: 'no-store' });
  if (!response.ok) throw new Error('Could not load recent stories.');
  const payload = await response.json() as {
    documents?: Array<{ path?: unknown; title?: unknown; publishedAt?: unknown; tags?: unknown }>;
  };
  const matches = (payload.documents || []).filter((doc) => {
    if (typeof doc.path !== 'string' || typeof doc.publishedAt !== 'string') return false;
    const publishedAt = Date.parse(doc.publishedAt);
    if (!Number.isFinite(publishedAt)) return false;
    const tags = Array.isArray(doc.tags) ? doc.tags : [];
    return tags.some((tag) => {
      const at = followedAt.get(String(tag).toLocaleLowerCase());
      return at !== undefined && publishedAt >= at;
    });
  }).slice(0, 5);
  matches.forEach((doc) => {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = String(doc.path);
    link.textContent = typeof doc.title === 'string' && doc.title ? doc.title : 'Untitled';
    item.append(link);
    postsList.append(item);
  });
}

export type GraphFollowRecord = { uri: string; subject: string; createdAt: string };
type SubscriptionRecord = { uri: string; publication: string };

const graphFollowCollection = 'app.bsky.graph.follow';
export const subscriptionCollection = 'site.standard.graph.subscription';
const siteOwnerDid = 'did:plc:l37td5yhxl2irrzrgvei4qay';
const siteOwnerPds = 'https://account.coffeencode.cc';
const publicationsConfigCollection = 'cc.coffeencode.publications';

let navPublicationUris: string[] = [];
let navSubscribedPublications = new Set<string>();
let navSubscriptionStateDid: string | undefined;
let navSubscriptionStateReady = false;
let navSubscriptionStatePromise: Promise<void> | undefined;
let sitePublicationUrisPromise: Promise<string[]> | undefined;

function fallbackPublicationUris() {
  return [...new Set([...document.querySelectorAll<HTMLElement>('[data-nav-subscribe]')]
    .map((el) => el.dataset.publicationUri || '')
    .filter(Boolean))];
}

export async function loadSitePublicationUris() {
  if (sitePublicationUrisPromise) return sitePublicationUrisPromise;
  sitePublicationUrisPromise = (async () => {
    const uris = new Set(fallbackPublicationUris());

    const readRegistered = async () => {
      const query = new URLSearchParams({ repo: siteOwnerDid, collection: publicationsConfigCollection, rkey: 'self' });
      const response = await fetch(`${siteOwnerPds}/xrpc/com.atproto.repo.getRecord?${query}`, { cache: 'no-store' });
      if (!response.ok) return;
      const record = await response.json() as { value?: { publications?: unknown } };
      const publications = Array.isArray(record.value?.publications) ? record.value.publications : [];
      for (const uri of publications) {
        if (typeof uri === 'string' && uri.startsWith('at://')) uris.add(uri);
      }
    };

    const readOwnerPublications = async () => {
      let cursor: string | undefined;
      const seenCursors = new Set<string>();
      do {
        const query = new URLSearchParams({ repo: siteOwnerDid, collection: 'site.standard.publication', limit: '100' });
        if (cursor) query.set('cursor', cursor);
        const response = await fetch(`${siteOwnerPds}/xrpc/com.atproto.repo.listRecords?${query}`, { cache: 'no-store' });
        if (!response.ok) break;
        const page = await response.json() as { records?: Array<{ uri?: unknown }>; cursor?: unknown };
        for (const record of page.records || []) {
          if (typeof record.uri === 'string' && record.uri.includes('/site.standard.publication/')) uris.add(record.uri);
        }
        if (typeof page.cursor !== 'string' || !page.cursor || seenCursors.has(page.cursor)) break;
        seenCursors.add(page.cursor);
        cursor = page.cursor;
      } while (cursor);
    };

    // Either source may fail independently; the nav URI remains as a fallback.
    await Promise.all([
      readRegistered().catch((error) => console.error('Could not load registered publications:', error)),
      readOwnerPublications().catch((error) => console.error('Could not load owner publications:', error)),
    ]);
    return [...uris];
  })().catch((error) => {
    console.error('Could not load site publications:', error);
    return fallbackPublicationUris();
  });
  return sitePublicationUrisPromise;
}

export function loadNavSubscriptionState(did: string, force = false) {
  if (!force && navSubscriptionStateDid === did && navSubscriptionStatePromise) return navSubscriptionStatePromise;
  navSubscriptionStateDid = did;
  navSubscriptionStateReady = false;
  navSubscriptionStatePromise = (async () => {
    const [publications, subscriptions] = await Promise.all([
      loadSitePublicationUris(),
      listPublicationSubscriptions(did),
    ]);
    if (navSubscriptionStateDid !== did || session?.did !== did) return;
    navPublicationUris = publications.length ? publications : fallbackPublicationUris();
    navSubscribedPublications = new Set(subscriptions.map((record) => record.publication));
    navSubscriptionStateReady = true;
    updateNavSubscribeVisibility();
  })().catch((error) => {
    console.error('Could not load publication subscription state:', error);
    if (navSubscriptionStateDid === did) {
      navSubscriptionStateReady = false;
      navSubscriptionStatePromise = undefined;
    }
  });
  return navSubscriptionStatePromise;
}

export async function listGraphFollows(did: string): Promise<GraphFollowRecord[]> {
  const records: GraphFollowRecord[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const query = new URLSearchParams({ repo: did, collection: graphFollowCollection, limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const response = await repoRequest(`com.atproto.repo.listRecords?${query}`);
    const page = await response.json() as {
      records?: Array<{ uri?: unknown; value?: { subject?: unknown; createdAt?: unknown } }>;
      cursor?: unknown;
    };
    for (const record of page.records || []) {
      if (typeof record.uri !== 'string' || typeof record.value?.subject !== 'string' || !record.value.subject.startsWith('did:')) continue;
      records.push({
        uri: record.uri,
        subject: record.value.subject,
        createdAt: typeof record.value.createdAt === 'string' ? record.value.createdAt : '',
      });
    }
    if (typeof page.cursor !== 'string' || !page.cursor || seenCursors.has(page.cursor)) break;
    seenCursors.add(page.cursor);
    cursor = page.cursor;
  } while (cursor);
  return [...new Map(records.map((record) => [record.subject.toLowerCase(), record])).values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function listPublicationSubscriptions(did: string): Promise<SubscriptionRecord[]> {
  const records: SubscriptionRecord[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const query = new URLSearchParams({ repo: did, collection: subscriptionCollection, limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const response = await repoRequest(`com.atproto.repo.listRecords?${query}`);
    const page = await response.json() as {
      records?: Array<{ uri?: unknown; value?: { publication?: unknown } }>;
      cursor?: unknown;
    };
    for (const record of page.records || []) {
      if (typeof record.uri !== 'string' || typeof record.value?.publication !== 'string') continue;
      records.push({ uri: record.uri, publication: record.value.publication });
    }
    if (typeof page.cursor !== 'string' || !page.cursor || seenCursors.has(page.cursor)) break;
    seenCursors.add(page.cursor);
    cursor = page.cursor;
  } while (cursor);
  return records;
}

export type SiteAuthor = { did: string; handle: string; displayName: string; avatar?: string };

export async function listSiteAuthors(): Promise<Map<string, SiteAuthor>> {
  const authors = new Map<string, SiteAuthor>();
  const response = await fetch('/api/documents?limit=100', { cache: 'no-store' });
  if (!response.ok) throw new Error('Could not load publication authors.');
  const payload = await response.json() as {
    documents?: Array<{ author?: { did?: unknown; handle?: unknown; displayName?: unknown; avatar?: unknown } }>;
  };
  for (const doc of payload.documents || []) {
    const author = doc.author;
    if (!author || typeof author.did !== 'string' || typeof author.handle !== 'string') continue;
    const key = author.did.toLowerCase();
    if (authors.has(key)) continue;
    authors.set(key, {
      did: author.did,
      handle: author.handle,
      displayName: typeof author.displayName === 'string' && author.displayName ? author.displayName : author.handle,
      avatar: typeof author.avatar === 'string' ? author.avatar : undefined,
    });
  }
  return authors;
}

async function renderTagFollows(did: string) {
  if (!accountPage) return;
  const list = accountPage.querySelector<HTMLElement>('[data-tag-follows-list]');
  const status = accountPage.querySelector<HTMLElement>('[data-tag-follows-status]');
  const postsList = accountPage.querySelector<HTMLElement>('[data-tag-follows-posts]');
  if (!list || !status) return;
  status.textContent = 'Loading who you follow…';
  try {
    const [tagRecords, followRecords, siteAuthors] = await Promise.all([
      listTagFollows(did),
      listGraphFollows(did).catch(() => [] as GraphFollowRecord[]),
      listSiteAuthors().catch(() => new Map<string, SiteAuthor>()),
    ]);
    if (session?.did !== did) return;
    const followedAuthors = followRecords
      .map((record) => ({ record, author: siteAuthors.get(record.subject.toLowerCase()) }))
      .filter((entry): entry is { record: GraphFollowRecord; author: SiteAuthor } => Boolean(entry.author));
    list.replaceChildren();

    const unfollowButton = (label: string) => {
      const unfollow = document.createElement('button');
      unfollow.type = 'button';
      unfollow.className = 'account-follows-list__unfollow';
      unfollow.setAttribute('aria-label', `Unfollow ${label}`);
      unfollow.title = `Unfollow ${label}`;
      unfollow.innerHTML = '<i class="fa-solid fa-xmark" aria-hidden="true"></i>';
      return unfollow;
    };

    followedAuthors.forEach(({ record, author }) => {
      const item = document.createElement('li');
      item.className = 'account-follows-list__item';
      const authorLink = document.createElement('a');
      authorLink.href = `/author/${encodeURIComponent(author.handle)}`;
      authorLink.className = 'account-follows-list__author';
      const avatar = document.createElement('img');
      avatar.src = author.avatar || '/favicon.png';
      avatar.alt = '';
      avatar.loading = 'lazy';
      const name = document.createElement('span');
      const authorIcon = document.createElement('i');
      authorIcon.className = 'fa-solid fa-user-pen';
      authorIcon.setAttribute('aria-hidden', 'true');
      name.append(authorIcon, document.createTextNode(` ${author.displayName}`));
      const handle = document.createElement('small');
      handle.textContent = `@${author.handle}`;
      authorLink.append(avatar, name, handle);
      const unfollow = unfollowButton(author.displayName);
      unfollow.addEventListener('click', async () => {
        unfollow.disabled = true;
        status.textContent = `Unfollowing ${author.displayName}…`;
        try {
          await deleteFollowRecord(graphFollowCollection, record.uri, did);
          // The publication subscription is shared by all author follows, so
          // only remove it once no other followed site authors remain.
          const [remainingFollows, subscriptions] = await Promise.all([
            listGraphFollows(did).catch(() => [] as GraphFollowRecord[]),
            listPublicationSubscriptions(did).catch(() => [] as SubscriptionRecord[]),
          ]);
          const stillFollowingAuthor = remainingFollows.some((entry) => siteAuthors.has(entry.subject.toLowerCase()));
          if (!stillFollowingAuthor) {
            for (const subscription of subscriptions) {
              await deleteFollowRecord(subscriptionCollection, subscription.uri, did);
            }
          }
          await renderTagFollows(did);
        } catch (error) {
          status.textContent = errorMessage(error);
          unfollow.disabled = false;
        }
      });
      item.append(authorLink, unfollow);
      list.append(item);
    });

    tagRecords.forEach((record) => {
      const item = document.createElement('li');
      item.className = 'account-follows-list__item';
      const tagLink = document.createElement('a');
      tagLink.href = `/tags?tag=${encodeURIComponent(record.tag)}`;
      const tagIcon = document.createElement('i');
      tagIcon.className = 'fa-solid fa-tag';
      tagIcon.setAttribute('aria-hidden', 'true');
      tagLink.append(tagIcon, document.createTextNode(` ${record.tag}`));
      const unfollow = unfollowButton(record.tag);
      unfollow.addEventListener('click', async () => {
        unfollow.disabled = true;
        status.textContent = `Unfollowing ${record.tag}…`;
        try {
          const recordCollection = record.uri.match(/^at:\/\/[^/]+\/([^/]+)\//)?.[1] || tagFollowCollection;
          await deleteFollowRecord(recordCollection, record.uri, did);
          // A legacy twin of the same tag may still sit in the retired
          // collection; remove it too so the unfollow is real.
          const key = record.tag.toLocaleLowerCase();
          const legacyTwin = (await listOwnRepoCollection(tagFollowCollection, did).catch(() => [] as OwnRepoRecord[]))
            .find((entry) => entry.uri !== record.uri
              && typeof entry.value.tag === 'string' && entry.value.tag.trim().toLocaleLowerCase() === key);
          if (legacyTwin) await deleteFollowRecord(tagFollowCollection, legacyTwin.uri, did).catch(() => {});
          await renderTagFollows(did);
        } catch (error) {
          status.textContent = errorMessage(error);
          unfollow.disabled = false;
        }
      });
      item.append(tagLink, unfollow);
      list.append(item);
    });

    const total = followedAuthors.length + tagRecords.length;
    status.textContent = total
      ? `Following ${followedAuthors.length ? `${followedAuthors.length} ${followedAuthors.length === 1 ? 'author' : 'authors'}` : ''}${followedAuthors.length && tagRecords.length ? ' and ' : ''}${tagRecords.length ? `${tagRecords.length} ${tagRecords.length === 1 ? 'tag' : 'tags'}` : ''}.`
      : 'You are not following any authors or tags.';
    if (postsList) {
      void renderTagFollowPosts(tagRecords, postsList).catch((error) => {
        console.error('Could not load stories for followed tags:', error);
      });
    }
  } catch (error) {
    status.textContent = errorMessage(error);
  }
}

async function loadHeaderAuthorLink(did: string) {
  const links = document.querySelectorAll<HTMLElement>('[data-account-author-link]');
  if (!links.length) return;
  try {
    const response = await fetch(`/api/authors/check?handle=${encodeURIComponent(did)}`, { cache: 'no-store' });
    if (!response.ok || session?.did !== did) return;
    const result = await response.json() as { isAuthor?: unknown };
    if (result.isAuthor === true) {
      links.forEach((link) => { link.hidden = false; });
    }
  } catch {
    // Leave the author link hidden when the check is unavailable.
  }
}

try {
  const clientOrigin = new URL(oauthMetadata.client_id!).origin;
  if (window.location.origin !== clientOrigin) {
    throw new Error(`AT Protocol sign-in is configured for ${clientOrigin}.`);
  }
  client = new BrowserOAuthClient({
    clientMetadata: oauthMetadata,
    responseMode: 'query',
    handleResolver,
    fetch: oauthNetworkFetch,
    onSessionDeleted: (did) => {
      forgetAccount(did);
      if (session?.did !== did) return;
      clearSiteCapability(did);
      session = undefined;
      renderAccount();
    },
  });
} catch (error) {
  initializationError = error;
}

renderAccount();

if (initializationError && authForm && !driveServiceMode) {
  showAuthError(`Sign-in could not initialize: ${errorMessage(initializationError)}`);
}

export const oauthReady = (async () => {
  // Capture the user's chosen method before OAuth initialization marks the
  // restored OAuth session as current. Otherwise creating a Coffee & Code
  // account while another OAuth account is saved would immediately flip back
  // to that older account on the welcome page.
  const preferredAuthMethod = lastAuthMethod();
  const storedOAuthDid = loadStoredOAuthDid();
  const processingOAuthCallback = client
    ? Boolean(client.readCallbackParams() || readFragmentOAuthCallbackParams())
    : false;
  if (client) {
    try {
      let initialized = await initializeOAuthClient(client);
      if (!initialized && !processingOAuthCallback && preferredAuthMethod !== 'password') {
        // initRestore() only follows the localStorage current-account pointer.
        // Storage cleanup (or an old tab's sign-out event) can drop that pointer
        // while the grant itself still lives in IndexedDB — fall back to the
        // remembered account DID and restore it directly.
        const knownDid = storedOAuthDid || loadKnownAccounts()[0]?.did;
        if (knownDid) {
          try {
            initialized = { session: await client.restore(knownDid, false) };
          } catch (error) {
            if (isTransientOAuthError(error)) recoverOAuthSessionInBackground(knownDid);
          }
        }
      }
      if (initialized) {
        await clearPreviousSession(initialized.session.did, 'state' in initialized ? storedOAuthDid : undefined);
        session = initialized.session;
        setLastAuthMethod('oauth');
        rememberAccount(session.did);
        if ('state' in initialized) {
          callbackState = initialized.state;
          clearPendingOAuthSignIn();
        } else {
          // init(false) intentionally restores the local session before token
          // rotation. Validate/refresh it in the background so pages become
          // interactive immediately without keeping revoked sessions alive.
          void initialized.session.getTokenInfo().catch((error) => {
            console.warn('Could not refresh the restored OAuth session:', error);
          });
        }
      }
    } catch (error) {
      if (processingOAuthCallback) {
        if (await retryOAuthSignInAfterCallbackError(client, error)) return;
        clearPendingOAuthSignIn();
      }
      initializationError = error;
      if (!processingOAuthCallback && storedOAuthDid && isTransientOAuthError(error)) {
        recoverOAuthSessionInBackground(storedOAuthDid);
      }
      if (authForm && !driveServiceMode) showAuthError(`Sign-in could not initialize: ${errorMessage(error)}`);
    }
  }

  // Restore a stored app-password session — when it was the last method used it
  // takes precedence over a still-valid OAuth session, otherwise it only fills
  // in when OAuth found nothing.
  const storedPasswordSession = loadStoredPasswordSession();
  if (storedPasswordSession && (!session || preferredAuthMethod === 'password')) {
    const restored = createPasswordSession(storedPasswordSession);
    try {
      const check = await restored.fetchHandler('/xrpc/com.atproto.server.getSession');
      if (!check.ok) throw new Error('Stored session rejected');
      await clearPreviousSession(storedPasswordSession.did);
      session = restored;
      setLastAuthMethod('password');
      rememberAccount(storedPasswordSession.did, { ...(storedPasswordSession.handle ? { handle: storedPasswordSession.handle } : {}) });
    } catch {
      clearPasswordSession();
      forgetAccount(storedPasswordSession.did);
      setLastAuthMethod(session ? 'oauth' : undefined);
    }
  }

  oauthInitialized = true;
  renderAccount();
  void showAuthWelcome();
  void maybePromptScopeUpdate();
  // /auth?returnTo=… visited with a live session has nothing to sign in to —
  // follow the return link instead of showing the sign-in card. The
  // state=completed / signed-out panels and fresh OAuth callbacks still render.
  if (session && !driveServiceMode && callbackState === undefined
    && window.location.pathname === '/auth'
    && !['completed', 'signed-out'].includes(new URLSearchParams(window.location.search).get('state') || '')
    && new URLSearchParams(window.location.search).has('returnTo')) {
    window.location.replace(safeReturnPath(new URLSearchParams(window.location.search).get('returnTo')));
    return;
  }
  // A fresh provider-button sign-in may need one more redirect to pick up the
  // author scope now that the account is known. That redirect replaces the
  // welcome navigation — the user returns here through the same callback.
  if (callbackState !== undefined && await maybeUpgradeAuthorScope()) return;
  if (callbackState !== undefined && window.location.pathname === '/auth') {
    // Land on a welcome state first — it confirms who signed in before
    // continuing on to wherever they were headed.
    const doneUrl = new URL('/auth', window.location.origin);
    doneUrl.searchParams.set('state', 'completed');
    const activeDid = session?.did;
    const known = activeDid ? loadKnownAccounts().find((a) => a.did === activeDid) : undefined;
    if (known?.handle) doneUrl.searchParams.set('handle', known.handle);
    doneUrl.searchParams.set('returnTo', safeReturnPath(callbackState));
    window.location.replace(`${doneUrl.pathname}${doneUrl.search}`);
  }
})();

// /auth carries a few "panel" states: ?state=completed shows a welcome panel
// after OAuth, ?state=signed-out confirms sign-out. Either way the card swaps
// its whole contents for that panel.
export async function fetchUserProfileRecord(did: string): Promise<Record<string, unknown> | undefined> {
  const activeSession = requireSession();
  const query = new URLSearchParams({ repo: did, collection: USER_PROFILE_COLLECTION, rkey: USER_PROFILE_RKEY });
  const response = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query.toString()}`);
  if (response.ok) {
    const result = await response.json() as { value?: Record<string, unknown> };
    if (result.value && result.value.$type !== USER_PROFILE_COLLECTION) {
      throw new Error('Your Coffee & Code profile record has an unexpected record type.');
    }
    return result.value;
  }
  const payload = await response.json().catch(() => null) as { error?: string; message?: string } | null;
  if (isMissingRecordResponse(response.status, payload)) return undefined;
  if (response.status === 401 || response.status === 403) {
    throw new Error('Your account needs updated profile permissions. Sign out, then sign in again and approve the requested permissions.');
  }
  throw new Error([payload?.error, payload?.message].filter(Boolean).join(': ') || `Could not load your profile (${response.status}).`);
}

async function showAuthWelcome() {
  const params = new URLSearchParams(window.location.search);
  if (window.location.pathname !== '/auth' || !authOptions || driveServiceMode) return;
  const state = params.get('state');

  const takeOverCard = (panel: HTMLElement) => {
    authWelcomeShown = true;
    authOptions.hidden = false;
    authOptions.querySelectorAll<HTMLElement>(':scope > *').forEach((el) => { el.hidden = el !== panel; });
    panel.hidden = false;
  };

  if (state === 'signed-out') {
    if (!signedOutBlock) return;
    takeOverCard(signedOutBlock);
    if (signedOutContinue) {
      signedOutContinue.href = `/auth?returnTo=${encodeURIComponent(safeReturnPath(params.get('returnTo')))}`;
    }
    return;
  }

  if (state !== 'completed' || !session || !welcomeBlock) return;

  takeOverCard(welcomeBlock);
  if (welcomeContinue) welcomeContinue.href = safeReturnPath(params.get('returnTo'));

  const did = session.did;
  const fallback = params.get('handle') || did;
  if (welcomeName) welcomeName.textContent = fallback;
  if (welcomeHandle) welcomeHandle.textContent = fallback.startsWith('did:') ? did : fallback;

  // Identity cascade: author profile first, then the Coffee & Code reader
  // profile, then the public Bluesky profile. Each layer only fills fields the
  // earlier ones didn't set.
  let name: string | undefined;
  let handle: string | undefined;
  let pronouns: string | undefined;
  let avatarUrl: string | undefined;

  const blobAvatarUrl = async (blob: unknown) => {
    const link = (blob as { ref?: { $link?: unknown } } | undefined)?.ref?.$link;
    if (typeof link !== 'string' || !link) return undefined;
    const activeSession = session;
    if (!activeSession) return undefined;
    const query = new URLSearchParams({ did, cid: link });
    const response = await activeSession.fetchHandler(`/xrpc/com.atproto.sync.getBlob?${query}`);
    if (!response.ok) return undefined;
    return URL.createObjectURL(await response.blob());
  };

  try {
    const query = new URLSearchParams({ repo: did, collection: 'cc.coffeencode.author.profile', rkey: 'self' });
    const activeSession = session;
    const response = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query}`);
    if (response.ok) {
      const result = await response.json() as { value?: Record<string, unknown> };
      const value = result.value;
      if (value && value.$type === 'cc.coffeencode.author.profile') {
        if (typeof value.displayName === 'string' && value.displayName) name = value.displayName;
        if (typeof value.pronouns === 'string' && value.pronouns) pronouns = value.pronouns;
        avatarUrl = await blobAvatarUrl(value.avatar).catch(() => undefined);
      }
    }
  } catch {}

  try {
    const readerProfile = await fetchUserProfileRecord(did);
    if (readerProfile) {
      if (!name && typeof readerProfile.displayName === 'string' && readerProfile.displayName) name = readerProfile.displayName;
      if (!pronouns && typeof readerProfile.pronouns === 'string' && readerProfile.pronouns) pronouns = readerProfile.pronouns;
    }
  } catch {}

  try {
    const response = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`);
    if (response.ok) {
      const profile = await response.json() as {
        avatar?: string; displayName?: string; handle?: string; pronouns?: string;
      };
      if (profile.handle) handle = profile.handle;
      name = name || profile.displayName || profile.handle;
      pronouns = pronouns || profile.pronouns;
      if (!avatarUrl && profile.avatar) avatarUrl = accountAvatarUrl(profile.avatar);
      rememberAccount(did, {
        ...(profile.handle ? { handle: profile.handle } : {}),
        ...(profile.displayName ? { displayName: profile.displayName } : {}),
        ...(profile.avatar ? { avatar: accountAvatarUrl(profile.avatar) } : {}),
        profileFetchedAt: Date.now(),
      });
    }
  } catch {}

  if (!avatarUrl) {
    const known = loadKnownAccounts().find((account) => account.did === did);
    if (known?.avatar) avatarUrl = known.avatar;
  }

  if (session?.did !== did) return;
  const displayName = name || handle || fallback;
  if (welcomeName) welcomeName.textContent = displayName;
  const resolvedHandle = handle || (fallback.startsWith('did:') ? did : fallback);
  if (welcomeHandle) welcomeHandle.textContent = resolvedHandle;
  if (welcomeNextTime && ['google', 'github'].includes(params.get('method') || '')) {
    welcomeNextTime.textContent = `Next time, use Continue with Coffee & Code, or choose Use a handle and enter @${resolvedHandle}.`;
    welcomeNextTime.hidden = false;
  }
  if (pronouns && welcomePronouns && welcomePronounsValue) {
    welcomePronounsValue.textContent = pronouns;
    welcomePronouns.hidden = false;
  }
  if (avatarUrl && welcomeAvatar) {
    welcomeAvatar.src = avatarUrl;
    welcomeAvatar.alt = `${displayName} profile picture`;
    welcomeAvatar.hidden = false;
    if (welcomePlaceholder) welcomePlaceholder.hidden = true;
  }
}

createCoffeeAccountButton?.addEventListener('click', async () => {
  clearAuthError();
  if (!client && !driveServiceMode) {
    showAuthError(`Sign-in could not initialize: ${errorMessage(initializationError)}`);
    return;
  }

  if (!signupInviteCode) {
    createCoffeeAccountButton.disabled = true;
    createCoffeeAccountLabel.textContent = 'Getting an invite code…';
    try {
      // Invite codes are released only for single-use tickets, so the flow is
      // mint-then-redeem. A failed redemption means the ticket is gone — mint a
      // fresh one on the next attempt rather than retrying with the same one.
      const ticketResponse = await fetch('/api/invite-ticket', { method: 'POST', cache: 'no-store' });
      if (!ticketResponse.ok) throw new Error('Could not get a signup invite code. Please try again shortly.');
      const ticketResult = await ticketResponse.json() as { ticket?: unknown };
      if (typeof ticketResult.ticket !== 'string' || !ticketResult.ticket) throw new Error('Invite service returned an invalid ticket.');
      const response = await fetch('/api/invite-code', {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticket: ticketResult.ticket }),
      });
      if (!response.ok) throw new Error('Could not get a signup invite code. Please try again shortly.');
      const result = await response.json() as { code?: unknown };
      if (typeof result.code !== 'string' || !result.code) throw new Error('Invite service returned an invalid code.');
      signupInviteCode = result.code;
      if (inviteCodeElement) inviteCodeElement.textContent = signupInviteCode;
      if (invitePanel) invitePanel.hidden = false;
      if (inviteStatus) inviteStatus.textContent = 'Copy this invite code. The Coffee & Code account page will ask you to paste it during sign-up.';
      createCoffeeAccountLabel.textContent = 'Continue to account creation';
      createCoffeeAccountButton.disabled = false;
      return;
    } catch (error) {
      showAuthError(errorMessage(error));
      createCoffeeAccountLabel.textContent = 'Create a Coffee & Code account';
      createCoffeeAccountButton.disabled = false;
      return;
    }
  }

  createCoffeeAccountButton.disabled = true;
  createCoffeeAccountLabel.textContent = 'Connecting…';
  try {
    if (driveServiceMode) {
      window.location.assign(driveHandoffUrl({ provider: 'coffee', create: true }).toString());
      return;
    }
    const scope = await requestedScope('account.coffeencode.cc');
    const activeClient = client;
    if (!activeClient) throw initializationError || new Error('OAuth client is unavailable.');
    const returnPath = safeReturnPath(new URLSearchParams(window.location.search).get('returnTo'));
    await activeClient.signInRedirect('https://account.coffeencode.cc', { state: returnPath, prompt: 'create', scope });
  } catch (error) {
    showAuthError(errorMessage(error));
    createCoffeeAccountButton.disabled = false;
    createCoffeeAccountLabel.textContent = 'Continue to account creation';
  }
});

copyInviteButton?.addEventListener('click', async () => {
  if (!signupInviteCode) return;
  try {
    await navigator.clipboard.writeText(signupInviteCode);
    copyInviteButton.textContent = 'Copied';
  } catch {
    const range = document.createRange();
    if (inviteCodeElement) {
      range.selectNodeContents(inviteCodeElement);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    copyInviteButton.textContent = 'Select and copy the code';
  }
});

const loadUserTools = () => import('./features/userTools').then((module) => module.userTools);

window.coffeeAndCodeAuth = {
  getDid: async () => {
    await oauthReady;
    return session?.did;
  },
  fetchSiteApi: async (input, init = {}) => {
    await oauthReady;
    return siteApiFetch(input, init);
  },
  getNotificationsReadAt: async () => (await loadUserTools()).getNotificationsReadAt(),
  markNotificationsRead: async () => (await loadUserTools()).markNotificationsRead(),
  getFeedSkeleton: async (cursor) => (await loadUserTools()).getFeedSkeleton(cursor),
  blockUser: async (did, alsoOnBluesky) => (await loadUserTools()).blockUser(did, alsoOnBluesky),
  unblockUser: async (did) => (await loadUserTools()).unblockUser(did),
  createComment: async (record) => (await loadUserTools()).createComment(record),
  editComment: async (uri, record) => (await loadUserTools()).editComment(uri, record),
  deleteComment: async (uri) => (await loadUserTools()).deleteComment(uri),
  toggleCommentLike: async (commentUri, isLiked, likeRkey, likeCollection) =>
    (await loadUserTools()).toggleCommentLike(commentUri, isLiked, likeRkey, likeCollection),
  toggleBskyLike: async (postUri, postCid, isLiked, likeRkey) =>
    (await loadUserTools()).toggleBskyLike(postUri, postCid, isLiked, likeRkey),
  createBskyReply: async (input) => (await loadUserTools()).createBskyReply(input),
  getScope: async () => {
    await oauthReady;
    const activeSession = session as unknown as { getTokenInfo?: () => Promise<{ scope?: string }> };
    if (typeof activeSession?.getTokenInfo !== 'function') return undefined;
    const info = await activeSession.getTokenInfo().catch(() => undefined);
    return typeof info?.scope === 'string' ? info.scope : undefined;
  },
  createForumPost: async (forumUri, title, content, tags, images) =>
    (await loadUserTools()).createForumPost(forumUri, title, content, tags, images),
  createForumReply: async (root, parent, content, images) => (await loadUserTools()).createForumReply(root, parent, content, images),
  getForumVotes: async (subjectUris) => (await loadUserTools()).getForumVotes(subjectUris),
  setForumVote: async (subject, direction) => (await loadUserTools()).setForumVote(subject, direction),
  createForumModeration: async (forumUri, subject, action, moderators) =>
    (await loadUserTools()).createForumModeration(forumUri, subject, action, moderators),
  getLists: async () => (await loadUserTools()).getLists(),
  createList: async (input) => (await loadUserTools()).createList(input),
  updateList: async (listUri, input) => (await loadUserTools()).updateList(listUri, input),
  deleteList: async (listUri) => (await loadUserTools()).deleteList(listUri),
  getListsWithMembership: async (documentUri) => (await loadUserTools()).getListsWithMembership(documentUri),
  setListItem: async (listUri, documentUri, inList) => (await loadUserTools()).setListItem(listUri, documentUri, inList),
};
window.dispatchEvent(new Event('coffee-and-code-auth-ready'));

// Block controls need their dialog listener even before any auth API method is
// invoked. Other tools remain behind the proxy methods above.
if (document.querySelector('[data-block-user-did]')) {
  void loadUserTools().catch((error) => console.error('Could not load account tools:', error));
}

// Public story/author controls are plain HTML before sign-in and become
// interactive after OAuth restoration. Mount their listeners only when a page
// contains one; account-only migration and list loaders import the same module
// explicitly above.
const interactionSelector = '[data-tag-follow], [data-germ-dm], [data-author-follow], [data-publication-subscribe], [data-view-subject], [data-reaction-subject], [data-list-page], .article-share';
if (document.querySelector(interactionSelector)) {
  void import('./features/interactions')
    .catch((error) => console.error('Could not load story interactions:', error));
}

function setAuthUrlState(state: string | undefined) {
  const url = new URL(window.location.href);
  if (state) url.searchParams.set('state', state);
  else url.searchParams.delete('state');
  window.history.replaceState(null, '', url);
}

let authWaitingPreviousUrl: string | undefined;
function showAuthWaiting(detail: string) {
  if (!authWaiting) return;
  if (authWaitingDetail) authWaitingDetail.textContent = detail;
  authWaiting.hidden = false;
  authOptions?.classList.add('auth-card--waiting');
  if (authWaitingPreviousUrl === undefined) {
    authWaitingPreviousUrl = window.location.href;
    setAuthUrlState('waiting');
  }
}

function hideAuthWaiting() {
  if (!authWaiting) return;
  authWaiting.hidden = true;
  authOptions?.classList.remove('auth-card--waiting');
  if (authWaitingPreviousUrl !== undefined) {
    window.history.replaceState(null, '', authWaitingPreviousUrl);
    authWaitingPreviousUrl = undefined;
  }
}

authWaitingCancel?.addEventListener('click', () => {
  activeOAuthRedirectAbort?.abort();
  hideAuthWaiting();
  // Once the browser actually starts navigating this page is going away. If it
  // did not, cancel must leave the form usable rather than stuck in its busy
  // state (location.assign() resolves before the navigation has committed).
  const submit = authForm?.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (submit) {
    submit.disabled = false;
    submit.textContent = 'Continue';
    submit.removeAttribute('aria-busy');
  }
  providerButtons.forEach((button) => {
    button.disabled = false;
    button.removeAttribute('aria-busy');
    button.setAttribute('aria-expanded', 'false');
  });
});

// ---- Google account signup -------------------------------------------------
// Google only proves the person's email/name/photo. The PDS account itself is
// created server-side with an invite code, so neither the PDS admin password
// nor a Google client secret is ever exposed to the browser.
type GoogleSignupDraft = {
  provider: 'google' | 'github';
  accessToken?: string;
  ticket?: string;
  googleEmail: string;
  email: string;
  displayName: string;
  handle: string;
  picture?: string;
  password: string;
  avatarData?: string;
};

let googleSignupDraft: GoogleSignupDraft | undefined;
const googleSignupHiddenStates = new Map<HTMLElement, boolean>();

type GoogleTokenClient = { requestAccessToken: (options?: { prompt?: string }) => void };
let googleTokenClient: GoogleTokenClient | undefined;

function suggestGoogleHandle(email: string, displayName: string, preferredSource = '') {
  const source = preferredSource || email.split('@')[0] || displayName || 'reader';
  let handle = source.normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!handle) handle = 'reader';
  if (handle.length < 3) handle = `${handle}-reader`;
  return handle.slice(0, 20).replace(/-+$/g, '') || 'reader';
}

function setGoogleAvatar(image: HTMLImageElement | null | undefined, placeholder: HTMLElement | null | undefined, url?: string) {
  if (!image || !placeholder) return;
  if (url) {
    image.src = url;
    image.hidden = false;
    placeholder.hidden = true;
  } else {
    image.removeAttribute('src');
    image.hidden = true;
    placeholder.hidden = false;
  }
}

function setGoogleSignupStep(step: 'details' | 'review' | 'existing') {
  if (googleStepDetails) googleStepDetails.hidden = step !== 'details';
  if (googleStepReview) googleStepReview.hidden = step !== 'review';
  if (googleStepExisting) googleStepExisting.hidden = step !== 'existing';
}

function takeOverAuthCardForGoogle() {
  if (!authOptions || !googleSignup) return;
  googleSignupHiddenStates.clear();
  authOptions.querySelectorAll<HTMLElement>(':scope > *').forEach((element) => {
    googleSignupHiddenStates.set(element, element.hidden);
    element.hidden = element !== googleSignup;
  });
  googleSignup.hidden = false;
  authOptions.hidden = false;
}

function restoreAuthCardFromGoogle() {
  if (!authOptions || !googleSignup) return;
  authOptions.querySelectorAll<HTMLElement>(':scope > *').forEach((element) => {
    element.hidden = googleSignupHiddenStates.get(element) ?? true;
  });
  googleSignupHiddenStates.clear();
  googleSignup.hidden = true;
}

function resetGoogleSignup() {
  googleSignupDraft = undefined;
  googlePasswordForm?.reset();
  googleReviewForm?.reset();
  setGoogleSignupStep('details');
  restoreAuthCardFromGoogle();
}

function renderGoogleSignupDetails() {
  if (!googleSignupDraft) return;
  if (googleSummaryName) googleSummaryName.textContent = googleSignupDraft.displayName;
  if (googleSummaryEmail) googleSummaryEmail.textContent = googleSignupDraft.googleEmail;
  if (googleSummaryHandle) googleSummaryHandle.textContent = `@${googleSignupDraft.handle}.coffeencode.cc`;
  setGoogleAvatar(googleSummaryAvatar, googleSummaryPlaceholder, googleSignupDraft.picture);
}

function fillGoogleReviewForm() {
  if (!googleSignupDraft || !googleReviewForm) return;
  const field = (name: string) => googleReviewForm.elements.namedItem(name) as HTMLInputElement;
  field('displayName').value = googleSignupDraft.displayName;
  field('email').value = googleSignupDraft.email;
  field('handle').value = googleSignupDraft.handle;
  setGoogleAvatar(googleReviewAvatar, googleReviewPlaceholder, googleSignupDraft.avatarData || googleSignupDraft.picture);
}

function readFileAsDataUrl(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Could not read that image.'));
    reader.onerror = () => reject(new Error('Could not read that image.'));
    reader.readAsDataURL(file);
  });
}

function beginSocialSignup(input: {
  provider: 'google' | 'github';
  accessToken?: string;
  ticket?: string;
  email: string;
  displayName: string;
  preferredHandle?: string;
  picture?: string;
}) {
  googleSignupDraft = {
    provider: input.provider,
    ...(input.accessToken ? { accessToken: input.accessToken } : {}),
    ...(input.ticket ? { ticket: input.ticket } : {}),
    googleEmail: input.email,
    email: input.email,
    displayName: input.displayName,
    handle: suggestGoogleHandle(input.email, input.displayName, input.preferredHandle || ''),
    picture: input.picture,
    password: '',
  };
  if (signupProviderName) signupProviderName.textContent = input.provider === 'github' ? 'GitHub' : 'Google';
  googlePasswordForm?.reset();
  googleReviewForm?.reset();
  setGoogleSignupStep('details');
  renderGoogleSignupDetails();
  takeOverAuthCardForGoogle();
}

async function handleGoogleAccessToken(response: { access_token?: string; error?: string; error_description?: string }) {
  clearAuthError();
  const accessToken = response.access_token || '';
  if (!accessToken || response.error) {
    showAuthError(response.error_description || 'Google sign-in did not complete. Please try again.');
    if (googleButton) googleButton.disabled = false;
    return;
  }

  try {
    const profileResponse = await fetch('/api/auth/google-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessToken }),
    });
    const claims = await profileResponse.json().catch(() => ({})) as {
      error?: unknown; email?: unknown; name?: unknown; picture?: unknown;
      existingAccount?: { did?: unknown; handle?: unknown };
    };
    if (!profileResponse.ok) throw new Error(typeof claims.error === 'string' ? claims.error : 'Google sign-in could not be verified.');
    if (claims.existingAccount && typeof claims.existingAccount.handle === 'string' && claims.existingAccount.handle) {
      googleSignupDraft = undefined;
      if (googleExistingProvider) googleExistingProvider.textContent = 'Google';
      if (googleExistingHandle) googleExistingHandle.textContent = `@${claims.existingAccount.handle}`;
      setGoogleSignupStep('existing');
      takeOverAuthCardForGoogle();
      return;
    }
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
    if (!email) throw new Error('Google sign-in did not return an email address. Please try again.');
    const googleName = typeof claims.name === 'string' ? claims.name.trim() : '';
    const displayName = googleName || email.split('@')[0] || 'Coffee reader';
    beginSocialSignup({
      provider: 'google',
      accessToken,
      email,
      displayName,
      picture: typeof claims.picture === 'string' ? claims.picture : undefined,
    });
  } catch (error) {
    showAuthError(errorMessage(error));
  } finally {
    if (googleButton) googleButton.disabled = false;
  }
}

async function handleGitHubTicket(ticket: string) {
  clearAuthError();
  if (githubButton) githubButton.disabled = true;
  try {
    const profileResponse = await fetch('/api/auth/github-profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    const claims = await profileResponse.json().catch(() => ({})) as {
      error?: unknown; email?: unknown; login?: unknown; name?: unknown; picture?: unknown;
      existingAccount?: { did?: unknown; handle?: unknown };
    };
    if (!profileResponse.ok) throw new Error(typeof claims.error === 'string' ? claims.error : 'GitHub sign-in could not be verified.');
    if (claims.existingAccount && typeof claims.existingAccount.handle === 'string' && claims.existingAccount.handle) {
      googleSignupDraft = undefined;
      if (googleExistingProvider) googleExistingProvider.textContent = 'GitHub';
      if (googleExistingHandle) googleExistingHandle.textContent = `@${claims.existingAccount.handle}`;
      setGoogleSignupStep('existing');
      takeOverAuthCardForGoogle();
      return;
    }
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
    if (!email) throw new Error('GitHub sign-in did not return an email address. Please try again.');
    const login = typeof claims.login === 'string' ? claims.login.trim() : '';
    const githubName = typeof claims.name === 'string' ? claims.name.trim() : '';
    beginSocialSignup({
      provider: 'github',
      ticket,
      email,
      displayName: githubName || login || email.split('@')[0] || 'Coffee reader',
      preferredHandle: login,
      picture: typeof claims.picture === 'string' ? claims.picture : undefined,
    });
  } catch (error) {
    showAuthError(errorMessage(error));
  } finally {
    if (githubButton) githubButton.disabled = false;
  }
}

function processGitHubSignupRedirect() {
  if (window.location.pathname !== '/auth') return;
  const params = new URLSearchParams(window.location.search);
  const githubError = params.get('githubError');
  const ticket = params.get('github') === 'signup' ? params.get('ticket') || '' : '';
  if (!githubError && !ticket) return;

  params.delete('githubError');
  params.delete('github');
  params.delete('ticket');
  const cleanSearch = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${cleanSearch ? `?${cleanSearch}` : ''}${window.location.hash}`);

  if (githubError) {
    showAuthError(githubError);
    return;
  }
  if (ticket) void handleGitHubTicket(ticket);
}

googlePasswordForm?.addEventListener('submit', (event) => {
  event.preventDefault();
  clearAuthError();
  if (!googleSignupDraft) return;
  const data = new FormData(googlePasswordForm);
  const password = data.get('password')?.toString() || '';
  const confirm = data.get('confirm')?.toString() || '';
  if (password.length < 8) {
    showAuthError('Choose a password of at least 8 characters.');
    return;
  }
  if (password !== confirm) {
    showAuthError('Those passwords do not match.');
    return;
  }
  googleSignupDraft.password = password;
  fillGoogleReviewForm();
  setGoogleSignupStep('review');
});

googleCancelButton?.addEventListener('click', () => {
  clearAuthError();
  resetGoogleSignup();
});

googleBackButton?.addEventListener('click', () => {
  clearAuthError();
  setGoogleSignupStep('details');
});

googleExistingCancel?.addEventListener('click', () => {
  clearAuthError();
  resetGoogleSignup();
});

googleExistingCoffee?.addEventListener('click', () => {
  clearAuthError();
  resetGoogleSignup();
  document.querySelector<HTMLButtonElement>('[data-provider="account.coffeencode.cc"]')?.click();
});

googleExistingHandleSignin?.addEventListener('click', () => {
  clearAuthError();
  const existingHandle = (googleExistingHandle?.textContent || '').replace(/^@/, '').trim();
  resetGoogleSignup();
  document.querySelector<HTMLButtonElement>('[data-provider=""]')?.click();
  if (handleInput && existingHandle) {
    handleInput.value = existingHandle;
    handleInput.focus();
    handleInput.select();
  }
});

const googleAvatarInput = googleReviewForm?.elements.namedItem('avatar') as HTMLInputElement | null | undefined;
googleAvatarInput?.addEventListener('change', async () => {
  clearAuthError();
  if (!googleSignupDraft || !googleReviewForm) return;
  const input = googleReviewForm.elements.namedItem('avatar') as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
    showAuthError('Profile photos must be PNG, JPEG, or WebP images.');
    input.value = '';
    return;
  }
  if (file.size > 1_000_000) {
    showAuthError('Profile photos must be smaller than 1 MB.');
    input.value = '';
    return;
  }
  try {
    googleSignupDraft.avatarData = await readFileAsDataUrl(file);
    setGoogleAvatar(googleReviewAvatar, googleReviewPlaceholder, googleSignupDraft.avatarData);
  } catch (error) {
    showAuthError(errorMessage(error));
  }
});

googleReviewForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearAuthError();
  if (!googleSignupDraft) return;
  const data = new FormData(googleReviewForm);
  const displayName = data.get('displayName')?.toString().trim() || '';
  const email = data.get('email')?.toString().trim().toLowerCase() || '';
  const handle = (data.get('handle')?.toString().trim().toLowerCase() || '').replace(/\.coffeencode\.cc$/, '');
  if (!displayName || [...displayName].length > 64) {
    showAuthError('Choose a display name of 64 characters or fewer.');
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showAuthError('Enter a valid email address.');
    return;
  }
  if (!/^[a-z0-9](?:[a-z0-9-]{0,18}[a-z0-9])$/.test(handle)) {
    showAuthError('Handles must be 2–20 characters using letters, numbers, and hyphens, and must start and end with a letter or number.');
    return;
  }

  googleSignupDraft.displayName = displayName;
  googleSignupDraft.email = email;
  googleSignupDraft.handle = handle;
  const submit = googleReviewForm.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (submit) {
    submit.disabled = true;
    submit.textContent = 'Creating your account…';
  }
  try {
    const response = await fetch('/api/auth/google-signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: googleSignupDraft.provider,
        ...(googleSignupDraft.accessToken ? { accessToken: googleSignupDraft.accessToken } : {}),
        ...(googleSignupDraft.ticket ? { ticket: googleSignupDraft.ticket } : {}),
        password: googleSignupDraft.password,
        displayName,
        email,
        handle,
        ...(googleSignupDraft.avatarData ? { avatarData: googleSignupDraft.avatarData } : {}),
        ...(driveServiceMode ? { session: false } : {}),
      }),
    });
    const result = await response.json().catch(() => ({})) as {
      error?: unknown; did?: unknown; handle?: unknown; pds?: unknown; accessJwt?: unknown; refreshJwt?: unknown; avatarCid?: unknown; warnings?: unknown;
      existingAccount?: { did?: unknown; handle?: unknown };
    };
    if (!response.ok && driveServiceMode && response.status === 409 && typeof result.existingAccount?.handle === 'string' && result.existingAccount.handle) {
      window.location.assign(driveHandoffUrl({ handle: result.existingAccount.handle }).toString());
      return;
    }
    if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : 'Could not create your account. Please try again.');
    if (typeof result.did !== 'string' || !result.did.startsWith('did:')
      || typeof result.handle !== 'string' || typeof result.pds !== 'string' || !result.pds.startsWith('https://')
      || (!driveServiceMode && (typeof result.accessJwt !== 'string' || typeof result.refreshJwt !== 'string'))) {
      throw new Error('The account service returned an invalid sign-in. Try signing in with your new password.');
    }

    if (driveServiceMode) {
      // The server needed the newly created account credentials to initialize
      // its profile, but drive mode must not turn them into a central-site
      // app-password session. Drive starts its own scoped OAuth flow now.
      window.location.assign(driveHandoffUrl({ handle: result.handle }).toString());
      return;
    }
    if (typeof result.accessJwt !== 'string' || typeof result.refreshJwt !== 'string') {
      throw new Error('The account service returned an invalid sign-in. Try signing in with your new password.');
    }

    const stored: StoredPasswordSession = {
      pds: result.pds,
      did: result.did as AuthSession['did'],
      handle: result.handle,
      accessJwt: result.accessJwt,
      refreshJwt: result.refreshJwt,
    };
    savePasswordSession(stored);
    session = createPasswordSession(stored);
    setLastAuthMethod('password');
    const importedAvatar = typeof result.avatarCid === 'string' && result.avatarCid
      ? `https://cdn.coffeencode.cc/blob/${encodeURIComponent(stored.did)}/${encodeURIComponent(result.avatarCid)}/avatar_thumb`
      : undefined;
    rememberAccount(stored.did, { handle: stored.handle, displayName, ...(importedAvatar ? { avatar: importedAvatar } : {}) });
    if (Array.isArray(result.warnings) && result.warnings.length) {
      console.warn('Google signup finished with warnings:', result.warnings);
    }
    const doneUrl = new URL('/auth', window.location.origin);
    doneUrl.searchParams.set('state', 'completed');
    doneUrl.searchParams.set('method', googleSignupDraft.provider);
    doneUrl.searchParams.set('handle', stored.handle || '');
    doneUrl.searchParams.set('returnTo', safeReturnPath(new URLSearchParams(window.location.search).get('returnTo')));
    window.location.assign(`${doneUrl.pathname}${doneUrl.search}`);
  } catch (error) {
    showAuthError(errorMessage(error));
    if (submit) {
      submit.disabled = false;
      submit.textContent = 'Create my account';
    }
  }
});

function authCompletionPanelActive() {
  if (window.location.pathname !== '/auth') return false;
  return ['completed', 'signed-out'].includes(new URLSearchParams(window.location.search).get('state') || '');
}

function initializeGoogleSignup() {
  if (!authOptions || !googleButton || !googleSignup) return;
  const clientId = authOptions.dataset.googleClientId?.trim();
  if (!clientId) return;
  const initialize = () => {
    const googleOAuth = window.google?.accounts?.oauth2;
    if (!googleOAuth) return;
    googleTokenClient = googleOAuth.initTokenClient({
      client_id: clientId,
      scope: 'openid email profile',
      callback: (response) => { void handleGoogleAccessToken(response); },
      error_callback: (error) => {
        if (googleButton) googleButton.disabled = false;
        if (error.type !== 'popup_closed') {
          showAuthError('Google sign-in could not be shown. Check that popups are allowed and try again.');
        }
      },
    });
    if (!authWelcomeShown && !authCompletionPanelActive()) googleButton.hidden = false;
  };
  if (window.google?.accounts?.oauth2) {
    initialize();
    return;
  }
  const script = document.createElement('script');
  script.src = 'https://accounts.google.com/gsi/client';
  script.async = true;
  script.defer = true;
  script.onload = initialize;
  script.onerror = () => showAuthError('Google sign-in could not be loaded. Check your connection and try again.');
  document.head.appendChild(script);
}

googleButton?.addEventListener('click', () => {
  clearAuthError();
  if (!googleTokenClient) {
    showAuthError('Google sign-in is still loading. Try again in a moment.');
    return;
  }
  googleButton.disabled = true;
  try {
    googleTokenClient.requestAccessToken({ prompt: 'select_account' });
  } catch {
    googleButton.disabled = false;
    showAuthError('Google sign-in could not be shown. Check that popups are allowed and try again.');
  }
});

function socialSignupReturnPath() {
  const params = new URLSearchParams(window.location.search);
  return safeReturnPath(params.get('returnTo') || `${window.location.pathname}${window.location.search}${window.location.hash}`);
}

function initializeGitHubSignup() {
  if (!authOptions || !githubButton) return;
  if (authOptions.dataset.githubEnabled !== 'true') return;
  if (!authWelcomeShown && !authCompletionPanelActive()) githubButton.hidden = false;
}

githubButton?.addEventListener('click', () => {
  clearAuthError();
  githubButton.disabled = true;
  const startUrl = new URL('/auth/github/start', window.location.origin);
  startUrl.searchParams.set('returnTo', socialSignupReturnPath());
  if (driveServiceMode) {
    const params = new URLSearchParams(window.location.search);
    startUrl.searchParams.set('service', 'drive');
    startUrl.searchParams.set('driveReturnTo', safeDriveReturnPath(params.get('driveReturnTo')));
  }
  window.location.assign(`${startUrl.pathname}${startUrl.search}`);
});

processGitHubSignupRedirect();
initializeGitHubSignup();
initializeGoogleSignup();

async function startOAuthSignIn(target: string, submit?: HTMLElement | null, isService = false) {
  if (submit) {
    submit.setAttribute('aria-busy', 'true');
  }
  const targetLabel = target.replace(/^https?:\/\//, '').replace(/^@/, '');
  showAuthWaiting(`Contacting ${targetLabel} — you'll finish signing in on your provider's site.`);
  let redirectController: AbortController | undefined;
  try {
    if (driveServiceMode) {
      const coffeeProvider = isService || /^https:\/\/account\.coffeencode\.cc\/?$/i.test(target);
      window.location.assign(driveHandoffUrl(coffeeProvider ? { provider: 'coffee' } : { handle: target }).toString());
      return true;
    }
    activeOAuthRedirectAbort?.abort();
    redirectController = new AbortController();
    activeOAuthRedirectAbort = redirectController;
    // A bare service URL has no handle to check author status against.
    const scope = isService ? memberScope : await requestedScope(target, redirectController.signal);
    if (redirectController.signal.aborted) throw oauthRedirectAbortError(false);
    const activeClient = client;
    if (!activeClient) throw initializationError || new Error('OAuth client is unavailable.');
    const returnPath = safeReturnPath(new URLSearchParams(window.location.search).get('returnTo'));
    await beginOAuthRedirect(activeClient, target, { state: returnPath, scope, controller: redirectController });
    return true;
  } catch (error) {
    if (redirectController && activeOAuthRedirectAbort === redirectController) activeOAuthRedirectAbort = undefined;
    hideAuthWaiting();
    if (!(error instanceof Error) || error.name !== 'AbortError') {
      showAuthError(errorMessage(error));
    }
    if (submit) submit.removeAttribute('aria-busy');
    return false;
  }
}

// Named providers (Bluesky, Eurosky, Blacksky, Coffee & Code) skip the handle
// step entirely — OAuth on the PDS asks for the account. Only the free-form
// "Use a handle" row reveals the handle form.
providerButtons.forEach((button) => {
  button.addEventListener('click', async () => {
    clearAuthError();
    const provider = button.dataset.provider ?? '';
    if (!provider) {
      const expanded = button.getAttribute('aria-expanded') === 'true';
      const opening = !expanded;
      providerButtons.forEach((b) => b.setAttribute('aria-expanded', String(b === button && opening)));
      if (authForm) authForm.hidden = !opening;
      if (!opening) return;
      if (handleLabel) handleLabel.textContent = 'Your handle';
      if (handleInput) {
        handleInput.placeholder = 'you.bsky.social';
        handleInput.focus();
      }
      if (handleHint) {
        handleHint.hidden = false;
        handleHint.textContent = 'Enter the full handle for any AT Protocol account. You’ll finish signing in on your provider’s site.';
      }
      return;
    }

    providerButtons.forEach((b) => {
      b.setAttribute('aria-expanded', 'false');
      b.disabled = true;
    });
    button.setAttribute('aria-expanded', 'true');
    if (!client && !driveServiceMode) {
      showAuthError(`Sign-in could not initialize: ${errorMessage(initializationError)}`);
      providerButtons.forEach((b) => { b.disabled = false; });
      return;
    }
    const redirectStarted = await startOAuthSignIn(`https://${provider}`, button, true);
    if (!redirectStarted) {
      providerButtons.forEach((b) => { b.disabled = false; });
      button.setAttribute('aria-expanded', 'false');
    }
  });
});

const authPageParams = new URLSearchParams(window.location.search);
if (window.location.pathname === '/auth' && authPageParams.get('state') === 'waiting') {
  // Landing back on ?state=waiting (e.g. browser Back) shouldn't leave the
  // card stuck on the waiting screen — nothing is actually in flight.
  setAuthUrlState(undefined);
}

if (authForm) {
  // Picking a suggestion from the handle typeahead is confirmation enough —
  // jump straight into the OAuth redirect for that account.
  handleInput?.addEventListener('handle-selected', () => authForm.requestSubmit());
  authForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearAuthError();
    if (!client && !driveServiceMode) {
      showAuthError(`Sign-in could not initialize: ${errorMessage(initializationError)}`);
      return;
    }

    const handle = new FormData(authForm).get('handle')?.toString().trim();
    if (!handle) return;
    const submit = authForm.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submit) {
      submit.disabled = true;
      submit.textContent = 'Connecting…';
    }
    const redirectStarted = await startOAuthSignIn(handle);
    if (!redirectStarted && submit) {
      submit.disabled = false;
      submit.textContent = 'Continue';
    }
  });
}

if (appPasswordForm) {
  appPasswordForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    clearAuthError();
    if (driveServiceMode) {
      showAuthError('App passwords cannot open C&C Notes because they do not carry drive Space permissions. Use one of the OAuth sign-in options instead.');
      return;
    }
    const data = new FormData(appPasswordForm);
    const identifier = data.get('identifier')?.toString().trim();
    const password = data.get('password')?.toString() || '';
    if (!identifier || !password) return;

    const submit = appPasswordForm.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submit) {
      submit.disabled = true;
      submit.textContent = 'Signing in…';
    }
    try {
      await signInWithAppPassword(identifier, password);
      const returnPath = safeReturnPath(new URLSearchParams(window.location.search).get('returnTo'));
      window.location.assign(window.location.pathname === '/auth' ? returnPath : `${window.location.pathname}${window.location.search}${window.location.hash}`);
    } catch (error) {
      showAuthError(errorMessage(error));
      if (submit) {
        submit.disabled = false;
        submit.textContent = 'Sign in';
      }
    }
  });
}

signoutButtons.forEach((signoutButton) => signoutButton.addEventListener('click', async () => {
  await oauthReady;
  if (!session) return;
  const signedOutDid = session.did;
  signoutButton.disabled = true;
  try {
    await session.signOut();
    clearSiteCapability(signedOutDid);
    clearPasswordSession();
    forgetAccount(signedOutDid);
    setLastAuthMethod(undefined);
    const returnTo = safeReturnPath(`${window.location.pathname}${window.location.search}${window.location.hash}`);
    window.location.assign(`/auth?state=signed-out&returnTo=${encodeURIComponent(returnTo)}`);
  } catch (error) {
    showAuthError(`Could not sign out: ${errorMessage(error)}`);
    signoutButton.disabled = false;
  }
}));

export function requireSession() {
  if (!session) throw new Error('Sign in with your AT Protocol account to react.');
  return session;
}

type SiteCapability = { did: string; token: string; expiresAt: number };
let siteCapability: SiteCapability | undefined;
const siteCapabilityPromises = new Map<string, Promise<string>>();
const SITE_CAPABILITY_STORAGE_PREFIX = 'cc:site-capability:';

function readStoredSiteCapability(did: string): SiteCapability | undefined {
  try {
    const raw = localStorage.getItem(`${SITE_CAPABILITY_STORAGE_PREFIX}${did}`);
    if (!raw) return undefined;
    const stored = JSON.parse(raw) as Partial<SiteCapability>;
    if (stored.did !== did || typeof stored.token !== 'string' || stored.token.length > 512
      || typeof stored.expiresAt !== 'number' || !Number.isFinite(stored.expiresAt)
      || stored.expiresAt - Date.now() <= 60_000) {
      localStorage.removeItem(`${SITE_CAPABILITY_STORAGE_PREFIX}${did}`);
      return undefined;
    }
    return { did, token: stored.token, expiresAt: stored.expiresAt };
  } catch {
    return undefined;
  }
}

function storeSiteCapability(capability: SiteCapability) {
  try {
    localStorage.setItem(`${SITE_CAPABILITY_STORAGE_PREFIX}${capability.did}`, JSON.stringify(capability));
  } catch { /* Memory-only verification still works for this page. */ }
}

function clearSiteCapability(did?: string) {
  if (!did) {
    siteCapability = undefined;
    siteCapabilityPromises.clear();
    try {
      for (const key of Object.keys(localStorage)) {
        if (key.startsWith(SITE_CAPABILITY_STORAGE_PREFIX)) localStorage.removeItem(key);
      }
    } catch { /* Local storage can be unavailable in private browsing modes. */ }
    return;
  }
  if (siteCapability?.did === did) siteCapability = undefined;
  siteCapabilityPromises.delete(did);
  try { localStorage.removeItem(`${SITE_CAPABILITY_STORAGE_PREFIX}${did}`); } catch {}
}

async function readSiteRecord(activeSession: AuthSession, collection: string, rkey: string) {
  const query = new URLSearchParams({ repo: activeSession.did, collection, rkey });
  const response = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query.toString()}`);
  if (response.status === 404) return { exists: false, value: undefined as Record<string, unknown> | undefined };
  if (response.status === 400) {
    const payload = await response.clone().json().catch(() => null) as { error?: string } | null;
    if (payload?.error === 'RecordNotFound') return { exists: false, value: undefined as Record<string, unknown> | undefined };
  }
  if (!response.ok) throw new Error(`Could not read the account proof record (${response.status}).`);
  const payload = await response.json() as { value?: unknown };
  if (!payload.value || typeof payload.value !== 'object' || Array.isArray(payload.value)) {
    throw new Error('The account proof record has an invalid value.');
  }
  return { exists: true, value: payload.value as Record<string, unknown> };
}

async function writeSiteRecord(activeSession: AuthSession, collection: string, rkey: string, record: Record<string, unknown>) {
  const response = await activeSession.fetchHandler('/xrpc/com.atproto.repo.putRecord', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: activeSession.did, collection, rkey, record }),
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error('Your account has not granted the record permission needed for site verification. Sign out, then sign in again and approve the updated permissions.');
    }
    throw new Error(`Could not write the account proof record (${response.status}).`);
  }
}

async function deleteSiteRecord(activeSession: AuthSession, collection: string, rkey: string) {
  const response = await activeSession.fetchHandler('/xrpc/com.atproto.repo.deleteRecord', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repo: activeSession.did, collection, rkey }),
  });
  if (response.ok || response.status === 404) return;
  if (response.status === 400) {
    const payload = await response.clone().json().catch(() => null) as { error?: unknown } | null;
    if (payload?.error === 'RecordNotFound') return;
  }
  throw new Error(`Could not remove the temporary account proof record (${response.status}).`);
}

async function obtainSiteCapability() {
  const activeSession = requireSession();
  const did = activeSession.did;
  if (siteCapability?.did !== did) siteCapability = readStoredSiteCapability(did);
  if (siteCapability?.did === did && siteCapability.expiresAt - Date.now() > 60_000) return siteCapability.token;
  const existingPromise = siteCapabilityPromises.get(did);
  if (existingPromise) return existingPromise;

  const runProof = async () => {
    // Another tab may have completed verification while this one waited for
    // the Web Lock. Reuse that token instead of writing a second proof record.
    const stored = readStoredSiteCapability(did);
    if (stored?.did === did && stored.expiresAt - Date.now() > 60_000) return stored.token;

    const challengeResponse = await fetch('/api/auth/proof/challenge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ did, purpose: 'web' }),
    });
    const challenge = await challengeResponse.json().catch(() => null) as {
      challengeId?: unknown; collection?: unknown; rkey?: unknown; field?: unknown; marker?: unknown; secret?: unknown;
    } | null;
    if (!challengeResponse.ok || typeof challenge?.challengeId !== 'string' || challenge?.collection !== PREFERENCES_COLLECTION
      || challenge?.rkey !== PREFERENCES_RKEY || challenge?.field !== 'updatedAt' || typeof challenge?.marker !== 'string'
      || typeof challenge?.secret !== 'string') {
      throw new Error((challenge as { error?: string } | null)?.error || 'Could not start account verification.');
    }

    const existing = await readSiteRecord(activeSession, PREFERENCES_COLLECTION, PREFERENCES_RKEY);
    const original = existing.value;
    const temporary = {
      ...(original || {}),
      $type: PREFERENCES_COLLECTION,
      updatedAt: challenge.marker,
    };
    let capability: SiteCapability | undefined;
    try {
      await writeSiteRecord(activeSession, PREFERENCES_COLLECTION, PREFERENCES_RKEY, temporary);
      if (session?.did !== did) throw new Error('Your signed-in account changed during verification.');
      const verifyResponse = await fetch('/api/auth/proof/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ did, challengeId: challenge.challengeId, secret: challenge.secret }),
      });
      const verified = await verifyResponse.json().catch(() => null) as { capability?: unknown; expiresAt?: unknown; error?: string } | null;
      if (!verifyResponse.ok || typeof verified?.capability !== 'string' || typeof verified.expiresAt !== 'number') {
        throw new Error(verified?.error || 'The site could not verify control of this account.');
      }
      capability = { did, token: verified.capability, expiresAt: verified.expiresAt };
    } finally {
      try {
        // Do not overwrite a concurrent edit made while the proof was in
        // flight. Only restore/delete if the temporary marker is still the
        // current value in the repository.
        const current = await readSiteRecord(activeSession, PREFERENCES_COLLECTION, PREFERENCES_RKEY);
        if (current.exists && current.value?.updatedAt === challenge.marker) {
          if (existing.exists && original) await writeSiteRecord(activeSession, PREFERENCES_COLLECTION, PREFERENCES_RKEY, original);
          else await deleteSiteRecord(activeSession, PREFERENCES_COLLECTION, PREFERENCES_RKEY);
        }
      } catch (restoreError) {
        console.error('Could not restore the account proof record:', restoreError);
      }
    }
    if (!capability) throw new Error('The site could not verify control of this account.');
    siteCapability = capability;
    storeSiteCapability(capability);
    return capability.token;
  };
  const proofPromise = 'locks' in navigator
    ? navigator.locks.request(`cc-site-capability:${did}`, runProof)
    : runProof();
  const promise = Promise.resolve(proofPromise).finally(() => {
    if (siteCapabilityPromises.get(did) === promise) siteCapabilityPromises.delete(did);
  });
  siteCapabilityPromises.set(did, promise);
  return promise;
}

function sameOriginApiRequest(input: RequestInfo | URL) {
  const rawUrl = input instanceof Request ? input.url : input instanceof URL ? input.toString() : String(input);
  const target = new URL(rawUrl, window.location.href);
  const localDevelopment = target.hostname === 'localhost'
    || target.hostname === '127.0.0.1'
    || target.hostname === '[::1]';
  if (target.origin !== window.location.origin || target.username || target.password
    || (target.protocol !== 'https:' && !localDevelopment)) {
    throw new Error('Authenticated site requests must stay on this site over HTTPS.');
  }
  return input;
}

export async function siteApiFetch(input: RequestInfo | URL, init: RequestInit = {}, retry = true): Promise<Response> {
  const activeSession = requireSession();
  const request = sameOriginApiRequest(input);
  const token = await obtainSiteCapability();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(request, { ...init, headers, redirect: 'error' });
  if (response.status === 401 && retry && session?.did === activeSession.did) {
    clearSiteCapability(activeSession.did);
    return siteApiFetch(input, init, false);
  }
  return response;
}

export async function repoRequest(path: string, body?: unknown) {
  const activeSession = requireSession();
  const response = await activeSession.fetchHandler(`/xrpc/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (response.ok) return response;
  const payload = await response.clone().json().catch(() => null) as { error?: string; message?: string } | null;
  if (response.status === 401 || response.status === 403) {
    const method = path.split('?')[0].split('.').pop() || 'request';
    const collection = typeof body === 'object' && body !== null && typeof (body as { collection?: unknown }).collection === 'string'
      ? ` on ${(body as { collection: string }).collection}`
      : '';
    throw new Error(`Your account has not granted this permission yet (${method}${collection}). Sign out, then sign in again and approve the updated permissions.`);
  }
  const detail = [payload?.error, payload?.message].filter(Boolean).join(': ');
  throw new Error(detail || `AT Protocol request failed (${response.status}).`);
}

export async function readNotificationsMarker() {
  const activeSession = requireSession();
  const query = new URLSearchParams({
    repo: activeSession.did,
    collection: 'cc.coffeencode.notifications.read',
    rkey: 'self',
  });
  const response = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query.toString()}`);
  if (response.status === 404) return { exists: false, lastRead: undefined as string | undefined };
  if (response.status === 400) {
    const payload = await response.clone().json().catch(() => null) as { error?: string } | null;
    // PDS implementations commonly encode a missing record as the XRPC
    // RecordNotFound error with HTTP 400 instead of returning HTTP 404.
    if (payload?.error === 'RecordNotFound') return { exists: false, lastRead: undefined as string | undefined };
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error('Your account needs notification read access. Sign out and sign in again to approve the updated permissions.');
    }
    throw new Error(`Could not load your notification read status (${response.status}).`);
  }
  const data = await response.json() as { value?: { lastRead?: unknown } };
  const lastRead = data.value?.lastRead;
  return {
    exists: true,
    lastRead: typeof lastRead === 'string' && Number.isFinite(Date.parse(lastRead)) ? lastRead : undefined,
  };
}

export async function recordKey(document: string, prefix = 'post') {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(document));
  return `${prefix}-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export async function getOwnRecords(document: string, did: string) {
  // Reaction state is public AT Protocol data. Keep this proof-free so older
  // sign-in sessions can still use story interactions; private site APIs use
  // siteApiFetch instead.
  const response = await fetch(`/api/reactions?subject=${encodeURIComponent(document)}&did=${encodeURIComponent(did)}`, { cache: 'no-store' });
  if (!response.ok) throw new Error('Could not load your reaction state.');
  return await response.json() as { liked: boolean; recommended: boolean; saved: boolean; likeCollection?: string; likeRkey?: string; saveCollection?: string; saveRkey?: string };
}

export type OwnRepoRecord = { uri: string; value: Record<string, unknown> };

export async function findOwnRepoRecord(collection: string, field: string, target: string, did: string): Promise<OwnRepoRecord | undefined> {
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const query = new URLSearchParams({ repo: did, collection, limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const response = await repoRequest(`com.atproto.repo.listRecords?${query}`);
    const payload = await response.json() as {
      records?: Array<{ uri?: unknown; value?: unknown }>;
      cursor?: unknown;
    };
    const found = (payload.records || []).find((record) => typeof record.uri === 'string'
      && typeof record.value === 'object'
      && record.value !== null
      && !Array.isArray(record.value)
      && (record.value as Record<string, unknown>)[field] === target);
    if (found && typeof found.uri === 'string' && typeof found.value === 'object'
      && found.value !== null && !Array.isArray(found.value)) {
      return { uri: found.uri, value: found.value as Record<string, unknown> };
    }
    if (typeof payload.cursor !== 'string' || !payload.cursor || seenCursors.has(payload.cursor)) return undefined;
    cursor = payload.cursor;
    seenCursors.add(cursor);
  } while (cursor);
  return undefined;
}

export function recordKeyFromUri(uri: string) {
  const match = uri.match(/^at:\/\/[^/]+\/[^/]+\/([a-zA-Z0-9._~:-]+)$/);
  if (!match) throw new Error('The account provider returned an invalid repository record URI.');
  return match[1];
}

export async function listOwnRepoCollection(collection: string, did: string): Promise<OwnRepoRecord[]> {
  const records: OwnRepoRecord[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const query = new URLSearchParams({ repo: did, collection, limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const response = await repoRequest(`com.atproto.repo.listRecords?${query}`);
    const payload = await response.json() as {
      records?: Array<{ uri?: unknown; value?: unknown }>;
      cursor?: unknown;
    };
    for (const record of payload.records || []) {
      if (typeof record.uri === 'string' && typeof record.value === 'object' && record.value !== null && !Array.isArray(record.value)) {
        records.push({ uri: record.uri, value: record.value as Record<string, unknown> });
      }
    }
    if (typeof payload.cursor !== 'string' || !payload.cursor || seenCursors.has(payload.cursor)) return records;
    cursor = payload.cursor;
    seenCursors.add(cursor);
  } while (cursor);
  return records;
}

export function createTid() {
  const alphabet = '234567abcdefghijklmnopqrstuvwxyz';
  const timestampMicros = BigInt(Date.now()) * 1000n;
  const clockId = BigInt(crypto.getRandomValues(new Uint16Array(1))[0] & 0x03ff);
  let value = (timestampMicros << 10n) | clockId;
  let tid = '';
  for (let index = 0; index < 13; index += 1) {
    tid = alphabet[Number(value & 31n)] + tid;
    value >>= 5n;
  }
  return tid;
}

export async function blockUser(did: string, alsoOnBluesky: boolean) {
  const activeSession = requireSession();
  if (!validBlockDid(did) || did === activeSession.did) throw new Error('Choose a valid account to block.');
  const current = await loadUserBlocks(activeSession.did);
  if (session?.did !== activeSession.did) throw new Error('Your signed-in account changed. Please try again.');
  const existing = current.find((record) => record.subject === did);
  if (!existing) {
    const collection = blockCollection;
    const rkey = createTid();
    const createdAt = new Date().toISOString();
    await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection,
      rkey,
      record: { $type: collection, subject: did, createdAt },
    });
    blockedRecords = [...current, {
      uri: `at://${activeSession.did}/${collection}/${rkey}`,
      rkey,
      collection,
      subject: did,
      createdAt,
    }];
  } else {
    blockedRecords = current;
  }
  blockedRecordsDid = activeSession.did;
  blockedRecordsPromise = Promise.resolve(blockedRecords);
  applyBlockedUserFilter(new Set(blockedRecords.map((record) => record.subject)));
  void renderBlockManager(activeSession.did);
  if (alsoOnBluesky) {
    try {
      const existing = await findOwnRepoRecord('app.bsky.graph.block', 'subject', did, activeSession.did);
      if (!existing) {
        const collection = 'app.bsky.graph.block';
        await repoRequest('com.atproto.repo.createRecord', {
          repo: activeSession.did,
          collection,
          rkey: createTid(),
          record: { $type: collection, subject: did, createdAt: new Date().toISOString() },
        });
      }
    } catch (error) {
      throw new Error(`This account is blocked on Coffee & Code, but its Bluesky block could not be saved: ${errorMessage(error)}`);
    }
  }
}

export async function unblockUser(did: string) {
  const activeSession = requireSession();
  if (!validBlockDid(did) || did === activeSession.did) throw new Error('Choose a valid account to unblock.');
  const record = (await loadUserBlocks(activeSession.did)).find((item) => item.subject === did);
  if (!record) return;
  await repoRequest('com.atproto.repo.deleteRecord', {
    repo: activeSession.did,
    collection: record.collection,
    rkey: record.rkey,
  });
  // Remove a duplicate in the other collection too: unmigrated accounts can
  // hold both records for the same subject until the migration runs, and a
  // leftover copy would keep the account blocked.
  const otherCollection = record.collection === blockCollection ? LEGACY_BLOCK_COLLECTION : blockCollection;
  const duplicates = await listOwnRepoCollection(otherCollection, activeSession.did).catch(() => []);
  for (const duplicate of duplicates) {
    if (duplicate.value?.subject !== did) continue;
    await repoRequest('com.atproto.repo.deleteRecord', {
      repo: activeSession.did,
      collection: otherCollection,
      rkey: recordKeyFromUri(duplicate.uri),
    });
  }
  blockedRecords = blockedRecords.filter((item) => item.subject !== did);
  blockedRecordsPromise = Promise.resolve(blockedRecords);
  applyBlockedUserFilter(new Set(blockedRecords.map((item) => item.subject)));
}

export async function createFollowRecord(collection: string, record: Record<string, unknown>, did: string, rkey?: string) {
  const response = await repoRequest('com.atproto.repo.createRecord', { repo: did, collection, ...(rkey ? { rkey } : {}), record });
  const result = await response.json() as { uri?: unknown };
  if (typeof result.uri !== 'string') throw new Error('The account provider did not return the new follow record URI.');
  return result.uri;
}

export async function deleteFollowRecord(collection: string, uri: string, did: string) {
  await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection, rkey: recordKeyFromUri(uri) });
}

type ViewRepoRecord = { uri: string; rkey: string; collection: string; value: Record<string, unknown> };

export async function listViewRecordsPage(did: string): Promise<ViewRepoRecord[]> {
  const page = async (collection: string) => {
    const query = new URLSearchParams({ repo: did, collection, limit: '100' });
    const response = await repoRequest(`com.atproto.repo.listRecords?${query.toString()}`);
    const payload = await response.json() as { records?: Array<{ uri?: unknown; value?: unknown }> };
    return (payload.records || []).flatMap((record) => {
      if (typeof record.uri !== 'string' || typeof record.value !== 'object' || record.value === null || Array.isArray(record.value)) return [];
      let rkey: string;
      try { rkey = recordKeyFromUri(record.uri); }
      catch { return []; }
      return [{ uri: record.uri, rkey, collection, value: record.value as Record<string, unknown> }];
    });
  };
  const [current, legacy] = await Promise.all([
    page(VIEW_COLLECTION),
    // Sessions from before the migration grant cannot read the retired
    // collection either; treat it as empty rather than losing positions.
    page(LEGACY_VIEW_COLLECTION).catch(() => []),
  ]);
  return [...current, ...legacy];
}
