// atCDN worker (workers/cdn) end to end, with fake PLC directories, PDSes,
// imgproxy, DNS-over-HTTPS and edge cache. Each test uses its own DID so the
// worker's in-memory caches can't leak between them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

type Handler = (url: string, init: RequestInit & { cf?: { cacheTtlByStatus?: Record<string, number> } }) => Response | Promise<Response>;

const store = new Map<string, Response>();
(globalThis as any).caches = {
  default: {
    match: async (req: Request) => store.get(req.url)?.clone(),
    put: async (req: Request, res: Response) => { store.set(req.url, res); },
  },
};

const routes: Array<[(url: string) => boolean, Handler]> = [];
const on = (pred: (url: string) => boolean, fn: Handler) => { routes.push([pred, fn]); };
const first = (pred: (url: string) => boolean, fn: Handler) => { routes.unshift([pred, fn]); };

globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input);
  if (url.startsWith('https://cloudflare-dns.com/')) {
    const v6 = url.includes('type=AAAA');
    // Hosts named "private-…" resolve to an internal address.
    if (url.includes('name=private-')) return Response.json({ Answer: [{ type: v6 ? 28 : 1, data: v6 ? 'fd00::1' : '10.0.0.1' }] });
    return Response.json({ Answer: [{ type: v6 ? 28 : 1, data: v6 ? '2606:4700::1' : '104.16.0.1' }] });
  }
  for (const [pred, fn] of routes) if (pred(url)) return fn(url, init);
  throw new TypeError(`network error: ${url}`);
}) as typeof fetch;

const { default: worker } = await import('../workers/cdn/src/index.ts');

const env: Record<string, string> = {};
const waits: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

async function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  const res = await worker.fetch(new Request(`https://cdn.coffeencode.cc${path}`, { headers }), env as any, ctx);
  await Promise.all(waits.splice(0));
  return res;
}

const did = (c: string) => `did:plc:${c.repeat(24)}`;
const enc = encodeURIComponent;
const CID = 'bafkreia6woar4xdzztr7npinlwu7suybwzvq2g7zv4clmpzkqfhzewotg4';
const CID2 = 'bafkreibayz5nsqibyixagmx4afqd45fg2ab6ehcav5m26u4eejom2kvydq';
const plcDoc = (pds: string, id = '#atproto_pds') =>
  Response.json({ service: [{ id, type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }] });
const jpeg = () => new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { 'content-type': 'image/jpeg' } });
const blobMissing = () => new Response('{"error":"InvalidRequest","message":"Blob not found"}', { status: 400 });
const isPlc = (d: string) => (u: string) => u.endsWith(`/${d}`);
const isMirror = (d: string) => (u: string) => u.endsWith(`/${d}`) && !u.startsWith('https://plc.directory/');

function withImgproxy<T>(run: () => Promise<T>): Promise<T> {
  env.IMGPROXY_URL = 'https://imgproxy.example.com';
  return run().finally(() => { delete env.IMGPROXY_URL; });
}

test('a mirror listing an old PDS is overridden by plc.directory after a blob miss', async () => {
  const d = did('a');
  on(isMirror(d), () => plcDoc('https://old.example.com'));
  on((u) => u === `https://plc.directory/${d}`, () => plcDoc('https://new.example.com'));
  on((u) => u.startsWith('https://old.example.com/') && u.includes(enc(d)), blobMissing);
  on((u) => u.startsWith('https://new.example.com/') && u.includes(enc(d)), jpeg);
  assert.equal((await get(`/blob/${d}/${CID}`)).status, 200);
});

test('a DID the mirrors do not know resolves through plc.directory', async () => {
  const d = did('b');
  on(isMirror(d), () => new Response('not found', { status: 404 }));
  on((u) => u === `https://plc.directory/${d}`, () => plcDoc('https://pds-b.example.com'));
  on((u) => u.startsWith('https://pds-b.example.com/'), jpeg);
  assert.equal((await get(`/blob/${d}/${CID}`)).status, 200);
});

test('an unreachable cached PDS triggers a fresh lookup', async () => {
  const d = did('c');
  let firstLookup = true;
  on(isPlc(d), () => {
    const pds = firstLookup ? 'https://dead.example.com' : 'https://alive.example.com';
    firstLookup = false;
    return plcDoc(pds);
  });
  on((u) => u.startsWith('https://alive.example.com/'), jpeg);
  assert.equal((await get(`/blob/${d}/${CID}`)).status, 200);
});

test('a PDS that refuses the CDN (403) redirects the browser to it', async () => {
  const d = did('d');
  on(isPlc(d), () => plcDoc('https://waf.example.com'));
  on((u) => u.startsWith('https://waf.example.com/'), () => new Response('blocked', { status: 403 }));
  const res = await get(`/blob/${d}/${CID}/avatar_small`);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location') ?? '', /^https:\/\/waf\.example\.com\/xrpc\/com\.atproto\.sync\.getBlob/);
});

test('a rate limit is a 503 and is not cached', async () => {
  const d = did('e');
  let calls = 0;
  on(isPlc(d), () => plcDoc('https://busy.example.com'));
  on((u) => u.startsWith('https://busy.example.com/'), () => (calls++ < 1 ? new Response('slow down', { status: 429 }) : jpeg()));
  const limited = await get(`/blob/${d}/${CID}`);
  assert.equal(limited.status, 503);
  assert.equal(limited.headers.get('retry-after'), '30');
  assert.equal((await get(`/blob/${d}/${CID}`)).status, 200);
});

test('a getBlob redirect to object storage is followed and served', async () => {
  const d = did('f');
  on(isPlc(d), () => plcDoc('https://s3pds.example.com'));
  on((u) => u.startsWith('https://s3pds.example.com/'), () =>
    new Response(null, { status: 307, headers: { Location: 'https://bucket.example.net/blocks/x?X-Amz-Signature=abc' } }));
  on((u) => u.startsWith('https://bucket.example.net/'), jpeg);
  const res = await get(`/blob/${d}/${CID}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal(res.headers.get('content-disposition'), 'inline');
});

test('an unreachable PDS (after a fresh lookup) redirects the browser to it', async () => {
  const d = did('p');
  on(isPlc(d), () => plcDoc('https://down.example.com'));
  // no route for down.example.com: every fetch is a network error
  const res = await get(`/blob/${d}/${CID}`);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location') ?? '', /^https:\/\/down\.example\.com\/xrpc\/com\.atproto\.sync\.getBlob/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('a PDS 5xx redirects the browser to it', async () => {
  const d = did('q');
  on(isPlc(d), () => plcDoc('https://err.example.com'));
  on((u) => u.startsWith('https://err.example.com/'), () => new Response('oops', { status: 500 }));
  const res = await get(`/blob/${d}/${CID}`);
  assert.equal(res.status, 302);
  assert.match(res.headers.get('location') ?? '', /^https:\/\/err\.example\.com\//);
});

test('a PDS whose host resolves to a private address is refused, never redirected to', async () => {
  const d = did('r');
  let contacted = false;
  on(isPlc(d), () => plcDoc('https://private-pds.example.com'));
  on((u) => u.startsWith('https://private-pds.example.com/'), () => { contacted = true; return jpeg(); });
  const res = await get(`/blob/${d}/${CID}`);
  assert.equal(res.status, 502);
  assert.equal(res.headers.get('location'), null);
  assert.equal(contacted, false);
});

test('a redirect to a private address is refused', async () => {
  const d = did('g');
  on(isPlc(d), () => plcDoc('https://evil.example.com'));
  on((u) => u.startsWith('https://evil.example.com/'), () => new Response(null, { status: 302, headers: { Location: 'https://127.0.0.1/x' } }));
  assert.equal((await get(`/blob/${d}/${CID}`)).status, 502);
});

test('a stale avatar CID on a /blob/ avatar preset serves the current avatar, not as immutable', async () => {
  const d = did('h');
  on(isPlc(d), () => plcDoc('https://av.example.com'));
  on((u) => u.startsWith('https://av.example.com/xrpc/com.atproto.sync.getBlob') && u.includes(CID2), jpeg);
  on((u) => u.startsWith('https://av.example.com/xrpc/com.atproto.sync.getBlob'), blobMissing);
  on((u) => u.startsWith('https://av.example.com/xrpc/com.atproto.repo.getRecord'), () =>
    Response.json({ value: { avatar: { ref: { $link: CID2 } } } }));
  const res = await get(`/blob/${enc(d)}/${CID}@jpeg/avatar_small`);
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.headers.get('cache-control') ?? '', /immutable/);
});

test('did:web with a DID-qualified service id and a lower-case %3a path', async () => {
  const d = 'did:web:alice.example.org';
  on((u) => u === 'https://alice.example.org/.well-known/did.json', () => plcDoc('https://web-pds.example.com', `${d}#atproto_pds`));
  on((u) => u.startsWith('https://web-pds.example.com/'), jpeg);
  assert.equal((await get(`/blob/${enc(d).replace(/%3A/g, '%3a')}/${CID}`)).status, 200);
});

test('a genuinely missing blob is a briefly cached 404', async () => {
  const d = did('i');
  on(isPlc(d), () => plcDoc('https://gone.example.com'));
  on((u) => u.startsWith('https://gone.example.com/'), blobMissing);
  const res = await get(`/blob/${d}/${CID}`);
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=60');
});

test('a resized hit after an earlier failed attempt is not marked as a fallback', () => withImgproxy(async () => {
  const d = did('j');
  on(isMirror(d), () => plcDoc('https://oldj.example.com'));
  on((u) => u === `https://plc.directory/${d}`, () => plcDoc('https://newj.example.com'));
  first((u) => u.startsWith('https://imgproxy.example.com/') && u.includes('oldj.example.com'), () => { throw new TypeError('timeout'); });
  on((u) => u.startsWith('https://oldj.example.com/'), blobMissing);
  first((u) => u.startsWith('https://imgproxy.example.com/') && u.includes('newj.example.com'), (_u, init) => {
    assert.equal(init.cf?.cacheTtlByStatus?.['300-599'], -1, 'imgproxy errors must not be edge-cached');
    return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/webp' } });
  });
  const res = await get(`/blob/${d}/${CID}/feed_medium`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-imgproxy-fallback'), null);
}));

test('while imgproxy is down the original is served and edge-cached for 60s', () => withImgproxy(async () => {
  const d = did('k');
  let pdsHits = 0;
  first((u) => u.startsWith('https://imgproxy.example.com/') && u.includes('k.example.com'), () => new Response('origin down', { status: 530 }));
  on(isPlc(d), () => plcDoc('https://k.example.com'));
  on((u) => u.startsWith('https://k.example.com/'), () => { pdsHits++; return jpeg(); });
  const res = await get(`/blob/${d}/${CID}/avatar_small`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-imgproxy-fallback'), '1');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=60');
  assert.equal((await get(`/blob/${d}/${CID}/avatar_small`)).status, 200);
  assert.equal(pdsHits, 1, 'the second view should come from the edge cache');
}));

test("Bluesky's /img/ type names get cdn.bsky.app's bounds", () => withImgproxy(async () => {
  const d = did('m');
  const seen: string[] = [];
  first((u) => u.startsWith('https://imgproxy.example.com/') && u.includes('m.example.com'), (u) => {
    seen.push(u.split('/plain/')[0].replace('https://imgproxy.example.com/', ''));
    return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/webp' } });
  });
  on(isPlc(d), () => plcDoc('https://m.example.com'));
  for (const type of ['avatar', 'avatar_thumbnail', 'banner', 'feed_thumbnail', 'feed_fullsize']) {
    assert.equal((await get(`/img/${type}/plain/${d}/${CID}`, { Accept: 'image/webp,*/*' })).status, 200);
  }
  assert.deepEqual(seen.map((o) => o.split('/').slice(0, 2).join('/')),
    ['rt:fill/s:1000:1000', 'rt:fill/s:128:128', 'rt:fill/s:3000:1000', 'rt:fit/s:1000:1000', 'rt:fit/s:4000:4000']);
  assert.ok(seen.every((o) => o.endsWith('f:webp')), 'no suffix: format follows Accept');
}));

test('the /img/ @suffix picks the format like cdn.bsky.app; unsupported ones fall back', () => withImgproxy(async () => {
  const d = did('n');
  const seen: string[] = [];
  first((u) => u.startsWith('https://imgproxy.example.com/') && u.includes('n.example.com'), (u) => {
    seen.push(u.split('/plain/')[0].split('/').pop() ?? '');
    return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/x' } });
  });
  on(isPlc(d), () => plcDoc('https://n.example.com'));
  const want: Record<string, string> = { '@png': 'f:png', '@avif': 'f:avif', '@jpeg': 'f:jpeg', '@heic': 'f:jpeg', '': 'f:jpeg', '@PNG': 'f:png' };
  for (const ext of Object.keys(want)) {
    assert.equal((await get(`/img/feed_thumbnail/plain/${d}/${CID}${ext}`, { Accept: 'image/*,*/*;q=0.8' })).status, 200);
  }
  // avatar_fullsize has no size; @png still converts it
  await get(`/img/avatar_fullsize/plain/${d}/${CID}@png`);
  assert.deepEqual(seen, [...Object.values(want), 'f:png']);
}));

test('malformed DIDs and CIDs, other paths and methods are rejected', async () => {
  assert.equal((await get(`/blob/did:plc:short/${CID}`)).status, 400);
  assert.equal((await get(`/blob/${did('o')}/not-a-cid!`)).status, 400);
  assert.equal((await get('/nothing-here')).status, 404);
  const post = await worker.fetch(new Request('https://cdn.coffeencode.cc/presets', { method: 'POST' }), env as any, ctx);
  assert.equal(post.status, 405);
});

test('/clear needs its bearer token', async () => {
  assert.equal((await get('/clear')).status, 404, 'not configured');
  env.CLEAR_TOKEN = 'secret';
  try {
    assert.equal((await get('/clear')).status, 401);
    assert.equal((await get('/clear', { Authorization: 'Bearer wrong' })).status, 401);
    const ok = await get('/clear', { Authorization: 'Bearer secret' });
    assert.equal(ok.status, 200);
  } finally {
    delete env.CLEAR_TOKEN;
  }
});

test('health reports the mirrors and the authoritative directory', async () => {
  on((u) => u.includes('/did:plc:l37td5yhxl2irrzrgvei4qay'), () => new Response(null, { status: 200 }));
  const body = await (await get('/xrpc/_health')).json() as { status: string; plc_health: unknown[]; authoritative_plc_directory: string };
  assert.equal(body.status, 'ok');
  assert.equal(body.plc_health.length, 2);
  assert.equal(body.authoritative_plc_directory, 'https://plc.directory');
});

test('the homepage is a static asset that the worker does not shadow', async () => {
  const html = readFileSync(new URL('../workers/cdn/public/index.html', import.meta.url), 'utf8');
  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /fetch\("\/xrpc\/_health"\)/);
  assert.match(html, /href="\/blob\/\$\{encodedDid\}/, 'in-page template literals survive extraction');
  const toml = readFileSync(new URL('../workers/cdn/wrangler.toml', import.meta.url), 'utf8');
  assert.match(toml, /\[assets\]\s*\ndirectory = "\.\/public"/);
});
