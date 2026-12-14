import type { Context } from 'hono';
import type { Env } from '../types';
import { fetchRecord, getPdsEndpoint } from './atproto';

export const SITE_DID_PATTERN = /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/;

const CHALLENGE_PREFIX = 'site-auth:challenge:';
const ACTIVE_CHALLENGE_PREFIX = 'site-auth:active-challenge:';
const CHALLENGE_RATE_PREFIX = 'site-auth:challenge-rate:';
const CAPABILITY_PREFIX = 'site-auth:capability:';
const CHALLENGE_RATE_TTL_SECONDS = 2 * 60;
const CHALLENGE_RATE_LIMIT = 10;
const CHALLENGE_TTL_SECONDS = 5 * 60;
const CAPABILITY_TTL_SECONDS = 15 * 60;

const PROOF_PURPOSES = {
  web: {
    collection: 'cc.coffeencode.preferences',
    rkey: 'self',
    field: 'updatedAt',
  },
  mobile: {
    collection: 'cc.coffeencode.notifications.read',
    rkey: 'self',
    field: 'lastRead',
  },
} as const;

export type SiteProofPurpose = keyof typeof PROOF_PURPOSES;

type ProofChallenge = {
  did: string;
  purpose: SiteProofPurpose;
  collection: string;
  rkey: string;
  field: string;
  marker: string;
  secretHash: string;
  expiresAt: number;
};

type SiteCapability = {
  did: string;
  expiresAt: number;
};

export function isSiteDid(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && SITE_DID_PATTERN.test(value);
}

export function proofPurpose(value: unknown): value is SiteProofPurpose {
  return value === 'web' || value === 'mobile';
}

function challengeKey(id: string) {
  return `${CHALLENGE_PREFIX}${id}`;
}

async function digestKey(prefix: string, value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${prefix}${hex}`;
}

async function capabilityKey(token: string) {
  return digestKey(CAPABILITY_PREFIX, token);
}

export async function createSiteProofChallenge(
  env: Env,
  did: string,
  purpose: SiteProofPurpose,
  requesterKey = 'unknown',
  secret?: string,
) {
  const config = PROOF_PURPOSES[purpose];
  const activeKey = await digestKey(ACTIVE_CHALLENGE_PREFIX, `${did}:${purpose}`);
  const active = await env.PUSH_TOKENS.get<{ challengeId?: string; expiresAt?: number; marker?: string; secretHash?: string }>(activeKey, 'json');
  if (active?.challengeId && typeof active.expiresAt === 'number' && active.expiresAt > Date.now() && typeof active.marker === 'string') {
    // A live challenge is only returned again to a requester that proves it
    // holds the challenge secret. Anyone else gets a fresh challenge, so the
    // live challenge's id and marker are never disclosed to strangers.
    if (typeof secret === 'string' && active.secretHash && (await digestKey('', secret)) === active.secretHash) {
      return { challengeId: active.challengeId, ...config, marker: active.marker, secret, expiresAt: active.expiresAt };
    }
  }

  const rateBucket = Math.floor(Date.now() / 60_000);
  const rateKey = await digestKey(CHALLENGE_RATE_PREFIX, `${requesterKey}:${rateBucket}`);
  const currentRate = await env.PUSH_TOKENS.get<{ count?: number }>(rateKey, 'json');
  if ((currentRate?.count || 0) >= CHALLENGE_RATE_LIMIT) throw new Error('SITE_PROOF_RATE_LIMITED');
  await env.PUSH_TOKENS.put(rateKey, JSON.stringify({ count: (currentRate?.count || 0) + 1 }), {
    expirationTtl: CHALLENGE_RATE_TTL_SECONDS,
  });

  const challengeId = crypto.randomUUID();
  const expiresAt = Date.now() + CHALLENGE_TTL_SECONDS * 1000;
  // The marker must satisfy the datetime field in both proof lexicons while
  // still being different from an ordinary record update whenever possible.
  const marker = new Date(Date.now() + crypto.getRandomValues(new Uint32Array(1))[0] % 1000).toISOString();
  const challengeSecret = crypto.randomUUID() + crypto.randomUUID();
  const secretHash = await digestKey('', challengeSecret);
  const challenge: ProofChallenge = {
    did,
    purpose,
    ...config,
    marker,
    secretHash,
    expiresAt,
  };
  await env.PUSH_TOKENS.put(challengeKey(challengeId), JSON.stringify(challenge), {
    expirationTtl: CHALLENGE_TTL_SECONDS,
  });
  await env.PUSH_TOKENS.put(activeKey, JSON.stringify({ challengeId, marker, secretHash, expiresAt }), {
    expirationTtl: CHALLENGE_TTL_SECONDS,
  });
  return { challengeId, ...config, marker, secret: challengeSecret, expiresAt };
}

export async function verifySiteProof(env: Env, challengeId: string, did: string, secret: string) {
  const challenge = await env.PUSH_TOKENS.get<ProofChallenge>(challengeKey(challengeId), 'json');
  if (!challenge || challenge.did !== did || challenge.expiresAt <= Date.now() || !proofPurpose(challenge.purpose)) {
    return null;
  }
  if (!challenge.secretHash || (await digestKey('', secret)) !== challenge.secretHash) {
    return null;
  }
  const config = PROOF_PURPOSES[challenge.purpose];
  if (challenge.collection !== config.collection || challenge.rkey !== config.rkey || challenge.field !== config.field) {
    return null;
  }

  const pds = await getPdsEndpoint(did, env.OWNER_PDS);
  const record = await fetchRecord(pds, did, config.collection, config.rkey);
  const value = record?.value;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || (value as Record<string, unknown>)[config.field] !== challenge.marker) {
    return null;
  }

  const token = `cc_site_${crypto.randomUUID()}_${crypto.randomUUID()}`;
  const expiresAt = Date.now() + CAPABILITY_TTL_SECONDS * 1000;
  await env.PUSH_TOKENS.put(await capabilityKey(token), JSON.stringify({ did, expiresAt } satisfies SiteCapability), {
    expirationTtl: CAPABILITY_TTL_SECONDS,
  });
  // A successful challenge should not be reusable after its short lifetime.
  // KV is eventually consistent, so the capability remains the authoritative
  // bearer credential even if this delete is briefly delayed.
  await env.PUSH_TOKENS.delete(challengeKey(challengeId));
  await env.PUSH_TOKENS.delete(await digestKey(ACTIVE_CHALLENGE_PREFIX, `${did}:${challenge.purpose}`));
  return { token, expiresAt };
}

export async function getSiteCapabilityDid(c: Context<{ Bindings: Env }>) {
  const authorization = c.req.header('Authorization') || '';
  const match = authorization.match(/^Bearer\s+(cc_site_[A-Za-z0-9_-]+)$/i);
  if (!match) return undefined;
  const capability = await c.env.PUSH_TOKENS.get<SiteCapability>(await capabilityKey(match[1]), 'json');
  if (!capability || !isSiteDid(capability.did) || capability.expiresAt <= Date.now()) return undefined;
  return capability.did;
}
