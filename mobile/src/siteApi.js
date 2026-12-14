import { getApiBase } from './developer';

const PROOF_COLLECTION = 'cc.coffeencode.notifications.read';
const PROOF_RKEY = 'self';
const PROOF_FIELD = 'lastRead';
const capabilities = new Map();
const capabilityPromises = new Map();

function accountDid(account) {
  return account?.session?.did;
}

async function readProofRecord(account) {
  const did = accountDid(account);
  try {
    const { data } = await account.agent.com.atproto.repo.getRecord({
      repo: did,
      collection: PROOF_COLLECTION,
      rkey: PROOF_RKEY,
    });
    if (!data.value || typeof data.value !== 'object' || Array.isArray(data.value)) {
      throw new Error('The account proof record has an invalid value.');
    }
    return { exists: true, value: data.value };
  } catch (error) {
    const status = error?.status || error?.statusCode;
    if (status === 404 || (status === 400 && error?.error === 'RecordNotFound')) {
      return { exists: false, value: undefined };
    }
    throw new Error(`Could not read the account proof record${status ? ` (${status})` : ''}.`);
  }
}

async function writeProofRecord(account, record) {
  try {
    await account.agent.com.atproto.repo.putRecord({
      repo: accountDid(account),
      collection: PROOF_COLLECTION,
      rkey: PROOF_RKEY,
      record,
    });
  } catch (error) {
    const status = error?.status || error?.statusCode;
    if (status === 401 || status === 403) {
      throw new Error('Your account needs notification read permissions for site verification. Sign out, then sign in again to approve them.');
    }
    throw error;
  }
}

async function deleteProofRecord(account) {
  try {
    await account.agent.com.atproto.repo.deleteRecord({
      repo: accountDid(account),
      collection: PROOF_COLLECTION,
      rkey: PROOF_RKEY,
    });
  } catch (error) {
    const status = error?.status || error?.statusCode;
    if (status !== 404 && !(status === 400 && error?.error === 'RecordNotFound')) throw error;
  }
}

async function obtainCapability(account) {
  const did = accountDid(account);
  if (!did || !account?.agent) throw new Error('Sign in with your AT Protocol account first.');
  const existing = capabilities.get(did);
  if (existing && existing.expiresAt - Date.now() > 60_000) return existing.token;
  if (capabilityPromises.has(did)) return capabilityPromises.get(did);

  const promise = (async () => {
    const challengeResponse = await fetch(`${getApiBase()}/auth/proof/challenge`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ did, purpose: 'mobile' }),
    });
    const challenge = await challengeResponse.json().catch(() => null);
    if (!challengeResponse.ok || typeof challenge?.challengeId !== 'string'
      || challenge.collection !== PROOF_COLLECTION || challenge.rkey !== PROOF_RKEY
      || challenge.field !== PROOF_FIELD || typeof challenge.marker !== 'string'
      || typeof challenge.secret !== 'string') {
      throw new Error(challenge?.error || 'Could not start account verification.');
    }

    const existingRecord = await readProofRecord(account);
    const original = existingRecord.value;
    const temporary = { ...(original || {}), $type: PROOF_COLLECTION, [PROOF_FIELD]: challenge.marker };
    let capability;
    try {
      await writeProofRecord(account, temporary);
      const verifyResponse = await fetch(`${getApiBase()}/auth/proof/verify`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ did, challengeId: challenge.challengeId, secret: challenge.secret }),
      });
      const verified = await verifyResponse.json().catch(() => null);
      if (!verifyResponse.ok || typeof verified?.capability !== 'string' || typeof verified?.expiresAt !== 'number') {
        throw new Error(verified?.error || 'The site could not verify control of this account.');
      }
      capability = { token: verified.capability, expiresAt: verified.expiresAt };
    } finally {
      try {
        // Do not overwrite a concurrent edit made while the proof was in
        // flight. Only restore/delete if the temporary marker is still current.
        const current = await readProofRecord(account);
        if (current.exists && current.value?.[PROOF_FIELD] === challenge.marker) {
          if (existingRecord.exists && original) await writeProofRecord(account, original);
          else await deleteProofRecord(account);
        }
      } catch (restoreError) {
        console.warn('Could not restore the account proof record:', restoreError);
      }
    }
    capabilities.set(did, capability);
    return capability.token;
  })().finally(() => capabilityPromises.delete(did));
  capabilityPromises.set(did, promise);
  return promise;
}

export function clearSiteCapability(did) {
  if (!did) {
    capabilities.clear();
    return;
  }
  capabilities.delete(did);
}

export async function apiFetch(account, path, options = {}, retry = true) {
  const did = accountDid(account);
  const token = await obtainCapability(account);
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(`${getApiBase()}${path}`, { ...options, headers, redirect: 'error' });
  if (response.status === 401 && retry) {
    clearSiteCapability(did);
    return apiFetch(account, path, options, false);
  }
  return response;
}
