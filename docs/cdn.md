---
title: Images (atCDN)
description: Public CDN for fetching blobs (images) on the AT Protocol.
section: Media
sectionIcon: fa-photo-film
icon: fa-images
order: 1
updated: 2026-12-17
---
atCDN is a public CDN for AT Protocol images, available at
**`https://cdn.coffeencode.cc`**. It serves blobs (avatars, banners, post
images) through Cloudflare's edge cache, resolving each author's PDS from
their DID and optionally resizing images through an
[imgproxy](https://imgproxy.net) backend.

Anyone can use it — no API key, no signup. Build a URL from a DID and a blob
CID, request it, and you get the image.

## Quick start

```html
<!-- A user's avatar, 128x128 -->
<img src="https://cdn.coffeencode.cc/img/avatar_thumb/plain/did:plc:l37td5yhxl2irrzrgvei4qay/bafkreia6woar4xdzztr7npinlwu7suybwzvq2g7zv4clmpzkqfhzewotg4@jpeg" alt="">

<!-- The same blob at a custom size -->
<img src="https://cdn.coffeencode.cc/blob/did:plc:l37td5yhxl2irrzrgvei4qay/bafkreia6woar4xdzztr7npinlwu7suybwzvq2g7zv4clmpzkqfhzewotg4?w=400&h=300&fit=crop" alt="">
```

To build URLs for a user, look up their `app.bsky.actor.profile` record on
their PDS (`com.atproto.repo.getRecord`) and read the `avatar`/`banner` blob
`ref.$link` for the CID, or use post embed images from
`app.bsky.feed.getPosts`.

Send `Accept: image/webp` and resized images come back as WebP; otherwise
JPEG. Hotlinking is fine — responses are edge-cached and permissive.

---

## Endpoints

All endpoints are relative to `https://cdn.coffeencode.cc`.

| Endpoint | Description |
|---|---|
| `GET /` | Landing page: health status, playground, examples |
| `GET /img/{type}/plain/{did}/{cid}[@ext]` | Bluesky social-app compatible image format |
| `GET /blob/{did}/{cid}[@ext][/{preset}]` | Generic AT Protocol blob, optional preset |
| `GET /blob/{did}/{cid}?w=256&h=256&fit=crop` | Resize via query params |
| `GET /imgproxy/?url=https://...&w=400&h=300&fit=crop` | Resize any public image |
| `GET /presets` | JSON list of all presets |
| `GET /xrpc/_health` | Health check JSON |
| `GET /clear` | Clear the DID cache (token-protected if `CLEAR_TOKEN` is set) |

Only `GET` and `HEAD` are allowed; everything else returns `405`.

## URL formats

### `/img/` format (social-app compatible)

```
/img/{type}/plain/{did}/{cid}[@ext]
```

Example:

```
/img/avatar_medium/plain/did:plc:l37td5yhxl2irrzrgvei4qay/bafkrei...@jpeg
```

`@ext` is optional. As on `cdn.bsky.app`, `@jpeg`, `@png`, `@webp`, `@avif` and
`@gif` choose the output format (and convert even types that are not resized).
With no suffix, or one imgproxy cannot write (`@heic`, `@jxl`, `@bmp`, …), the
format comes from the request's `Accept` header: WebP when accepted, else JPEG.
(`cdn.bsky.app` answers 400 for those suffixes.)

When the CID in the URL has gone stale (profile picture changed), `avatar*` and
`banner*` types automatically retry with the CID from the author's current
`app.bsky.actor.profile` record.

#### `/img/` types

Bluesky's own type names — `avatar`, `avatar_thumbnail`, `banner`,
`feed_thumbnail`, `feed_fullsize` — use the same bounds as `cdn.bsky.app`, so a
client can swap `https://cdn.bsky.app` for `https://cdn.coffeencode.cc` in the
image URLs the AppView returns.

Avatar types (square, `cover` fit) — used for profile pictures, e.g. the
avatar beside a post or on a profile page:

- `avatar` — 1000x1000
- `avatar_thumbnail` — 128x128
- `avatar_thumb` — 128x128
- `avatar_small` — 240x240
- `avatar_medium` — 400x400
- `avatar_large` — 640x640
- `avatar_fullsize` — original

Banner types (`cover` fit) — used for the profile header image:

- `banner` — 3000x1000
- `banner_thumb` — 600x200
- `banner_small` — 900x300
- `banner_medium` — 1200x400
- `banner_large` — 1500x500
- `banner_fullsize` — original

Feed types (`inside` fit) — used for post embed images in timelines:

- `feed_thumb` — 400x400
- `feed_small` — 600x600
- `feed_medium` — 800x800
- `feed_large` — 1200x1200
- `feed_thumbnail` — up to 1000x1000
- `feed_fullsize` — up to 4000x4000

### `/blob/` format (generic AT Protocol)

```
/blob/{did}/{cid}[@ext]/{preset}
/blob/{did}/{cid}[@ext]?w=256&h=256&fit=crop
```

- With a **preset name**, the image is resized to that preset (see table below).
- With **`w`/`h` query params**, it resizes to those dimensions (capped at 4000px
  per side). `fit=crop` or `fit=cover` crops to fill; anything else (or omitted)
  fits inside the box preserving aspect ratio.
- With neither, the original blob is served. Unknown presets also serve the original.

#### Presets

| Preset | Size (WxH) | Fit |
|---|---|---|
| `avatar_thumb` | 64x64 | cover |
| `avatar_small` | 128x128 | cover |
| `avatar_medium` | 256x256 | cover |
| `avatar_large` | 512x512 | cover |
| `avatar_full` | 1000x1000 | inside |
| `banner_thumb` | 300x100 | cover |
| `banner_small` | 600x200 | cover |
| `banner_medium` | 900x300 | cover |
| `banner_large` | 1500x500 | cover |
| `banner_full` | 3000x1000 | inside |
| `thumb` | 150x150 | cover |
| `small` | 320x320 | inside |
| `medium` | 640x640 | inside |
| `large` | 1024x1024 | inside |
| `full` | 2000x2000 | inside |
| `feed_thumb` | 200x150 | cover |
| `feed_card` | 360x240 | cover |
| `feed_small` | 400x300 | cover |
| `feed_medium` | 800x600 | cover |
| `feed_large` | 1200x900 | cover |
| `feed_fullsize` | 2000x2000 | inside |
| `wide_thumb` | 320x180 | cover |
| `wide_small` | 640x360 | cover |
| `wide_card` | 800x450 | cover |
| `wide_medium` | 1280x720 | cover |
| `wide_large` | 1920x1080 | cover |

### `/imgproxy/` — generic image proxy

```
/imgproxy/?url=https://example.com/photo.jpg&w=400&h=300&fit=crop
```

Resizes any public image through imgproxy.

- `url` is required; `http:` and `https:` only, no credentials in the URL.
- `w` and/or `h` is required (this prevents use as a plain pass-through proxy).
- Private/internal hosts are blocked: `localhost`, `*.local`, `*.internal`,
  IP literals, and single-label hostnames.
- If `PROXY_ALLOWED_HOSTS` is set, only those hosts (and `*.` suffixes) are allowed.

## Output format & headers

- **WebP** is served when the client sends `Accept: image/webp`, otherwise **JPEG**
  (only when a resize applies; un-resized requests return the original bytes).
- Responses include `Content-Security-Policy: default-src 'none'; sandbox` and
  `X-Content-Type-Options: nosniff` since blobs are user-controlled content.
- `X-Format` identifies which route served the response (`img`, `blob`, `proxy`).
- `Vary: Accept` is set on resized responses.

### Cache-Control

| Route | Policy |
|---|---|
| `/img/` | `max-age=86400, s-maxage=604800, stale-while-revalidate=86400` |
| `/blob/` | `max-age=31536000, immutable` (CIDs are content-addressed) |
| `/imgproxy/` | `max-age=86400` |
| 404s | `max-age=60` (brief negative caching; only for a definite 400/404/410 from the PDS) |

## How it works

1. **Route parsing** — `/img/…` and `/blob/…` paths are matched against regexes;
   the DID and CID are validated (`did:plc:`/`did:web:` shapes, CID 10–128 chars).
2. **Edge cache lookup** — the Cloudflare `caches.default` store is checked first
   (cache keys are versioned by `imgproxy-v5` and output format). Cached entries
   older than 24h are served while a refresh runs in the background.
3. **DID → PDS resolution** — three tiers:
   - In-memory memo (5m TTL, max 5000 entries)
   - D1 `did_cache` table (24h TTL)
   - PLC lookup: the mirror `plc.coffeencode.cc` is asked first; if it does
     not know the DID (a brand-new account), `plc.directory` is asked.
     `did:web:` DIDs resolve via their `did.json` instead (up to 3 validated
     redirects are followed).
   The `#atproto_pds` service endpoint (https only) is extracted from the DID
   document; the id may be `#atproto_pds` or DID-qualified.
   If a blob returns 400/404, or the PDS cannot be reached at all, the DID
   document is fetched again without the D1 or edge lookup cache, this time
   preferring `plc.directory` (a mirror can lag behind a migration); if the PDS
   changed, the same CID is retried there.
4. **Origin fetch** — `GET {pds}/xrpc/com.atproto.sync.getBlob?did=…&cid=…`
   with a 10s timeout. Up to 3 redirects (e.g. to object storage) are followed,
   each checked like a PDS host. For stale avatar/banner CIDs (`/img/avatar*`,
   `/img/banner*`, or `/blob/` with an `avatar_*`/`banner_*` preset), the
   current profile record's CID is retried once; such a substituted image is
   cached for an hour instead of as immutable. If the PDS answers 403 (for
   example a WAF blocking the Worker), or is still unreachable or answering
   5xx after the retries above, the browser is redirected (302) to the PDS
   blob URL so it can try the public blob itself. Private-resolving hosts are
   never exposed this way.
5. **Resize** — if a size applies and imgproxy is configured, the blob URL is
   fetched through an imgproxy URL (`rs:fill|fit:W:H`, smart gravity for
   cover crops, `sm:1` strips metadata). On imgproxy failure it falls back to the
   original and serves it honestly (`X-Imgproxy-Fallback: 1`), cached for
   only 60 seconds at the edge and in the browser.

### Caching layers

| Layer | What | TTL |
|---|---|---|
| `caches.default` | Final responses (incl. brief 404s) | up to 1yr / 24h refresh |
| Memory map | DID → PDS | 5m, max 5000 |
| D1 `did_cache` | DID → PDS | 24h |
| `cf` fetch cache | PLC directory responses | 60s (bypassed for migration refresh) |
| `cf` fetch cache | imgproxy responses | 7d (successes only) |

A scheduled (cron) handler prunes expired `did_cache` rows and records
`last_cache_clear` in the `meta` table.

## Error responses

| Status | Meaning |
|---|---|
| 400 | Invalid DID, CID, URL, or missing required params |
| 401 | `/clear` without the right token |
| 403 | `/imgproxy/` host blocked or not in the allowlist |
| 404 | PDS not found, asset not found, or unknown route |
| 302 | The PDS refused the CDN (403), or was unreachable or 5xx; redirect to the PDS blob URL |
| 405 | Non-GET/HEAD method |
| 502 | Origin (PDS/imgproxy) returned an error or fetch failed |
| 503 | `/imgproxy/` used when imgproxy isn't configured, or the PDS rate-limited the CDN (`Retry-After: 30`) |
| 504 | Origin fetch timed out |

## Configuration (Worker env)

| Binding/var | Purpose |
|---|---|
| `DB` (D1) | DID → PDS cache; tables `did_cache(did, pds_url, cached_at)` and `meta(key, value)` |
| `D1_CACHE_ENABLED` | Set `"false"` to disable the D1 cache |
| `IMGPROXY_URL` | imgproxy base URL; required for resizing |
| `IMGPROXY_SECRET` | Optional `Bearer` token sent to imgproxy |
| `PROXY_ALLOWED_HOSTS` | Comma-separated allowlist for `/imgproxy/` (supports `*.` wildcards); empty = any public host |
| `CLEAR_TOKEN` | If set, `/clear` requires `Authorization: Bearer <token>` |

Resizing is enabled when `IMGPROXY_URL` is set. URL signing is disabled; set
`IMGPROXY_SECRET` only if the imgproxy server expects a bearer token.

## Health check

`GET /xrpc/_health` returns:

```json
{
  "status": "ok | degraded",
  "version": "5.7.0",
  "admin_did": "did:plc:…",
  "admin_contact_email": "atcdn@danielmorrisey.com",
  "service_name": "atCDN for Bluesky & the AT Protocol by the BlueAT Network",
  "primary_plc_directory": "https://plc.coffeencode.cc",
  "authoritative_plc_directory": "https://plc.directory",
  "d1_cache_enabled": true,
  "imgproxy": { "configured": true, "ok": true, "status": 200 },
  "features": { "img_format": "…", "blob_format": "…", "generic_proxy": "…" },
  "plc_health": [{ "directory": "…", "ok": true, "status": 200 }],
  "db": { "cached_dids": 0, "stale_dids": 0, "last_cache_clear": "…" }
}
```

Status is `ok` when at least one PLC directory is reachable and the D1 cache is
healthy. When imgproxy is unconfigured or down it is reported but requests keep
working by serving originals.
