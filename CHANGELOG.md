# Changelog

## December 17, 2026

- **The image CDN is now a TypeScript worker in `workers/cdn/`** — the single
  `cloudflare/cdn.js` file is split into modules with a `wrangler.toml`, so
  what's deployed is exactly what's in the repo (`npm run cdn:deploy`). The
  homepage is a plain `public/index.html` served as a static asset, and the
  CDN's tests now run with `npm test`. Behaviour is unchanged.
- **More images load through the CDN** — fixes for avatars and post images
  that failed for some accounts and PDSes:
  - DIDs the PLC mirrors can't answer for (a timeout, a brand-new account)
    now fall back to `plc.directory`, which is also checked first after a
    blob goes missing, so recent PDS migrations are picked up.
  - An account whose old PDS has shut down is re-resolved instead of failing
    with a gateway error.
  - A PDS that blocks the CDN (403) now redirects the browser to the image
    instead of showing a broken image that stayed cached for a minute; rate
    limits are no longer cached as missing images.
  - PDSes that redirect blobs to object storage now work and are cached.
    Bluesky's own PDSes now answer every image request with a 60-second
    signed R2 link, which the CDN used to hand to the browser uncached and
    full-size; it now fetches, resizes, and caches the image itself.
    `did:web` hosts that redirect `did.json` work too.
  - Bluesky's image type names (`avatar`, `avatar_thumbnail`, `banner`,
    `feed_thumbnail`, `feed_fullsize`) are sized like `cdn.bsky.app`, so
    clients that swap in `cdn.coffeencode.cc` get the same images:
    `avatar_thumbnail` is 128px (was 64px) and thumbnails are no longer the
    full-size original.
  - The `/img/` format suffix now works like `cdn.bsky.app`: `@png`, `@webp`,
    `@avif`, `@jpeg` and `@gif` pick the output format (so clients such as
    Witchsky that let people choose PNG keep transparency). Suffixes the
    resizer can't write, like `@heic`, get the default format instead of an
    error.
  - Out-of-date avatar and banner links on `/blob/` URLs show the current image.
  - A failed image resize is no longer remembered at the edge for a week, and
    a DNS hiccup no longer blocks a PDS for five minutes.
  - While the resizer is down, the full-size fallback is edge-cached for a
    minute instead of fetched from the PDS on every view.
  - Images in stories whose URL merely contains `/blob/` (such as GitHub
    links) are no longer rewritten into broken CDN URLs.
- **Link-card screenshots now render on the site itself** — stories and docs
  without a cover image get their 1200×630 preview from `/api/browser-run`
  instead of the separate browser-run service. Screenshot URLs are signed, so
  only the site's own pages can be rendered, and each render is stored so it
  happens once per version of a page.
- **A new story editor** — the draft editor is rebuilt on ProseMirror and
  works like a document editor:
  - **Undo everything** — Ctrl+Z (⌘Z) and redo (Ctrl+Y, Ctrl+Shift+Z) cover
    typing, the title and description, blocks, media, and tables. Undo history
    is saved with the draft, so it still works after a reload.
  - **Version history** — a version is saved about every minute while you
    write, whenever you publish, and when you save a named version. Preview any
    version and restore it; the state before a restore is saved as its own
    version so a restore can be rolled back.
  - **Docs-style layout** — the site navigation and footer step aside for a
    slim fixed bar with File, Edit, View, Insert, Format, Table, and Help
    menus, a fixed toolbar, an outline of your headings, a live word count,
    and find and replace. Ctrl+S saves.
  - **Paste and drop images** — pasted or dropped images upload as regular
    image blocks, and images inside content pasted from web pages are copied
    to your account.
  - **Tables** — insert and edit Leaflet tables (`pub.leaflet.blocks.table`)
    with header rows, borders, striped rows, and column alignment.
- **Tables on stories** — published stories render Leaflet tables, and table
  text counts toward excerpts and search.
- **Draft versions permission** — the author permission set now includes
  `cc.coffeencode.author.draftVersion`. Sign out and back in to grant it.

## December 13, 2026

- **Post page opening reveal** — the first two article blocks and sidebar
  sections now fade in when a story opens, including when they start just
  below the fold. Later content continues to reveal as readers scroll.

## December 12, 2026

- **Author sign-in permission refresh** — returning author sessions now detect
  missing repository grants such as draft updates and request updated consent,
  even when the author permission set itself was already granted.
- **Draft access in author permissions** — the author permission set now grants
  create, update, and delete access to author drafts.
- **Notification bell previews** — hovering over or focusing the desktop navigation bell shows the three most recent notifications, with links to the related stories and the full inbox.
- **Security hardening after a full audit** — a source-wide security review
  landed fixes across the site:
  - **Safer comment embeds** — Bluesky reply link cards, images, and video
    links now only render http(s) URLs, so a crafted reply can no longer hide
    a `javascript:` link in the comments.
  - **Account verification is now request-bound** — the proof-of-control
    challenge behind site capabilities issues a one-requester secret, so no
    one else can redeem a challenge while your proof marker is public.
  - **Outbound requests check DNS answers** — every fetch to a hostname
    chosen by remote identity data (DID documents, PDS endpoints, push
    subscriptions, proxied images) now resolves it over DNS-over-HTTPS first
    and refuses private or unverifiable answers, closing server-side request
    forgery and DNS-rebinding paths in the worker and CDN.
  - **Pagination and fan-out limits** — repository record scans stop after
    ten pages, and Bluesky backlink lookups run through a small worker pool
    instead of one burst per linker, so a slow or hostile provider can't spin
    a request into hundreds of upstream calls.
  - **Email headers can't be injected** — line breaks are stripped from
    header values such as notification subjects built from story titles.
  - **Removed email addresses stay removed** — an outstanding verification
    link can no longer restore an address you deleted.
  - **Push notifications check registration at send time** — a token or
    subscription reassigned between scheduling and delivery no longer
    receives the previous account's notifications.
  - **Imported documents are sanitized more strictly** — SVG and other
    non-HTML markup is removed during Word/Markdown import instead of
    slipping past the editor's allowlist.

What's new on Coffee & Code, grouped by deploy date.

## December 11, 2026

- **Faster home page with live new posts** — the home page opens from this
  browser’s cached copy while the service worker checks for a newer version in
  the background. If a new lead story has been published, the refreshed page
  replaces the cached view automatically.
- **Google Search favorites** — post pages now include Google's localized
  "Add source to favorites" button below the story tags so readers can add
  Coffee & Code as a favorite.
- **Finer video timeline previews** — video storyboards now aim for one
  preview frame per second, with a maximum of 500 frames.
- **Video player download controls** — both player styles now have a Font
  Awesome download button; the minimal player hides its mute control when the
  browser detects that the video has no audio track.
- **Installable web app** — Coffee & Code now has a PWA manifest, browser
  install buttons where supported, and a guide for adding it to iPhone,
  iPad, and Android home screens.
- **Chrome PWA install support** — added the required 192px and 512px app
  icons and connected Chrome’s browser-managed install flow, with the standard
  install prompt as a fallback.
- **Offline fallback for readers** — previously visited public pages remain
  available from the service worker cache; uncached pages show a clear offline
  screen instead of a blank browser error.
- **Faster font loading** — only the default reading and interface fonts load
  initially. Optional fonts load when selected in preferences.
- **Account menu shortcuts** — the navbar account dropdown now uses icons for
  its links and includes a sign-out button.

## December 10, 2026

- **Instant-feeling page turns** — hovering or touching an internal link now
  prerenders that page in the background, so tapping through to a story,
  the archive, or notifications lands on an already-loaded page with a
  quick crossfade instead of a blank reload. View counts and analytics
  only fire if you actually open the page — a hover never counts.

## December 10, 2026

- **Fresh-story timestamps on the homepage** — story dates now read "Just
  now", "N min ago", or "N hours/days ago" for recent pieces, falling back to
  the full date after a week. Hovering still shows the exact date.
- **Fewer separator lines on the front page** — the hero and pinned-feature
  footers no longer draw their own top rule, and the lead story's bottom
  border is gone, so a single line now separates each section instead of two
  or three stacked together.

## December 10, 2026

- **Standard.site cards on Bluesky** — stories pasted into the Bluesky
  composer now render as rich standard.site post cards again. Three older
  document records carried stale paths Bluesky couldn't verify; the publish
  flow now also repairs bad paths on republish and resolves publications
  entered as raw at:// URIs.
- **Sign-in fixed and hardened** — handle resolution moved off the old PDS
  hostname (now retired) to Bluesky's public AppView, so sign-in no longer
  depends on the site's own provider staying up.
- **Fresher scripts after deploys** — the service worker now revalidates
  unversioned script/style files instead of caching them forever, so fixes
  reach your browser on the next visit instead of pinning an old bundle.
- **Interaction stats on cards** — home and archive cards show an icon row
  of likes, reposts, comments, saves and reads, filled from the same batched
  request the pages already made.
- **Grouped notifications** — likes, views and follows collapse into
  "Alice, Bob and N others" rows when they hit the same target within three
  hours, with stacked avatars.
- **Gentler view tracking** — at most one view record per story per minute
  per tab, so reloads and long reading sessions no longer pile up records.
- **Locally cached counts + a clear button** — listing cards reuse the
  last-seen interaction counts from this browser while fresh ones load, and
  the new /account/app/settings page can clear those local caches.

## December 9, 2026

- **@mentions everywhere** — type "@" in the draft editor, comment box, or
  any forum composer and a handle picker appears. Picking someone stores
  their resolved identity (a mention facet in posts and comments, a
  profile link in forum markdown), so mentions keep working even if the
  handle changes later. Hovering or focusing a mention shows a profile
  card with their avatar, name, bio, and a link to their page.

## December 9, 2026

- **AI search on the archive** — the archive search bar gains an "AI search"
  button that runs your query semantically through Cloudflare AI Search (the
  crawler instance indexing the site) instead of keyword matching. Results
  show as a ranked list of stories with relevance scores above the archive
  grid, cached for ten minutes and rate-limited per IP.

## December 9, 2026

- **Homepage front page reworked** — pinned stories now live in the lead
  column under the latest post: the first pin gets a large featured card and
  the other two sit side-by-side beneath a "Pinned stories" header. The right
  rail shows the six most recent stories on larger, taller cards that stretch
  to match the lead column, and it now sticks while you scroll. The old
  "Pinned stories" band is gone, pinned posts no longer repeat in the recent
  list, "More stories" slimmed to three posts, and "Most read this week" now
  sits above "Meet the authors".

## December 9, 2026

- **Email notifications beyond new stories** — your verified addresses now also
  get mail when someone comments on your story, replies to your comment,
  follows you, or posts in the forum. They share the same settings as story
  emails, so daily and weekly subscribers get them in the brief.

## December 8, 2026

- **Bluesky likes mirrored from the post page** — liking a story also likes the
  publication's Bluesky post about it; unliking removes both.
- **Repost button** — repost the publication's Bluesky post straight from the
  story page, with a live count and your reposted state verified after every
  toggle.
- **Bluesky-by-default comments** — the comment box can post as a reply to the
  publication's Bluesky post (checked by default), or as a site comment when
  unchecked.
- **Image attachments in Bluesky replies** — attach up to four images with alt
  text to replies posted to Bluesky.
- **Reply to Bluesky comments** — reply directly to backlinked Bluesky replies
  from the comment section.
- **Like Bluesky comments** — heart a Bluesky reply from the comment section;
  the state re-verifies after every toggle.
- **Media in Bluesky comments** — images, video thumbnails, and link cards in
  backlinked replies, all served through the site CDN.
- **Stale-deploy toast** — when a newer version is live, a quiet toast offers a
  reload (checked every 15 seconds).
- **Global shared cache (Workers KV)** — Bluesky backlink crawls, PDS and
  profile resolution, and interaction counts now miss once worldwide instead
  of once per edge location.
- **Offline-friendly reading** — a service worker caches stories and images in
  your browser for instant revisits, with a "Browser storage" card on the
  account page to clear them.
- **Changelog page** — you're reading it.
- **Site cache purge for the owner** — signed in as the publication owner,
  /account/author offers a button that flushes the shared KV cache, edge
  lookups, and the Cloudflare zone cache, for when record changes take too
  long to appear.

## December 2, 2026

- **Follow system migration** — follows, permissions, and the dislike removal
  completed their move to the current lexicons.
