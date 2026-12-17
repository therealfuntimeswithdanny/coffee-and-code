import {
  ADMIN_DID, AUTHORITATIVE_PLC, CONTACT_EMAIL, DID_TTL_MS, OPTION_DOCS, PLC_DIRECTORIES,
  PLC_TIMEOUT_MS, SERVICE_NAME, VERSION,
} from './config.ts';
import { imgproxyReady } from './imgproxy.ts';
import type { Env } from './types.ts';

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
}

type DbHealth =
  | { disabled: true }
  | { error: true }
  | { cached_dids: number; stale_dids: number; oldest_entry: string | null; newest_entry: string | null; last_cache_clear: string | null };

interface CacheStats { total: number | null; stale: number | null; oldest: number | null; newest: number | null }

async function dbHealth(db: D1Database): Promise<DbHealth> {
  try {
    const [s, c] = await Promise.all([
      db.prepare(
        'SELECT COUNT(*) AS total, SUM(cached_at < ?) AS stale, MIN(cached_at) AS oldest, MAX(cached_at) AS newest FROM did_cache',
      ).bind(Date.now() - DID_TTL_MS).first<CacheStats>(),
      db.prepare("SELECT value FROM meta WHERE key = 'last_cache_clear'").first<{ value: string }>(),
    ]);
    return {
      cached_dids: s?.total ?? 0,
      stale_dids: s?.stale ?? 0,
      oldest_entry: s?.oldest ? new Date(s.oldest).toISOString() : null,
      newest_entry: s?.newest ? new Date(s.newest).toISOString() : null,
      last_cache_clear: c?.value ?? null,
    };
  } catch {
    return { error: true };
  }
}

export async function health(env: Env, d1: boolean): Promise<Response> {
  const [plc, db, imgproxy] = await Promise.all([
    Promise.all([...PLC_DIRECTORIES, AUTHORITATIVE_PLC].map(async (directory) => {
      try {
        const res = await fetch(`${directory}/${ADMIN_DID}`, { method: 'HEAD', signal: AbortSignal.timeout(PLC_TIMEOUT_MS) });
        return { directory, ok: res.ok, status: res.status };
      } catch {
        return { directory, ok: false, status: 0 };
      }
    })),
    d1 && env.DB ? dbHealth(env.DB) : Promise.resolve<DbHealth>({ disabled: true }),
    (async () => {
      if (!imgproxyReady(env)) return { configured: false, ok: false, status: 0 };
      try {
        const res = await fetch(`${(env.IMGPROXY_URL ?? '').replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(PLC_TIMEOUT_MS) });
        res.body?.cancel();
        return { configured: true, ok: res.ok, status: res.status };
      } catch {
        return { configured: true, ok: false, status: 0 };
      }
    })(),
  ]);

  return json({
    status: plc.some((p) => p.ok) && !('error' in db) ? 'ok' : 'degraded',
    version: VERSION,
    admin_did: ADMIN_DID,
    admin_contact_email: CONTACT_EMAIL,
    service_name: SERVICE_NAME,
    primary_plc_directory: PLC_DIRECTORIES[0],
    backup_plc_directory: PLC_DIRECTORIES[1],
    authoritative_plc_directory: AUTHORITATIVE_PLC,
    d1_cache_enabled: d1,
    imgproxy,
    features: {
      img_format: '/img/{type}/plain/{did}/{cid}[@ext]',
      blob_format: '/blob/{did}/{cid}[@ext]/{params}',
      generic_proxy: '/imgproxy/?url=...&w=...&h=...',
      presets_endpoint: '/presets',
      clear_endpoint: '/clear',
      avif_auto: env.IMGPROXY_AVIF === 'true',
      watermark: env.WATERMARK_ENABLED === 'true',
      options: OPTION_DOCS,
    },
    plc_health: plc,
    db,
  });
}
