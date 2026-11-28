import type { Context } from 'hono';
import type { Env } from '../types';
import { fetchRecord, getPdsEndpoint } from './atproto';

export const SITE_DID_PATTERN = /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/;

const CHALLENGE_PREFIX = 'site-auth:challenge:';
const CAPABILITY_PREFIX = 'site-auth:capability:';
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
  expiresAt: number;
};

type SiteCapability = {
  did: string;
  expiresAt: number;
};

export function isSiteDid(value: unknown): value is string {
  return typeof value === 'string' && SITE_DID_PATTERN.test(value);
}

export function proofPurpose(value: unknown): value is SiteProofPurpose {
  return value === 'web' || value === 'mobile';
}

function challengeKey(id: string) {
  return `${CHALLENGE_PREFIX}${id}`;
}

async function capabilityKey(token: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${CAPABILITY_PREFIX}${hex}`;
}

export async function createSiteProofChallenge(env: Env, did: string, purpose: SiteProofPurpose) {
  const config = PROOF_PURPOSES[purpose];
  const challengeId = crypto.randomUUID();
  const expiresAt = Date.now() + CHALLENGE_TTL_SECONDS * 1000;
  // The marker must satisfy the datetime field in both proof lexicons while
  // still being different from an ordinary record update whenever possible.
  const marker = new Date(Date.now() + crypto.getRandomValues(new Uint32Array(1))[0] % 1000).toISOString();
  const challenge: ProofChallenge = {
    did,
    purpose,
    ...config,
    marker,
    expiresAt,
  };
  await env.PUSH_TOKENS.put(challengeKey(challengeId), JSON.stringify(challenge), {
    expirationTtl: CHALLENGE_TTL_SECONDS,
  });
  return { challengeId, ...config, marker, expiresAt };
}

export async function verifySiteProof(env: Env, challengeId: string, did: string) {
  const challenge = await env.PUSH_TOKENS.get<ProofChallenge>(challengeKey(challengeId), 'json');
  if (!challenge || challenge.did !== did || challenge.expiresAt <= Date.now() || !proofPurpose(challenge.purpose)) {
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
