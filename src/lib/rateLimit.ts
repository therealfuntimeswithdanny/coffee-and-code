import type { Context } from 'hono';
import type { Env } from '../types';

type RateLimitOptions = {
  name: string;
  limit: number;
  windowSeconds?: number;
};

type RateLimitResult = {
  allowed: boolean;
  retryAfterSeconds: number;
};

/**
 * Best-effort fixed-window IP limiting for public, expensive endpoints.
 * KV read/write races can undercount simultaneous requests, which is an
 * acceptable trade-off here; failures fail open so KV outages do not block
 * otherwise healthy requests.
 */
export async function checkIpRateLimit(
  c: Context<{ Bindings: Env }>,
  { name, limit, windowSeconds = 60 }: RateLimitOptions,
): Promise<RateLimitResult> {
  const retryAfterSeconds = Math.max(1, windowSeconds);
  try {
    const ip = c.req.header('CF-Connecting-IP') || 'unknown';
    const bucket = Math.floor(Date.now() / (windowSeconds * 1000));
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`${name}:${ip}:${bucket}`),
    );
    const hex = [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    const key = `rate:${name}:${hex}`;
    const current = await c.env.PUSH_TOKENS.get<{ count?: number }>(key, 'json');
    const count = typeof current?.count === 'number' ? current.count : 0;
    if (count >= limit) return { allowed: false, retryAfterSeconds };
    await c.env.PUSH_TOKENS.put(key, JSON.stringify({ count: count + 1 }), {
      expirationTtl: windowSeconds * 2,
    });
    return { allowed: true, retryAfterSeconds };
  } catch (error) {
    console.error(`Rate-limit check failed for ${name}:`, error);
    return { allowed: true, retryAfterSeconds };
  }
}

export function rateLimitResponse(c: Context, retryAfterSeconds: number, message = 'Too many requests. Please try again later.') {
  return c.json({ error: message }, 429, {
    'Cache-Control': 'no-store',
    'Retry-After': String(retryAfterSeconds),
  });
}
