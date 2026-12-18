// Shared helpers for the site-wide /search page and the archive filter:
// relevance ranking over weighted fields, match highlighting, plain-text
// result snippets, and the searchable text of a story.
import type { StandardDocument } from '../types';
import { toPlainText } from './contentRenderer.ts';

export type WeightedField = { text: string | undefined; weight: number };

export function queryTerms(query: string, limit = 8): string[] {
  return query.toLocaleLowerCase().split(/\s+/).map((term) => term.trim()).filter(Boolean).slice(0, limit);
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * Ranks items by how well they match the query. An item only ranks when every
 * query term appears in at least one field (the same AND semantics as the
 * archive's searchArticles); the score weighs field importance, repeat hits,
 * and matches at the start of a field.
 */
export function rankSearch<T>(items: T[], query: string, fields: (item: T) => WeightedField[]): T[] {
  const terms = queryTerms(query);
  if (!terms.length) return items;
  const scored: Array<{ item: T; score: number }> = [];
  for (const item of items) {
    const weighted = fields(item).map(({ text, weight }) => ({
      weight,
      text: (text || '').toLocaleLowerCase(),
    }));
    if (!terms.every((term) => weighted.some(({ text }) => text.includes(term)))) continue;
    let score = 0;
    for (const { text, weight } of weighted) {
      for (const term of terms) {
        score += weight * countOccurrences(text, term);
        if (text.startsWith(term)) score += weight;
      }
    }
    scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map(({ item }) => item);
}

/** Escapes `text` for HTML and wraps every query-term match in <mark>. */
export function highlightTerms(text: string, query: string): string {
  const terms = queryTerms(query).map(escapeRegExp);
  if (!terms.length) return escapeHtml(text);
  const pattern = new RegExp(`(${terms.join('|')})`, 'gi');
  let output = '';
  let last = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    output += escapeHtml(text.slice(last, match.index));
    output += `<mark>${escapeHtml(match[0])}</mark>`;
    last = match.index + match[0].length;
  }
  return output + escapeHtml(text.slice(last));
}

/** Plain-text excerpt centered on the first matching term, for result previews. */
export function searchSnippet(text: string, query: string, maxLength = 180): string {
  const plain = text.replace(/\s+/g, ' ').trim();
  if (plain.length <= maxLength) return plain;
  const lower = plain.toLocaleLowerCase();
  const firstMatch = queryTerms(query)
    .map((term) => lower.indexOf(term))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b)[0];
  if (firstMatch === undefined) return `${plain.slice(0, maxLength).trimEnd()}…`;
  const start = Math.max(0, firstMatch - Math.floor(maxLength / 3));
  const end = Math.min(plain.length, start + maxLength);
  return `${start > 0 ? '…' : ''}${plain.slice(start, end).trimEnd()}${end < plain.length ? '…' : ''}`;
}

// Story content is Leaflet JSON, Markdown, or HTML. Matching the raw string
// let queries hit JSON keys and markup — "image", "text", "blocks", "href" —
// in nearly every story, so search reads the extracted plain text instead.
// Extraction is memoized per isolate by uri + cid (a story's text only
// changes with its cid), bounded so long-lived isolates stay small.
const plainTextCache = new Map<string, string>();
const PLAIN_TEXT_CACHE_LIMIT = 500;

type SearchableStory = Pick<StandardDocument, 'uri' | 'cid' | 'content' | 'mimeType'>;

export function storyPlainText(story: SearchableStory): string {
  const key = story.cid ? `${story.uri}\n${story.cid}` : '';
  const cached = key ? plainTextCache.get(key) : undefined;
  if (cached !== undefined) return cached;
  const text = toPlainText(story.content || '', story.mimeType);
  if (key) {
    if (plainTextCache.size >= PLAIN_TEXT_CACHE_LIMIT) {
      const oldest = plainTextCache.keys().next().value;
      if (oldest !== undefined) plainTextCache.delete(oldest);
    }
    plainTextCache.set(key, text);
  }
  return text;
}

/** A story's description as text; some records store rich-text JSON there. */
export function storyDescriptionText(story: Pick<StandardDocument, 'description'>): string {
  const description = typeof story.description === 'string' ? story.description.trim() : '';
  return /^[{[]/.test(description) ? toPlainText(description) : description;
}

/**
 * The archive's keyword filter: every query term must appear somewhere in the
 * title, description, tags, author, or body text.
 */
export function searchArticles<T extends StandardDocument>(articles: T[], query: string): T[] {
  const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return articles;
  return articles.filter((article) => {
    const searchable = [
      article.title,
      storyDescriptionText(article),
      (article.tags || []).join(' '),
      article.author?.handle,
      article.author?.displayName,
      storyPlainText(article),
    ]
      .filter((value): value is string => typeof value === 'string')
      .join(' ')
      .toLocaleLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
}
