// Which stories go where on the front page. Pure data selection — rendering
// lives in templates/home.ts — so the rules are easy to read and to test.
import type { AuthorProfile, StandardDocument } from '../types';

export const HOME_LIMITS = {
  /** Pinned stories featured in the lead column (the hero is never repeated). */
  pins: 3,
  /** Chronological rail beside the lead column. */
  side: 6,
  /** "More stories" cards below the fold. */
  archive: 3,
  /** Recent stories whose reads are counted for "Most read this week". */
  mostReadCandidates: 16,
  /** Ranked stories shown in "Most read this week". */
  mostRead: 6,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;

export type HomeAuthor = { author: AuthorProfile; storyCount: number };

export type HomeSections = {
  /** The newest story. */
  hero?: StandardDocument;
  /** Pinned stories other than the hero, in pinned order. */
  pins: StandardDocument[];
  /** The next newest stories that are neither the hero nor pinned. */
  side: StandardDocument[];
  /** The stories after the side rail. */
  archive: StandardDocument[];
  /**
   * Everyone with a story on the page, in order of first appearance. Counts
   * cover all of an author's stories (as on /authors), not just the ones
   * shown here.
   */
  authors: HomeAuthor[];
};

export type SectionLimits = { pins: number; side: number; archive: number };

/**
 * `posts` must be newest first, as fetchArticles returns them. The mobile
 * app's /api/home uses the same rules with its own list lengths.
 */
export function selectHomeSections(posts: StandardDocument[], limits: SectionLimits = HOME_LIMITS): HomeSections {
  const hero = posts[0];
  const pins = posts
    .filter((post) => post.pinnedOrder !== undefined && post.uri !== hero?.uri)
    .sort((a, b) => a.pinnedOrder! - b.pinnedOrder!)
    .slice(0, limits.pins);
  // Nothing on the page is shown twice: pins get their own slots in the lead
  // column, so they are left out of the chronological lists, as is the hero.
  const shown = new Set([hero?.uri, ...pins.map((post) => post.uri)]);
  const side = posts.filter((post) => !shown.has(post.uri)).slice(0, limits.side);
  side.forEach((post) => shown.add(post.uri));
  const archive = posts.filter((post) => !shown.has(post.uri)).slice(0, limits.archive);

  const storyCounts = new Map<string, number>();
  posts.forEach((post) => {
    if (post.author) storyCounts.set(post.author.did, (storyCounts.get(post.author.did) || 0) + 1);
  });
  const authors = new Map<string, HomeAuthor>();
  [hero, ...side, ...pins, ...archive].forEach((post) => {
    if (!post?.author || authors.has(post.author.did)) return;
    authors.set(post.author.did, { author: post.author, storyCount: storyCounts.get(post.author.did) || 1 });
  });

  return { hero, pins, side, archive, authors: [...authors.values()] };
}

/**
 * Stories eligible for "Most read this week": the last seven days, widened
 * to the last 30 when the week has fewer than three, capped so a cold cache
 * fill stays bounded.
 */
export function mostReadCandidates(posts: StandardDocument[], now = Date.now()): StandardDocument[] {
  const within = (days: number) => posts.filter((post) => {
    const published = Date.parse(post.publishedAt);
    return Number.isFinite(published) && now - published <= days * DAY_MS;
  });
  let candidates = within(7);
  if (candidates.length < 3) candidates = within(30);
  return candidates.slice(0, HOME_LIMITS.mostReadCandidates);
}

/** Rank by reads (newest first on ties), keeping only stories with a read. */
export function rankMostRead<T extends { post: StandardDocument; views: number }>(entries: T[]): T[] {
  return [...entries]
    .sort((a, b) => b.views - a.views || b.post.publishedAt.localeCompare(a.post.publishedAt))
    .filter((entry) => entry.views > 0)
    .slice(0, HOME_LIMITS.mostRead);
}
