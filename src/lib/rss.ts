// RSS 2.0 feeds for the publication, authors, tags, and public lists.
import type { StandardDocument } from '../types';
import { descriptionText } from './contentRenderer.ts';
import { proxyImageUrl } from './imageProxy.ts';

export type RssChannel = {
  title: string;
  /** The HTML page this feed mirrors. */
  link: string;
  description: string;
  /** The feed's own URL, advertised with atom:link rel="self". */
  selfUrl: string;
};

const SUMMARY_LENGTH = 500;

export function escapeXml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function cdata(value: string) {
  return `<![CDATA[${value.replace(/\]\]>/g, ']]]]><![CDATA[>')}]]>`;
}

function rfc822(value: string | undefined) {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) ? new Date(time).toUTCString() : '';
}

/**
 * Plain-text summary for an item's <description>. Story content can be
 * Leaflet JSON, Markdown, or HTML, so it goes through the same text
 * extraction as on-site excerpts rather than being copied in raw.
 */
export function rssSummary(post: Pick<StandardDocument, 'description' | 'content'>) {
  const text = descriptionText(post.description, post.content);
  if (text.length <= SUMMARY_LENGTH) return text;
  const cut = text.slice(0, SUMMARY_LENGTH);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > SUMMARY_LENGTH * 0.6 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function coverImageUrl(post: StandardDocument, baseUrl: string) {
  if (!post.cover) return '';
  const url = proxyImageUrl(post.cover, post.pdsUrl || baseUrl, 'wide_medium');
  return /^https:\/\//.test(url) ? url : '';
}

function renderItem(post: StandardDocument, baseUrl: string) {
  const author = post.author?.displayName || post.author?.handle || '';
  const pubDate = rfc822(post.publishedAt);
  const cover = coverImageUrl(post, baseUrl);
  const summary = rssSummary(post);
  return [
    '    <item>',
    `      <title>${cdata(post.title || 'Untitled')}</title>`,
    `      <link>${escapeXml(`${baseUrl}${post.path}`)}</link>`,
    `      <guid isPermaLink="false">${escapeXml(post.uri)}</guid>`,
    pubDate ? `      <pubDate>${pubDate}</pubDate>` : '',
    author ? `      <dc:creator>${cdata(author)}</dc:creator>` : '',
    ...(post.tags || []).map((tag) => `      <category>${cdata(tag)}</category>`),
    summary ? `      <description>${cdata(summary)}</description>` : '',
    cover ? `      <media:content url="${escapeXml(cover)}" medium="image"/>` : '',
    '    </item>',
  ].filter(Boolean).join('\n');
}

export function renderRssFeed(posts: StandardDocument[], channel: RssChannel, baseUrl: string) {
  const newest = posts
    .map((post) => Date.parse(post.publishedAt))
    .filter(Number.isFinite)
    .sort((a, b) => b - a)[0];
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>${escapeXml(channel.title)}</title>
    <link>${escapeXml(channel.link)}</link>
    <atom:link href="${escapeXml(channel.selfUrl)}" rel="self" type="application/rss+xml"/>
    <description>${escapeXml(channel.description)}</description>
    <language>en-us</language>
${newest !== undefined ? `    <lastBuildDate>${new Date(newest).toUTCString()}</lastBuildDate>\n` : ''}${posts.map((post) => renderItem(post, baseUrl)).join('\n')}
  </channel>
</rss>`;
}
