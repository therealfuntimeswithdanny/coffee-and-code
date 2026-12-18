// XML sitemap for search engines: stories, author and tag pages, and the
// site's fixed sections.
import type { StandardDocument } from '../types';
import { escapeXml } from './rss.ts';

export type SitemapEntry = { path: string; lastmod?: string };

const EDIT_GRACE_MS = 60_000;

/**
 * When a story last changed: the newest of its updatedAt stamp and its
 * update-history entries, if later than publishing (the same rule the story
 * page uses for "Edited …"), else when it was published.
 */
export function storyLastModified(post: Pick<StandardDocument, 'publishedAt' | 'record'>): string | undefined {
  const published = Date.parse(post.publishedAt);
  if (!Number.isFinite(published)) return undefined;
  const record = post.record || {};
  const stamps = [
    record.updatedAt,
    ...(Array.isArray(record.updates) ? record.updates.map((entry) => (entry as { at?: unknown } | null)?.at) : []),
  ]
    .map((value) => (typeof value === 'string' ? Date.parse(value) : Number.NaN))
    .filter((time) => Number.isFinite(time) && time > published + EDIT_GRACE_MS);
  return new Date(Math.max(published, ...stamps)).toISOString();
}

/** Sitemap entries for stories plus their authors' pages and tag pages. */
export function storySitemapEntries(posts: StandardDocument[]): SitemapEntry[] {
  const latest = (map: Map<string, string>, key: string, lastmod: string | undefined) => {
    if (!lastmod) return;
    const current = map.get(key);
    if (!current || lastmod > current) map.set(key, lastmod);
  };
  const authors = new Map<string, string>();
  const tags = new Map<string, string>();
  const tagLabels = new Map<string, string>();
  const stories = posts.map((post) => {
    const lastmod = storyLastModified(post);
    if (post.author?.handle) latest(authors, post.author.handle, lastmod);
    for (const tag of post.tags || []) {
      const key = tag.toLocaleLowerCase();
      if (!tagLabels.has(key)) tagLabels.set(key, tag);
      latest(tags, key, lastmod);
    }
    return { path: post.path, lastmod };
  });
  return [
    ...stories,
    ...[...authors].map(([handle, lastmod]) => ({ path: `/author/${encodeURIComponent(handle)}`, lastmod })),
    ...[...tags].map(([key, lastmod]) => ({ path: `/tags?tag=${encodeURIComponent(tagLabels.get(key) || key)}`, lastmod })),
  ];
}

export function renderSitemap(origin: string, entries: SitemapEntry[]) {
  const seen = new Set<string>();
  const urls = entries
    .filter((entry) => !seen.has(entry.path) && seen.add(entry.path))
    .map((entry) => `  <url><loc>${escapeXml(`${origin}${entry.path}`)}</loc>${entry.lastmod ? `<lastmod>${escapeXml(entry.lastmod)}</lastmod>` : ''}</url>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>`;
}
