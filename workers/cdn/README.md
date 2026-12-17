# atCDN worker

The public image CDN for AT Protocol blobs at `cdn.coffeencode.cc` (also
`luna.madebydanny.uk`). What it serves and why is documented in
[`docs/cdn.md`](../../docs/cdn.md); this file is about the code and deploying it.

## Layout

| Path | What |
|---|---|
| `public/index.html` | Homepage and playground. Served as a static asset, before the worker runs. |
| `src/index.ts` | Entry point: routes, `/clear`, `/presets`, the cron handler |
| `src/blob.ts` | `/img/…` and `/blob/…`: edge cache, PDS fetch, fallbacks |
| `src/resolve.ts` | DID → PDS: memory, D1, PLC mirrors / `plc.directory`, `did:web` |
| `src/net.ts` | Outbound safety: host checks, DNS-over-HTTPS private-IP checks, redirect following |
| `src/imgproxy.ts` | Query params, presets and `/img/` types → imgproxy options |
| `src/proxy.ts` | `/imgproxy/?url=…` for any public image |
| `src/health.ts` | `/xrpc/_health` |
| `src/config.ts` | Constants, presets, `/img/` types |
| `migrations/` | D1 schema (`did_cache`, `meta`) |

Tests are in [`test/cdn.test.ts`](../../test/cdn.test.ts) and run with the rest
of the repo's `npm test`. They fake PLC, PDSes, imgproxy, DNS and the edge cache.

The code sticks to TypeScript that Node can strip (no `enum`s or namespaces, `.ts`
import extensions) so the tests run the source directly.

## Commands (from the repo root)

```sh
npm run cdn:dev       # local dev server
npm run cdn:deploy    # deploy
npm run cdn:migrate   # apply migrations/ to the remote D1 database
```

## Before the first deploy from here

`wrangler.toml` has to describe the worker that is already live, or the deploy
will create a second worker or detach things. Check, in the Cloudflare dashboard:

1. **`name`** — the existing worker's name (it's `atcdn` here as a guess).
2. **Domains** — `cdn.coffeencode.cc` and `luna.madebydanny.uk` are listed as
   custom domains. If either is attached as a route (`cdn.coffeencode.cc/*` on
   the zone) instead, swap that entry for `pattern = "cdn.coffeencode.cc/*"` and
   `zone_name = "coffeencode.cc"`.
3. **D1** — fill in `database_name` and `database_id`, or delete the
   `[[d1_databases]]` block to run without the cache.
4. **Variables** — `keep_vars = true` keeps whatever is set in the dashboard
   (`IMGPROXY_URL` and friends). Secrets (`CLEAR_TOKEN`, `IMGPROXY_SECRET`) are
   always kept.
5. **Cron** — the deploy replaces the worker's cron triggers with the one in
   `[triggers]`.

`npx wrangler deploy --dry-run -c workers/cdn/wrangler.toml` bundles without
uploading, which is a quick check that the config parses.

Bump `VERSION` in `src/config.ts` with each release; `/xrpc/_health` reports it,
which is the easiest way to see what's live.
