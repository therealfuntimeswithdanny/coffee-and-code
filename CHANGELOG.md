# Changelog

What's new on Coffee & Code, grouped by deploy date.

## December 10, 2026

- **Fresh-story timestamps on the homepage** — story dates now read "Just
  now", "N min ago", or "N hours/days ago" for recent pieces, falling back to
  the full date after a week. Hovering still shows the exact date.
- **Fewer separator lines on the front page** — the hero and pinned-feature
  footers no longer draw their own top rule, and the lead story's bottom
  border is gone, so a single line now separates each section instead of two
  or three stacked together.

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
