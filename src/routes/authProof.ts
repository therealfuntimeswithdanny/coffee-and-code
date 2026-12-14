import { Hono } from 'hono';
import type { Env } from '../types';
import {
  createSiteProofChallenge,
  isSiteDid,
  proofPurpose,
  verifySiteProof,
} from '../lib/siteAuth';

const authProof = new Hono<{ Bindings: Env }>();

function noStore() {
  return { 'Cache-Control': 'no-store' };
}

function isProofSecret(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f-]{36,73}$/i.test(value);
}

authProof.post('/challenge', async (c) => {
  const body = await c.req.json().catch(() => null) as { did?: unknown; purpose?: unknown; secret?: unknown } | null;
  if (!isSiteDid(body?.did) || !proofPurpose(body?.purpose)) {
    return c.json({ error: 'A valid did and proof purpose are required.' }, 400, noStore());
  }
  if (body.secret !== undefined && !isProofSecret(body.secret)) {
    return c.json({ error: 'A valid did and proof purpose are required.' }, 400, noStore());
  }
  try {
    const requesterKey = c.req.header('CF-Connecting-IP') || 'unknown';
    const challenge = await createSiteProofChallenge(c.env, body.did, body.purpose, requesterKey, body.secret);
    return c.json(challenge, 200, noStore());
  } catch (error) {
    if (error instanceof Error && error.message === 'SITE_PROOF_RATE_LIMITED') {
      return c.json({ error: 'Too many verification attempts. Please try again shortly.' }, 429, {
        ...noStore(),
        'Retry-After': '60',
      });
    }
    console.error('Could not create site account proof challenge:', error);
    return c.json({ error: 'Could not start account verification.' }, 503, noStore());
  }
});

authProof.post('/verify', async (c) => {
  const body = await c.req.json().catch(() => null) as { did?: unknown; challengeId?: unknown; secret?: unknown } | null;
  if (!isSiteDid(body?.did) || typeof body?.challengeId !== 'string' || !/^[0-9a-f-]{36}$/i.test(body.challengeId) || !isProofSecret(body?.secret)) {
    return c.json({ error: 'A valid did, challenge id, and secret are required.' }, 400, noStore());
  }
  try {
    const capability = await verifySiteProof(c.env, body.challengeId, body.did, body.secret);
    if (!capability) return c.json({ error: 'Account control could not be verified.' }, 403, noStore());
    return c.json({ capability: capability.token, expiresAt: capability.expiresAt }, 200, noStore());
  } catch (error) {
    console.error('Could not verify site account proof:', error);
    return c.json({ error: 'Account control could not be verified.' }, 403, noStore());
  }
});

export default authProof;
