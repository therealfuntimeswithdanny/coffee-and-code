import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import { Agent } from '@atproto/api';

const SESSION_KEY = 'coffee-and-code:account-did';
const AUTHOR_KEY = 'coffee-and-code:account-author';
const KNOWN_ACCOUNTS_KEY = 'coffee-and-code:known-accounts';
const REDIRECT = 'cc.coffeencode:/auth/callback';
const WEB_REDIRECT = 'https://coffeencode.cc/auth';
const AUTHOR_SCOPE = 'include:cc.coffeencode.authAuthor';

const clientMetadata = {
  client_id: 'https://coffeencode.cc/oauth-client-metadata.json',
  client_name: 'Coffee & Code',
  client_uri: 'https://coffeencode.cc',
  logo_uri: 'https://coffeencode.cc/favicon.png',
  tos_uri: 'https://coffeencode.cc/terms',
  policy_uri: 'https://coffeencode.cc/privacy',
  redirect_uris: [WEB_REDIRECT, REDIRECT],
  scope: 'atproto repo:cc.coffeencode.link?action=create&action=delete repo:cc.coffeencode.follow?action=create&action=delete include:cc.coffeencode.authAuthor include:cc.coffeencode.fullPermissions include:cc.coffeencode.authMigration include:cc.coffeencode.authForum include:site.standard.authSocial repo:cc.coffeencode.block?action=create&action=delete repo:cc.coffeencode.save?action=create&action=delete repo:cc.coffeencode.notifications.read?action=create&action=update&action=delete repo:app.bsky.graph.follow?action=create&action=delete repo:app.bsky.graph.block?action=create&action=delete repo:at.margin.note?action=create&action=delete repo:at.margin.collectionItem?action=create&action=delete repo:at.margin.collection?action=create&action=update&action=delete repo:network.cosmik.collection?action=create&action=update&action=delete repo:network.cosmik.collectionLink?action=create&action=delete',
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  application_type: 'native',
  token_endpoint_auth_method: 'none',
  dpop_bound_access_tokens: true,
};

async function fetchWithTimeout(input, init, timeoutMs) {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request;
  const controller = new AbortController();
  const sourceSignal = init?.signal || (isRequest ? input.signal : null);
  const abortFromSource = () => controller.abort();
  if (sourceSignal?.aborted) controller.abort();
  else sourceSignal?.addEventListener('abort', abortFromSource, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await globalThis.fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
    sourceSignal?.removeEventListener('abort', abortFromSource);
  }
}

async function canSafelyTimeOutPost(input, init) {
  try {
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    let body = typeof init?.body === 'string' ? init.body : '';
    if (!body && isRequest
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

// Discovery and metadata requests are idempotent GETs, so they can time out
// safely. Most POSTs can also be bounded, but refresh-token rotation remains
// excluded because refresh tokens are single-use; aborting one after the server
// consumed it would be worse than waiting for the provider to answer.
async function oauthNetworkFetch(input, init) {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request;
  const method = (init?.method || (isRequest ? input.method : 'GET')).toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    if (method !== 'POST' || !(await canSafelyTimeOutPost(input, init))) return globalThis.fetch(input, init);
  }
  return fetchWithTimeout(input, init, 12_000);
}

// Expo Go does not contain the native DPoP/key module used by this client.
// Keep the native package out of module initialization so public reading can
// still run in Expo Go; load it only in a development/standalone build.
const isExpoGo = Constants.appOwnership === 'expo';
let client;

function getClient() {
  if (isExpoGo) {
    throw new Error('AT Protocol sign-in needs the Coffee & Code development app. Expo Go can still browse stories and use the public API.');
  }
  if (!client) {
    const { ExpoOAuthClient } = require('./oauth-client-entry');
    client = new ExpoOAuthClient({
      clientMetadata,
      handleResolver: 'https://bsky.social',
      fetch: oauthNetworkFetch,
      onSessionDeleted: (did) => {
        void (async () => {
          if ((await AsyncStorage.getItem(SESSION_KEY).catch(() => null)) === did) {
            await AsyncStorage.multiRemove([SESSION_KEY, AUTHOR_KEY]).catch(() => {});
          }
          await forgetAccount(did).catch(() => {});
        })();
      },
    });
  }
  return client;
}

function scopeForAccount(author) {
  return author ? clientMetadata.scope : clientMetadata.scope.replace(`${AUTHOR_SCOPE} `, '');
}

// Accounts that have signed in on this device, for the account switcher.
// Each entry is { did, handle?, displayName?, avatar?, author? }.
export async function listKnownAccounts() {
  try {
    const parsed = JSON.parse((await AsyncStorage.getItem(KNOWN_ACCOUNTS_KEY)) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry) => entry && typeof entry.did === 'string' && entry.did.startsWith('did:'));
  } catch {
    return [];
  }
}

async function saveKnownAccounts(accounts) {
  try {
    await AsyncStorage.setItem(KNOWN_ACCOUNTS_KEY, JSON.stringify(accounts.slice(0, 12)));
  } catch { /* The switcher just won't persist. */ }
}

export async function rememberAccount(did, patch = {}) {
  if (typeof did !== 'string' || !did.startsWith('did:')) return;
  const accounts = await listKnownAccounts();
  const existing = accounts.find((account) => account.did === did);
  if (existing) Object.assign(existing, patch);
  else accounts.unshift({ did, ...patch });
  await saveKnownAccounts(accounts);
}

export async function forgetAccount(did) {
  await saveKnownAccounts((await listKnownAccounts()).filter((account) => account.did !== did));
}

// Fills in public profile details for switcher rows that only know a DID.
export async function backfillKnownAccount(did) {
  try {
    const response = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`);
    if (!response.ok) return;
    const profile = await response.json();
    await rememberAccount(did, {
      ...(typeof profile.handle === 'string' ? { handle: profile.handle } : {}),
      ...(typeof profile.displayName === 'string' ? { displayName: profile.displayName } : {}),
      ...(typeof profile.avatar === 'string' ? { avatar: profile.avatar } : {}),
    });
  } catch { /* Rows fall back to the DID. */ }
}

function oauthErrorName(error) {
  return error?.name || error?.constructor?.name || '';
}

// The oauth-client package deletes the stored grant itself when these errors
// are definitive. Everything else (offline, DNS, a 5xx, a timeout) is allowed
// to keep the account keys so the next launch/foreground can try again.
function isPermanentSessionError(error) {
  if (!error) return false;
  const name = oauthErrorName(error);
  if (name === 'TokenRefreshError'
    || name === 'TokenInvalidError'
    || name === 'TokenRevokedError'
    || name === 'AuthMethodUnsatisfiableError') {
    return true;
  }
  if (typeof AggregateError !== 'undefined' && error instanceof AggregateError) {
    return error.errors?.some(isPermanentSessionError) || false;
  }
  return error.cause ? isPermanentSessionError(error.cause) : false;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientOAuthError(error) {
  if (!error || isPermanentSessionError(error)) return false;
  const name = oauthErrorName(error);
  if (name === 'FetchRequestError' || name === 'AbortError' || name === 'TimeoutError') return true;
  const status = error.status || error.statusCode;
  if (status === 408 || status === 429 || status >= 500) return true;
  if (typeof AggregateError !== 'undefined' && error instanceof AggregateError) {
    return error.errors?.some(isTransientOAuthError) || false;
  }
  return error.cause ? isTransientOAuthError(error.cause) : false;
}

function shouldRetryOAuthSignIn(error) {
  if (/authentication cancelled/i.test(error?.message || '')) return false;
  const providerError = error?.params?.get?.('error');
  if (providerError) return providerError === 'server_error' || providerError === 'temporarily_unavailable';
  if (/unknown authorization session/i.test(error?.message || '')) return true;
  return isTransientOAuthError(error);
}

function authorizeTimeoutSignal() {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 15_000);
  return controller.signal;
}

async function performOAuthSignIn(input, options, allowRetry = true) {
  try {
    return await getClient().signIn(input, {
      ...options,
      signal: authorizeTimeoutSignal(),
    });
  } catch (error) {
    if (!allowRetry || !shouldRetryOAuthSignIn(error)) throw error;
    return performOAuthSignIn(input, options, false);
  }
}

async function restoreOAuthSession(did) {
  try {
    // Do not rotate the refresh token merely because the app opened. The first
    // authenticated request performs the refresh exactly when it is needed.
    return await getClient().restore(did, false);
  } catch (error) {
    if (isPermanentSessionError(error)) throw error;
    await wait(750);
    return getClient().restore(did, false);
  }
}

export async function switchAccount(did) {
  const session = await restoreOAuthSession(did);
  const known = (await listKnownAccounts()).find((account) => account.did === session.did);
  const author = known?.author === true;
  await AsyncStorage.setItem(SESSION_KEY, session.did);
  await AsyncStorage.setItem(AUTHOR_KEY, String(author));
  return { session, agent: new Agent(session), author };
}

export async function signIn(handle, author = false) {
  const session = await performOAuthSignIn(handle, { redirect_uri: REDIRECT, scope: scopeForAccount(author) });
  await AsyncStorage.setItem(SESSION_KEY, session.did);
  await AsyncStorage.setItem(AUTHOR_KEY, String(author));
  await rememberAccount(session.did, { author, ...(typeof handle === 'string' && handle ? { handle } : {}) });
  return { session, agent: new Agent(session), author };
}

export async function createAccount() {
  const session = await performOAuthSignIn('account.coffeencode.cc', {
    redirect_uri: REDIRECT,
    prompt: 'create',
    scope: scopeForAccount(false),
  });
  await AsyncStorage.setItem(SESSION_KEY, session.did);
  await AsyncStorage.setItem(AUTHOR_KEY, 'false');
  await rememberAccount(session.did, { author: false });
  return { session, agent: new Agent(session), author: false };
}

export async function restoreSession() {
  if (isExpoGo) return null;
  const did = await AsyncStorage.getItem(SESSION_KEY);
  if (!did) return null;
  try {
    const session = await restoreOAuthSession(did);
    const author = (await AsyncStorage.getItem(AUTHOR_KEY)) === 'true';
    await rememberAccount(session.did, { author });
    // Validate/rotate the restored token in the background. Requests made by
    // the agent also refresh on demand; this just surfaces revoked sessions
    // promptly without putting network token rotation on the startup path.
    void session.getTokenInfo().catch(() => {});
    return { session, agent: new Agent(session), author };
  } catch (error) {
    if (isPermanentSessionError(error)) {
      await AsyncStorage.multiRemove([SESSION_KEY, AUTHOR_KEY]);
    }
    return null;
  }
}

export async function signOut(account) {
  if (account?.session?.did) {
    if (!isExpoGo) {
      await getClient().revoke(account.session.did).catch(() => {});
    }
    // The session was revoked, so the switcher cannot restore this account.
    await forgetAccount(account.session.did).catch(() => {});
  }
  await AsyncStorage.multiRemove([SESSION_KEY, AUTHOR_KEY]);
}
