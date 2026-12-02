import {
  BrowserOAuthClient,
  OAuthCallbackError,
  type OAuthClientMetadataInput,
  type OAuthSession,
} from '@atproto/oauth-client-browser';
import rawClientMetadata from '../../media/oauth-client-metadata.json';
import rawCreateClientMetadata from '../../media/oauth-client-metadata-create.json';
import {
  USER_PROFILE_COLLECTION,
  USER_PROFILE_RKEY,
  buildUserProfileRecord,
  graphemeLength,
  isMissingRecordResponse,
  readUserProfileFields,
  validateUserProfileFields,
  type UserProfileFields,
} from '../lib/userProfile';
import {
  createPrivateList,
  deletePrivateList,
  deletePrivateListItem,
  getPrivateList,
  listPrivateListItems,
  listPrivateLists,
  privateListRecordUri,
  putPrivateList,
  putPrivateListItem,
  putEditorialDraft,
  putPublicationReference,
  putPublicationReferences,
  spacesClientEnabled,
} from './spaces';

type ForumImageInput = { file: File; alt: string };
type ForumStrongRef = { uri: string; cid: string };
type ListVisibility = 'public' | 'private';
type UserListSummary = { uri: string; rkey: string; title: string; about?: string; icon?: string; createdAt: string; visibility: ListVisibility };
type ListMembership = UserListSummary & { inList: boolean };
type ListInput = { title: string; about?: string; icon?: string; visibility?: ListVisibility };

function validateListFields(title: string, about: string, icon: string) {
  const utf8Length = (value: string) => new TextEncoder().encode(value).length;
  if (!title) throw new Error('A list title is required.');
  if (graphemeLength(title) > 60) throw new Error('A list title must be 60 characters or fewer.');
  if (utf8Length(title) > 120) throw new Error('A list title is limited to 120 UTF-8 bytes.');
  if (graphemeLength(about) > 1000) throw new Error('The list description must be 1000 characters or fewer.');
  if (utf8Length(about) > 2000) throw new Error('The list description is limited to 2000 UTF-8 bytes.');
  if (utf8Length(icon) > 2048) throw new Error('The list icon is limited to 2048 UTF-8 bytes.');
}

const oauthMetadata = rawClientMetadata as OAuthClientMetadataInput;
const authorScope = 'include:cc.coffeencode.authAuthor';
const authorDocumentScopePrefixes = [
  'repo:cc.coffeencode.author.draft?',
  'repo:pub.leaflet.document?',
  'repo:site.standard.document?',
  'space:cc.coffeencode.publication?',
  'space:cc.coffeencode.editorial?',
];
const sharedScope = rawClientMetadata.scope;
if (!sharedScope || !sharedScope.split(' ').includes(authorScope)) {
  throw new Error('Shared OAuth client metadata must include the author scope.');
}
// The client metadata advertises every permission the site can request; the
// sign-in redirect narrows it. Readers must not be asked to approve author
// publishing access, so strip both the author permission-set include and the
// individual document/draft repo grants. Authors keep the full shared scope.
const memberScope = sharedScope.split(' ').filter((scope) =>
  scope !== authorScope && !authorDocumentScopePrefixes.some((prefix) => scope.startsWith(prefix))
).join(' ');
const handleResolver = 'https://database.coffeencode.cc';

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
type AuthSession = Pick<OAuthSession, 'did' | 'fetchHandler' | 'signOut'>;

let client: BrowserOAuthClient | undefined;
let session: AuthSession | undefined;
let initializationError: unknown;
let oauthInitialized = false;
let callbackState: string | null | undefined;
const clientInitializations = new WeakMap<BrowserOAuthClient, Promise<Awaited<ReturnType<BrowserOAuthClient['init']>>>>();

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
  const attemptKey = `coffee-and-code:author-scope-upgrade:${did}`;
  try {
    if (window.localStorage.getItem(attemptKey)) return false;
    const info = await activeSession.getTokenInfo();
    const granted = typeof info?.scope === 'string' && info.scope ? info.scope.split(' ') : [];
    if (!granted.length || granted.includes(authorScope)) return false;
    const authorResponse = await fetch(`/api/authors/check?handle=${encodeURIComponent(did)}`, { cache: 'no-store' });
    if (!authorResponse.ok) return false;
    const result = await authorResponse.json() as { isAuthor?: unknown };
    if (result.isAuthor !== true) return false;
    window.localStorage.setItem(attemptKey, new Date().toISOString());
    const returnPath = safeReturnPath(new URLSearchParams(window.location.search).get('returnTo'));
    await client.signInRedirect(did, { state: returnPath, scope: sharedScope });
    return true;
  } catch {
    return false;
  }
}

function safeReturnPath(value: string | null | undefined) {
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

function errorMessage(error: unknown) {
  if (error instanceof OAuthCallbackError) {
    const description = error.params.get('error_description');
    return description || error.message || 'Sign-in was canceled or could not be completed.';
  }
  return error instanceof Error ? error.message : 'An unexpected sign-in error occurred.';
}

// Accounts that have signed in on this device, for the account switcher.
type KnownAccount = { did: string; handle?: string; displayName?: string; avatar?: string; profileFetchedAt?: number };
const KNOWN_ACCOUNTS_KEY = 'cc:known-accounts';

function loadKnownAccounts(): KnownAccount[] {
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
    localStorage.setItem(KNOWN_ACCOUNTS_KEY, JSON.stringify(accounts.slice(0, 12)));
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

async function resolveSignInPds(identifier: string) {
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
    documentUrl = `https://plc.directory/${did}`;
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
  savePasswordSession(stored);
  session = createPasswordSession(stored);
  setLastAuthMethod('password');
  rememberAccount(stored.did, { ...(stored.handle ? { handle: stored.handle } : {}) });
}


async function switchToAccount(did: string, trigger?: HTMLButtonElement) {
  if (!client || session?.did === did) return;
  if (trigger) trigger.disabled = true;
  try {
    const storedPasswordSession = loadStoredPasswordSession();
    if (storedPasswordSession?.did === did) {
      session = createPasswordSession(storedPasswordSession);
      setLastAuthMethod('password');
      rememberAccount(did);
      if (window.location.pathname === '/auth') {
        window.location.assign(safeReturnPath(new URLSearchParams(window.location.search).get('returnTo')));
      } else {
        window.location.reload();
      }
      return;
    }
    const restored = await client.restore(did);
    setLastAuthMethod('oauth');
    rememberAccount(restored.did);
    if (window.location.pathname === '/auth') {
      const returnTo = safeReturnPath(new URLSearchParams(window.location.search).get('returnTo'));
      window.location.assign(returnTo);
    } else {
      // Reload so every view picks up the new session cleanly.
      window.location.reload();
    }
  } catch (error) {
    // The stored session is gone (revoked or expired); drop it from the list.
    forgetAccount(did);
    renderAccountSwitchers();
    showAuthError(`Could not switch accounts: ${errorMessage(error)}`);
    if (trigger) trigger.disabled = false;
  }
}

// DIDs whose public profiles we've already tried to fetch for the switcher,
// so renderAccountSwitchers doesn't re-request them on every render.
const switcherProfileLookups = new Set<string>();
// Cached profiles refresh in the background after a day.
const PROFILE_STALE_MS = 24 * 60 * 60 * 1000;

function backfillSwitcherProfiles(accounts: KnownAccount[]) {
  accounts
    .filter((account) =>
      !account.handle || !account.avatar
      || !account.profileFetchedAt || Date.now() - account.profileFetchedAt > PROFILE_STALE_MS)
    .forEach((account) => {
      if (switcherProfileLookups.has(account.did)) return;
      switcherProfileLookups.add(account.did);
      fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(account.did)}`)
        .then((response) => response.ok ? response.json() : Promise.reject(new Error('Profile unavailable')))
        .then((profile: { avatar?: string; displayName?: string; handle?: string }) => {
          rememberAccount(account.did, {
            ...(profile.handle ? { handle: profile.handle } : {}),
            ...(profile.displayName ? { displayName: profile.displayName } : {}),
            ...(profile.avatar ? { avatar: accountAvatarUrl(profile.avatar) } : {}),
            profileFetchedAt: Date.now(),
          });
          renderAccountSwitchers();
        })
        .catch(() => {});
    });
}

// Set when the /auth?state=completed welcome panel takes over the card — the
// switcher (and anything else re-rendering later) must not un-hide itself.
let authWelcomeShown = false;

function renderAccountSwitchers() {
  const accounts = loadKnownAccounts();
  backfillSwitcherProfiles(accounts);
  const activeDid = session?.did;
  const returnTo = safeReturnPath(`${window.location.pathname}${window.location.search}${window.location.hash}`);
  document.querySelectorAll<HTMLElement>('[data-account-switcher]').forEach((container) => {
    if ((authWelcomeShown || driveServiceMode) && container.closest('[data-auth-options]')) {
      container.hidden = true;
      return;
    }
    container.replaceChildren();
    const entries = session ? accounts.filter((account) => account.did !== activeDid) : accounts;
    if (!entries.length && !session) {
      container.hidden = true;
      return;
    }
    const title = document.createElement('p');
    title.className = 'account-switcher__title';
    title.innerHTML = '<i class="fa-solid fa-users" aria-hidden="true"></i> Switch account';
    const list = document.createElement('ul');
    list.className = 'account-switcher__list';
    for (const account of entries) {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'account-switcher__row';
      const avatar = document.createElement(account.avatar ? 'img' : 'span');
      if (avatar instanceof HTMLImageElement) {
        avatar.src = account.avatar || '';
        avatar.alt = '';
      } else {
        avatar.setAttribute('aria-hidden', 'true');
        avatar.innerHTML = '<i class="fa-solid fa-user"></i>';
      }
      avatar.className = 'account-switcher__avatar';
      const copy = document.createElement('span');
      copy.className = 'account-switcher__copy';
      const name = document.createElement('strong');
      name.textContent = account.displayName || account.handle || `${account.did.slice(0, 18)}…`;
      copy.append(name);
      if (account.handle) {
        const handle = document.createElement('small');
        handle.textContent = `@${account.handle}`;
        copy.append(handle);
      }
      button.append(avatar, copy);
      button.setAttribute('aria-label', `Switch to ${account.displayName || account.handle || 'this account'}`);
      button.addEventListener('click', () => switchToAccount(account.did, button));
      item.append(button);
      list.append(item);
    }
    container.append(title, list);
    if (session) {
      const add = document.createElement('a');
      add.className = 'account-switcher__add';
      add.href = `/auth?state=add&returnTo=${encodeURIComponent(returnTo)}`;
      add.innerHTML = '<i class="fa-solid fa-plus" aria-hidden="true"></i> Add account';
      container.append(add);
    }
    container.hidden = false;
  });
}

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
const signoutButton = document.querySelector<HTMLButtonElement>('[data-auth-signout]');
const headerAccount = document.querySelector<HTMLElement>('[data-account-link]');
const accountMenuButton = document.querySelector<HTMLButtonElement>('[data-account-menu-button]');
const accountMenu = document.querySelector<HTMLElement>('[data-account-menu]');
const headerAccountAvatar = document.querySelector<HTMLImageElement>('[data-account-avatar]');
const headerAccountPlaceholder = document.querySelector<HTMLElement>('[data-account-placeholder]');
const mobileAccountLinks = document.querySelectorAll<HTMLAnchorElement>('[data-mobile-account-link]');
const accountPage = document.querySelector<HTMLElement>('[data-account-page]');
const signedOutAccount = document.querySelector<HTMLElement>('[data-account-signed-out]');
const notificationsPage = document.querySelector<HTMLElement>('[data-notifications-page]');
const notificationsInbox = notificationsPage?.querySelector<HTMLElement>('[data-notifications-inbox]');
const notificationsStatus = notificationsPage?.querySelector<HTMLElement>('[data-notifications-status]');
const notificationsRefresh = notificationsPage?.querySelector<HTMLButtonElement>('[data-notifications-refresh]');
const notificationLinks = document.querySelectorAll<HTMLElement>('[data-notifications-link]');
const notificationBadges = document.querySelectorAll<HTMLElement>('[data-notifications-badge]');
const feedLinks = document.querySelectorAll<HTMLElement>('[data-feed-client-picker]');
const migrationDialog = document.querySelector<HTMLDialogElement>('[data-lexicon-migration-dialog]');
const migrationCount = migrationDialog?.querySelector<HTMLElement>('[data-lexicon-migration-count]');
const migrationStatus = migrationDialog?.querySelector<HTMLElement>('[data-lexicon-migration-status]');
const migrationStart = migrationDialog?.querySelector<HTMLButtonElement>('[data-lexicon-migration-start]');
const migrationLater = migrationDialog?.querySelector<HTMLButtonElement>('[data-lexicon-migration-later]');
let migrationScanDid: string | undefined;
let migrationScanning = false;
let migrationSnoozedDid: string | undefined;
let signupInviteCode: string | undefined;
let accountAuthorRecord: Record<string, unknown> | undefined;
let accountAuthorDid: string | undefined;
let accountUserProfileRecord: Record<string, unknown> | undefined;
let accountUserProfileDid: string | undefined;
const blockCollection = 'cc.coffeencode.block';
const LEGACY_BLOCK_COLLECTION = 'cc.coffeencode.user.block';
const FOLLOW_COLLECTION = 'cc.coffeencode.follow';
const LEGACY_AUTHOR_FOLLOW_COLLECTION = 'cc.coffeencode.author.follow';
const LINK_COLLECTION = 'cc.coffeencode.link';
const LEGACY_COMMENT_LIKE_COLLECTION = 'cc.coffeencode.comment.like';
const LEGACY_POST_LIKE_COLLECTION = 'cc.coffeencode.interact.like';
const SAVE_COLLECTION = 'cc.coffeencode.save';
const LEGACY_SAVE_COLLECTION = 'cc.coffeencode.interact.save';
const VIEW_COLLECTION = 'cc.coffeencode.view';
const LEGACY_VIEW_COLLECTION = 'cc.coffeencode.interact.view';
const DICTIONARY_COLLECTION = 'cc.coffeencode.dictionary';
const LEGACY_DICTIONARY_COLLECTION = 'cc.coffeencode.author.dictionary';
const DICTIONARY_RKEY = 'self';
const LEGACY_LINK_COLLECTIONS = [LEGACY_COMMENT_LIKE_COLLECTION, LEGACY_POST_LIKE_COLLECTION] as const;
const LEGACY_MIGRATION_COLLECTIONS = [...LEGACY_LINK_COLLECTIONS, LEGACY_SAVE_COLLECTION, LEGACY_BLOCK_COLLECTION, LEGACY_VIEW_COLLECTION, LEGACY_DICTIONARY_COLLECTION, LEGACY_AUTHOR_FOLLOW_COLLECTION] as const;
const PREFERENCES_COLLECTION = 'cc.coffeencode.preferences';
const PREFERENCES_RKEY = 'self';
type UserBlockRecord = { uri: string; rkey: string; collection: string; subject: string; createdAt: string };
let blockedRecords: UserBlockRecord[] = [];
let blockedRecordsDid: string | undefined;
let blockedRecordsPromise: Promise<UserBlockRecord[]> | undefined;
let activeBlockedDids = new Set<string>();
let notificationBadgeDid: string | undefined;
let notificationBadgeRequestDid: string | undefined;
let notificationsAutoReadTimer: number | undefined;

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
      createComment: (record: { subject: { uri: string }; reply?: { parent: { uri: string } }; text: string; createdAt: string }) => Promise<void>;
      editComment: (uri: string, record: { subject: { uri: string }; reply?: { parent: { uri: string } }; text: string; createdAt: string }) => Promise<void>;
      deleteComment: (uri: string) => Promise<void>;
      toggleCommentLike: (commentUri: string, isLiked: boolean, likeRkey?: string, likeCollection?: string) => Promise<string | undefined>;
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

function initializeOAuthClient(oauthClient: BrowserOAuthClient) {
  let initialized = clientInitializations.get(oauthClient);
  if (!initialized) {
    initialized = oauthClient.init();
    clientInitializations.set(oauthClient, initialized);
  }
  return initialized;
}

async function requestedScope(handle?: string) {
  await oauthReady;
  if (!handle) return memberScope;
  const query = new URLSearchParams({ handle });
  const authorResponse = await fetch(`/api/authors/check?${query}`, { cache: 'no-store' });
  if (!authorResponse.ok) throw new Error('Could not check whether this account is a Coffee & Code author. Please try again.');
  const authorResult = await authorResponse.json() as { isAuthor?: unknown };
  if (typeof authorResult.isAuthor !== 'boolean') throw new Error('Author check returned an invalid response.');
  return authorResult.isAuthor ? sharedScope : memberScope;
}

function subscribedToAllSitePublications() {
  return navSubscriptionStateReady
    && navPublicationUris.length > 0
    && navPublicationUris.every((uri) => navSubscribedPublications.has(uri));
}

function updateNavSubscribeVisibility() {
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
    if (notificationBadgeDid !== session.did) setNotificationBadgeCount(0);
    if (!notificationsPage) void loadNotificationBadge(session.did);
  }
  if (!session) {
    notificationBadgeDid = undefined;
    notificationBadgeRequestDid = undefined;
    setNotificationBadgeCount(0);
  }
  if (notificationsPage && oauthInitialized) void loadNotificationsPage();
  if (session) {
    maybeScanLexiconMigration();
    const activeDid = session.did;
    void loadReaderPreferences(activeDid);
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

  // /auth?state=add (or legacy ?add=1) keeps the sign-in form visible so another
  // account can be added; ?state=completed / ?state=signed-out keep the card
  // visible to show their panels instead.
  const authParams = new URLSearchParams(window.location.search);
  const authState = window.location.pathname === '/auth' ? authParams.get('state') : null;
  const addingAccount = authState === 'add' || authParams.get('add') === '1' || driveServiceMode;
  const welcomeActive = authState === 'completed' || authState === 'signed-out';
  if (session && !addingAccount) {
    if (authOptions) authOptions.hidden = !welcomeActive;
    if (authAccount) authAccount.hidden = welcomeActive ? true : false;
    if (authName) authName.textContent = 'Your account';
  } else {
    if (authOptions) authOptions.hidden = false;
    if (authAccount) authAccount.hidden = true;
    if (authName) authName.textContent = '';
  }

  renderAccountSwitchers();

  // The publication creator carries its own OAuth session — run it whether or
  // not the main site session is signed in.
  void loadCreatePublication();

  if (accountPage) {
    if (signedOutAccount) signedOutAccount.hidden = Boolean(session);
    if (session) {
      const did = session.did;
      void loadAccountProfile(did);
      void loadAccountViewedPosts(did);
      void loadAccountSavedPosts(did);
      void loadAccountLists(did);
      void loadPrivateListPage(did);
      void renderTagFollows(did);
      void loadEmailSettings(did);
      void loadEmailRouting(did);
      void loadPushSettings(did);
      void loadAuthorProfileEditor(did);
      void loadAuthorNavLinks(did);
      void loadDraftListPage(did);
      void loadDraftEditor(did);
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
      renderAccountSwitchers();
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

function validBlockDid(value: unknown): value is string {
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

async function renderBlockManager(did: string) {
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

async function listTagFollows(did: string): Promise<TagFollowRecord[]> {
  const records: TagFollowRecord[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const query = new URLSearchParams({ repo: did, collection: tagFollowCollection, limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const response = await repoRequest(`com.atproto.repo.listRecords?${query}`);
    const page = await response.json() as {
      records?: Array<{ uri?: unknown; value?: { tag?: unknown; createdAt?: unknown } }>;
      cursor?: unknown;
    };
    for (const record of page.records || []) {
      if (typeof record.uri !== 'string' || typeof record.value?.tag !== 'string' || !record.value.tag.trim()
        || typeof record.value.createdAt !== 'string' || !Number.isFinite(Date.parse(record.value.createdAt))) continue;
      records.push({
        uri: record.uri,
        rkey: recordKeyFromUri(record.uri),
        tag: record.value.tag.trim(),
        createdAt: record.value.createdAt,
      });
    }
    if (typeof page.cursor !== 'string' || !page.cursor || seenCursors.has(page.cursor)) break;
    seenCursors.add(page.cursor);
    cursor = page.cursor;
  } while (cursor);
  // Keep the first record per tag so duplicate follows collapse.
  return [...new Map(records.map((record) => [record.tag.toLocaleLowerCase(), record])).values()]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

async function renderTagFollowPosts(did: string, records: TagFollowRecord[], postsList: HTMLElement) {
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

type GraphFollowRecord = { uri: string; subject: string; createdAt: string };
type SubscriptionRecord = { uri: string; publication: string };

const graphFollowCollection = 'app.bsky.graph.follow';
const subscriptionCollection = 'site.standard.graph.subscription';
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

async function loadSitePublicationUris() {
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

function loadNavSubscriptionState(did: string, force = false) {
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

async function listGraphFollows(did: string): Promise<GraphFollowRecord[]> {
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

async function listPublicationSubscriptions(did: string): Promise<SubscriptionRecord[]> {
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

type SiteAuthor = { did: string; handle: string; displayName: string; avatar?: string };

async function listSiteAuthors(): Promise<Map<string, SiteAuthor>> {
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
          await deleteFollowRecord(tagFollowCollection, record.uri, did);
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
      void renderTagFollowPosts(did, tagRecords, postsList).catch((error) => {
        console.error('Could not load stories for followed tags:', error);
      });
    }
  } catch (error) {
    status.textContent = errorMessage(error);
  }
}

type EmailAddressEntry = { address: string; verified: boolean; account: boolean; tags?: string[]; authors?: string[] };
type EmailSettingsResponse = {
  enabled: boolean;
  frequency?: 'instant' | 'daily' | 'weekly';
  emails: EmailAddressEntry[];
  verificationSent?: boolean;
  alreadyVerified?: boolean;
};

// Collapsible per-address routing editor: checkboxes built from the account's
// followed tags and authors; leaving everything unchecked means the address
// receives every story.
function buildEmailFilters(
  entry: EmailAddressEntry,
  did: string,
  renderEmails: (settings: EmailSettingsResponse) => void,
  status: HTMLElement,
) {
  const filters = document.createElement('details');
  filters.className = 'account-email__filters';
  const filterSummary = document.createElement('summary');
  const activeFilters = (entry.tags?.length || 0) + (entry.authors?.length || 0);
  filterSummary.textContent = activeFilters ? `Filters (${activeFilters})` : 'Filters — all stories';
  const options = document.createElement('div');
  options.className = 'account-email__filter-options';
  const optionsStatus = document.createElement('p');
  optionsStatus.className = 'account-email__filters-status';
  const saveFilters = document.createElement('button');
  saveFilters.type = 'button';
  saveFilters.className = 'auth-signout';
  saveFilters.hidden = true;
  saveFilters.innerHTML = '<i class="fa-solid fa-check" aria-hidden="true"></i> Save filters';
  const filtersStatus = document.createElement('small');
  filters.append(filterSummary, options, optionsStatus, saveFilters, filtersStatus);

  const selectedTags = new Set((entry.tags || []).map((tag) => tag.toLowerCase()));
  const selectedAuthors = new Set((entry.authors || []).map((author) => author.toLowerCase()));
  let optionsLoaded = false;

  const option = (value: string, label: string, checked: boolean, hint?: string) => {
    const wrapper = document.createElement('label');
    wrapper.className = 'account-email__option';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = value;
    input.checked = checked;
    const text = document.createElement('span');
    text.textContent = label;
    wrapper.append(input, text);
    if (hint) wrapper.title = hint;
    return wrapper;
  };

  filters.addEventListener('toggle', async () => {
    if (!filters.open || optionsLoaded) return;
    optionsLoaded = true;
    optionsStatus.textContent = 'Loading your follows…';
    try {
      const [tagRecords, followRecords, siteAuthors] = await Promise.all([
        listTagFollows(did),
        listGraphFollows(did).catch(() => [] as GraphFollowRecord[]),
        listSiteAuthors().catch(() => new Map<string, SiteAuthor>()),
      ]);
      if (session?.did !== did) return;
      const followedAuthors = [...new Map(followRecords
        .map((record) => siteAuthors.get(record.subject.toLowerCase()))
        .filter((author): author is SiteAuthor => Boolean(author))
        .map((author) => [author.did.toLowerCase(), author])).values()]
        .sort((a, b) => a.displayName.localeCompare(b.displayName));

      options.replaceChildren();
      const tagGroup = document.createElement('div');
      tagGroup.className = 'account-email__filter-group';
      tagGroup.append(Object.assign(document.createElement('p'), { className: 'account-email__filter-heading', textContent: 'Tags you follow' }));
      const tagOptions = document.createElement('div');
      tagOptions.className = 'account-email__options';
      const knownTags = new Set(tagRecords.map((record) => record.tag.toLowerCase()));
      tagRecords
        .slice()
        .sort((a, b) => a.tag.localeCompare(b.tag))
        .forEach((record) => tagOptions.append(option(record.tag, record.tag, selectedTags.has(record.tag.toLowerCase()))));
      // Keep any saved filters that are no longer followed visible and checked.
      selectedTags.forEach((tag) => {
        if (!knownTags.has(tag)) tagOptions.append(option(tag, tag, true, 'Saved filter you no longer follow'));
      });
      tagGroup.append(tagOptions);
      if (!tagOptions.children.length) {
        tagGroup.append(Object.assign(document.createElement('p'), {
          className: 'account-email__filters-status',
          textContent: 'You do not follow any tags yet.',
        }));
      }

      const authorGroup = document.createElement('div');
      authorGroup.className = 'account-email__filter-group';
      authorGroup.append(Object.assign(document.createElement('p'), { className: 'account-email__filter-heading', textContent: 'Authors you follow' }));
      const authorOptions = document.createElement('div');
      authorOptions.className = 'account-email__options';
      const knownAuthors = new Set(followedAuthors.map((author) => author.did.toLowerCase()));
      followedAuthors.forEach((author) => authorOptions.append(
        option(author.did, `${author.displayName} (@${author.handle})`, selectedAuthors.has(author.did.toLowerCase()) || selectedAuthors.has(author.handle.toLowerCase())),
      ));
      selectedAuthors.forEach((author) => {
        if (!knownAuthors.has(author)) authorOptions.append(option(author, author, true, 'Saved filter you no longer follow'));
      });
      authorGroup.append(authorOptions);
      if (!authorOptions.children.length) {
        authorGroup.append(Object.assign(document.createElement('p'), {
          className: 'account-email__filters-status',
          textContent: 'You do not follow any authors yet.',
        }));
      }

      options.append(tagGroup, authorGroup);
      optionsStatus.textContent = 'Leave everything unchecked to receive all stories at this address.';
      saveFilters.hidden = false;
    } catch (error) {
      optionsLoaded = false;
      optionsStatus.textContent = errorMessage(error);
    }
  });

  saveFilters.addEventListener('click', async () => {
    saveFilters.disabled = true;
    filtersStatus.textContent = 'Saving filters…';
    const checked = (group: number) => {
      const container = options.children[group];
      return container
        ? [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')].map((input) => input.value)
        : [];
    };
    try {
      const response = await siteApiFetch('/api/email/addresses', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ did, email: entry.address, tags: checked(0), authors: checked(1) }),
      });
      const result = await response.json() as EmailSettingsResponse & { error?: string };
      if (!response.ok) throw new Error(result.error || 'Could not save your filters.');
      if (session?.did !== did) return;
      renderEmails(result);
      status.textContent = `Filters updated for ${entry.address}.`;
    } catch (error) {
      filtersStatus.textContent = errorMessage(error);
      saveFilters.disabled = false;
    }
  });
  return filters;
}

type EmailRouteSource = { kind: 'tag' | 'author'; value: string; label: string; stale?: boolean };

// The /account/email routing matrix: followed tags and authors down the left,
// addresses across the top. Checking a cell routes that source to that
// address. An address in "All stories" mode has empty filters and receives
// everything; "Selected sources only" narrows it to its checked rows.
async function loadEmailRouting(did: string) {
  const container = accountPage?.querySelector<HTMLElement>('[data-email-routing]');
  const status = accountPage?.querySelector<HTMLElement>('[data-email-routing-status]');
  const saveButton = accountPage?.querySelector<HTMLButtonElement>('[data-email-routing-save]');
  if (!container || !status || !saveButton) return;

  let settings: EmailSettingsResponse;
  let sources: EmailRouteSource[];
  try {
    const [settingsResponse, tagRecords, followRecords, siteAuthors] = await Promise.all([
      siteApiFetch(`/api/email/settings?did=${encodeURIComponent(did)}`, { cache: 'no-store' }),
      listTagFollows(did),
      listGraphFollows(did).catch(() => [] as GraphFollowRecord[]),
      listSiteAuthors().catch(() => new Map<string, SiteAuthor>()),
    ]);
    if (!settingsResponse.ok) throw new Error(`Could not load your email settings (${settingsResponse.status}).`);
    settings = await settingsResponse.json() as EmailSettingsResponse;
    if (session?.did !== did) return;

    const tags = new Map<string, EmailRouteSource>();
    tagRecords.forEach((record) => tags.set(record.tag.toLowerCase(), { kind: 'tag', value: record.tag, label: `#${record.tag}` }));
    const authors = new Map<string, EmailRouteSource>();
    followRecords.forEach((record) => {
      const author = siteAuthors.get(record.subject.toLowerCase());
      if (!author) return;
      authors.set(author.did.toLowerCase(), {
        kind: 'author', value: author.did, label: `${author.displayName} (@${author.handle})`,
      });
    });
    // Keep sources saved in a filter but no longer followed so they can be
    // unchecked instead of silently disappearing.
    settings.emails.forEach((entry) => {
      (entry.tags || []).forEach((tag) => {
        if (!tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), { kind: 'tag', value: tag, label: `#${tag}`, stale: true });
      });
      (entry.authors || []).forEach((author) => {
        const key = author.toLowerCase();
        if (!authors.has(key)) authors.set(key, { kind: 'author', value: author, label: author, stale: true });
      });
    });
    sources = [...tags.values(), ...authors.values()];
  } catch (error) {
    status.textContent = errorMessage(error);
    return;
  }

  if (!settings.emails.length) {
    status.textContent = 'Add an email address above, then choose where each kind of story goes.';
    return;
  }
  if (!sources.length) {
    status.textContent = 'You are not following any tags or authors yet, so every address gets every story. Follow some, then come back to route them.';
    return;
  }

  const selectedFor = (entry: EmailAddressEntry) => {
    const tags = new Set((entry.tags || []).map((tag) => tag.toLowerCase()));
    const authors = new Set((entry.authors || []).map((author) => author.toLowerCase()));
    return (source: EmailRouteSource) => (source.kind === 'tag' ? tags : authors).has(source.value.toLowerCase());
  };
  const receivesAll = (entry: EmailAddressEntry) => !(entry.tags?.length || entry.authors?.length);

  const table = document.createElement('table');
  table.className = 'email-routing__table';
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  headRow.append(Object.assign(document.createElement('th'), { scope: 'col', textContent: 'Stories about…' }));
  const modeSelects: HTMLSelectElement[] = [];
  settings.emails.forEach((entry) => {
    const th = document.createElement('th');
    th.scope = 'col';
    const name = document.createElement('span');
    name.className = 'email-routing__address';
    name.textContent = entry.address;
    th.append(name);
    if (!entry.verified) {
      const badge = document.createElement('small');
      badge.className = 'email-routing__badge';
      badge.textContent = 'unconfirmed';
      th.append(badge);
    }
    const select = document.createElement('select');
    select.className = 'email-routing__mode';
    select.setAttribute('aria-label', `What ${entry.address} receives`);
    [['all', 'All stories'], ['custom', 'Only selected']].forEach(([value, label]) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.append(option);
    });
    select.value = receivesAll(entry) ? 'all' : 'custom';
    modeSelects.push(select);
    th.append(select);
    headRow.append(th);
  });
  head.append(headRow);
  table.append(head);

  const body = document.createElement('tbody');
  const tagSources = sources.filter((source) => source.kind === 'tag');
  const authorSources = sources.filter((source) => source.kind === 'author');
  const groupHeader = (label: string) => {
    const row = document.createElement('tr');
    row.className = 'email-routing__group';
    const cell = document.createElement('th');
    cell.colSpan = settings.emails.length + 1;
    cell.scope = 'rowgroup';
    cell.textContent = label;
    row.append(cell);
    body.append(row);
  };
  const sourceRow = (source: EmailRouteSource) => {
    const row = document.createElement('tr');
    const label = document.createElement('th');
    label.scope = 'row';
    label.textContent = source.label;
    if (source.stale) {
      label.title = 'Saved route for something you no longer follow';
      const stale = document.createElement('small');
      stale.className = 'email-routing__badge';
      stale.textContent = 'no longer followed';
      label.append(document.createTextNode(' '), stale);
    }
    row.append(label);
    settings.emails.forEach((entry, column) => {
      const cell = document.createElement('td');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.emailRoutingAddress = entry.address;
      input.dataset.emailRoutingKind = source.kind;
      input.dataset.emailRoutingValue = source.value;
      input.checked = receivesAll(entry) || selectedFor(entry)(source);
      input.disabled = receivesAll(entry);
      input.setAttribute('aria-label', `Send stories about ${source.label} to ${entry.address}`);
      cell.append(input);
      row.append(cell);
    });
    body.append(row);
  };
  if (tagSources.length) { groupHeader('Tags you follow'); tagSources.forEach(sourceRow); }
  if (authorSources.length) { groupHeader('Authors you follow'); authorSources.forEach(sourceRow); }
  table.append(body);
  container.replaceChildren(table);

  modeSelects.forEach((select, column) => {
    select.addEventListener('change', () => {
      const all = select.value === 'all';
      const entry = settings.emails[column];
      const selected = selectedFor(entry);
      table.querySelectorAll<HTMLInputElement>(`input[data-email-routing-address="${CSS.escape(entry.address)}"]`)
        .forEach((input) => {
          input.disabled = all;
          input.checked = all || selected({
            kind: input.dataset.emailRoutingKind === 'tag' ? 'tag' : 'author',
            value: input.dataset.emailRoutingValue || '',
            label: '',
          });
        });
      status.textContent = all
        ? `${entry.address} will receive every story.`
        : `${entry.address} will only receive the sources checked below. Save routing to apply.`;
    });
  });
  container.hidden = false;
  saveButton.hidden = false;
  status.textContent = 'Check where each tag and author should be delivered, then save. Columns on “All stories” receive everything regardless of the checks.';
  saveButton.onclick = async () => {
    saveButton.disabled = true;
    status.textContent = 'Saving your routing…';
    try {
      for (let column = 0; column < settings.emails.length; column += 1) {
        const entry = settings.emails[column];
        const all = modeSelects[column].value === 'all';
        const tags: string[] = [];
        const authors: string[] = [];
        if (!all) {
          table.querySelectorAll<HTMLInputElement>(`input[data-email-routing-address="${CSS.escape(entry.address)}"]:checked`)
            .forEach((input) => {
              if (input.dataset.emailRoutingKind === 'tag') tags.push(input.dataset.emailRoutingValue || '');
              else if (input.dataset.emailRoutingKind === 'author') authors.push(input.dataset.emailRoutingValue || '');
            });
        }
        const response = await siteApiFetch('/api/email/addresses', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ did, email: entry.address, tags, authors }),
        });
        const result = await response.json() as EmailSettingsResponse & { error?: string };
        if (!response.ok) throw new Error(result.error || `Could not save the route for ${entry.address}.`);
        if (session?.did !== did) return;
        settings = result;
      }
      status.textContent = 'Routing saved. Stories will be delivered where you selected.';
      saveButton.disabled = false;
      await loadEmailRouting(did);
    } catch (error) {
      status.textContent = errorMessage(error);
      saveButton.disabled = false;
    }
  };
}

// --- Browser push notifications (Web Push) -------------------------------------
// Which events push at all is a user-level setting in cc.coffeencode.preferences
// (see the Notifications panel); this section only manages the per-browser
// subscription.

function vapidKeyToBytes(value: string) {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function loadPushSettings(did: string) {
  if (!accountPage) return;
  const section = accountPage.querySelector<HTMLElement>('[data-push-settings]');
  const status = accountPage.querySelector<HTMLElement>('[data-push-status]');
  const toggle = accountPage.querySelector<HTMLInputElement>('[data-push-enabled]');
  if (!section || !status || !toggle) return;

  const setStatus = (message: string) => { status.textContent = message; };

  if (!window.isSecureContext || !('serviceWorker' in navigator) || !('PushManager' in window) || typeof Notification === 'undefined') {
    setStatus('This browser can’t receive push notifications.');
    return;
  }

  let registration: ServiceWorkerRegistration;
  try {
    registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  } catch {
    setStatus('Notifications could not start in this browser.');
    return;
  }
  if (session?.did !== did) return;
  section.hidden = false;

  const registerSubscription = async (subscription: PushSubscription) => {
    const keys = subscription.toJSON().keys;
    const response = await siteApiFetch('/api/push/web/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ did, endpoint: subscription.endpoint, keys }),
    });
    if (!response.ok) throw new Error('Could not save this browser’s subscription.');
  };

  // Reflect the subscription this browser already holds, healing any drift
  // (KV record lost, or a different account now signed in).
  const existing = await registration.pushManager.getSubscription().catch(() => null);
  toggle.checked = Boolean(existing) && Notification.permission === 'granted';
  if (existing) {
    try {
      const infoResponse = await siteApiFetch(`/api/push/web/subscription?endpoint=${encodeURIComponent(existing.endpoint)}`, { cache: 'no-store' });
      const info = infoResponse.ok ? await infoResponse.json() as { subscribed?: boolean; did?: string } : null;
      if (session?.did !== did) return;
      if (!info?.subscribed || info.did !== did) await registerSubscription(existing);
    } catch (error) {
      setStatus(errorMessage(error));
    }
  } else if (Notification.permission === 'denied') {
    setStatus('Notifications are blocked in this browser. Allow them in the browser’s site settings to turn them on.');
  }

  if (section.dataset.pushBound !== '1') {
    section.dataset.pushBound = '1';
    toggle.addEventListener('change', async () => {
      const activeDid = session?.did;
      if (!activeDid) { toggle.checked = false; return; }
      toggle.disabled = true;
      try {
        if (toggle.checked) {
          setStatus('Turning on notifications…');
          const keyResponse = await fetch('/api/push/web/key', { cache: 'no-store' });
          if (!keyResponse.ok) throw new Error('Browser notifications are not configured on this site.');
          const { publicKey } = await keyResponse.json() as { publicKey?: string };
          if (!publicKey) throw new Error('Browser notifications are not configured on this site.');
          const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
          if (permission !== 'granted') {
            throw new Error('Notifications were not allowed. Allow them in the browser’s site settings, then try again.');
          }
          let subscription = await registration.pushManager.getSubscription();
          if (!subscription) {
            subscription = await registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: vapidKeyToBytes(publicKey) as BufferSource,
            });
          }
          await registerSubscription(subscription);
          if (session?.did !== activeDid) return;
          setStatus('Notifications are on for this browser.');
        } else {
          setStatus('Turning off notifications…');
          const subscription = await registration.pushManager.getSubscription();
          if (subscription) {
            await siteApiFetch('/api/push/web/unregister', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ endpoint: subscription.endpoint }),
            }).catch(() => {});
            await subscription.unsubscribe().catch(() => {});
          }
          setStatus('Notifications are off for this browser.');
        }
      } catch (error) {
        toggle.checked = false;
        if (session?.did === activeDid) setStatus(errorMessage(error));
      } finally {
        toggle.disabled = false;
      }
    });
  }
  if (!status.textContent) {
    setStatus(toggle.checked
      ? 'Notifications are on for this browser.'
      : 'Notifications are off for this browser.');
  }
}

async function loadEmailSettings(did: string) {
  if (!accountPage) return;
  const section = accountPage.querySelector<HTMLElement>('[data-email-settings]');
  const status = accountPage.querySelector<HTMLElement>('[data-email-status]');
  const list = accountPage.querySelector<HTMLElement>('[data-email-list]');
  const form = accountPage.querySelector<HTMLFormElement>('[data-email-form]');
  const toggle = accountPage.querySelector<HTMLInputElement>('[data-email-enabled]');
  const accountButton = accountPage.querySelector<HTMLButtonElement>('[data-email-account-button]');
  const frequencyField = accountPage.querySelector<HTMLElement>('[data-email-frequency]');
  if (!section || !status || !list || !form || !toggle || !accountButton) return;

  const renderEmails = (settings: EmailSettingsResponse) => {
    toggle.checked = settings.enabled;
    frequencyField?.querySelectorAll<HTMLInputElement>('input[name="email-frequency"]').forEach((input) => {
      input.checked = input.value === (settings.frequency || 'instant');
    });
    list.replaceChildren();
    settings.emails.forEach((entry) => {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = entry.address;
      const badge = document.createElement('small');
      badge.textContent = entry.verified
        ? (entry.account ? 'account email' : 'verified')
        : 'pending confirmation';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'auth-signout';
      remove.innerHTML = '<i class="fa-solid fa-trash" aria-hidden="true"></i> Remove';
      const resend = !entry.verified ? document.createElement('button') : null;
      if (resend) {
        resend.type = 'button';
        resend.className = 'auth-signout';
        resend.innerHTML = '<i class="fa-solid fa-paper-plane" aria-hidden="true"></i> Resend';
        resend.addEventListener('click', async () => {
          resend.disabled = true;
          status.textContent = `Resending the confirmation email to ${entry.address}…`;
          try {
            const response = await siteApiFetch('/api/email/addresses', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ did, email: entry.address }),
            });
            const result = await response.json() as EmailSettingsResponse & { error?: string };
            if (!response.ok) throw new Error(result.error || `Could not resend to ${entry.address}.`);
            if (session?.did !== did) return;
            renderEmails(result);
            status.textContent = result.verificationSent
              ? `Confirmation email sent to ${entry.address}. Open the link in it to verify the address.`
              : `The confirmation email could not be sent right now. Try again shortly.`;
          } catch (error) {
            status.textContent = errorMessage(error);
            resend.disabled = false;
          }
        });
      }
      remove.addEventListener('click', async () => {
        remove.disabled = true;
        status.textContent = `Removing ${entry.address}…`;
        try {
          const response = await siteApiFetch('/api/email/addresses', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ did, email: entry.address }),
          });
          const result = await response.json() as EmailSettingsResponse & { error?: string };
          if (!response.ok) throw new Error(result.error || `Could not remove ${entry.address}.`);
          if (session?.did !== did) return;
          renderEmails(result);
          status.textContent = `Removed ${entry.address}.`;
        } catch (error) {
          status.textContent = errorMessage(error);
          remove.disabled = false;
        }
      });
      const filters = buildEmailFilters(entry, did, renderEmails, status);
      item.append(label, badge, ...(resend ? [resend] : []), remove, filters);
      list.append(item);
    });
  };

  try {
    const response = await siteApiFetch(`/api/email/settings?did=${encodeURIComponent(did)}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Could not load your email settings (${response.status}).`);
    const settings = await response.json() as EmailSettingsResponse;
    if (session?.did !== did) return;
    renderEmails(settings);
    section.hidden = false;
    status.textContent = settings.emails.length
      ? ''
      : 'Add an email address to get new stories in your inbox.';
  } catch (error) {
    status.textContent = errorMessage(error);
    return;
  }

  // The account's own email comes from its PDS session (granted by the
  // transition:email scope). The site still sends its own confirmation link,
  // because a PDS session proves account control, not control of arbitrary
  // client-supplied email data. When the session predates the scope the button
  // simply stays hidden.
  void requireSession().fetchHandler('/xrpc/com.atproto.server.getSession')
    .then(async (response) => {
      if (!response.ok) return;
      const result = await response.json() as { email?: unknown; emailConfirmed?: unknown };
      if (session?.did !== did || typeof result.email !== 'string' || !result.email) return;
      const accountEmail = result.email;
      const confirmedOnPds = result.emailConfirmed === true;
      accountButton.hidden = false;
      const emailIcon = document.createElement('i');
      emailIcon.className = 'fa-solid fa-at';
      emailIcon.setAttribute('aria-hidden', 'true');
      accountButton.replaceChildren(emailIcon, document.createTextNode(` Add ${accountEmail} (confirmation email required)`));
      accountButton.addEventListener('click', async () => {
        accountButton.disabled = true;
        status.textContent = `Adding ${accountEmail}…`;
        try {
          const addResponse = await siteApiFetch(confirmedOnPds ? '/api/email/account-email' : '/api/email/addresses', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ did, email: accountEmail }),
          });
          const payload = await addResponse.json() as EmailSettingsResponse & {
            error?: string; verificationSent?: boolean; alreadyVerified?: boolean;
          };
          if (!addResponse.ok) throw new Error(payload.error || 'Could not add your account email.');
          if (session?.did !== did) return;
          renderEmails(payload);
          status.textContent = payload.alreadyVerified
            ? `${accountEmail} is already verified.`
            : payload.verificationSent
              ? `Confirmation email sent to ${accountEmail}. Open the link in it to verify the address.`
              : `${accountEmail} was saved, but the confirmation email could not be sent. Try again shortly.`;
          if (payload.alreadyVerified) accountButton.hidden = true;
          else accountButton.disabled = false;
        } catch (error) {
          status.textContent = errorMessage(error);
          accountButton.disabled = false;
        }
      });
    })
    .catch(() => { /* Account email unavailable; manual addresses still work. */ });

  toggle.addEventListener('change', async () => {
    const enabled = toggle.checked;
    toggle.disabled = true;
    status.textContent = enabled ? 'Turning email notifications on…' : 'Turning email notifications off…';
    try {
      const response = await siteApiFetch('/api/email/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ did, enabled }),
      });
      const result = await response.json() as EmailSettingsResponse & { error?: string };
      if (!response.ok) throw new Error(result.error || 'Could not update your email settings.');
      if (session?.did !== did) return;
      renderEmails(result);
      status.textContent = enabled
        ? (result.emails.some((entry) => entry.verified)
          ? 'Email notifications are on. New stories will arrive in your inbox.'
          : 'Email notifications are on. Confirm or add an email address below to receive them.')
        : 'Email notifications are off.';
    } catch (error) {
      status.textContent = errorMessage(error);
      toggle.checked = !enabled;
    } finally {
      toggle.disabled = false;
    }
  });

  frequencyField?.querySelectorAll<HTMLInputElement>('input[name="email-frequency"]').forEach((input) => {
    input.addEventListener('change', async () => {
      if (!input.checked) return;
      const frequency = input.value;
      input.disabled = true;
      status.textContent = 'Saving your delivery preference…';
      try {
        const response = await siteApiFetch('/api/email/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ did, frequency }),
        });
        const result = await response.json() as EmailSettingsResponse & { error?: string };
        if (!response.ok) throw new Error(result.error || 'Could not save your delivery preference.');
        if (session?.did !== did) return;
        renderEmails(result);
        status.textContent = frequency === 'instant'
          ? 'Emails will arrive as stories publish.'
          : `You'll get a ${frequency} brief in your inbox.`;
      } catch (error) {
        status.textContent = errorMessage(error);
      } finally {
        input.disabled = false;
      }
    });
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = form.elements.namedItem('email') as HTMLInputElement;
    const address = input.value.trim();
    if (!address) return;
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submit) submit.disabled = true;
    status.textContent = `Sending a confirmation email to ${address}…`;
    try {
      const response = await siteApiFetch('/api/email/addresses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ did, email: address }),
      });
      const result = await response.json() as EmailSettingsResponse & { error?: string };
      if (!response.ok) throw new Error(result.error || 'Could not add that email address.');
      if (session?.did !== did) return;
      renderEmails(result);
      input.value = '';
      status.textContent = result.alreadyVerified
        ? `${address} is already verified.`
        : result.verificationSent
          ? `Confirmation email sent to ${address}. Open the link in it to verify the address.`
          : `${address} saved, but the confirmation email could not be sent. Try again shortly.`;
    } catch (error) {
      status.textContent = errorMessage(error);
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}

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

async function fetchUserProfileRecord(did: string): Promise<Record<string, unknown> | undefined> {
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

async function loadAccountProfile(did: string) {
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

async function loadAuthorNavLinks(did: string) {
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
        if (crosshair) { crosshair.setAttribute('x1', String(x)); crosshair.setAttribute('x2', String(x)); crosshair.hidden = false; }
        tooltip.style.left = `${((index / (values.length - 1)) * 100).toFixed(1)}%`;
        tooltip.style.top = `${((102 - (values[index] / max) * 94) / 128 * 100).toFixed(1)}%`;
        tooltip.hidden = false;
      });
      hover?.addEventListener('mouseleave', () => { if (tooltip) tooltip.hidden = true; if (crosshair) crosshair.hidden = true; });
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
    if (engagement.length) { secondaryParts.push('<h3>Most engaging</h3><ul class="account-author-stats__top">'); engagement.forEach((post) => { const path = typeof post.path === 'string' ? post.path : ''; if (path) secondaryParts.push(`<li><a href="${escapeStat(path)}">${escapeStat(typeof post.title === 'string' && post.title.trim() ? post.title : 'Untitled')}</a><span>${escapeStat(`${Number(post.likes) || 0}♥ ${(Number(post.saves) || 0) ? `${Number(post.saves) || 0}🔖 ` : ''}${Number(post.comments) || 0}💬`)}</span></li>`); }); secondaryParts.push('</ul>'); }
    secondary.innerHTML = secondaryParts.join('');
  } catch (error) {
    summary.textContent = error instanceof Error ? error.message : 'Could not load author stats.';
    totalEl.textContent = '';
  }
}

async function loadAuthorProfileEditor(did: string) {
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

const POST_METADATA_COLLECTION = 'cc.coffeencode.post.metadata';

type PostMetadataValue = {
  sources?: string[];
  backlink?: string;
  createdAt?: string;
};

async function fetchPostMetadataRecord(did: string, rkey: string): Promise<PostMetadataValue | undefined> {
  const activeSession = requireSession();
  const query = new URLSearchParams({ repo: did, collection: POST_METADATA_COLLECTION, rkey });
  const response = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query.toString()}`);
  if (response.ok) {
    const result = await response.json() as { value?: Record<string, unknown> };
    if (result.value && result.value.$type !== POST_METADATA_COLLECTION) {
      throw new Error('This story has a metadata record with an unexpected record type.');
    }
    return result.value as PostMetadataValue | undefined;
  }
  const payload = await response.json().catch(() => null) as { error?: string; message?: string } | null;
  if (isMissingRecordResponse(response.status, payload)) return undefined;
  throw new Error([payload?.error, payload?.message].filter(Boolean).join(': ') || `Could not load post metadata (${response.status}).`);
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

async function uploadAuthorImage(file: File): Promise<unknown> {
  const activeSession = requireSession();
  const response = await activeSession.fetchHandler('/xrpc/com.atproto.repo.uploadBlob', {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  });
  if (response.ok) {
    const result = await response.json() as { blob?: unknown };
    if (!result.blob) throw new Error('The PDS did not return an uploaded image.');
    return result.blob;
  }
  const payload = await response.clone().json().catch(() => null) as { error?: string; message?: string } | null;
  if (response.status === 401 || response.status === 403) {
    throw new Error('Your account has not granted image upload permission. Sign out and back in to approve the updated permissions.');
  }
  throw new Error([payload?.error, payload?.message].filter(Boolean).join(': ') || `Image upload failed (${response.status}).`);
}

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
    const frames = Math.max(2, Math.min(100, Math.round(duration / 3)));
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

async function loadAccountViewedPosts(did: string) {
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

async function loadAccountSavedPosts(did: string) {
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

try {
  const clientOrigin = new URL(oauthMetadata.client_id!).origin;
  if (window.location.origin !== clientOrigin) {
    throw new Error(`AT Protocol sign-in is configured for ${clientOrigin}.`);
  }
  client = new BrowserOAuthClient({
    clientMetadata: oauthMetadata,
    handleResolver,
    onSessionDeleted: (did) => {
      forgetAccount(did);
      if (session?.did !== did) {
        renderAccountSwitchers();
        return;
      }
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

const oauthReady = (async () => {
  // Capture the user's chosen method before OAuth initialization marks the
  // restored OAuth session as current. Otherwise creating a Coffee & Code
  // account while another OAuth account is saved would immediately flip back
  // to that older account on the welcome page.
  const preferredAuthMethod = lastAuthMethod();
  if (client) {
    try {
      const initialized = await initializeOAuthClient(client);
      if (initialized) {
        session = initialized.session;
        setLastAuthMethod('oauth');
        rememberAccount(session.did);
        if ('state' in initialized) callbackState = initialized.state;
      }
    } catch (error) {
      initializationError = error;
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

async function listOwnForumVotes(activeSession: AuthSession) {
  const votes: Array<{ rkey: string; subjectUri: string; direction: 'up' | 'down'; createdAt: string }> = [];
  const uriPrefix = `at://${activeSession.did}/cc.coffeencode.forum.vote/`;
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const query = new URLSearchParams({
      repo: activeSession.did,
      collection: 'cc.coffeencode.forum.vote',
      limit: '100',
    });
    if (cursor) query.set('cursor', cursor);
    const response = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.listRecords?${query.toString()}`);
    if (!response.ok) throw new Error(`Could not load your forum votes (${response.status}).`);
    const page = await response.json() as {
      records?: Array<{ uri?: unknown; value?: { subject?: { uri?: unknown }; direction?: unknown; createdAt?: unknown } }>;
      cursor?: string;
    };
    for (const record of page.records || []) {
      const rkey = typeof record.uri === 'string' && record.uri.startsWith(uriPrefix)
        ? record.uri.slice(uriPrefix.length)
        : '';
      const direction = record.value?.direction;
      const createdAt = record.value?.createdAt;
      const subjectUri = record.value?.subject?.uri;
      if (/^[a-zA-Z0-9._~:-]+$/.test(rkey) && typeof subjectUri === 'string'
        && /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9._:-]+\/[a-zA-Z0-9._~:-]+$/.test(subjectUri)
        && (direction === 'up' || direction === 'down')
        && typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt))) {
        votes.push({ rkey, subjectUri, direction, createdAt });
      }
    }
    cursor = page.cursor;
    if (cursor && seenCursors.has(cursor)) throw new Error('The account provider returned a repeated forum vote cursor.');
    if (cursor) seenCursors.add(cursor);
    if (seenCursors.size > 1000) throw new Error('Your forum vote history is too large to load.');
  } while (cursor);
  return votes.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

const listCollection = 'cc.coffeencode.list';
const listItemCollection = 'cc.coffeencode.list.item';
const listUriPattern = /^at:\/\/(did:[a-z0-9]+:[a-zA-Z0-9._:%-]+)\/cc\.coffeencode\.list\/([a-zA-Z0-9._~:-]+)$/;
const privateListUriPattern = /^at:space\/(did:[^/]+)\/cc\.coffeencode\.lists\/self\/(did:[^/]+)\/cc\.coffeencode\.list\/([a-zA-Z0-9._~:-]+)$/;

function ownListTarget(listUri: string, did: string): { rkey: string; visibility: ListVisibility } {
  const publicMatch = listUri.match(listUriPattern);
  if (publicMatch?.[1] === did) return { rkey: publicMatch[2], visibility: 'public' };
  const privateMatch = listUri.match(privateListUriPattern);
  if (privateMatch?.[1] === did && privateMatch[2] === did) {
    return { rkey: privateMatch[3], visibility: 'private' };
  }
  throw new Error('You can only change your own lists.');
}

function privateListsAccessError(action: string, error: unknown) {
  return new Error(`Could not ${action} your private lists. Sign out, then sign in again and approve the updated Spaces access; if the problem continues, your account provider may not support Spaces yet. ${errorMessage(error)}`);
}

async function listOwnPrivateLists(did: string): Promise<UserListSummary[]> {
  if (!spacesClientEnabled() || session?.did !== did) return [];
  try {
    const records = await listPrivateLists(requireSession());
    return records.map((record) => {
      const icon = record.value.icon?.trim() || '';
      const about = record.value.about?.trim() || '';
      return {
        uri: privateListRecordUri(did, listCollection, record.rkey),
        rkey: record.rkey,
        title: record.value.title.trim(),
        ...(about ? { about } : {}),
        ...(icon && (icon.length <= 8 || /^https:\/\//i.test(icon)) ? { icon } : {}),
        createdAt: record.value.createdAt,
        visibility: 'private' as const,
      };
    }).filter((list) => list.title && Number.isFinite(Date.parse(list.createdAt)));
  } catch (error) {
    throw privateListsAccessError('load', error);
  }
}

let privateListsLoadWarning = '';
let privateListItemsLoadWarning = '';
let privateListWarningsDid: string | undefined;
let privateListWarningsSession: AuthSession | undefined;

function preparePrivateListWarnings(did: string) {
  if (privateListWarningsDid === did && privateListWarningsSession === session) return;
  privateListWarningsDid = did;
  privateListWarningsSession = session;
  privateListsLoadWarning = '';
  privateListItemsLoadWarning = '';
}

function currentPrivateListsReadWarning() {
  return privateListsLoadWarning || privateListItemsLoadWarning;
}

// Public lists predate Spaces and must keep working on account providers that
// do not support them yet. Combined reads therefore degrade private data to an
// empty set and expose a warning; direct private-list pages still surface the
// error because private records are the only thing they can render.
async function listOwnPrivateListsOrEmpty(did: string): Promise<UserListSummary[]> {
  preparePrivateListWarnings(did);
  if (!spacesClientEnabled() || session?.did !== did) {
    privateListsLoadWarning = '';
    return [];
  }
  try {
    const lists = await listOwnPrivateLists(did);
    privateListsLoadWarning = '';
    return lists;
  } catch (error) {
    privateListsLoadWarning = errorMessage(error);
    console.warn('Private lists are unavailable; continuing with public lists only.', error);
    return [];
  }
}

async function listOwnLists(did: string): Promise<UserListSummary[]> {
  const publicLists: UserListSummary[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const query = new URLSearchParams({ repo: did, collection: listCollection, limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const response = await repoRequest(`com.atproto.repo.listRecords?${query}`);
    const page = await response.json() as {
      records?: Array<{ uri?: unknown; value?: { title?: unknown; about?: unknown; icon?: unknown; createdAt?: unknown } }>;
      cursor?: unknown;
    };
    for (const record of page.records || []) {
      const value = record.value;
      if (typeof record.uri !== 'string' || !listUriPattern.test(record.uri)) continue;
      const title = typeof value?.title === 'string' ? value.title.trim() : '';
      const createdAt = value?.createdAt;
      if (!title || graphemeLength(title) > 60 || typeof createdAt !== 'string'
        || !Number.isFinite(Date.parse(createdAt))) continue;
      const icon = typeof value?.icon === 'string' ? value.icon.trim() : '';
      const about = typeof value?.about === 'string' ? value.about.trim() : '';
      publicLists.push({
        uri: record.uri,
        rkey: record.uri.split('/').at(-1) || '',
        title,
        ...(about ? { about } : {}),
        ...(icon && (icon.length <= 8 || /^https:\/\//i.test(icon)) ? { icon } : {}),
        createdAt,
        visibility: 'public',
      });
    }
    if (typeof page.cursor !== 'string' || !page.cursor || seenCursors.has(page.cursor)) break;
    seenCursors.add(page.cursor);
    if (seenCursors.size > 100) break;
    cursor = page.cursor;
  } while (cursor);

  const privateLists = await listOwnPrivateListsOrEmpty(did);
  return [...publicLists, ...privateLists].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

type OwnListItem = { uri: string; rkey: string; collection: string; list: string; document: string; visibility: ListVisibility; createdAt: string };

async function listOwnPrivateListItems(did: string): Promise<OwnListItem[]> {
  if (!spacesClientEnabled() || session?.did !== did) return [];
  try {
    const records = await listPrivateListItems(requireSession());
    const items: OwnListItem[] = [];
    for (const record of records) {
      try {
        const target = ownListTarget(record.value.list, did);
        if (target.visibility !== 'private' || !record.value.document.startsWith('at://')) continue;
        items.push({
          uri: privateListRecordUri(did, listItemCollection, record.rkey),
          rkey: record.rkey,
          collection: listItemCollection,
          list: record.value.list,
          document: record.value.document,
          visibility: 'private',
          createdAt: record.value.createdAt,
        });
      } catch {
        // Ignore private-space items that point at foreign or public list URIs.
      }
    }
    return items;
  } catch (error) {
    throw privateListsAccessError('load', error);
  }
}

async function listOwnPrivateListItemsOrEmpty(did: string): Promise<OwnListItem[]> {
  preparePrivateListWarnings(did);
  if (!spacesClientEnabled() || session?.did !== did) {
    privateListItemsLoadWarning = '';
    return [];
  }
  try {
    const items = await listOwnPrivateListItems(did);
    privateListItemsLoadWarning = '';
    return items;
  } catch (error) {
    privateListItemsLoadWarning = errorMessage(error);
    console.warn('Private list membership is unavailable; continuing with public list membership only.', error);
    return [];
  }
}

async function listOwnListItems(did: string): Promise<OwnListItem[]> {
  const publicItems: OwnListItem[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const query = new URLSearchParams({ repo: did, collection: listItemCollection, limit: '100' });
    if (cursor) query.set('cursor', cursor);
    const response = await repoRequest(`com.atproto.repo.listRecords?${query}`);
    const page = await response.json() as {
      records?: Array<{ uri?: unknown; value?: { list?: unknown; document?: unknown; createdAt?: unknown } }>;
      cursor?: unknown;
    };
    for (const record of page.records || []) {
      if (typeof record.uri !== 'string' || !record.uri.startsWith(`at://${did}/`)
        || typeof record.value?.list !== 'string' || !listUriPattern.test(record.value.list)
        || typeof record.value?.document !== 'string' || !record.value.document.startsWith('at://')) continue;
      publicItems.push({
        uri: record.uri,
        rkey: record.uri.split('/').at(-1) || '',
        collection: listItemCollection,
        list: record.value.list,
        document: record.value.document,
        visibility: 'public',
        createdAt: typeof record.value.createdAt === 'string' ? record.value.createdAt : '',
      });
    }
    if (typeof page.cursor !== 'string' || !page.cursor || seenCursors.has(page.cursor)) break;
    seenCursors.add(page.cursor);
    if (seenCursors.size > 100) break;
    cursor = page.cursor;
  } while (cursor);

  const privateItems = await listOwnPrivateListItemsOrEmpty(did);
  return [...publicItems, ...privateItems];
}

async function listItemKey(listUri: string, documentUri: string) {
  return recordKey(`${listUri} ${documentUri}`, 'item');
}

const preferencesSection = document.querySelector<HTMLElement>('[data-preferences]');
const preferencesStatus = preferencesSection?.querySelector<HTMLElement>('[data-preferences-status]');
const preferencesFontSize = preferencesSection?.querySelector<HTMLInputElement>('[data-pref-font-size]');
const preferencesFontSizeOutput = preferencesSection?.querySelector<HTMLOutputElement>('[data-pref-font-size-output]');
let readerPreferencesDid: string | undefined;
let preferencesSaveTimer: number | undefined;
let preferencesSaveQueue: Promise<void> = Promise.resolve();
// Latest known preferences record, in full. Appearance and notification
// settings share this record, so every write merges into this copy instead of
// rewriting only the fields that panel knows about.
let preferencesRecordDid: string | undefined;
let preferencesRecordValue: Record<string, unknown> = {};

function setPreferencesStatus(message: string) {
  if (preferencesStatus) preferencesStatus.textContent = message;
}

function syncPreferencesForm() {
  if (!preferencesSection) return;
  const prefs = window.coffeeAndCodePreferences?.get();
  if (!prefs) return;
  preferencesSection.querySelectorAll<HTMLInputElement>('input[name="pref-theme"]').forEach((input) => {
    input.checked = input.value === prefs.theme;
  });
  preferencesSection.querySelectorAll<HTMLInputElement>('input[name="pref-ui-font"]').forEach((input) => {
    input.checked = input.value === prefs.uiFont;
  });
  preferencesSection.querySelectorAll<HTMLInputElement>('input[name="pref-font"]').forEach((input) => {
    input.checked = input.value === prefs.postFont;
  });
  const size = prefs.postFontSize ?? 19;
  if (preferencesFontSize) preferencesFontSize.value = String(size);
  if (preferencesFontSizeOutput) preferencesFontSizeOutput.textContent = `${size}px`;
}

function readPreferencesForm(): { theme?: unknown; uiFont?: unknown; postFont?: unknown; postFontSize?: unknown } {
  return {
    theme: preferencesSection?.querySelector<HTMLInputElement>('input[name="pref-theme"]:checked')?.value,
    uiFont: preferencesSection?.querySelector<HTMLInputElement>('input[name="pref-ui-font"]:checked')?.value,
    postFont: preferencesSection?.querySelector<HTMLInputElement>('input[name="pref-font"]:checked')?.value,
    postFontSize: preferencesFontSize ? Number(preferencesFontSize.value) : undefined,
  };
}

async function fetchPreferencesRecord(did: string): Promise<Record<string, unknown>> {
  const query = new URLSearchParams({ repo: did, collection: PREFERENCES_COLLECTION, rkey: PREFERENCES_RKEY });
  const response = await requireSession().fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query.toString()}`);
  if (response.ok) {
    const result = await response.json() as { value?: Record<string, unknown> };
    if (result.value && result.value.$type !== PREFERENCES_COLLECTION) {
      throw new Error('Your preferences record has an unexpected record type.');
    }
    return result.value && typeof result.value === 'object' && !Array.isArray(result.value) ? result.value : {};
  }
  const payload = await response.json().catch(() => null) as { error?: string; message?: string } | null;
  if (isMissingRecordResponse(response.status, payload)) return {};
  if (response.status === 401 || response.status === 403) {
    throw new Error('Your account needs updated preferences permissions. Sign out, then sign in again and approve the requested permissions.');
  }
  throw new Error([payload?.error, payload?.message].filter(Boolean).join(': ') || `Could not load your preferences (${response.status}).`);
}

// Serialized read-modify-write on the shared preferences record. The mutate
// callback runs inside the queue against the freshest cached copy, so writes
// from different panels compound instead of overwriting each other.
function writePreferencesRecord(did: string, mutate: (current: Record<string, unknown>) => Record<string, unknown>): Promise<void> {
  const run = preferencesSaveQueue.then(async () => {
    if (session?.did !== did) return;
    if (preferencesRecordDid !== did) {
      preferencesRecordValue = await fetchPreferencesRecord(did);
      preferencesRecordDid = did;
    }
    const record: Record<string, unknown> = {
      ...preferencesRecordValue,
      ...mutate(preferencesRecordValue),
      $type: PREFERENCES_COLLECTION,
      updatedAt: new Date().toISOString(),
    };
    await repoRequest('com.atproto.repo.putRecord', {
      repo: did,
      collection: PREFERENCES_COLLECTION,
      rkey: PREFERENCES_RKEY,
      record,
    });
    preferencesRecordValue = record;
  });
  // A failed write rejects the caller's promise but must not poison the
  // queue, or every later save would silently never run.
  preferencesSaveQueue = run.catch(() => {});
  return run;
}

function schedulePreferencesSave(did: string) {
  window.clearTimeout(preferencesSaveTimer);
  preferencesSaveTimer = window.setTimeout(() => {
    void (async () => {
      if (session?.did !== did) return;
      const active = window.coffeeAndCodePreferences?.get();
      if (!active) return;
      setPreferencesStatus('Saving your appearance…');
      try {
        await writePreferencesRecord(did, () => {
          const patch: Record<string, unknown> = {
            theme: active.theme,
            uiFont: active.uiFont,
            postFont: active.postFont,
          };
          if (active.postFontSize !== undefined) patch.postFontSize = active.postFontSize;
          return patch;
        });
        if (session?.did !== did) return;
        setPreferencesStatus('Appearance saved.');
      } catch (error) {
        setPreferencesStatus(errorMessage(error));
      }
    })();
  }, 500);
}

if (preferencesSection) {
  preferencesSection.querySelectorAll<HTMLInputElement>('input[name="pref-theme"], input[name="pref-ui-font"], input[name="pref-font"]').forEach((input) => {
    input.addEventListener('change', () => {
      const did = session?.did;
      window.coffeeAndCodePreferences?.apply(readPreferencesForm());
      if (did) schedulePreferencesSave(did);
    });
  });
  preferencesFontSize?.addEventListener('input', () => {
    if (preferencesFontSizeOutput) preferencesFontSizeOutput.textContent = `${preferencesFontSize.value}px`;
    const did = session?.did;
    window.coffeeAndCodePreferences?.apply(readPreferencesForm());
    if (did) schedulePreferencesSave(did);
  });
}
syncPreferencesForm();

// --- Notification settings (stored in cc.coffeencode.preferences) -------------

type NotificationTopics = {
  comments: boolean;
  replies: boolean;
  likes: boolean;
  saves: boolean;
  reads: boolean;
  newPosts: boolean;
  follows: boolean;
};
const NOTIFICATION_TOPIC_KEYS: Array<keyof NotificationTopics> = ['comments', 'replies', 'likes', 'saves', 'reads', 'newPosts', 'follows'];
const notificationSettingsSection = document.querySelector<HTMLElement>('[data-notification-settings]');
const notificationSettingsStatus = notificationSettingsSection?.querySelector<HTMLElement>('[data-notification-settings-status]');
const notificationTopicInputs = [...(notificationSettingsSection?.querySelectorAll<HTMLInputElement>('[data-notification-topic]') || [])];
let notificationSettingsSaveTimer: number | undefined;

function normalizeNotificationTopics(value: unknown): NotificationTopics {
  const input = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const pick = (key: keyof NotificationTopics) => typeof input[key] === 'boolean' ? input[key] as boolean : true;
  return { comments: pick('comments'), replies: pick('replies'), likes: pick('likes'), saves: pick('saves'), reads: pick('reads'), newPosts: pick('newPosts'), follows: pick('follows') };
}

function setNotificationSettingsStatus(message: string) {
  if (notificationSettingsStatus) notificationSettingsStatus.textContent = message;
}

function syncNotificationSettingsForm(recordValue: Record<string, unknown>) {
  if (!notificationSettingsSection) return;
  const topics = normalizeNotificationTopics(recordValue.notifications);
  for (const input of notificationTopicInputs) {
    const key = input.dataset.notificationTopic as keyof NotificationTopics | undefined;
    if (key && NOTIFICATION_TOPIC_KEYS.includes(key)) input.checked = topics[key];
  }
}

function readNotificationTopicsForm(): NotificationTopics {
  const topics = normalizeNotificationTopics(undefined);
  for (const input of notificationTopicInputs) {
    const key = input.dataset.notificationTopic as keyof NotificationTopics | undefined;
    if (key && NOTIFICATION_TOPIC_KEYS.includes(key)) topics[key] = input.checked;
  }
  return topics;
}

if (notificationSettingsSection && notificationTopicInputs.length) {
  notificationTopicInputs.forEach((input) => {
    input.addEventListener('change', () => {
      const did = session?.did;
      if (!did) return;
      window.clearTimeout(notificationSettingsSaveTimer);
      notificationSettingsSaveTimer = window.setTimeout(() => {
        void (async () => {
          if (session?.did !== did) return;
          const topics = readNotificationTopicsForm();
          setNotificationSettingsStatus('Saving your notification settings…');
          try {
            await writePreferencesRecord(did, () => ({ notifications: topics }));
            if (session?.did !== did) return;
            setNotificationSettingsStatus('Notification settings saved.');
          } catch (error) {
            setNotificationSettingsStatus(errorMessage(error));
          }
        })();
      }, 500);
    });
  });
}

async function loadReaderPreferences(did: string) {
  if (readerPreferencesDid === did) return;
  try {
    const value = await fetchPreferencesRecord(did);
    if (session?.did !== did) return;
    readerPreferencesDid = did;
    if (preferencesRecordDid !== did) {
      preferencesRecordDid = did;
      preferencesRecordValue = value;
    }
    window.coffeeAndCodePreferences?.apply(preferencesRecordValue);
    syncPreferencesForm();
    syncNotificationSettingsForm(preferencesRecordValue);
  } catch (error) {
    setPreferencesStatus(errorMessage(error));
    setNotificationSettingsStatus(errorMessage(error));
  }
}

window.coffeeAndCodeAuth = {
  getDid: async () => {
    await oauthReady;
    return session?.did;
  },
  fetchSiteApi: async (input, init = {}) => {
    await oauthReady;
    return siteApiFetch(input, init);
  },
  getNotificationsReadAt: async () => {
    await oauthReady;
    const marker = await readNotificationsMarker();
    return marker.lastRead;
  },
  markNotificationsRead: async () => {
    await oauthReady;
    const activeSession = requireSession();
    const marker = await readNotificationsMarker();
    const lastRead = new Date().toISOString();
    const record = { $type: 'cc.coffeencode.notifications.read', lastRead };
    if (marker.exists) {
      await repoRequest('com.atproto.repo.putRecord', {
        repo: activeSession.did,
        collection: 'cc.coffeencode.notifications.read',
        rkey: 'self',
        record,
      });
    } else {
      await repoRequest('com.atproto.repo.createRecord', {
        repo: activeSession.did,
        collection: 'cc.coffeencode.notifications.read',
        rkey: 'self',
        record,
      });
    }
    return lastRead;
  },
  getFeedSkeleton: async (cursor) => {
    await oauthReady;
    if (!session) return undefined;
    const query = new URLSearchParams({
      feed: 'at://did:plc:z7hzwpuv5ytin56wecfxa4mx/app.bsky.feed.generator/following',
      limit: '20',
    });
    if (cursor) query.set('cursor', cursor);
    const response = await session.fetchHandler(`/xrpc/app.bsky.feed.getFeedSkeleton?${query.toString()}`, {
      headers: {
        Accept: 'application/json',
        'atproto-proxy': 'did:web:feed.coffeencode.cc#bsky_fg',
      },
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new Error('Your sign-in needs feed access. Sign out and sign in again to approve the updated access, then reload this page.');
      }
      throw new Error('Your personalized feed could not be loaded. Please try again shortly.');
    }
    return await response.json();
  },
  blockUser: async (did: string, alsoOnBluesky: boolean) => {
    await oauthReady;
    await blockUser(did, alsoOnBluesky);
  },
  unblockUser: async (did: string) => {
    await oauthReady;
    await unblockUser(did);
  },
  createComment: async (record: { subject: { uri: string }; reply?: { parent: { uri: string } }; text: string; createdAt: string }) => {
    await oauthReady;
    const activeSession = requireSession();
    await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: 'cc.coffeencode.comment',
      record: { $type: 'cc.coffeencode.comment', ...record },
    });
  },
  editComment: async (uri: string, record: { subject: { uri: string }; reply?: { parent: { uri: string } }; text: string; createdAt: string }) => {
    await oauthReady;
    const activeSession = requireSession();
    const match = uri.match(/^at:\/\/(did:[^/]+)\/([^/]+)\/([^/]+)$/);
    if (!match || match[1] !== activeSession.did || match[2] !== 'cc.coffeencode.comment') {
      throw new Error('You can only edit your own comments.');
    }
    await repoRequest('com.atproto.repo.putRecord', {
      repo: activeSession.did,
      collection: match[2],
      rkey: match[3],
      record: { $type: 'cc.coffeencode.comment', ...record },
    });
  },
  deleteComment: async (uri: string) => {
    await oauthReady;
    const activeSession = requireSession();
    const match = uri.match(/^at:\/\/(did:[^/]+)\/([^/]+)\/([^/]+)$/);
    if (!match || match[1] !== activeSession.did || match[2] !== 'cc.coffeencode.comment') {
      throw new Error('You can only delete your own comments.');
    }
    await repoRequest('com.atproto.repo.deleteRecord', { repo: activeSession.did, collection: match[2], rkey: match[3] });
  },
  toggleCommentLike: async (commentUri: string, isLiked: boolean, likeRkey?: string, likeCollection?: string) => {
    await oauthReady;
    const activeSession = requireSession();
    const collection = likeCollection === LEGACY_COMMENT_LIKE_COLLECTION ? LEGACY_COMMENT_LIKE_COLLECTION : LINK_COLLECTION;
    if (!/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/cc\.coffeencode\.comment\/[a-zA-Z0-9._~:-]+$/.test(commentUri)) {
      throw new Error('This comment link is invalid.');
    }
    if (isLiked) {
      let rkey = likeRkey;
      let recordCollection = collection;
      if (!rkey || !/^[a-zA-Z0-9._~:-]+$/.test(rkey)) {
        const records = await listOwnRepoCollection(recordCollection, activeSession.did);
        const found = records.find((record) => {
          const subject = record.value.subject;
          return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
            && (subject as { uri?: unknown }).uri === commentUri;
        });
        rkey = found ? recordKeyFromUri(found.uri) : undefined;
      }
      if (!rkey) {
        // A like created before the migration lives in the legacy collection.
        // Look there before giving up so declining the migration dialog does not
        // trap the reader in a permanently liked state.
        const legacyRecords = await listOwnRepoCollection(LEGACY_COMMENT_LIKE_COLLECTION, activeSession.did);
        const found = legacyRecords.find((record) => {
          const subject = record.value.subject;
          return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
            && (subject as { uri?: unknown }).uri === commentUri;
        });
        if (found) {
          rkey = recordKeyFromUri(found.uri);
          recordCollection = LEGACY_COMMENT_LIKE_COLLECTION;
        }
      }
      if (!rkey) throw new Error('Could not find your comment-like record. Refresh the comments and try again.');
      try {
        await repoRequest('com.atproto.repo.deleteRecord', { repo: activeSession.did, collection: recordCollection, rkey });
      } catch (error) {
        let removed = false;
        for (const candidateCollection of [LINK_COLLECTION, LEGACY_COMMENT_LIKE_COLLECTION]) {
          const records = await listOwnRepoCollection(candidateCollection, activeSession.did).catch(() => []);
          const found = records.find((record) => {
            const subject = record.value.subject;
            return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
              && (subject as { uri?: unknown }).uri === commentUri;
          });
          if (!found) continue;
          await repoRequest('com.atproto.repo.deleteRecord', {
            repo: activeSession.did,
            collection: candidateCollection,
            rkey: recordKeyFromUri(found.uri),
          });
          removed = true;
          break;
        }
        if (!removed) throw error;
      }
      return undefined;
    }
    const rkey = await recordKey(commentUri, 'comment');
    const response = await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: LINK_COLLECTION,
      rkey,
      record: { $type: LINK_COLLECTION, subject: { uri: commentUri }, createdAt: new Date().toISOString() },
    });
    const result = await response.json() as { uri?: string };
    const match = result.uri?.match(/^at:\/\/[^/]+\/cc\.coffeencode\.link\/([a-zA-Z0-9._~:-]+)$/);
    if (match?.[1] !== rkey) throw new Error('Your like was created, but its record key could not be confirmed. Refresh the comments before changing it.');
    return rkey;
  },
  createForumPost: async (forumUri: string, title: string, content: string, tags: string[], images: ForumImageInput[]) => {
    await oauthReady;
    const activeSession = requireSession();
    const uploadedImages = await uploadForumImages(images, activeSession);
    await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: 'cc.coffeencode.forum.post',
      record: {
        $type: 'cc.coffeencode.forum.post',
        forum: forumUri,
        title: title.trim(),
        content,
        ...(tags.length ? { tags } : {}),
        ...(uploadedImages.length ? { images: uploadedImages } : {}),
        createdAt: new Date().toISOString(),
      },
    });
  },
  createForumReply: async (root: ForumStrongRef, parent: ForumStrongRef, content: string, images: ForumImageInput[]) => {
    await oauthReady;
    const activeSession = requireSession();
    const uploadedImages = await uploadForumImages(images, activeSession);
    await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: 'cc.coffeencode.forum.reply',
      record: {
        $type: 'cc.coffeencode.forum.reply',
        root,
        parent,
        content,
        ...(uploadedImages.length ? { images: uploadedImages } : {}),
        createdAt: new Date().toISOString(),
      },
    });
  },
  getForumVotes: async (subjectUris: string[]) => {
    await oauthReady;
    const activeSession = requireSession();
    const subjects = new Set(subjectUris);
    const current: Record<string, 'up' | 'down'> = {};
    for (const vote of await listOwnForumVotes(activeSession)) {
      if (subjects.has(vote.subjectUri)) current[vote.subjectUri] = vote.direction;
    }
    return current;
  },
  setForumVote: async (subject: ForumStrongRef, direction: 'up' | 'down' | undefined) => {
    await oauthReady;
    const activeSession = requireSession();
    const votes = (await listOwnForumVotes(activeSession)).filter((vote) => vote.subjectUri === subject.uri);
    const latest = votes[votes.length - 1];
    for (const vote of votes) {
      if (!direction || vote.rkey !== latest?.rkey) {
        await repoRequest('com.atproto.repo.deleteRecord', {
          repo: activeSession.did,
          collection: 'cc.coffeencode.forum.vote',
          rkey: vote.rkey,
        });
      }
    }
    if (!direction) return;
    const record = {
      $type: 'cc.coffeencode.forum.vote',
      subject,
      direction,
      createdAt: new Date().toISOString(),
    };
    if (latest) {
      await repoRequest('com.atproto.repo.putRecord', {
        repo: activeSession.did,
        collection: 'cc.coffeencode.forum.vote',
        rkey: latest.rkey,
        record,
      });
    } else {
      await repoRequest('com.atproto.repo.createRecord', {
        repo: activeSession.did,
        collection: 'cc.coffeencode.forum.vote',
        record,
      });
    }
  },
  createForumModeration: async (forumUri: string, subject: ForumStrongRef, action: string, moderators: string[]) => {
    await oauthReady;
    const activeSession = requireSession();
    if (!moderators.some((did) => did.toLowerCase() === activeSession.did.toLowerCase())) {
      throw new Error('Your account is not a moderator of this forum.');
    }
    await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: 'cc.coffeencode.forum.moderation',
      record: {
        $type: 'cc.coffeencode.forum.moderation',
        forum: forumUri,
        subject,
        action,
        createdAt: new Date().toISOString(),
      },
    });
  },
  getLists: async () => {
    await oauthReady;
    const activeSession = requireSession();
    return listOwnLists(activeSession.did);
  },
  createList: async (input: ListInput) => {
    await oauthReady;
    const activeSession = requireSession();
    const title = input.title.trim();
    const about = input.about?.trim() || '';
    const icon = input.icon?.trim() || '';
    validateListFields(title, about, icon);
    const createdAt = new Date().toISOString();
    if (input.visibility === 'private') {
      if (!spacesClientEnabled()) throw new Error('Private lists are only available on the Spaces version of Coffee & Code.');
      try {
        const result = await createPrivateList(activeSession, {
          title,
          ...(about ? { about } : {}),
          ...(icon ? { icon } : {}),
          createdAt,
        });
        if (typeof result.uri !== 'string') throw new Error('The account provider did not return the new private list URI.');
        return result.uri;
      } catch (error) {
        throw privateListsAccessError('create a list in', error);
      }
    }
    const response = await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: listCollection,
      rkey: createTid(),
      record: {
        $type: listCollection,
        title,
        ...(about ? { about } : {}),
        ...(icon ? { icon } : {}),
        createdAt,
      },
    });
    const result = await response.json() as { uri?: string };
    if (typeof result.uri !== 'string') throw new Error('The account provider did not return the new list URI.');
    return result.uri;
  },
  updateList: async (listUri: string, input: ListInput) => {
    await oauthReady;
    const activeSession = requireSession();
    const target = ownListTarget(listUri, activeSession.did);
    const title = input.title.trim();
    const about = input.about?.trim() || '';
    const icon = input.icon?.trim() || '';
    validateListFields(title, about, icon);
    const updatedAt = new Date().toISOString();
    if (target.visibility === 'private') {
      try {
        const existing = await getPrivateList(activeSession, target.rkey);
        if (!existing) throw new Error('missing-private-list');
        await putPrivateList(activeSession, target.rkey, {
          title,
          ...(about ? { about } : {}),
          ...(icon ? { icon } : {}),
          ...(existing.value.image ? { image: existing.value.image } : {}),
          createdAt: existing.value.createdAt,
          updatedAt,
        });
        return;
      } catch (error) {
        if (error instanceof Error && error.message === 'missing-private-list') {
          throw new Error('That private list could not be found.');
        }
        throw privateListsAccessError('update a list in', error);
      }
    }
    const rkey = target.rkey;
    // Preserve createdAt and any fields other tools may have written.
    const getQuery = new URLSearchParams({ repo: activeSession.did, collection: listCollection, rkey });
    const existing = await repoRequest(`com.atproto.repo.getRecord?${getQuery}`)
      .then((response) => response.json() as Promise<{ value?: Record<string, unknown> }>)
      .then((data) => data.value || {})
      .catch(() => ({} as Record<string, unknown>));
    const createdAt = typeof existing.createdAt === 'string' ? existing.createdAt : new Date().toISOString();
    const record: Record<string, unknown> = {
      ...existing,
      $type: listCollection,
      title,
      createdAt,
      updatedAt,
    };
    if (about) record.about = about; else delete record.about;
    if (icon) record.icon = icon; else delete record.icon;
    await repoRequest('com.atproto.repo.putRecord', {
      repo: activeSession.did,
      collection: listCollection,
      rkey,
      record,
    });
  },
  deleteList: async (listUri: string) => {
    await oauthReady;
    const activeSession = requireSession();
    const target = ownListTarget(listUri, activeSession.did);
    if (target.visibility === 'private') {
      try {
        const items = (await listOwnPrivateListItems(activeSession.did)).filter((item) => item.list === listUri);
        for (const item of items) {
          await deletePrivateListItem(activeSession, item.rkey);
        }
        await deletePrivateList(activeSession, target.rkey);
        return;
      } catch (error) {
        throw privateListsAccessError('delete a list from', error);
      }
    }
    const items = (await listOwnListItems(activeSession.did)).filter((item) => item.list === listUri);
    for (const item of items) {
      await repoRequest('com.atproto.repo.deleteRecord', {
        repo: activeSession.did,
        collection: item.collection,
        rkey: item.rkey,
      });
    }
    await repoRequest('com.atproto.repo.deleteRecord', {
      repo: activeSession.did,
      collection: listCollection,
      rkey: target.rkey,
    });
  },
  getListsWithMembership: async (documentUri: string) => {
    await oauthReady;
    const activeSession = requireSession();
    const [lists, items] = await Promise.all([
      listOwnLists(activeSession.did),
      listOwnListItems(activeSession.did),
    ]);
    const membership = new Set(items.filter((item) => item.document === documentUri).map((item) => item.list));
    return lists.map((list) => ({ ...list, inList: membership.has(list.uri) }));
  },
  setListItem: async (listUri: string, documentUri: string, inList: boolean) => {
    await oauthReady;
    const activeSession = requireSession();
    const target = ownListTarget(listUri, activeSession.did);
    if (!documentUri.startsWith('at://') || !documentUri.includes('/site.standard.document/')) {
      throw new Error('Only stories can be added to a list.');
    }
    const rkey = await listItemKey(listUri, documentUri);
    if (target.visibility === 'private') {
      try {
        if (!inList) {
          await deletePrivateListItem(activeSession, rkey);
          return;
        }
        await putPrivateListItem(activeSession, rkey, {
          list: listUri,
          document: documentUri,
          createdAt: new Date().toISOString(),
        });
        return;
      } catch (error) {
        throw privateListsAccessError(inList ? 'add a story to' : 'remove a story from', error);
      }
    }
    if (!inList) {
      await repoRequest('com.atproto.repo.deleteRecord', {
        repo: activeSession.did,
        collection: listItemCollection,
        rkey,
      }).catch(() => undefined);
      return;
    }
    await repoRequest('com.atproto.repo.createRecord', {
      repo: activeSession.did,
      collection: listItemCollection,
      rkey,
      record: {
        $type: listItemCollection,
        list: listUri,
        document: documentUri,
        createdAt: new Date().toISOString(),
      },
    });
  },
};
window.dispatchEvent(new Event('coffee-and-code-auth-ready'));

const blockDialog = document.querySelector<HTMLDialogElement>('[data-block-dialog]');
const blockDialogTitle = blockDialog?.querySelector<HTMLElement>('[data-block-dialog-title]');
const blockDialogStatus = blockDialog?.querySelector<HTMLElement>('[data-block-dialog-status]');
const blockOnBluesky = blockDialog?.querySelector<HTMLInputElement>('[data-block-on-bluesky]');
const confirmBlockButton = blockDialog?.querySelector<HTMLButtonElement>('[data-confirm-block]');

document.addEventListener('click', async (event) => {
  const button = event.target instanceof Element
    ? event.target.closest<HTMLButtonElement>('[data-block-user-did]')
    : null;
  if (!button) return;
  event.preventDefault();
  await oauthReady;
  if (!session) {
    const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
    return;
  }
  if (!blockDialog || !validBlockDid(button.dataset.blockUserDid)) return;
  blockDialog.dataset.blockDid = button.dataset.blockUserDid;
  if (blockDialogTitle) blockDialogTitle.textContent = `Block ${button.dataset.blockUserName || button.dataset.blockUserDid}?`;
  if (blockDialogStatus) blockDialogStatus.textContent = '';
  if (blockOnBluesky) blockOnBluesky.checked = false;
  blockDialog.showModal();
});

blockDialog?.querySelector('[data-cancel-block]')?.addEventListener('click', () => blockDialog.close());
confirmBlockButton?.addEventListener('click', async () => {
  const did = blockDialog?.dataset.blockDid;
  if (!did || !blockDialogStatus) return;
  confirmBlockButton.disabled = true;
  if (blockDialogStatus) blockDialogStatus.textContent = 'Saving your block…';
  try {
    await window.coffeeAndCodeAuth?.blockUser(did, Boolean(blockOnBluesky?.checked));
    if (blockDialogStatus) blockDialogStatus.textContent = 'Account blocked.';
    blockDialog?.close();
    if (accountPage) await renderBlockManager(session?.did || '');
  } catch (error) {
    blockDialogStatus.textContent = errorMessage(error);
  } finally {
    confirmBlockButton.disabled = false;
  }
});

async function uploadForumImages(images: ForumImageInput[], activeSession: AuthSession) {
  if (images.length > 10) throw new Error('A forum post can contain at most 10 images.');
  const allowedTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const uploaded = [];
  for (const { file, alt } of images) {
    if (!allowedTypes.has(file.type) || file.size > 2_000_000) {
      throw new Error('Forum images must be PNG, JPEG, WebP, or GIF files no larger than 2 MB.');
    }
    if (!alt.trim() || alt.trim().length > 1000) {
      throw new Error('Add alt text of no more than 1,000 characters for each image.');
    }
    const response = await activeSession.fetchHandler('/xrpc/com.atproto.repo.uploadBlob', {
      method: 'POST',
      headers: { 'Content-Type': file.type },
      body: file,
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => undefined) as { error?: string; message?: string } | undefined;
      const detail = [payload?.error, payload?.message].filter(Boolean).join(': ');
      throw new Error(detail || `Image upload failed (${response.status}).`);
    }
    const payload = await response.json() as { blob?: unknown };
    if (!payload.blob || typeof payload.blob !== 'object') {
      throw new Error('The account provider did not return the uploaded image blob.');
    }
    uploaded.push({
      $type: 'cc.coffeencode.forum.defs#image',
      image: payload.blob,
      alt: alt.trim(),
    });
  }
  return uploaded;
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
    await startOAuthSignIn(`https://${provider}`, button, true);
    providerButtons.forEach((b) => { b.disabled = false; });
    button.setAttribute('aria-expanded', 'false');
  });
});

// "Add account" links land on /auth?state=add — retitle the card and reveal
// the free-form handle form (providers still work for adding accounts too).
const authPageParams = new URLSearchParams(window.location.search);
if (window.location.pathname === '/auth' && authPageParams.get('state') === 'waiting') {
  // Landing back on ?state=waiting (e.g. browser Back) shouldn't leave the
  // card stuck on the waiting screen — nothing is actually in flight.
  setAuthUrlState(undefined);
}
if (window.location.pathname === '/auth' && (authPageParams.get('state') === 'add' || authPageParams.has('add'))) {
  const heading = authOptions?.querySelector<HTMLElement>('.auth-card__heading');
  if (heading) heading.textContent = 'Add an account';
  providerButtons.find((b) => !b.dataset.provider)?.click();
}

// Resolving the PDS and building the authorization URL can take a few seconds
// before the redirect actually fires — swap the card for a waiting state and
// mark the URL so the pause reads as intentional.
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

authWaitingCancel?.addEventListener('click', hideAuthWaiting);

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
        ...(driveServiceMode ? { session: false } : {}),
        ...(googleSignupDraft.avatarData ? { avatarData: googleSignupDraft.avatarData } : {}),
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
  try {
    if (driveServiceMode) {
      const coffeeProvider = isService || /^https:\/\/account\.coffeencode\.cc\/?$/i.test(target);
      window.location.assign(driveHandoffUrl(coffeeProvider ? { provider: 'coffee' } : { handle: target }).toString());
      return;
    }
    // A bare service URL has no handle to check author status against.
    const scope = isService ? memberScope : await requestedScope(target);
    const activeClient = client;
    if (!activeClient) throw initializationError || new Error('OAuth client is unavailable.');
    const returnPath = safeReturnPath(new URLSearchParams(window.location.search).get('returnTo'));
    await activeClient.signInRedirect(target, { state: returnPath, scope });
  } catch (error) {
    hideAuthWaiting();
    showAuthError(errorMessage(error));
    if (submit) submit.removeAttribute('aria-busy');
  }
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
    await startOAuthSignIn(handle);
    if (submit) {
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

signoutButton?.addEventListener('click', async () => {
  await oauthReady;
  if (!session) return;
  const signedOutDid = session.did;
  signoutButton.disabled = true;
  try {
    await session.signOut();
    clearSiteCapability(signedOutDid);
    forgetAccount(signedOutDid);
    setLastAuthMethod(undefined);
    const returnTo = safeReturnPath(`${window.location.pathname}${window.location.search}${window.location.hash}`);
    window.location.assign(`/auth?state=signed-out&returnTo=${encodeURIComponent(returnTo)}`);
  } catch (error) {
    showAuthError(`Could not sign out: ${errorMessage(error)}`);
    signoutButton.disabled = false;
  }
});

function requireSession() {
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
      challengeId?: unknown; collection?: unknown; rkey?: unknown; field?: unknown; marker?: unknown;
    } | null;
    if (!challengeResponse.ok || typeof challenge?.challengeId !== 'string' || challenge?.collection !== PREFERENCES_COLLECTION
      || challenge?.rkey !== PREFERENCES_RKEY || challenge?.field !== 'updatedAt' || typeof challenge?.marker !== 'string') {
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
        body: JSON.stringify({ did, challengeId: challenge.challengeId }),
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

async function siteApiFetch(input: RequestInfo | URL, init: RequestInit = {}, retry = true): Promise<Response> {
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

async function repoRequest(path: string, body?: unknown) {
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

async function readNotificationsMarker() {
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

  const fillList = (list: HTMLUListElement, items: NotificationItem[]) => {
    const fragment = document.createDocumentFragment();
    items.forEach((item) => {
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

      if (item.actorAvatar) {
        const avatar = document.createElement('img');
        avatar.className = 'notification-item__avatar';
        avatar.src = item.actorAvatar;
        avatar.alt = '';
        avatar.width = 40;
        avatar.height = 40;
        avatar.loading = 'lazy';
        row.appendChild(avatar);
      } else {
        const placeholder = document.createElement('span');
        placeholder.className = 'notification-item__avatar notification-item__avatar--placeholder';
        placeholder.setAttribute('aria-hidden', 'true');
        placeholder.innerHTML = '<i class="fa-solid fa-user"></i>';
        row.appendChild(placeholder);
      }

      const content = document.createElement('div');
      content.className = 'notification-item__content';
      const summary = document.createElement('p');
      summary.className = 'notification-item__summary';
      const actor = document.createElement('a');
      actor.href = `/user/${encodeURIComponent(item.actorDid)}`;
      actor.className = 'notification-item__actor';
      actor.textContent = item.actorName || item.actorHandle || item.actorDid;
      summary.appendChild(actor);
      const story = document.createElement('a');
      story.className = 'notification-item__story';
      story.href = item.documentPath.startsWith('/') && !item.documentPath.startsWith('//') ? item.documentPath : '/';
      story.textContent = item.documentTitle || 'a story';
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
      fragment.appendChild(row);
    });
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

async function recordKey(document: string, prefix = 'post') {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(document));
  return `${prefix}-${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

async function getOwnRecords(document: string, did: string) {
  // Reaction state is public AT Protocol data. Keep this proof-free so older
  // sign-in sessions can still use story interactions; private site APIs use
  // siteApiFetch instead.
  const response = await fetch(`/api/reactions?subject=${encodeURIComponent(document)}&did=${encodeURIComponent(did)}`, { cache: 'no-store' });
  if (!response.ok) throw new Error('Could not load your reaction state.');
  return await response.json() as { liked: boolean; disliked: boolean; recommended: boolean; saved: boolean; likeCollection?: string; likeRkey?: string; saveCollection?: string; saveRkey?: string };
}

type OwnRepoRecord = { uri: string; value: Record<string, unknown> };

async function findOwnRepoRecord(collection: string, field: string, target: string, did: string): Promise<OwnRepoRecord | undefined> {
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

function recordKeyFromUri(uri: string) {
  const match = uri.match(/^at:\/\/[^/]+\/[^/]+\/([a-zA-Z0-9._~:-]+)$/);
  if (!match) throw new Error('The account provider returned an invalid repository record URI.');
  return match[1];
}

type LegacyMigrationRecord = OwnRepoRecord & {
  collection: string;
  rkey: string;
  target: string;
  createdAt: string;
  deleted?: boolean;
  copied?: boolean;
};
type LegacyMigrationGroup = {
  target: string;
  kind: 'like' | 'save' | 'block' | 'view' | 'dictionary' | 'follow';
  records: LegacyMigrationRecord[];
  hasNewRecord: boolean;
};

async function listOwnRepoCollection(collection: string, did: string): Promise<OwnRepoRecord[]> {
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

function legacyMigrationTarget(collection: string, value: Record<string, unknown>) {
  const subject = value.subject;
  if (collection === LEGACY_BLOCK_COLLECTION) {
    return typeof subject === 'string' && validBlockDid(subject) ? subject : undefined;
  }
  if (collection === LEGACY_DICTIONARY_COLLECTION) {
    // The dictionary is a singleton record rather than a per-target record, so
    // every entry in the retired collection groups under one migration unit.
    return 'self';
  }
  if (collection === LEGACY_AUTHOR_FOLLOW_COLLECTION) {
    return typeof subject === 'string' && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(subject) ? subject : undefined;
  }
  const subjectUri = typeof subject === 'object' && subject !== null && !Array.isArray(subject)
    ? (subject as { uri?: unknown }).uri
    : subject;
  const targetObject = typeof value.target === 'object' && value.target !== null && !Array.isArray(value.target)
    ? (value.target as { document?: unknown }).document
    : undefined;
  const target = collection === LEGACY_COMMENT_LIKE_COLLECTION
    ? subjectUri
    : typeof value.document === 'string' ? value.document : typeof targetObject === 'string' ? targetObject : subjectUri;
  return typeof target === 'string'
    && target.length <= 2048
    && /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9._:-]+\/[a-zA-Z0-9._~:-]+$/.test(target)
    ? target
    : undefined;
}

async function scanLexiconMigration(did: string): Promise<LegacyMigrationGroup[]> {
  // Scan the retired collections first: the current collections only need
  // reading for kinds that actually have legacy records, so a fully migrated
  // repo costs one quick round of mostly-empty listings.
  const legacyCollections = await Promise.all(
    LEGACY_MIGRATION_COLLECTIONS.map((collection) => listOwnRepoCollection(collection, did).catch(() => [])),
  );
  const legacyIndex = new Map<string, number>(LEGACY_MIGRATION_COLLECTIONS.map((collection, index) => [collection, index]));
  const hasLegacy = (collection: string) => (legacyCollections[legacyIndex.get(collection) ?? 0] || []).length > 0;

  // Older OAuth sessions cannot necessarily read the new collections yet. Treat
  // them as empty so the migration prompt can still appear and ask the user to
  // migrate; the write itself will give a clear re-sign-in error if needed.
  const emptyScan: never[] = [];
  const [newLinks, newSaves, newBlocks, newViews, newDictionary, newFollows] = await Promise.all([
    hasLegacy(LEGACY_COMMENT_LIKE_COLLECTION) || hasLegacy(LEGACY_POST_LIKE_COLLECTION)
      ? listOwnRepoCollection(LINK_COLLECTION, did).catch(() => []) : Promise.resolve(emptyScan),
    hasLegacy(LEGACY_SAVE_COLLECTION) ? listOwnRepoCollection(SAVE_COLLECTION, did).catch(() => []) : Promise.resolve(emptyScan),
    hasLegacy(LEGACY_BLOCK_COLLECTION) ? listOwnRepoCollection(blockCollection, did).catch(() => []) : Promise.resolve(emptyScan),
    hasLegacy(LEGACY_VIEW_COLLECTION) ? listOwnRepoCollection(VIEW_COLLECTION, did).catch(() => []) : Promise.resolve(emptyScan),
    hasLegacy(LEGACY_DICTIONARY_COLLECTION) ? listOwnRepoCollection(DICTIONARY_COLLECTION, did).catch(() => []) : Promise.resolve(emptyScan),
    hasLegacy(LEGACY_AUTHOR_FOLLOW_COLLECTION) ? listOwnRepoCollection(FOLLOW_COLLECTION, did).catch(() => []) : Promise.resolve(emptyScan),
  ]);
  const newLinkTargets = new Set(newLinks.map((record) => {
    const subject = record.value.subject;
    return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
      ? (subject as { uri?: unknown }).uri
      : undefined;
  }).filter((uri): uri is string => typeof uri === 'string'));
  const newSaveTargets = new Set(newSaves.map((record) => {
    const target = record.value.target;
    return typeof target === 'object' && target !== null && !Array.isArray(target)
      ? (target as { document?: unknown }).document
      : undefined;
  }).filter((uri): uri is string => typeof uri === 'string'));
  const newBlockSubjects = new Set(newBlocks.map((record) => record.value.subject)
    .filter((subject): subject is string => typeof subject === 'string'));
  const newAuthorFollowSubjects = new Set(newFollows.map((record) =>
    record.value.type === 'author' && typeof record.value.subject === 'string' ? record.value.subject : undefined)
    .filter((subject): subject is string => typeof subject === 'string'));
  // Copied views keep the legacy record's document and createdAt, which makes
  // migration retries idempotent even though copies get fresh server TIDs.
  const newViewKeys = new Set(newViews.map((record) => `${record.value.document}|${record.value.createdAt}`));
  const groups = new Map<string, LegacyMigrationGroup>();
  legacyCollections.forEach((records, index) => {
    const collection = LEGACY_MIGRATION_COLLECTIONS[index];
    const kind = collection === LEGACY_SAVE_COLLECTION ? 'save'
      : collection === LEGACY_BLOCK_COLLECTION ? 'block'
      : collection === LEGACY_VIEW_COLLECTION ? 'view'
      : collection === LEGACY_DICTIONARY_COLLECTION ? 'dictionary'
      : collection === LEGACY_AUTHOR_FOLLOW_COLLECTION ? 'follow'
      : 'like';
    for (const record of records) {
      const target = legacyMigrationTarget(collection, record.value);
      if (!target) continue;
      let rkey: string;
      try { rkey = recordKeyFromUri(record.uri); }
      catch { continue; }
      const createdAt = typeof record.value.createdAt === 'string' && Number.isFinite(Date.parse(record.value.createdAt))
        ? record.value.createdAt
        : new Date().toISOString();
      const key = `${kind}:${target}`;
      let group = groups.get(key);
      if (!group) {
        group = {
          target,
          kind,
          records: [],
          hasNewRecord: kind === 'save' ? newSaveTargets.has(target)
            : kind === 'block' ? newBlockSubjects.has(target)
            : kind === 'follow' ? newAuthorFollowSubjects.has(target)
            : kind === 'dictionary' ? newDictionary.length > 0
            : kind === 'view' ? false
            : newLinkTargets.has(target),
        };
        groups.set(key, group);
      }
      const copied = kind === 'view' && newViewKeys.has(`${record.value.document}|${record.value.createdAt}`);
      group.records.push({ ...record, collection, rkey, target, createdAt, ...(copied ? { copied: true } : {}) });
    }
  });
  return [...groups.values()].filter((group) => group.records.length);
}

async function deletePostLikeRecord(did: string, documentUri: string, collection: string, rkey: string) {
  try {
    await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection, rkey });
    return;
  } catch (error) {
    // Constellation can lag or omit the legacy record key. Fall back to the
    // repository itself so an unmigrated like remains removable.
    for (const legacyCollection of [LEGACY_POST_LIKE_COLLECTION]) {
      const legacyRecords = await listOwnRepoCollection(legacyCollection, did).catch(() => []);
      const legacy = legacyRecords.find((record) => record.value.document === documentUri
        || (typeof record.value.subject === 'object' && record.value.subject !== null && !Array.isArray(record.value.subject)
          && (record.value.subject as { uri?: unknown }).uri === documentUri));
      if (!legacy) continue;
      await repoRequest('com.atproto.repo.deleteRecord', {
        repo: did,
        collection: legacyCollection,
        rkey: recordKeyFromUri(legacy.uri),
      });
      return;
    }
    throw error;
  }
}

async function deleteSaveRecord(did: string, documentUri: string, rkey: string) {
  let newError: unknown;
  let removedNew = false;
  try {
    await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection: SAVE_COLLECTION, rkey });
    removedNew = true;
  } catch (error) {
    // The save may be an unmigrated legacy interact.save record, whose rkey is
    // a TID rather than the deterministic key new saves use.
    newError = error;
  }
  // Remove a legacy duplicate too when one exists: unmigrated accounts can
  // hold both records for the same story until the migration runs.
  const legacyRecords = await listOwnRepoCollection(LEGACY_SAVE_COLLECTION, did).catch(() => []);
  const legacy = legacyRecords.find((record) => record.value.document === documentUri);
  if (legacy) {
    await repoRequest('com.atproto.repo.deleteRecord', {
      repo: did,
      collection: LEGACY_SAVE_COLLECTION,
      rkey: recordKeyFromUri(legacy.uri),
    });
    return;
  }
  if (!removedNew) throw newError;
}

async function migrateLegacyLinkRecords(groups: LegacyMigrationGroup[], did: string) {
  // Migrate every group even when one fails: the groups array is mutated with
  // per-record progress, so a retry picks up exactly where this run stopped.
  let firstError: unknown;

  // Views are high-volume event records: copy every legacy record into the new
  // collection (preserving createdAt so retries recognize the copy) with atomic
  // batched writes instead of thousands of sequential round trips. All copies
  // are created before any legacy record is deleted, so an interrupted run is
  // always recoverable by scanning for the document|createdAt pairs again.
  const viewRecords = groups.filter((group) => group.kind === 'view').flatMap((group) => group.records);
  const chunksOf = <T,>(items: T[], size: number) => {
    const chunks: T[][] = [];
    for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
    return chunks;
  };
  for (const chunk of chunksOf(viewRecords.filter((record) => !record.copied), 100)) {
    try {
      await repoRequest('com.atproto.repo.applyWrites', {
        repo: did,
        writes: chunk.map((record) => ({
          $type: 'com.atproto.repo.applyWrites#create',
          collection: VIEW_COLLECTION,
          value: {
            $type: VIEW_COLLECTION,
            document: record.target,
            createdAt: record.createdAt,
            ...(Number.isInteger(record.value.progress) ? { progress: record.value.progress } : {}),
            ...(Number.isInteger(record.value.scrollY) ? { scrollY: record.value.scrollY } : {}),
            ...(typeof record.value.completed === 'boolean' ? { completed: record.value.completed } : {}),
          },
        })),
      });
      for (const record of chunk) record.copied = true;
    } catch (error) {
      if (!firstError) firstError = error;
      break;
    }
  }
  if (!firstError) {
    for (const chunk of chunksOf(viewRecords.filter((record) => !record.deleted), 100)) {
      try {
        await repoRequest('com.atproto.repo.applyWrites', {
          repo: did,
          writes: chunk.map((record) => ({
            $type: 'com.atproto.repo.applyWrites#delete',
            collection: record.collection,
            rkey: record.rkey,
          })),
        });
        for (const record of chunk) record.deleted = true;
      } catch (error) {
        if (!firstError) firstError = error;
        break;
      }
    }
  }

  for (const group of groups) {
    if (group.kind === 'view') continue;
    try {
      if (!group.hasNewRecord) {
        const createdAt = group.records.map((record) => record.createdAt).sort()[0] || new Date().toISOString();
        const collection = group.kind === 'save' ? SAVE_COLLECTION
          : group.kind === 'block' ? blockCollection
          : group.kind === 'dictionary' ? DICTIONARY_COLLECTION
          : group.kind === 'follow' ? FOLLOW_COLLECTION
          : LINK_COLLECTION;
        if (group.kind === 'dictionary') {
          // The dictionary is a singleton self record: copy its content forward
          // wholesale rather than rebuilding it from a target.
          const source = group.records.map((record) => record.value)
            .sort((a, b) => (Date.parse(String(b.updatedAt)) || 0) - (Date.parse(String(a.updatedAt)) || 0))[0] || {};
          await repoRequest('com.atproto.repo.putRecord', {
            repo: did,
            collection: DICTIONARY_COLLECTION,
            rkey: DICTIONARY_RKEY,
            record: {
              $type: DICTIONARY_COLLECTION,
              ...(Array.isArray(source.words) ? { words: source.words } : {}),
              ...(typeof source.ignored === 'string' ? { ignored: source.ignored } : {}),
              updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : new Date().toISOString(),
            },
          });
        } else {
          const record = group.kind === 'save'
            ? { $type: SAVE_COLLECTION, target: { document: group.target }, createdAt }
            : group.kind === 'block'
              ? { $type: blockCollection, subject: group.target, createdAt }
              : group.kind === 'follow'
                ? { $type: FOLLOW_COLLECTION, subject: group.target, type: 'author', createdAt }
                : { $type: LINK_COLLECTION, subject: { uri: group.target }, createdAt };
          // No explicit rkey: the server generates a fresh TID, so a key already
          // taken in the destination collection can never fail the migration.
          // Retries stay safe because the next scan matches by target, not key.
          await repoRequest('com.atproto.repo.createRecord', { repo: did, collection, record });
        }
        group.hasNewRecord = true;
      }
      for (const record of group.records) {
        if (record.deleted) continue;
        await repoRequest('com.atproto.repo.deleteRecord', {
          repo: did,
          collection: record.collection,
          rkey: record.rkey,
        });
        record.deleted = true;
      }
    } catch (error) {
      if (!firstError) firstError = error;
    }
  }
  if (firstError) throw firstError;
}

// The granted OAuth scope is inspectable through the session's token info. A
// session signed in before the migration grant was added — or one whose
// authorization server could not resolve the permission set — is missing the
// include, and the migration can only fail. Checking the grant directly beats
// probing the repo, where a missing-record error can mask a permission error.
async function sessionHasMigrationGrant() {
  const activeSession = session as unknown as { getTokenInfo?: () => Promise<{ scope?: string }> } | undefined;
  if (!activeSession || typeof activeSession.getTokenInfo !== 'function') {
    // App-password sessions carry full repo access; there is no scope to read.
    return true;
  }
  try {
    const info = await activeSession.getTokenInfo();
    return typeof info?.scope === 'string' && info.scope.split(' ').includes('include:cc.coffeencode.authMigration');
  } catch {
    // The grant cannot be inspected — let the migration try rather than
    // blocking it on a failed introspection.
    return true;
  }
}

function maybeScanLexiconMigration() {
  if (!session || !oauthInitialized || !migrationDialog || !migrationStart || !migrationCount || !migrationStatus) return;
  const did = session.did;
  if (migrationScanDid === did || migrationSnoozedDid === did || migrationScanning) return;
  migrationScanning = true;
  migrationScanDid = did;
  void scanLexiconMigration(did).then(async (groups) => {
    if (!groups.length || session?.did !== did || migrationSnoozedDid === did) return;
    const recordCount = groups.reduce((total, group) => total + group.records.length, 0);
    migrationCount.textContent = `${recordCount} legacy record${recordCount === 1 ? '' : 's'} can be moved to the new lexicons.`;
    const hasGrant = await sessionHasMigrationGrant();
    if (session?.did !== did || migrationSnoozedDid === did) return;
    if (!hasGrant) {
      migrationStatus.textContent = 'Your account has not granted the migration permission yet. Sign out, then sign in again and approve the updated permissions — the migration will be offered again afterwards.';
      migrationStart.disabled = true;
      migrationStart.textContent = 'Migrate now';
      migrationStart.onclick = null;
      if (!migrationDialog.open) migrationDialog.showModal();
      return;
    }
    migrationStatus.textContent = '';
    migrationStart.disabled = false;
    migrationStart.textContent = 'Migrate now';
    migrationStart.onclick = async () => {
      migrationStart.disabled = true;
      migrationStart.textContent = 'Migrating…';
      migrationStatus.textContent = '';
      try {
        await migrateLegacyLinkRecords(groups, did);
        migrationStatus.textContent = 'Migration complete.';
        window.setTimeout(() => migrationDialog.close(), 900);
      } catch (error) {
        migrationScanDid = undefined;
        migrationStatus.textContent = errorMessage(error);
        migrationStart.disabled = false;
        migrationStart.textContent = 'Try again';
      }
    };
    if (!migrationDialog.open) migrationDialog.showModal();
  }).catch((error) => {
    console.warn('Could not scan for legacy Coffee & Code records:', error);
    // A failed scan must not suppress future checks — clear the marker so the
    // next render (or page load) scans the repo again.
    if (migrationScanDid === did) migrationScanDid = undefined;
  }).finally(() => {
    migrationScanning = false;
  });
}

migrationLater?.addEventListener('click', () => {
  migrationSnoozedDid = session?.did;
  migrationDialog?.close();
});

function createTid() {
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

async function blockUser(did: string, alsoOnBluesky: boolean) {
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

async function unblockUser(did: string) {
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

async function createFollowRecord(collection: string, record: Record<string, unknown>, did: string, rkey?: string) {
  const response = await repoRequest('com.atproto.repo.createRecord', { repo: did, collection, ...(rkey ? { rkey } : {}), record });
  const result = await response.json() as { uri?: unknown };
  if (typeof result.uri !== 'string') throw new Error('The account provider did not return the new follow record URI.');
  return result.uri;
}

async function deleteFollowRecord(collection: string, uri: string, did: string) {
  await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection, rkey: recordKeyFromUri(uri) });
}

document.querySelectorAll<HTMLElement>('[data-tag-follow]').forEach((container) => {
  const button = container.querySelector<HTMLButtonElement>('[data-tag-follow-button]');
  const status = container.querySelector<HTMLElement>('[data-tag-follow-status]');
  const tag = container.dataset.tag?.trim().toLocaleLowerCase();
  const collection = 'cc.coffeencode.tag.follow';
  if (!button || !tag) return;

  let followRecord: OwnRepoRecord | undefined;
  button.disabled = true;
  const renderFollowState = () => {
    const followed = Boolean(followRecord);
    button.textContent = followed ? 'Following tag' : 'Follow tag';
    button.setAttribute('aria-pressed', String(followed));
  };
  const loadFollowState = async () => {
    await oauthReady;
    if (!session) {
      if (status) status.textContent = 'Sign in to follow this tag.';
      return;
    }
    const activeDid = session.did;
    const nextFollow = await findOwnRepoRecord(collection, 'tag', tag, activeDid);
    if (session?.did !== activeDid) return;
    followRecord = nextFollow;
    renderFollowState();
    if (status) status.textContent = '';
  };

  void loadFollowState().catch((error) => {
    console.error('Could not load tag follow state:', error);
    if (status) status.textContent = error instanceof Error ? error.message : 'Could not load follow status.';
  }).finally(() => {
    button.disabled = false;
  });

  button.addEventListener('click', async () => {
    await oauthReady;
    if (!session) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }
    const activeDid = session.did;
    button.disabled = true;
    if (status) status.textContent = 'Updating your follows…';
    try {
      if (followRecord) {
        await deleteFollowRecord(collection, followRecord.uri, activeDid);
      } else {
        await createFollowRecord(collection, {
          $type: collection,
          tag,
          createdAt: new Date().toISOString(),
        }, activeDid);
      }
      await loadFollowState();
      if (status) status.textContent = followRecord ? 'Following this tag.' : 'Unfollowed this tag.';
    } catch (error) {
      if (status) status.textContent = errorMessage(error);
    } finally {
      button.disabled = false;
    }
  });
});

const unfollowDialog = document.querySelector<HTMLDialogElement>('[data-unfollow-dialog]');
const unfollowDialogTitle = unfollowDialog?.querySelector<HTMLElement>('[data-unfollow-dialog-title]');
const unfollowDialogStatus = unfollowDialog?.querySelector<HTMLElement>('[data-unfollow-dialog-status]');
const unfollowOnBluesky = unfollowDialog?.querySelector<HTMLInputElement>('[data-unfollow-on-bluesky]');
const confirmUnfollowButton = unfollowDialog?.querySelector<HTMLButtonElement>('[data-confirm-unfollow]');
const cancelUnfollowButton = unfollowDialog?.querySelector<HTMLButtonElement>('[data-cancel-unfollow]');

// Resolves 'both' (also unfollow on Bluesky), 'site' (Coffee & Code only), or
// null when the user cancels. Without the dialog in the DOM, keep the old
// behavior and unfollow on both.
function promptAuthorUnfollow(name: string): Promise<'both' | 'site' | null> {
  if (!unfollowDialog) return Promise.resolve('both');
  return new Promise((resolve) => {
    let settled = false;
    const done = (choice: 'both' | 'site' | null) => {
      if (settled) return;
      settled = true;
      confirmUnfollowButton?.removeEventListener('click', onConfirm);
      cancelUnfollowButton?.removeEventListener('click', onCancel);
      unfollowDialog.removeEventListener('cancel', onEscape);
      resolve(choice);
    };
    const onConfirm = () => {
      const alsoOnBluesky = Boolean(unfollowOnBluesky?.checked);
      unfollowDialog.close();
      done(alsoOnBluesky ? 'both' : 'site');
    };
    const onCancel = () => { unfollowDialog.close(); done(null); };
    const onEscape = () => { done(null); };
    if (unfollowDialogTitle) unfollowDialogTitle.textContent = `Unfollow ${name}?`;
    if (unfollowDialogStatus) unfollowDialogStatus.textContent = '';
    if (unfollowOnBluesky) unfollowOnBluesky.checked = true;
    confirmUnfollowButton?.addEventListener('click', onConfirm);
    cancelUnfollowButton?.addEventListener('click', onCancel);
    unfollowDialog.addEventListener('cancel', onEscape);
    unfollowDialog.showModal();
  });
}

const followDialog = document.querySelector<HTMLDialogElement>('[data-follow-dialog]');
const followDialogTitle = followDialog?.querySelector<HTMLElement>('[data-follow-dialog-title]');
const followDialogStatus = followDialog?.querySelector<HTMLElement>('[data-follow-dialog-status]');
const followTypeAuthor = followDialog?.querySelector<HTMLInputElement>('[data-follow-type-author]');
const followTypeUser = followDialog?.querySelector<HTMLInputElement>('[data-follow-type-user]');
const confirmFollowButton = followDialog?.querySelector<HTMLButtonElement>('[data-confirm-follow]');
const cancelFollowButton = followDialog?.querySelector<HTMLButtonElement>('[data-cancel-follow]');

// Asks which follow types the reader wants for an author: stories ('author')
// or forum activity ('user'), or both. Resolves null on cancel or when neither
// box is checked. Without the dialog in the DOM, default to author-only,
// matching the pre-dialog behavior of the bundled author follow.
function promptAuthorFollowTypes(name: string): Promise<Array<'author' | 'user'> | null> {
  if (!followDialog) return Promise.resolve(['author']);
  return new Promise((resolve) => {
    let settled = false;
    const done = (choice: Array<'author' | 'user'> | null) => {
      if (settled) return;
      settled = true;
      confirmFollowButton?.removeEventListener('click', onConfirm);
      cancelFollowButton?.removeEventListener('click', onCancel);
      followDialog.removeEventListener('cancel', onEscape);
      resolve(choice);
    };
    const onConfirm = () => {
      const picked: Array<'author' | 'user'> = [];
      if (followTypeAuthor?.checked) picked.push('author');
      if (followTypeUser?.checked) picked.push('user');
      if (!picked.length) {
        if (followDialogStatus) followDialogStatus.textContent = 'Pick at least one, or cancel.';
        return;
      }
      followDialog.close();
      done(picked);
    };
    const onCancel = () => { followDialog.close(); done(null); };
    const onEscape = () => { done(null); };
    if (followDialogTitle) followDialogTitle.textContent = `Follow ${name}?`;
    if (followDialogStatus) followDialogStatus.textContent = '';
    if (followTypeAuthor) followTypeAuthor.checked = true;
    if (followTypeUser) followTypeUser.checked = true;
    confirmFollowButton?.addEventListener('click', onConfirm);
    cancelFollowButton?.addEventListener('click', onCancel);
    followDialog.addEventListener('cancel', onEscape);
    followDialog.showModal();
  });
}

// Germ DM buttons — the profile owner's com.germnetwork.declaration record
// says who may message them ("everyone" or only accounts they follow). For
// "usersIFollow" we check the owner's Bluesky graph for a follow of the
// signed-in viewer, then complete the messageMeUrl with [subject]+[viewer]
// DIDs in the fragment per the Germ spec (plus the "web" platform hint).
document.querySelectorAll<HTMLAnchorElement>('[data-germ-dm]').forEach((link) => {
  const subjectDid = link.dataset.germDid || '';
  if (!subjectDid) return;
  void (async () => {
    try {
      const response = await fetch(`/api/germ/declaration?did=${encodeURIComponent(subjectDid)}`, { cache: 'no-store' });
      if (!response.ok) return;
      const info = await response.json() as { available?: unknown; showButtonTo?: unknown; messageMeUrl?: unknown };
      if (!info.available || typeof info.messageMeUrl !== 'string' || typeof info.showButtonTo !== 'string') return;

      await oauthReady;
      const viewerDid = session?.did;
      if (viewerDid === subjectDid) return; // No DM button on your own profile.
      if (info.showButtonTo === 'none') return;
      if (info.showButtonTo === 'usersIFollow') {
        // Only people the profile owner follows may DM them. The public
        // Bluesky appview exposes the relationship check; signed-out viewers
        // can't prove a follow, so the button stays hidden.
        if (!viewerDid || viewerDid === subjectDid) return;
        let follows = false;
        try {
          const rel = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.graph.getRelationships?actor=${encodeURIComponent(subjectDid)}&others=${encodeURIComponent(viewerDid)}`);
          if (!rel.ok) return;
          const payload = await rel.json() as { relationships?: Array<{ did?: unknown; following?: unknown }> };
          const entry = Array.isArray(payload.relationships)
            ? payload.relationships.find((item) => item.did === viewerDid) || payload.relationships[0]
            : undefined;
          follows = Boolean(entry?.following);
        } catch {
          return;
        }
        if (!follows) return;
      }

      const url = new URL(info.messageMeUrl);
      if (!/^https?:$/.test(url.protocol)) return;
      url.pathname = `${url.pathname.replace(/\/+$/, '')}/web`;
      url.hash = viewerDid ? `${subjectDid}+${viewerDid}` : subjectDid;
      link.href = url.toString();
      link.hidden = false;
    } catch { /* No declaration record or unreachable PDS — no button. */ }
  })();
});

document.querySelectorAll<HTMLElement>('[data-author-follow]').forEach((container) => {
  const button = container.querySelector<HTMLButtonElement>('[data-author-follow-button]');
  const status = container.querySelector<HTMLElement>('[data-author-follow-status]');
  const did = container.dataset.authorDid;
  const authorName = container.dataset.authorName || 'this author';
  const publication = container.dataset.publicationUri;
  const followCollection = 'app.bsky.graph.follow';
  const subscriptionCollection = 'site.standard.graph.subscription';
  // Authors carry their publication and follow with the full author bundle
  // (Bluesky follow + subscription); plain users have no publication and are
  // followed only for their forum activity.
  if (!button || !did) return;

  let followRecord: OwnRepoRecord | undefined;
  let subscriptionRecord: OwnRepoRecord | undefined;
  let coffeeAuthorFollow: OwnRepoRecord | undefined;
  let coffeeUserFollow: OwnRepoRecord | undefined;
  let followStateReady = false;
  button.disabled = true;
  const renderFollowState = () => {
    const followed = Boolean(coffeeAuthorFollow || coffeeUserFollow || (followRecord && subscriptionRecord));
    button.textContent = followed ? 'Following' : 'Follow';
    button.setAttribute('aria-pressed', String(followed));
  };
  const loadFollowState = async () => {
    await oauthReady;
    if (!session) {
      followStateReady = true;
      if (status) status.textContent = 'Sign in to follow this author on Bluesky and Coffee & Code.';
      return;
    }
    const activeDid = session.did;
    const [nextFollow, nextSubscription, nextCoffeeFollows] = await Promise.all([
      findOwnRepoRecord(followCollection, 'subject', did, activeDid),
      publication
        ? findOwnRepoRecord(subscriptionCollection, 'publication', publication, activeDid)
        : Promise.resolve(undefined),
      listOwnRepoCollection(FOLLOW_COLLECTION, activeDid).catch(() => []),
    ]);
    if (session?.did !== activeDid) return;
    followRecord = nextFollow;
    subscriptionRecord = nextSubscription;
    coffeeAuthorFollow = nextCoffeeFollows.find((record) => record.value.subject === did && record.value.type === 'author');
    coffeeUserFollow = nextCoffeeFollows.find((record) => record.value.subject === did && record.value.type === 'user');
    followStateReady = true;
    renderFollowState();
    if (status) status.textContent = '';
  };

  void loadFollowState().catch((error) => {
    console.error('Could not load author follow state:', error);
    if (status) status.textContent = error instanceof Error ? error.message : 'Could not load follow status.';
  }).finally(() => {
    button.disabled = false;
  });

  button.addEventListener('click', async () => {
    await oauthReady;
    if (!session) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }
    if (!followStateReady) {
      button.disabled = true;
      if (status) status.textContent = 'Checking your current follow status…';
      try {
        await loadFollowState();
      } catch (error) {
        if (status) status.textContent = error instanceof Error ? error.message : 'Could not check your follow status.';
        return;
      } finally {
        button.disabled = false;
      }
    }
    const activeDid = session.did;
    button.disabled = true;
    if (status) status.textContent = 'Updating your follows…';
    const shouldFollow = !(coffeeAuthorFollow || coffeeUserFollow || (followRecord && subscriptionRecord));
    let unfollowedOnBluesky = false;
    const compensations: Array<() => Promise<void>> = [];
    try {
      if (shouldFollow) {
        const pickedTypes: Array<'author' | 'user'> | null = publication
          ? await promptAuthorFollowTypes(authorName)
          : ['user'];
        if (!pickedTypes) {
          if (status) status.textContent = '';
          return;
        }
        if (pickedTypes.includes('author') && publication) {
          if (!coffeeAuthorFollow) {
            // Deterministic rkey: a same-type follow of one subject exists at
            // most once, so re-follows and double-clicks cannot duplicate it.
            const rkey = await recordKey(`author:${did}`, 'follow');
            const uri = await createFollowRecord(FOLLOW_COLLECTION, {
              $type: FOLLOW_COLLECTION,
              subject: did,
              type: 'author',
              createdAt: new Date().toISOString(),
            }, activeDid, rkey);
            compensations.push(() => deleteFollowRecord(FOLLOW_COLLECTION, uri, activeDid));
          }
          if (!followRecord) {
            const uri = await createFollowRecord(followCollection, {
              $type: followCollection,
              subject: did,
              createdAt: new Date().toISOString(),
            }, activeDid);
            compensations.push(() => deleteFollowRecord(followCollection, uri, activeDid));
          }
          if (!subscriptionRecord) {
            const uri = await createFollowRecord(subscriptionCollection, {
              $type: subscriptionCollection,
              publication,
            }, activeDid);
            compensations.push(() => deleteFollowRecord(subscriptionCollection, uri, activeDid));
          }
        }
        if (pickedTypes.includes('user') && !coffeeUserFollow) {
          const rkey = await recordKey(`user:${did}`, 'follow');
          const uri = await createFollowRecord(FOLLOW_COLLECTION, {
            $type: FOLLOW_COLLECTION,
            subject: did,
            type: 'user',
            createdAt: new Date().toISOString(),
          }, activeDid, rkey);
          compensations.push(() => deleteFollowRecord(FOLLOW_COLLECTION, uri, activeDid));
        }
      } else {
        const unfollowScope = publication
          ? await promptAuthorUnfollow(authorName)
          : ('site' as const);
        if (!unfollowScope) {
          if (status) status.textContent = '';
          return;
        }
        for (const coffeeFollow of [coffeeAuthorFollow, coffeeUserFollow]) {
          if (!coffeeFollow) continue;
          const oldCoffeeFollow = coffeeFollow;
          await deleteFollowRecord(FOLLOW_COLLECTION, oldCoffeeFollow.uri, activeDid);
          compensations.push(async () => {
            await createFollowRecord(FOLLOW_COLLECTION, {
              ...oldCoffeeFollow.value,
              $type: FOLLOW_COLLECTION,
            }, activeDid, recordKeyFromUri(oldCoffeeFollow.uri));
          });
        }
        if (subscriptionRecord) {
          const oldSubscription = subscriptionRecord;
          await deleteFollowRecord(subscriptionCollection, oldSubscription.uri, activeDid);
          compensations.push(async () => {
            await createFollowRecord(subscriptionCollection, {
              ...oldSubscription.value,
              $type: subscriptionCollection,
            }, activeDid);
          });
        }
        if (unfollowScope === 'both' && followRecord) {
          const oldFollow = followRecord;
          await deleteFollowRecord(followCollection, oldFollow.uri, activeDid);
          compensations.push(async () => {
            await createFollowRecord(followCollection, {
              ...oldFollow.value,
              $type: followCollection,
            }, activeDid);
          });
        }
        unfollowedOnBluesky = unfollowScope === 'both';
      }

      await loadFollowState();
      if (status) status.textContent = shouldFollow
        ? 'Following on Bluesky and Coffee & Code.'
        : unfollowedOnBluesky
          ? 'Unfollowed on Bluesky and Coffee & Code.'
          : 'Unfollowed on Coffee & Code; still following on Bluesky.';
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      for (const compensate of compensations.reverse()) {
        try {
          await compensate();
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      try {
        await loadFollowState();
      } catch (refreshError) {
        followStateReady = false;
        rollbackErrors.push(refreshError);
      }
      const message = error instanceof Error ? error.message : 'Could not update your follow.';
      if (status) {
        status.textContent = rollbackErrors.length
          ? `${message} The follow records may be out of sync; refresh and check your account.`
          : message;
      }
    } finally {
      button.disabled = false;
    }
  });
});

// Standalone publication subscribe: writes only a site.standard.graph.subscription
// record, without the Bluesky follow the author follow button bundles in.
document.querySelectorAll<HTMLElement>('[data-publication-subscribe]').forEach((container) => {
  const button = container.querySelector<HTMLButtonElement>('[data-publication-subscribe-button]');
  const status = container.querySelector<HTMLElement>('[data-publication-subscribe-status]');
  const publication = container.dataset.publicationUri;
  if (!button || !publication) return;
  const isNavSubscribe = container.hasAttribute('data-nav-subscribe');

  let subscriptionRecord: OwnRepoRecord | undefined;
  let subscribeStateReady = false;
  button.disabled = true;
  const renderSubscribeState = () => {
    const subscribed = isNavSubscribe ? subscribedToAllSitePublications() : Boolean(subscriptionRecord);
    container.dataset.subscriptionState = subscribed ? 'subscribed' : 'unsubscribed';
    button.textContent = subscribed ? 'Subscribed' : 'Subscribe';
    button.setAttribute('aria-pressed', String(subscribed));
    updateNavSubscribeVisibility();
  };
  const loadSubscribeState = async () => {
    await oauthReady;
    if (!session) {
      subscriptionRecord = undefined;
      subscribeStateReady = true;
      renderSubscribeState();
      if (status) status.textContent = 'Sign in to subscribe to this publication.';
      return;
    }
    const activeDid = session.did;
    if (!isNavSubscribe) {
      const next = await findOwnRepoRecord(subscriptionCollection, 'publication', publication, activeDid);
      if (session?.did !== activeDid) return;
      subscriptionRecord = next;
    }
    subscribeStateReady = true;
    renderSubscribeState();
    if (status) status.textContent = '';
  };

  void loadSubscribeState().catch((error) => {
    console.error('Could not load publication subscription state:', error);
    if (status) status.textContent = error instanceof Error ? error.message : 'Could not load subscription status.';
  }).finally(() => {
    button.disabled = false;
  });

  button.addEventListener('click', async () => {
    await oauthReady;
    if (!session) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }
    if (!subscribeStateReady) {
      button.disabled = true;
      if (status) status.textContent = 'Checking your subscription status…';
      try {
        await loadSubscribeState();
      } catch (error) {
        if (status) status.textContent = error instanceof Error ? error.message : 'Could not check your subscription status.';
        return;
      } finally {
        button.disabled = false;
      }
    }
    const activeDid = session.did;
    button.disabled = true;
    const shouldSubscribe = isNavSubscribe || !subscriptionRecord;
    if (status) status.textContent = shouldSubscribe ? 'Subscribing…' : 'Unsubscribing…';
    try {
      if (isNavSubscribe) {
        // The header action is site-wide: fill in every publication subscription
        // the reader is missing, then hide the action once all are present.
        const [publications, subscriptions] = await Promise.all([
          loadSitePublicationUris(),
          listPublicationSubscriptions(activeDid),
        ]);
        const existing = new Set(subscriptions.map((record) => record.publication));
        const missing = publications.filter((uri) => !existing.has(uri));
        if (missing.length) {
          if (status) {
            status.textContent = missing.length === 1
              ? 'Subscribing…'
              : `Subscribing to ${missing.length} publications…`;
          }
          for (const missingPublication of missing) {
            await createFollowRecord(subscriptionCollection, {
              $type: subscriptionCollection,
              publication: missingPublication,
            }, activeDid);
          }
        }
        await loadSubscribeState();
        void loadNavSubscriptionState(activeDid, true);
        if (status) {
          status.textContent = missing.length
            ? 'Subscribed to all publications.'
            : 'Already subscribed to all publications.';
        }
      } else {
        if (shouldSubscribe) {
          await createFollowRecord(subscriptionCollection, {
            $type: subscriptionCollection,
            publication,
          }, activeDid);
        } else if (subscriptionRecord) {
          await deleteFollowRecord(subscriptionCollection, subscriptionRecord.uri, activeDid);
        }
        await loadSubscribeState();
        void loadNavSubscriptionState(activeDid, true);
        if (status) status.textContent = shouldSubscribe
          ? 'Subscribed to this publication.'
          : 'Unsubscribed from this publication.';
      }
    } catch (error) {
      try {
        await loadSubscribeState();
        void loadNavSubscriptionState(activeDid, true);
      } catch { /* Keep the stale state; the error message below explains. */ }
      if (status) status.textContent = error instanceof Error ? error.message : 'Could not update your subscription.';
    } finally {
      button.disabled = false;
    }
  });
});

type ReadingPosition = { documentUri: string; y: number; f: number };
let latestReadingPosition: ReadingPosition | undefined;
let readingPositionWrite: Promise<void> | undefined;

type ViewRepoRecord = { uri: string; rkey: string; collection: string; value: Record<string, unknown> };

// Views are being renamed from cc.coffeencode.interact.view to cc.coffeencode.view.
// Reads merge both collections so unmigrated history and reading positions keep
// working; writes only go to the new collection.
async function listViewRecordsPage(did: string): Promise<ViewRepoRecord[]> {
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

async function loadReadingPosition(documentUri: string, did: string) {
  const allRecords = await listViewRecordsPage(did);
  const records = allRecords
    .filter((record) => record.value?.document === documentUri && Number.isInteger(record.value.progress)
      && Number.isInteger(record.value.scrollY) && typeof record.value.createdAt === 'string')
    .sort((a, b) => Date.parse(String(b.value?.createdAt)) - Date.parse(String(a.value?.createdAt)));
  const value = records[0]?.value;
  if (value && typeof value.progress === 'number' && typeof value.scrollY === 'number') {
    window.dispatchEvent(new CustomEvent('coffee-and-code-reading-position-loaded', { detail: { documentUri, y: value.scrollY, f: value.progress / 100 } }));
  }
}

async function saveReadingPosition(position: ReadingPosition) {
  await oauthReady;
  if (!session || position.documentUri !== latestReadingPosition?.documentUri) return;
  const activeDid = session.did;
  const record = {
    $type: VIEW_COLLECTION,
    document: position.documentUri,
    createdAt: new Date().toISOString(),
    progress: Math.min(100, Math.max(0, Math.round(position.f * 100))),
    scrollY: Math.max(0, Math.round(position.y)),
    completed: position.f >= .95,
  };
  await repoRequest('com.atproto.repo.createRecord', { repo: activeDid, collection: VIEW_COLLECTION, record });
}

window.addEventListener('coffee-and-code-reading-position', (event) => {
  const detail = (event as CustomEvent<Partial<ReadingPosition>>).detail;
  if (!detail || typeof detail.documentUri !== 'string' || typeof detail.y !== 'number' || typeof detail.f !== 'number') return;
  latestReadingPosition = { documentUri: detail.documentUri, y: detail.y, f: Math.min(1, Math.max(0, detail.f)) };
  if (readingPositionWrite) return;
  readingPositionWrite = saveReadingPosition(latestReadingPosition).catch(() => undefined).finally(() => {
    readingPositionWrite = undefined;
  });
});

document.querySelectorAll<HTMLElement>('[data-view-subject]').forEach((container) => {
  const documentUri = container.dataset.viewSubject;
  if (!documentUri) return;

  void (async () => {
    await oauthReady;
    if (!session) return;
    latestReadingPosition = { documentUri, y: 0, f: 0 };
    await repoRequest('com.atproto.repo.createRecord', {
      repo: session.did,
      collection: VIEW_COLLECTION,
      record: {
        $type: VIEW_COLLECTION,
        document: documentUri,
        createdAt: new Date().toISOString(),
      },
    });
    await loadReadingPosition(documentUri, session.did).catch(() => undefined);

    window.setTimeout(async () => {
      try {
        const response = await fetch(`/api/reactions?subject=${encodeURIComponent(documentUri)}&_=${Date.now()}`, { cache: 'no-store' });
        if (!response.ok) return;
        const counts = await response.json() as { views: number };
        const viewCount = container.querySelector<HTMLElement>('[data-at-view-count]');
        if (viewCount) viewCount.textContent = Number(counts.views || 0).toLocaleString();
      } catch {
        // The normal count loader will retry on the next page view.
      }
    }, 2000);
  })().catch((error) => {
    const status = container.querySelector<HTMLElement>('.article-reactions__status');
    if (status) status.textContent = errorMessage(error);
  });
});

document.querySelectorAll<HTMLElement>('[data-reaction-subject]').forEach((container) => {
  const documentUri = container.dataset.reactionSubject;
  const status = container.querySelector<HTMLElement>('.article-reactions__status');
  if (!documentUri) return;

  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-reaction]'));
  const collections = {
    like: LINK_COLLECTION,
    dislike: 'cc.coffeencode.interact.dislike',
  } as const;
  let reactionActionVersion = 0;
  let ownReactionState: { liked: boolean; disliked: boolean; recommended: boolean; saved: boolean; likeCollection?: string; likeRkey?: string } | undefined;

  const setReactionActive = (target: HTMLButtonElement | null | undefined, active: boolean) => {
    if (!target) return;
    target.setAttribute('aria-pressed', String(active));
    const icon = target.querySelector('i');
    if (icon) {
      icon.classList.toggle('fa-solid', active);
      icon.classList.toggle('fa-regular', !active);
    }
  };

  const refreshReactionState = async () => {
    await oauthReady;
    if (!session) return;
    const version = reactionActionVersion;
    const state = await getOwnRecords(documentUri, session.did);
    if (version !== reactionActionVersion) return;
    ownReactionState = state;
    setReactionActive(container.querySelector<HTMLButtonElement>('[data-reaction="like"]'), state.liked);
    setReactionActive(container.querySelector<HTMLButtonElement>('[data-reaction="dislike"]'), state.disliked);
  };

  const readReactionCount = (reaction: 'like' | 'dislike') => {
    const count = container.querySelector<HTMLElement>(`[data-reaction-count="${reaction}"]`);
    const value = count?.textContent?.replace(/,/g, '').trim() || '';
    return /^\d+$/.test(value) ? Number(value) : undefined;
  };
  const writeReactionCount = (reaction: 'like' | 'dislike', value: number) => {
    const count = container.querySelector<HTMLElement>(`[data-reaction-count="${reaction}"]`);
    if (count) count.textContent = Math.max(0, value).toLocaleString();
  };
  const refreshReactionCounts = async (before: { like?: number; dislike?: number }, delta: { like: number; dislike: number }, version: number) => {
    const delays = [1200, 1800, 2600, 4000, 6000];
    for (const delay of delays) {
      await new Promise((resolve) => window.setTimeout(resolve, delay));
      if (version !== reactionActionVersion) return;
      try {
        const response = await fetch(`/api/reactions?subject=${encodeURIComponent(documentUri)}&_=${Date.now()}`, { cache: 'no-store' });
        if (!response.ok) continue;
        const counts = await response.json() as { likes?: number; dislikes?: number };
        const observed = { like: Number(counts.likes), dislike: Number(counts.dislikes) };
        const baselines = { like: before.like, dislike: before.dislike };
        const deltas = { like: delta.like, dislike: delta.dislike };
        const indexed = (['like', 'dislike'] as const).every((reaction) => {
          const baseline = baselines[reaction];
          const change = deltas[reaction];
          const value = observed[reaction];
          if (!Number.isFinite(value)) return false;
          if (baseline === undefined || change === 0) return true;
          return change > 0 ? value >= baseline + change : value < baseline;
        });
        if (!indexed) continue;
        writeReactionCount('like', observed.like);
        writeReactionCount('dislike', observed.dislike);
        return;
      } catch { /* Keep the optimistic count if the index is temporarily unavailable. */ }
    }
  };

  void refreshReactionState().catch((error) => {
    if (status) status.textContent = errorMessage(error);
  });

  buttons.forEach((button) => button.addEventListener('click', async () => {
    await oauthReady;
    if (!session) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }

    const kind = button.dataset.reaction as keyof typeof collections;
    if (!(kind in collections)) return;
    const opposite = kind === 'like' ? 'dislike' : 'like';
    const activeSession = session;
    const actionVersion = ++reactionActionVersion;

    const oppositeButton = container.querySelector<HTMLButtonElement>(`[data-reaction="${opposite}"]`);
    const wasSelected = button.getAttribute('aria-pressed') === 'true';
    const oppositeSelected = !wasSelected && oppositeButton?.getAttribute('aria-pressed') === 'true';
    const nowSelected = !wasSelected;
    const priorReactionState = ownReactionState;
    const beforeCounts = { like: readReactionCount('like'), dislike: readReactionCount('dislike') };
    const delta = { like: 0, dislike: 0 };
    delta[kind] = nowSelected ? 1 : -1;
    if (oppositeSelected) delta[opposite] = -1;

    // Optimistic update: show the reaction and count immediately so the
    // interface feels instant. The record is written in the background and
    // the change is reverted if that write fails.
    setReactionActive(button, nowSelected);
    if (oppositeSelected) setReactionActive(oppositeButton, false);
    if (beforeCounts.like !== undefined) writeReactionCount('like', beforeCounts.like + delta.like);
    if (beforeCounts.dislike !== undefined) writeReactionCount('dislike', beforeCounts.dislike + delta.dislike);
    if (status) {
      status.textContent = nowSelected
        ? kind === 'like' ? 'You liked this post.' : 'You disliked this post.'
        : `Your ${kind} was removed.`;
    }

    void (async () => {
      const rkey = await recordKey(documentUri);
      const createdAt = new Date().toISOString();
      if (!nowSelected) {
        const collection = kind === 'like' && priorReactionState?.likeCollection
          ? priorReactionState.likeCollection
          : collections[kind];
        const deleteRkey = kind === 'like' && priorReactionState?.likeRkey
          ? priorReactionState.likeRkey
          : rkey;
        if (kind === 'like') {
          await deletePostLikeRecord(activeSession.did, documentUri, collection, deleteRkey);
        } else {
          await repoRequest('com.atproto.repo.deleteRecord', {
            repo: activeSession.did,
            collection,
            rkey: deleteRkey,
          });
        }
        return;
      }
      // Use createRecord rather than putRecord: the interaction permission is
      // create/delete, while a PDS authorizes every putRecord as requiring both
      // create and update. The deterministic rkey already makes this one record
      // per account and story.
      await repoRequest('com.atproto.repo.createRecord', {
        repo: activeSession.did,
        collection: collections[kind],
        rkey,
        record: kind === 'like'
          ? { $type: LINK_COLLECTION, subject: { uri: documentUri }, createdAt }
          : { $type: collections[kind], document: documentUri, createdAt },
      });
      if (oppositeSelected) {
        if (opposite === 'like') {
          const oppositeCollection = priorReactionState?.likeCollection || collections.like;
          const oppositeRkey = priorReactionState?.likeRkey || rkey;
          await deletePostLikeRecord(activeSession.did, documentUri, oppositeCollection, oppositeRkey);
        } else {
          await repoRequest('com.atproto.repo.deleteRecord', {
            repo: activeSession.did,
            collection: collections[opposite],
            rkey,
          });
        }
      }
      if (kind === 'like') {
        try {
          const recommendationCollection = 'site.standard.graph.recommend';
          const current = await getOwnRecords(documentUri, activeSession.did);
          if (!current.recommended) {
            await repoRequest('com.atproto.repo.createRecord', {
              repo: activeSession.did,
              collection: recommendationCollection,
              rkey,
              record: {
                $type: recommendationCollection,
                document: documentUri,
                createdAt,
              },
            });
          }
        } catch (error) {
          // Recommendations are optional. The like itself has already been
          // saved, so this must not make the like appear to have failed.
          console.warn('Could not create an optional post recommendation:', error);
        }
      }
    })().then(() => {
      if (actionVersion !== reactionActionVersion) return;
      ownReactionState = {
        liked: kind === 'like' ? nowSelected : oppositeSelected ? false : Boolean(priorReactionState?.liked),
        disliked: kind === 'dislike' ? nowSelected : oppositeSelected ? false : Boolean(priorReactionState?.disliked),
        recommended: Boolean(priorReactionState?.recommended),
        saved: Boolean(priorReactionState?.saved),
        ...(kind === 'like' && nowSelected ? { likeCollection: LINK_COLLECTION, likeRkey: undefined } : {}),
      };
      void refreshReactionCounts(beforeCounts, delta, actionVersion);
    }).catch((error) => {
      // The write failed: restore the previous button and counts, but do not
      // pretend nothing happened. Readers need to know the reaction did not stick.
      if (actionVersion !== reactionActionVersion) return;
      setReactionActive(button, wasSelected);
      if (oppositeSelected) setReactionActive(oppositeButton, true);
      if (beforeCounts.like !== undefined) writeReactionCount('like', beforeCounts.like);
      if (beforeCounts.dislike !== undefined) writeReactionCount('dislike', beforeCounts.dislike);
      if (status) status.textContent = `Your reaction was not saved. ${errorMessage(error)}`;
    });
  }));
});

document.querySelectorAll<HTMLButtonElement>('[data-reaction-subject] [data-save-post]').forEach((button) => {
  const container = button.closest<HTMLElement>('[data-reaction-subject]');
  const documentUri = container?.dataset.reactionSubject;
  const status = container?.querySelector<HTMLElement>('.article-reactions__status');
  if (!container || !documentUri) return;
  const updateCount = (count: number) => {
    const countNode = button.querySelector<HTMLElement>('[data-save-count]');
    if (countNode) countNode.textContent = Math.max(0, count).toLocaleString();
  };
  const readCount = () => {
    const value = button.querySelector<HTMLElement>('[data-save-count]')?.textContent?.replace(/,/g, '').trim() || '';
    return /^\d+$/.test(value) ? Number(value) : undefined;
  };

  void (async () => {
    await oauthReady;
    if (!session) return;
    const state = await getOwnRecords(documentUri, session.did);
    button.setAttribute('aria-pressed', String(state.saved));
    button.querySelector('i')?.classList.replace('fa-regular', state.saved ? 'fa-solid' : 'fa-regular');
    const label = button.childNodes[1];
    if (label) label.textContent = state.saved ? ' Saved ' : ' Save ';
  })().catch((error) => { if (status) status.textContent = errorMessage(error); });

  const renderSaved = (saved: boolean) => {
    button.setAttribute('aria-pressed', String(saved));
    button.querySelector('i')?.classList.replace(saved ? 'fa-regular' : 'fa-solid', saved ? 'fa-solid' : 'fa-regular');
    const label = button.childNodes[1];
    if (label) label.textContent = saved ? ' Saved ' : ' Save ';
  };

  let saveActionVersion = 0;
  button.addEventListener('click', async () => {
    await oauthReady;
    if (!session) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }
    const activeSession = session;
    const actionVersion = ++saveActionVersion;
    const wasSaved = button.getAttribute('aria-pressed') === 'true';
    const saved = !wasSaved;
    const beforeCount = readCount();

    // Optimistic update: show the saved state and bump the count right away,
    // then create or remove the record in the background. On failure, the
    // change is reverted.
    renderSaved(saved);
    if (beforeCount !== undefined) updateCount(beforeCount + (saved ? 1 : -1));
    if (status) status.textContent = saved ? 'Story saved to your account.' : 'Story removed from your saved posts.';

    void (async () => {
      const rkey = await recordKey(documentUri);
      if (wasSaved) {
        await deleteSaveRecord(activeSession.did, documentUri, rkey);
      } else {
        await repoRequest('com.atproto.repo.createRecord', {
          repo: activeSession.did,
          collection: 'cc.coffeencode.save',
          rkey,
          record: { $type: 'cc.coffeencode.save', target: { document: documentUri }, createdAt: new Date().toISOString() },
        });
      }
    })().then(() => {
      if (actionVersion !== saveActionVersion || beforeCount === undefined) return;
      void (async () => {
        for (const delay of [1200, 1800, 2600, 4000, 6000]) {
          await new Promise((resolve) => window.setTimeout(resolve, delay));
          if (actionVersion !== saveActionVersion) return;
          try {
            const response = await fetch(`/api/reactions?subject=${encodeURIComponent(documentUri)}&_=${Date.now()}`, { cache: 'no-store' });
            if (!response.ok) continue;
            const counts = await response.json() as { saves?: number };
            if (Number.isFinite(counts.saves) && (saved ? Number(counts.saves) >= beforeCount + 1 : Number(counts.saves) < beforeCount)) {
              updateCount(Number(counts.saves));
              break;
            }
          } catch { /* Keep the optimistic count if the index is temporarily unavailable. */ }
        }
      })();
    }).catch((error) => {
      // The write failed: restore the previous icon, label, and count, while
      // making clear that the save did not stick.
      if (actionVersion !== saveActionVersion) return;
      renderSaved(wasSaved);
      if (beforeCount !== undefined) updateCount(beforeCount);
      if (status) status.textContent = `The story was not saved. ${errorMessage(error)}`;
    });
  });
});

function listIconNode(icon: string | undefined) {
  const span = document.createElement('span');
  span.className = 'list-icon';
  span.setAttribute('aria-hidden', 'true');
  if (icon && /^https:\/\//i.test(icon)) {
    const img = document.createElement('img');
    img.src = icon;
    img.alt = '';
    img.width = 40;
    img.height = 40;
    img.loading = 'lazy';
    span.append(img);
  } else if (icon) {
    span.classList.add('list-icon--emoji');
    span.textContent = icon;
  } else {
    const glyph = document.createElement('i');
    glyph.className = 'fa-solid fa-list';
    span.append(glyph);
  }
  return span;
}

async function loadAccountLists(did: string) {
  if (!accountPage) return;
  const section = accountPage.querySelector<HTMLElement>('[data-account-lists]');
  const list = accountPage.querySelector<HTMLUListElement>('[data-lists-list]');
  const status = accountPage.querySelector<HTMLElement>('[data-lists-status]');
  const count = accountPage.querySelector<HTMLElement>('[data-lists-count]');
  const form = accountPage.querySelector<HTMLFormElement>('[data-list-form]');
  const formStatus = accountPage.querySelector<HTMLElement>('[data-list-form-status]');
  const formTitle = accountPage.querySelector<HTMLElement>('[data-list-form-title]');
  const submitButton = accountPage.querySelector<HTMLButtonElement>('[data-list-submit]');
  const cancelButton = accountPage.querySelector<HTMLButtonElement>('[data-list-cancel]');
  const visibilityField = accountPage.querySelector<HTMLElement>('[data-list-visibility-field]');
  const visibilityInput = form?.elements.namedItem('visibility');
  if (!spacesClientEnabled() && visibilityField) visibilityField.hidden = true;
  if (!section || !list || !status) return;

  let editingUri: string | undefined;
  const setFormMode = (editing: UserListSummary | undefined) => {
    editingUri = editing?.uri;
    if (formTitle) formTitle.textContent = editing ? `Edit “${editing.title}”` : 'Create a list';
    if (submitButton) submitButton.textContent = editing ? 'Save changes' : 'Create list';
    if (cancelButton) cancelButton.hidden = !editing;
    if (!editing) form?.reset();
    if (visibilityInput instanceof HTMLSelectElement) {
      visibilityInput.value = editing?.visibility || 'public';
      visibilityInput.disabled = Boolean(editing);
      visibilityInput.title = editing ? 'Visibility cannot change after a list is created.' : '';
    }
    if (formStatus) formStatus.textContent = '';
  };
  cancelButton?.addEventListener('click', () => setFormMode(undefined));

  const renderLists = async () => {
    if (session?.did !== did) return;
    status.hidden = false;
    status.textContent = 'Loading your lists…';
    try {
      const lists = await listOwnLists(did);
      if (session?.did !== did) return;
      list.replaceChildren();
      lists.forEach((entry) => {
        const item = document.createElement('li');
        item.className = 'account-page__saved-item account-list-item';
        item.append(listIconNode(entry.icon));
        const body = document.createElement('div');
        body.className = 'account-list-item__body';
        const link = document.createElement('a');
        link.href = entry.visibility === 'private'
          ? `/account/list/private/${encodeURIComponent(entry.rkey)}`
          : `/user/${encodeURIComponent(did)}/list/${encodeURIComponent(entry.rkey)}`;
        link.textContent = entry.title;
        body.append(link);
        if (entry.about) {
          const about = document.createElement('small');
          about.textContent = entry.about;
          body.append(about);
        }
        const visibility = document.createElement('small');
        visibility.className = 'account-list-item__visibility';
        const visibilityIcon = document.createElement('i');
        visibilityIcon.className = entry.visibility === 'private' ? 'fa-solid fa-lock' : 'fa-solid fa-globe';
        visibilityIcon.setAttribute('aria-hidden', 'true');
        visibility.append(visibilityIcon, document.createTextNode(entry.visibility === 'private' ? ' Private' : ' Public'));
        body.append(visibility);
        const created = document.createElement('small');
        created.textContent = `Created ${new Date(entry.createdAt).toLocaleDateString()}`;
        body.append(created);
        item.append(body);

        const actions = document.createElement('div');
        actions.className = 'account-list-item__actions';
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'account-page__remove-save';
        edit.innerHTML = '<i class="fa-solid fa-pen" aria-hidden="true"></i> Edit';
        edit.setAttribute('aria-label', `Edit the list ${entry.title}`);
        edit.addEventListener('click', () => {
          if (!form) return;
          const titleInput = form.elements.namedItem('title');
          const aboutInput = form.elements.namedItem('about');
          const iconInput = form.elements.namedItem('icon');
          if (titleInput instanceof HTMLInputElement) titleInput.value = entry.title;
          if (aboutInput instanceof HTMLTextAreaElement) aboutInput.value = entry.about || '';
          if (iconInput instanceof HTMLInputElement) iconInput.value = entry.icon || '';
          setFormMode(entry);
          form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          if (titleInput instanceof HTMLInputElement) titleInput.focus();
        });
        const share = document.createElement('button');
        share.type = 'button';
        share.className = 'account-page__remove-save';
        share.innerHTML = '<i class="fa-solid fa-link" aria-hidden="true"></i> Copy link';
        share.setAttribute('aria-label', `Copy share link for ${entry.title}`);
        share.addEventListener('click', async () => {
          const url = new URL(link.href, window.location.origin).toString();
          try {
            await navigator.clipboard.writeText(url);
            status.hidden = false;
            status.textContent = `Share link for “${entry.title}” copied to your clipboard.`;
          } catch {
            window.prompt('Copy this list link:', url);
          }
        });
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'account-page__remove-save';
        remove.innerHTML = '<i class="fa-solid fa-trash-can" aria-hidden="true"></i> Delete';
        remove.setAttribute('aria-label', `Delete the list ${entry.title}`);
        remove.addEventListener('click', async () => {
          if (session?.did !== did || !window.coffeeAndCodeAuth) return;
          remove.disabled = true;
          status.hidden = false;
          status.textContent = `Deleting “${entry.title}”…`;
          try {
            await window.coffeeAndCodeAuth.deleteList(entry.uri);
            item.remove();
            if (count) count.textContent = list.children.length ? `${list.children.length} ${list.children.length === 1 ? 'list' : 'lists'}` : '';
            status.textContent = list.children.length
              ? `Deleted “${entry.title}”.`
              : 'You have no lists yet. Create one below.';
          } catch (error) {
            status.textContent = errorMessage(error);
            remove.disabled = false;
          }
        });
        actions.append(edit, ...(entry.visibility === 'public' ? [share] : []), remove);
        item.append(actions);
        list.append(item);
      });
      if (count) count.textContent = lists.length ? `${lists.length} ${lists.length === 1 ? 'list' : 'lists'}` : '';
      if (currentPrivateListsReadWarning()) {
        status.hidden = false;
        status.textContent = currentPrivateListsReadWarning();
      } else {
        status.textContent = lists.length
          ? ''
          : 'You have no lists yet. Create one below.';
        status.hidden = Boolean(lists.length);
      }
    } catch (error) {
      status.hidden = false;
      status.textContent = errorMessage(error);
    }
  };

  await renderLists();

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (session?.did !== did || !window.coffeeAndCodeAuth) return;
    const data = new FormData(form);
    const title = String(data.get('title') || '');
    const about = String(data.get('about') || '');
    const icon = String(data.get('icon') || '');
    const visibility = data.get('visibility') === 'private' ? 'private' as const : 'public' as const;
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submit) submit.disabled = true;
    const editing = editingUri;
    if (formStatus) formStatus.textContent = editing ? 'Saving your changes…' : 'Creating your list…';
    try {
      if (editing) {
        await window.coffeeAndCodeAuth.updateList(editing, { title, about, icon });
        setFormMode(undefined);
        if (formStatus) formStatus.textContent = 'List updated.';
      } else {
        const uri = await window.coffeeAndCodeAuth.createList({ title, about, icon, visibility });
        const rkey = uri.split('/').at(-1) || '';
        form.reset();
        if (visibilityInput instanceof HTMLSelectElement) visibilityInput.disabled = false;
        if (formStatus) {
          const link = visibility === 'private'
            ? `/account/list/private/${encodeURIComponent(rkey)}`
            : `/user/${encodeURIComponent(did)}/list/${encodeURIComponent(rkey)}`;
          formStatus.innerHTML = '';
          const text = document.createElement('span');
          text.textContent = 'List created. ';
          const anchor = document.createElement('a');
          anchor.href = link;
          anchor.textContent = visibility === 'private' ? 'Open the private list' : 'Open the public page';
          formStatus.append(text, anchor);
        }
      }
      await renderLists();
    } catch (error) {
      if (formStatus) formStatus.textContent = errorMessage(error);
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}

type PrivateListDocumentSummary = { title?: string; path?: string };

async function fetchPrivateListDocumentSummary(documentUri: string): Promise<PrivateListDocumentSummary | undefined> {
  try {
    const response = await fetch(`/api/documents?uri=${encodeURIComponent(documentUri)}`, { cache: 'no-store' });
    if (!response.ok) return undefined;
    const result = await response.json() as { title?: unknown; path?: unknown };
    return {
      ...(typeof result.title === 'string' ? { title: result.title } : {}),
      ...(typeof result.path === 'string' ? { path: result.path } : {}),
    };
  } catch {
    return undefined;
  }
}

// Private list pages are intentionally client-rendered: the server cannot read
// the reader's personal Space, and it must never receive a copy of its records.
async function loadPrivateListPage(did: string) {
  const page = document.querySelector<HTMLElement>('[data-private-list-page]');
  if (!page) return;
  const rkey = page.dataset.privateListRkey || '';
  const status = page.querySelector<HTMLElement>('[data-private-list-status]');
  const titleNode = page.querySelector<HTMLElement>('[data-private-list-title]');
  const aboutNode = page.querySelector<HTMLElement>('[data-private-list-about]');
  const iconNode = page.querySelector<HTMLElement>('[data-private-list-icon]');
  const countNode = page.querySelector<HTMLElement>('[data-private-list-count]');
  const emptyNode = page.querySelector<HTMLElement>('[data-private-list-empty]');
  const itemsNode = page.querySelector<HTMLUListElement>('[data-private-list-items]');
  if (!status || !titleNode || !itemsNode || !emptyNode) return;
  if (!spacesClientEnabled()) {
    status.textContent = 'Private lists are only available on the Spaces version of Coffee & Code.';
    return;
  }

  try {
    const lists = await listOwnPrivateLists(did);
    if (session?.did !== did) return;
    const entry = lists.find((list) => list.rkey === rkey);
    if (!entry) throw new Error('That private list could not be found. It may have been deleted on another device.');

    titleNode.textContent = entry.title;
    const accountTitle = document.getElementById('account-title');
    if (accountTitle) accountTitle.textContent = entry.title;
    document.title = `${entry.title} | Coffee and Code`;
    if (entry.about && aboutNode) {
      aboutNode.textContent = entry.about;
      aboutNode.hidden = false;
    }
    if (iconNode) iconNode.replaceChildren(listIconNode(entry.icon));

    const listItems = (await listOwnPrivateListItems(did))
      .filter((item) => item.list === entry.uri)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (session?.did !== did) return;
    const summaries = new Map<string, PrivateListDocumentSummary | undefined>();
    for (let index = 0; index < listItems.length; index += 8) {
      const batch = listItems.slice(index, index + 8);
      const results = await Promise.all(batch.map((item) => fetchPrivateListDocumentSummary(item.document)));
      batch.forEach((item, batchIndex) => summaries.set(item.document, results[batchIndex]));
      if (session?.did !== did) return;
    }

    const updateCount = () => {
      const count = itemsNode.children.length;
      if (countNode) countNode.textContent = `${count} ${count === 1 ? 'post' : 'posts'}`;
      emptyNode.hidden = count > 0;
      itemsNode.hidden = count === 0;
    };

    itemsNode.replaceChildren();
    listItems.forEach((item) => {
      const summary = summaries.get(item.document);
      const title = summary?.title || 'Story on AT Protocol';
      const row = document.createElement('li');
      row.className = 'account-page__saved-item list-page__item';
      const link = document.createElement('a');
      link.href = summary?.path || `https://pdsls.dev/${item.document}`;
      link.textContent = title;
      const added = document.createElement('small');
      added.textContent = `Added ${new Date(item.createdAt).toLocaleDateString()}`;
      link.append(added);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'account-page__remove-save';
      remove.innerHTML = '<i class="fa-solid fa-trash-can" aria-hidden="true"></i> Remove';
      remove.setAttribute('aria-label', `Remove ${title} from this private list`);
      remove.addEventListener('click', async () => {
        if (session?.did !== did || !window.coffeeAndCodeAuth) return;
        remove.disabled = true;
        status.hidden = false;
        status.textContent = `Removing “${title}”…`;
        try {
          await window.coffeeAndCodeAuth.setListItem(entry.uri, item.document, false);
          row.remove();
          updateCount();
          status.textContent = `Removed “${title}” from this private list.`;
        } catch (error) {
          status.textContent = errorMessage(error);
          remove.disabled = false;
        }
      });
      row.append(link, remove);
      itemsNode.append(row);
    });
    updateCount();
    status.textContent = '';
    status.hidden = true;
  } catch (error) {
    status.hidden = false;
    status.textContent = errorMessage(error);
  }
}

// Story pages: "Add to list" opens a dialog of the reader's own lists.
document.querySelectorAll<HTMLButtonElement>('[data-reaction-subject] [data-add-to-list]').forEach((button) => {
  const container = button.closest<HTMLElement>('[data-reaction-subject]');
  const documentUri = container?.dataset.reactionSubject;
  const status = container?.querySelector<HTMLElement>('.article-reactions__status');
  const dialog = document.querySelector<HTMLDialogElement>('[data-list-dialog]');
  const dialogStatus = dialog?.querySelector<HTMLElement>('[data-list-dialog-status]');
  const dialogLists = dialog?.querySelector<HTMLUListElement>('[data-list-dialog-lists]');
  const dialogEmpty = dialog?.querySelector<HTMLElement>('[data-list-dialog-empty]');
  if (!container || !documentUri || !dialog || !dialogStatus || !dialogLists || !dialogEmpty) return;

  dialog.querySelector<HTMLButtonElement>('[data-list-dialog-close]')?.addEventListener('click', () => dialog.close());

  button.addEventListener('click', async () => {
    await oauthReady;
    if (!session || !window.coffeeAndCodeAuth) {
      const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      window.location.assign(`/auth?returnTo=${encodeURIComponent(safeReturnPath(currentPath))}`);
      return;
    }
    const did = session.did;
    dialogStatus.hidden = false;
    dialogStatus.textContent = 'Loading your lists…';
    dialogLists.replaceChildren();
    dialogEmpty.hidden = true;
    dialog.showModal();
    try {
      const lists = await window.coffeeAndCodeAuth.getListsWithMembership(documentUri);
      if (session?.did !== did) return;
      dialogLists.replaceChildren();
      lists.forEach((entry) => {
        const item = document.createElement('li');
        const label = document.createElement('label');
        label.className = 'list-dialog__list';
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = entry.inList;
        const name = document.createElement('span');
        name.append(listIconNode(entry.icon), document.createTextNode(entry.title));
        if (entry.visibility === 'private') {
          const privateBadge = document.createElement('small');
          privateBadge.textContent = ' 🔒 Private';
          name.append(privateBadge);
        }
        label.append(checkbox, name);
        item.append(label);
        dialogLists.append(item);
        checkbox.addEventListener('change', async () => {
          checkbox.disabled = true;
          dialogStatus.hidden = false;
          dialogStatus.textContent = checkbox.checked
            ? `Adding to “${entry.title}”…`
            : `Removing from “${entry.title}”…`;
          try {
            await window.coffeeAndCodeAuth!.setListItem(entry.uri, documentUri, checkbox.checked);
            dialogStatus.textContent = checkbox.checked
              ? `Added to “${entry.title}”.`
              : `Removed from “${entry.title}”.`;
            if (status) {
              status.textContent = checkbox.checked
                ? `Story added to your list “${entry.title}”.`
                : `Story removed from your list “${entry.title}”.`;
            }
          } catch (error) {
            checkbox.checked = !checkbox.checked;
            dialogStatus.textContent = errorMessage(error);
          } finally {
            checkbox.disabled = false;
          }
        });
      });
      dialogEmpty.hidden = Boolean(lists.length);
      if (currentPrivateListsReadWarning()) {
        dialogStatus.hidden = false;
        dialogStatus.textContent = currentPrivateListsReadWarning();
      } else {
        dialogStatus.hidden = true;
        dialogStatus.textContent = '';
      }
    } catch (error) {
      dialogStatus.hidden = false;
      dialogStatus.textContent = errorMessage(error);
    }
  });
});

// Public list pages: enable owner controls (remove items, share link).
document.querySelectorAll<HTMLElement>('[data-list-page]').forEach((page) => {
  const ownerDid = page.dataset.listOwnerDid || '';
  const listUri = page.dataset.listUri || '';
  const status = page.querySelector<HTMLElement>('[data-list-status]');
  const share = page.querySelector<HTMLButtonElement>('[data-list-share]');
  const manage = page.querySelector<HTMLElement>('[data-list-manage]');
  const itemsList = page.querySelector<HTMLUListElement>('[data-list-items]');
  const empty = page.querySelector<HTMLElement>('[data-list-empty]');

  share?.addEventListener('click', async () => {
    const url = window.location.href;
    try {
      await navigator.clipboard.writeText(url);
      if (status) status.textContent = 'List link copied to your clipboard.';
    } catch {
      window.prompt('Copy this list link:', url);
    }
  });

  void (async () => {
    await oauthReady;
    if (!session || session.did !== ownerDid || !listUriPattern.test(listUri)) return;
    manage?.removeAttribute('hidden');
    page.querySelectorAll<HTMLButtonElement>('[data-list-remove-item]').forEach((remove) => {
      remove.hidden = false;
      remove.addEventListener('click', async () => {
        if (session?.did !== ownerDid) return;
        const rkey = remove.dataset.itemRkey || '';
        const title = remove.dataset.itemTitle || 'story';

        if (!/^[a-zA-Z0-9._~:-]+$/.test(rkey)) return;
        remove.disabled = true;
        if (status) status.textContent = `Removing “${title}”…`;
        try {
          await repoRequest('com.atproto.repo.deleteRecord', {
            repo: ownerDid,
            collection: listItemCollection,
            rkey,
          });
          remove.closest('li')?.remove();
          if (status) status.textContent = `Removed “${title}” from this list.`;
          if (itemsList && !itemsList.children.length) {
            itemsList.hidden = true;
            if (empty) empty.hidden = false;
          }
        } catch (error) {
          if (status) status.textContent = errorMessage(error);
          remove.disabled = false;
        }
      });
    });
  })();
});

// Article share buttons: native Web Share API (when available) and copy link.
document.querySelectorAll<HTMLElement>('.article-share').forEach((shareSection) => {
  const status = shareSection.closest('.article-engagement')?.querySelector<HTMLElement>('.article-reactions__status');
  const title = shareSection.dataset.shareTitle || document.title;
  const url = shareSection.dataset.shareUrl || window.location.href;

  const nativeShare = shareSection.querySelector<HTMLButtonElement>('[data-share-native]');
  if (nativeShare && typeof navigator.share === 'function') {
    nativeShare.hidden = false;
    nativeShare.addEventListener('click', async () => {
      try {
        await navigator.share({ title, url });
        if (status) status.textContent = 'Thanks for sharing this story.';
      } catch (error) {
        if ((error as DOMException)?.name === 'AbortError') return;
        if (status) status.textContent = errorMessage(error);
      }
    });
  }

  // "Copy link" expands in place to a choice between the canonical URL and a
  // Privo short link. Short links are looked up or created server-side at
  // /api/shortlink so the API key never reaches the browser.
  const copyToggle = shareSection.querySelector<HTMLButtonElement>('[data-share-copy]');
  const copyPanel = shareSection.querySelector<HTMLElement>('[data-share-copy-panel]');
  const copyFull = shareSection.querySelector<HTMLButtonElement>('[data-share-copy-full]');
  const copyShort = shareSection.querySelector<HTMLButtonElement>('[data-share-copy-short]');

  const copyText = async (text: string, fallbackLabel: string) => {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      window.prompt(fallbackLabel, text);
      return false;
    }
  };

  if (copyToggle && copyPanel && copyFull && copyShort) {
    const setPanelOpen = (open: boolean) => {
      copyPanel.hidden = !open;
      copyToggle.setAttribute('aria-expanded', String(open));
    };
    copyToggle.addEventListener('click', () => {
      setPanelOpen(copyPanel.hidden);
    });
    document.addEventListener('click', (event) => {
      if (copyPanel.hidden || shareSection.contains(event.target as Node)) return;
      setPanelOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !copyPanel.hidden) {
        setPanelOpen(false);
        copyToggle.focus();
      }
    });

    copyFull.addEventListener('click', async () => {
      const copied = await copyText(url, 'Copy this story link:');
      if (copied && status) status.textContent = 'Story link copied to your clipboard.';
    });

    copyShort.addEventListener('click', async () => {
      copyShort.disabled = true;
      if (status) status.textContent = 'Getting the short link…';
      try {
        const response = await fetch(`/api/shortlink?path=${encodeURIComponent(window.location.pathname)}`);
        const data = await response.json() as { shortUrl?: string; error?: string };
        if (!response.ok || !data.shortUrl) {
          throw new Error(data.error || 'Could not get the short link.');
        }
        const copied = await copyText(data.shortUrl, 'Copy this short link:');
        if (copied && status) status.textContent = `Short link copied: ${data.shortUrl}`;
      } catch (error) {
        if (status) status.textContent = errorMessage(error);
      } finally {
        copyShort.disabled = false;
      }
    });
  } else {
    copyToggle?.addEventListener('click', async () => {
      const copied = await copyText(url, 'Copy this story link:');
      if (copied && status) status.textContent = 'Story link copied to your clipboard.';
    });
  }
});

// ---------------------------------------------------------------------------
// Author drafts — cc.coffeencode.author.draft records whose `document` field
// holds a pub.leaflet.document built from pub.leaflet.blocks.* blocks.
// ---------------------------------------------------------------------------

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

function draftEscapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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
    for (const facet of valid) {
      if (facet.index.byteStart <= start && facet.index.byteEnd >= end) {
        for (const feature of facet.features) {
          active.add(feature.$type);
          if (feature.$type === `${LEAFLET_FACET}#link` && typeof feature.uri === 'string') link = feature.uri;
        }
      }
    }
    if (active.has(`${LEAFLET_FACET}#bold`)) segment = `<strong>${segment}</strong>`;
    if (active.has(`${LEAFLET_FACET}#italic`)) segment = `<em>${segment}</em>`;
    if (active.has(`${LEAFLET_FACET}#underline`)) segment = `<u>${segment}</u>`;
    if (active.has(`${LEAFLET_FACET}#strikethrough`)) segment = `<s>${segment}</s>`;
    if (active.has(`${LEAFLET_FACET}#highlight`)) segment = `<mark>${segment}</mark>`;
    if (active.has(`${LEAFLET_FACET}#code`)) segment = `<code>${segment}</code>`;
    if (link) segment = `<a href="${draftEscapeHtml(link)}" target="_blank" rel="noopener">${segment}</a>`;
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

async function loadDraftListPage(did: string) {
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

  if (spacesClientEnabled() && newButton && !section.dataset.spacesMigrationReady) {
    section.dataset.spacesMigrationReady = 'true';
    const migrateButton = document.createElement('button');
    migrateButton.type = 'button';
    migrateButton.className = newButton.className;
    migrateButton.textContent = 'Mirror posts to Spaces';
    newButton.insertAdjacentElement('afterend', migrateButton);
    migrateButton.addEventListener('click', async () => {
      migrateButton.disabled = true;
      status.textContent = 'Scanning published standard.site documents…';
      try {
        const standardQuery = new URLSearchParams({ repo: did, collection: 'site.standard.document', limit: '100' });
        const leafletQuery = new URLSearchParams({ repo: did, collection: 'pub.leaflet.document', limit: '100' });
        const [standardResponse, leafletResponse] = await Promise.all([
          repoRequest(`com.atproto.repo.listRecords?${standardQuery}`),
          repoRequest(`com.atproto.repo.listRecords?${leafletQuery}`).catch(() => undefined),
        ]);
        const standardPayload = await standardResponse.json() as {
          records?: Array<{ uri?: unknown; value?: Record<string, unknown> }>;
        };
        const leafletPayload = leafletResponse?.ok
          ? await leafletResponse.json() as { records?: Array<{ uri?: unknown; value?: Record<string, unknown> }> }
          : { records: [] };
        const leafletByPost = new Map<string, string>();
        for (const record of leafletPayload.records || []) {
          const postRef = record.value?.postRef;
          const postUri = typeof postRef === 'object' && postRef !== null && typeof (postRef as { uri?: unknown }).uri === 'string'
            ? (postRef as { uri: string }).uri
            : '';
          if (postUri && typeof record.uri === 'string') leafletByPost.set(postUri, record.uri);
        }
        const now = new Date().toISOString();
        const references = (standardPayload.records || []).flatMap((record) => {
          if (typeof record.uri !== 'string' || !record.value) return [];
          const documentUri = record.uri;
          const rkey = documentUri.split('/').pop() || '';
          const site = typeof record.value.site === 'string' ? record.value.site : '';
          if (!rkey || !site.startsWith('at://')) return [];
          const publishedAt = typeof record.value.publishedAt === 'string' ? record.value.publishedAt : undefined;
          const createdAt = typeof record.value.createdAt === 'string' ? record.value.createdAt : publishedAt || now;
          return [{
            rkey,
            reference: {
              document: documentUri,
              ...(leafletByPost.get(documentUri) ? { leaflet: leafletByPost.get(documentUri)! } : {}),
              site,
              ...(publishedAt ? { publishedAt } : {}),
              createdAt,
            },
          }];
        });
        if (!references.length) {
          status.textContent = 'No standard.site documents were found to mirror.';
          return;
        }
        status.textContent = `Writing ${references.length} publication Space reference${references.length === 1 ? '' : 's'}…`;
        await putPublicationReferences(requireSession(), references);
        status.textContent = `Mirrored ${references.length} post${references.length === 1 ? '' : 's'} into the publication Space.`;
      } catch (error) {
        status.textContent = errorMessage(error);
      } finally {
        migrateButton.disabled = false;
      }
    });
  }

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

async function loadDraftEditor(did: string) {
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
  const slashMenuKeydown = (editable: HTMLElement, event: KeyboardEvent): boolean => {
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

  const makeEditable = (block: DraftBlock, itemHtml = '', className = 'draft-block__editable') => {
    const editable = document.createElement('div');
    editable.className = className;
    editable.contentEditable = 'true';
    editable.spellcheck = !spellEnabled;
    editable.dataset.placeholder = draftBlockLabel[block.type];
    editable.innerHTML = itemHtml;
    editable.addEventListener('input', changed);
    editable.addEventListener('input', () => scheduleLint(editable));
    editable.addEventListener('input', () => updateSlashMenu(editable));
    editable.addEventListener('blur', () => window.setTimeout(hidePopover, 120));
    editable.addEventListener('blur', () => window.setTimeout(closeSlashMenu, 120));
    scheduleLint(editable, 1500);
    editable.addEventListener('keydown', (event) => {
      if (slashMenuKeydown(editable, event)) {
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
      if (!(node instanceof HTMLElement)) return;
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

  const insertImportedBlock = ({ model, html = '', rows }: ImportedBlock) => {
    const isList = model.type === 'unorderedList' || model.type === 'orderedList';
    const element = insertBlock(model, undefined, isList ? (rows?.[0] || '') : html);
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
    imported.forEach(insertImportedBlock);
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
      element.querySelector('input')?.focus();
      changed();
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
  const draftSources = () => [...new Set(sourcesInput.value.split('\n').map((line) => line.trim()).filter(Boolean))];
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
      const draftRecord = {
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
      };
      await repoRequest('com.atproto.repo.putRecord', {
        repo: did,
        collection: DRAFT_COLLECTION,
        rkey,
        record: draftRecord,
      });
      let spaceMirrorWarning = '';
      if (spacesClientEnabled()) {
        try {
          const embargoed = Boolean(state.publishedAt && Date.parse(state.publishedAt) > Date.now());
          await putEditorialDraft(requireSession(), rkey, draftRecord, {
            state: embargoed ? 'scheduled' : state.publishedAt ? 'published' : 'draft',
            ...(state.postUri ? { document: state.postUri } : {}),
            ...(state.publishedUri ? { leaflet: state.publishedUri } : {}),
            ...(publicationInput.value.trim() ? { site: publicationInput.value.trim() } : {}),
            ...(embargoed && state.publishedAt ? { scheduledFor: state.publishedAt } : {}),
            ...(state.publishedAt ? { publishedAt: state.publishedAt } : {}),
          });
        } catch (error) {
          console.error('Could not mirror draft into the editorial Space:', error);
          spaceMirrorWarning = error instanceof Error ? error.message : 'The editorial Space mirror failed.';
        }
      }
      // The draft record now matches the editor, so videos removed from an
      // unpublished draft can leave the bucket. Published-story videos wait for
      // the next successful update so the live post never loses its bytes.
      void cleanupDraftVideoDeletions();
      if (state.postUri && !metadataValidationError()) {
        // The published story's sources card lives in a separate record keyed
        // by the post rkey; keep it in step with the draft fields.
        try { await syncPostMetadata(); } catch { /* Metadata sync must not fail the draft sync. */ }
      }
      state.exists = true;
      // A synced draft record is previewable by link.
      if (previewLinkButton) previewLinkButton.hidden = false;
      state.savedVersion = versionAtStart;
      // If edits arrived mid-sync the backup holds them; only clear when clean.
      if (state.version === state.savedVersion) clearBackup();
      statusEl.textContent = `Synced at ${new Date().toLocaleTimeString(undefined, { timeStyle: 'short' })}.${spaceMirrorWarning ? ` Space mirror warning: ${spaceMirrorWarning}` : ''}`;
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
        let basePath = '';
        try {
          basePath = new URL(publicationUrls.get(site) || '').pathname.replace(/\/+$/, '');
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
        const documentPath = basePath && pagePath.startsWith(`${basePath}/`)
          ? pagePath.slice(basePath.length)
          : pagePath;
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
          let priorUpdates: Array<{ at: string; note?: string }> = [];
          try {
            const existingResponse = await repoRequest(`com.atproto.repo.getRecord?${new URLSearchParams({ repo: did, collection: 'site.standard.document', rkey: existingPostRkey })}`);
            if (existingResponse.ok) {
              const existingValue = (await existingResponse.json() as { value?: { updates?: unknown } }).value;
              if (Array.isArray(existingValue?.updates)) {
                priorUpdates = existingValue.updates.filter(
                  (entry): entry is { at: string; note?: string } => Boolean(entry) && typeof (entry as { at?: unknown }).at === 'string',
                );
              }
            }
          } catch { /* Update history is best-effort — the record still writes. */ }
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
      let spacePublishWarning = '';
      if (spacesClientEnabled() && site && state.postUri) {
        try {
          const publicationRkey = state.postUri.split('/').pop() || '';
          await putPublicationReference(requireSession(), publicationRkey, {
            document: state.postUri,
            leaflet: state.publishedUri,
            site,
            publishedAt,
            createdAt: state.createdAt || now,
          });
        } catch (error) {
          console.error('Could not write the publication Space reference:', error);
          spacePublishWarning = error instanceof Error ? error.message : 'The publication Space reference failed.';
        }
      }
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
      if (spacePublishWarning) statusEl.textContent += ` Space mirror warning: ${spacePublishWarning}`;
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
          lastWrittenMetadata = JSON.stringify({ postRkey, sources: draftSources(), backlink: draftBacklink() });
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

// ---------------------------------------------------------------------------
// Publication creator — /account/author/create (unlinked page). Uses a
// dedicated OAuth client whose only grant is site.standard.publication plus
// image blobs, so the permission never lands in the main session's scope. Its
// OAuth callback lands back on this same page.
// ---------------------------------------------------------------------------

const createClientScope = (rawCreateClientMetadata as { scope?: string }).scope
  || 'atproto repo:site.standard.publication?action=create&action=update&action=delete blob:image/*';
let publicationClient: BrowserOAuthClient | undefined;
let publicationClientInit: Promise<Awaited<ReturnType<BrowserOAuthClient['init']>>> | undefined;

function getPublicationClient() {
  if (!publicationClient) {
    publicationClient = new BrowserOAuthClient({
      clientMetadata: rawCreateClientMetadata as OAuthClientMetadataInput,
      handleResolver,
    });
  }
  if (!publicationClientInit) publicationClientInit = publicationClient.init();
  return { client: publicationClient, initialized: publicationClientInit };
}

function hexToRgb(value: string): { r: number; g: number; b: number } | undefined {
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (!match) return undefined;
  const rgb = parseInt(match[1], 16);
  return { r: (rgb >> 16) & 255, g: (rgb >> 8) & 255, b: rgb & 255 };
}

async function loadCreatePublication() {
  const page = document.querySelector<HTMLElement>('[data-publication-create]');
  if (!page || page.dataset.pubCreateLoaded) return;
  page.dataset.pubCreateLoaded = '1';

  const signinPanel = page.querySelector<HTMLElement>('[data-pub-signin]');
  const identifierInput = page.querySelector<HTMLInputElement>('[data-pub-identifier]');
  const signinButton = page.querySelector<HTMLButtonElement>('[data-pub-signin-button]');
  const form = page.querySelector<HTMLFormElement>('[data-pub-form]');
  const nameInput = page.querySelector<HTMLInputElement>('[data-pub-name]');
  const descriptionInput = page.querySelector<HTMLTextAreaElement>('[data-pub-description]');
  const iconInput = page.querySelector<HTMLInputElement>('[data-pub-icon]');
  const widthInput = page.querySelector<HTMLInputElement>('[data-pub-width]');
  const submitButton = page.querySelector<HTMLButtonElement>('[data-pub-submit]');
  const switchButton = page.querySelector<HTMLButtonElement>('[data-pub-switch]');
  const status = page.querySelector<HTMLElement>('[data-pub-status]');
  const result = page.querySelector<HTMLElement>('[data-pub-result]');
  const registeredSection = page.querySelector<HTMLElement>('[data-pub-registered]');
  const registeredList = page.querySelector<HTMLElement>('[data-pub-registered-list]');
  const adminPanel = page.querySelector<HTMLElement>('[data-pub-admin]');
  const addUriInput = page.querySelector<HTMLInputElement>('[data-pub-add-uri]');
  const addButton = page.querySelector<HTMLButtonElement>('[data-pub-add-button]');
  if (!signinPanel || !form || !nameInput || !status || !result || !submitButton) return;

  // Publications only appear on the site once the owner lists them in
  // cc.coffeencode.publications on their repo. That record is public, so the
  // list below renders for everyone; the add/remove controls need the owner's
  // session in the create client.
  const SITE_OWNER_DID = 'did:plc:l37td5yhxl2irrzrgvei4qay';
  const SITE_OWNER_PDS = 'https://account.coffeencode.cc';
  const PUBLICATIONS_COLLECTION = 'cc.coffeencode.publications';
  const publicationUriPattern = /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/site\.standard\.publication\/[a-zA-Z0-9._~:-]+$/;

  type RegisteredPublication = { uri: string; rkey: string; name?: string; owned: boolean };
  const readRegistered = async (): Promise<RegisteredPublication[]> => {
    // The list reads at://{SITE_OWNER_DID}/cc.coffeencode.publications/self —
    // its `publications` array is what this section shows and manages. The
    // site itself additionally auto-discovers publications in the owner's
    // repo; those appear here only once registered in the record.
    const configQuery = new URLSearchParams({ repo: SITE_OWNER_DID, collection: PUBLICATIONS_COLLECTION, rkey: 'self' });
    const configResponse = await fetch(`${SITE_OWNER_PDS}/xrpc/com.atproto.repo.getRecord?${configQuery}`);
    const record = configResponse.ok
      ? await configResponse.json() as { value?: { publications?: unknown } }
      : {};
    const raw = Array.isArray(record.value?.publications) ? record.value.publications : [];
    const uris = [...new Set(
      raw.filter((uri): uri is string => typeof uri === 'string' && publicationUriPattern.test(uri)),
    )];
    const entries: RegisteredPublication[] = [];
    for (const uri of uris) {
      const parts = uri.match(/^at:\/\/([^/]+)\/[^/]+\/([^/]+)$/)!;
      const owned = parts[1] === SITE_OWNER_DID;
      let name: string | undefined;
      try {
        const pds = owned ? SITE_OWNER_PDS : (await resolveSignInPds(parts[1])).pds;
        const pubQuery = new URLSearchParams({ repo: parts[1], collection: 'site.standard.publication', rkey: parts[2] });
        const pubResponse = await fetch(`${pds}/xrpc/com.atproto.repo.getRecord?${pubQuery}`);
        if (pubResponse.ok) {
          const pub = await pubResponse.json() as { value?: { name?: unknown } };
          if (typeof pub.value?.name === 'string' && pub.value.name) name = pub.value.name;
        }
      } catch { /* Name is decorative — the URI still lists. */ }
      entries.push({ uri, rkey: parts[2], name, owned });
    }
    return entries;
  };

  let pubSession: OAuthSession | undefined;
  let initError: unknown;
  try {
    const { initialized } = getPublicationClient();
    const resolved = await initialized;
    if (resolved) pubSession = resolved.session;
  } catch (error) {
    initError = error;
  }

  const writeRegistered = async (publications: string[]) => {
    const activeSession = pubSession;
    if (!activeSession || activeSession.did !== SITE_OWNER_DID) throw new Error('Only the site owner can change the publications list.');
    const query = new URLSearchParams({ repo: activeSession.did, collection: PUBLICATIONS_COLLECTION, rkey: 'self' });
    const getResponse = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query}`);
    let value: Record<string, unknown> = { $type: PUBLICATIONS_COLLECTION, publications: [] };
    if (getResponse.ok) {
      const record = await getResponse.json() as { value?: Record<string, unknown> };
      if (record.value && typeof record.value === 'object') value = record.value;
    }
    value.$type = PUBLICATIONS_COLLECTION;
    value.publications = publications;
    const putResponse = await activeSession.fetchHandler('/xrpc/com.atproto.repo.putRecord', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: activeSession.did, collection: PUBLICATIONS_COLLECTION, rkey: 'self', record: value }),
    });
    if (!putResponse.ok) {
      const payload = await putResponse.json().catch(() => null) as { error?: string; message?: string } | null;
      throw new Error([payload?.error, payload?.message].filter(Boolean).join(': ') || `The publications record could not be saved (${putResponse.status}).`);
    }
  };

  const renderRegistered = async () => {
    if (!registeredSection || !registeredList) return;
    registeredSection.hidden = false;
    const entries = await readRegistered();
    registeredList.replaceChildren();
    if (!entries.length) {
      const empty = document.createElement('li');
      empty.textContent = 'No publications are registered yet.';
      registeredList.append(empty);
      return;
    }
    for (const entry of entries) {
      const item = document.createElement('li');
      const label = document.createElement('code');
      label.textContent = `${entry.name ? `${entry.name} — ` : ''}${entry.uri}${entry.owned ? ' (site publication)' : ''}`;
      item.append(label);
      if (pubSession?.did === SITE_OWNER_DID) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Remove';
        remove.addEventListener('click', async () => {
          remove.disabled = true;
          try {
            // Removing unregisters the URI from the publications record — it
            // never deletes the site.standard.publication record itself.
            const current = await readRegistered();
            await writeRegistered(current.map((candidate) => candidate.uri).filter((uri) => uri !== entry.uri));
            await renderRegistered();
          } catch (error) {
            status.textContent = errorMessage(error);
            remove.disabled = false;
          }
        });
        item.append(remove);
      }
      registeredList.append(item);
    }
  };
  void renderRegistered();

  if (adminPanel && pubSession?.did === SITE_OWNER_DID) {
    adminPanel.hidden = false;
    addButton?.addEventListener('click', async () => {
      const uri = (addUriInput?.value || '').trim();
      if (!publicationUriPattern.test(uri)) {
        status.textContent = 'That is not a site.standard.publication URI.';
        return;
      }
      addButton.disabled = true;
      try {
        const current = await readRegistered();
        const publications = current.map((candidate) => candidate.uri);
        if (!publications.includes(uri)) publications.push(uri);
        await writeRegistered(publications);
        if (addUriInput) addUriInput.value = '';
        await renderRegistered();
        status.textContent = 'Publication added — it will list on the site within a couple of minutes.';
      } catch (error) {
        status.textContent = errorMessage(error);
      } finally {
        addButton.disabled = false;
      }
    });
  }

  if (!pubSession) {
    signinPanel.hidden = false;
    status.textContent = initError
      ? (initError instanceof Error ? initError.message : 'Publication sign-in could not initialize.')
      : '';
    signinButton?.addEventListener('click', async () => {
      const identifier = identifierInput?.value.trim() || '';
      if (!identifier) {
        status.textContent = 'Enter your handle or DID first.';
        return;
      }
      signinButton.disabled = true;
      status.textContent = 'Redirecting to your account provider…';
      try {
        await publicationClient!.signInRedirect(identifier as Parameters<BrowserOAuthClient['signInRedirect']>[0], { scope: createClientScope });
      } catch (error) {
        signinButton.disabled = false;
        status.textContent = errorMessage(error);
      }
    });
    return;
  }

  signinPanel.hidden = true;
  form.hidden = false;
  status.textContent = '';

  switchButton?.addEventListener('click', async () => {
    await pubSession!.signOut().catch(() => { /* Local sign-out is what matters. */ });
    window.location.reload();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const activeSession = pubSession;
    if (!activeSession) return;
    submitButton.disabled = true;
    status.textContent = 'Creating your publication…';
    result.hidden = true;
    try {
      const name = nameInput.value.trim();
      if (!name) throw new Error('Give your publication a name.');
      const description = descriptionInput?.value.trim() || '';
      const pageWidth = Math.min(2000, Math.max(320, parseInt(widthInput?.value || '', 10) || 768));

      // The publication URL keys on the account's handle — that's how the site
      // mounts it under /author/{handle}.
      let handle: string = activeSession.did;
      try {
        const profileResponse = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(activeSession.did)}`);
        if (profileResponse.ok) {
          const profile = await profileResponse.json() as { handle?: unknown };
          if (typeof profile.handle === 'string' && profile.handle) handle = profile.handle;
        }
      } catch { /* A DID path works as a fallback — author pages resolve DIDs. */ }

      let iconBlob: unknown;
      const iconFile = iconInput?.files?.[0];
      if (iconFile) {
        const upload = await activeSession.fetchHandler('/xrpc/com.atproto.repo.uploadBlob', {
          method: 'POST',
          headers: { 'Content-Type': iconFile.type || 'application/octet-stream' },
          body: iconFile,
        });
        const uploadPayload = await upload.json().catch(() => null) as { blob?: unknown; error?: string; message?: string } | null;
        if (!upload.ok || !uploadPayload?.blob) {
          throw new Error([uploadPayload?.error, uploadPayload?.message].filter(Boolean).join(': ')
            || `Icon upload failed (${upload.status}).`);
        }
        iconBlob = uploadPayload.blob;
      }

      const color = (key: string) => hexToRgb(
        page.querySelector<HTMLInputElement>(`[data-pub-color="${key}"]`)?.value || '',
      );
      const accent = color('accent');
      const accentForeground = color('accentForeground');
      const background = color('background');
      const foreground = color('foreground');
      const rgb = (type: string, value?: { r: number; g: number; b: number }) => value
        ? { $type: type, ...value }
        : undefined;

      const record: Record<string, unknown> = {
        $type: 'site.standard.publication',
        name,
        url: `https://coffeencode.cc/author/${encodeURIComponent(handle)}`,
        ...(description ? { description } : {}),
        ...(iconBlob ? { icon: iconBlob } : {}),
        ...(accent && accentForeground && background && foreground
          ? {
            basicTheme: {
              $type: 'site.standard.theme.basic',
              accent: rgb('site.standard.theme.color#rgb', accent),
              accentForeground: rgb('site.standard.theme.color#rgb', accentForeground),
              background: rgb('site.standard.theme.color#rgb', background),
              foreground: rgb('site.standard.theme.color#rgb', foreground),
            },
            theme: {
              $type: 'pub.leaflet.publication#theme',
              accentBackground: rgb('pub.leaflet.theme.color#rgb', accent),
              accentText: rgb('pub.leaflet.theme.color#rgb', accentForeground),
              backgroundColor: rgb('pub.leaflet.theme.color#rgb', background),
              primary: rgb('pub.leaflet.theme.color#rgb', foreground),
              bodyFont: 'source-sans',
              headingFont: 'lora',
              pageBackground: { $type: 'pub.leaflet.theme.color#rgba', a: 100, b: 0, g: 0, r: 255 },
              pageWidth,
              showPageBackground: false,
            },
          }
          : {}),
        preferences: {
          prevNextDirection: 'rtl',
          showComments: true,
          showFirstLast: false,
          showInDiscover: true,
          showMentions: true,
          showPrevNext: true,
          showRecommends: true,
        },
      };

      const response = await activeSession.fetchHandler('/xrpc/com.atproto.repo.createRecord', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: activeSession.did, collection: 'site.standard.publication', record }),
      });
      const payload = await response.json().catch(() => null) as { uri?: unknown; error?: string; message?: string } | null;
      if (!response.ok || typeof payload?.uri !== 'string') {
        throw new Error([payload?.error, payload?.message].filter(Boolean).join(': ')
          || `The account provider did not create the record (${response.status}).`);
      }
      const uri = payload.uri;
      status.textContent = 'Publication created.';
      const isOwner = activeSession.did === SITE_OWNER_DID;
      result.innerHTML = `<strong>Publication URI</strong><br><code>${draftEscapeHtml(uri)}</code><br>`
        + `Paste this into the <strong>Publication</strong> field in your draft's document settings to publish under it. `
        + (isOwner
          ? 'It is already a site publication — the site discovers it automatically.'
          : 'The site lists it once the owner adds the URI under <em>Publications on Coffee &amp; Code</em> below. ')
        + `<a href="https://pdsls.dev/${draftEscapeHtml(uri)}" target="_blank" rel="noopener">View on PDSls <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a> · `
        + `<a href="/account/author/draft">Open your drafts <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>`;
      result.hidden = false;
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'The publication could not be created.';
    } finally {
      submitButton.disabled = false;
    }
  });
}
