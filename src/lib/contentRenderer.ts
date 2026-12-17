import { marked } from 'marked';
import sanitizeHtml from 'sanitize-html';
import { proxyBlobUrl } from './imageProxy.ts';

function sanitizeContentHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags,
      'h1', 'h2', 'h3', 'h4', 'img', 'pre', 'code', 'hr', 'del',
      'figure', 'figcaption', 'iframe', 'table', 'thead', 'tbody', 'tfoot',
      'tr', 'th', 'td', 'sup', 'sub', 'video',
    ],
    allowedAttributes: {
      a: ['href', 'name', 'target', 'rel', 'class', 'id', 'aria-label'],
      div: ['data-bsky-post-uri'],
      sup: ['id', 'class'],
      li: ['id', 'class'],
      ol: ['class', 'start'],
      mark: ['class'],
      del: ['class'],
      span: ['class'],
      i: ['class', 'aria-hidden'],
      h2: ['class', 'id'],
      h3: ['class', 'id'],
      h4: ['class', 'id'],
      hr: ['class'],
      img: ['src', 'alt', 'title', 'width', 'height', 'loading', 'decoding', 'class'],
      code: ['class'],
      pre: ['class'],
      figure: ['class'],
      figcaption: ['class'],
      iframe: ['src', 'srcdoc', 'title', 'sandbox', 'referrerpolicy', 'loading', 'allowfullscreen', 'class', 'style', 'data-bluesky-id', 'scrolling'],
      video: ['src', 'controls', 'muted', 'loop', 'playsinline', 'preload', 'data-autoplay-view', 'data-playback', 'data-storyboard', 'class', 'width', 'height'],
      th: ['colspan', 'rowspan', 'scope'],
      td: ['colspan', 'rowspan'],
    },
    // Inline styles survive only in the exact shapes renderLeafletEmbed emits —
    // embed sizing, nothing else. Anything fancier is dropped with the attribute.
    allowedStyles: {
      '*': {
        width: [/^100%$/],
        height: [/^auto$/, /^[1-9]\d{1,3}px$/],
        'aspect-ratio': [/^\d{1,5}\s*\/\s*\d{1,5}$/],
      },
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', { rel: 'nofollow noopener noreferrer' }),
      iframe: (tagName, attribs) => {
        // First-party Bluesky embeds stay unsandboxed, exactly like the
        // official embed.js snippet: a sandboxed frame has an opaque origin,
        // so the parent window could never verify its resize postMessages.
        // The exemption is pinned to a strict embed.bsky.app post URL shape.
        const isBskyEmbed = typeof attribs.src === 'string'
          && /^https:\/\/embed\.bsky\.app\/embed\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/app\.bsky\.feed\.post\/[a-zA-Z0-9._~:-]+\?(?:[a-zA-Z0-9]+=[^&]*&)*id=ccbsky[a-z0-9]+$/.test(attribs.src);
        const enforced: Record<string, string> = isBskyEmbed
          ? { loading: 'lazy' }
          : { sandbox: 'allow-scripts allow-forms allow-presentation', referrerpolicy: 'no-referrer', loading: 'lazy' };
        return { tagName, attribs: { ...attribs, ...enforced } };
      },
    },
  });
}

/**
 * Supported content formats in the Standard protocol
 */
export const ContentFormat = {
  MARKDOWN: 'markdown',
  HTML: 'html',
  PLAINTEXT: 'plaintext',
  RICHTEXT: 'richtext',
  UNKNOWN: 'unknown',
} as const;
export type ContentFormat = typeof ContentFormat[keyof typeof ContentFormat];

/**
 * Detects the content format based on patterns and metadata
 */
export function detectFormat(content: string, mimeType?: string): ContentFormat {
  if (!content || !content.trim()) {
    return ContentFormat.PLAINTEXT;
  }

  // Check MIME type if provided
  if (mimeType) {
    if (mimeType.includes('markdown')) return ContentFormat.MARKDOWN;
    if (mimeType.includes('html')) return ContentFormat.HTML;
    if (mimeType.includes('richtext') || mimeType.includes('json')) return ContentFormat.RICHTEXT;
    if (mimeType.includes('text/plain')) return ContentFormat.PLAINTEXT;
  }

  // Detect HTML by presence of HTML tags
  if (/<(?:p|div|span|a|img|h[1-6]|ul|ol|li|blockquote|code|pre|table|article|section)[^>]*>/i.test(content)) {
    return ContentFormat.HTML;
  }

  // Detect markdown by presence of markdown-specific patterns
  const markdownPatterns = [
    /^#{1,6}\s+/m, // Headers
    /\*\*.*?\*\*/g, // Bold
    /\*[^*]+\*/g, // Italic
    /\[.*?\]\(.*?\)/g, // Links
    /!\[.*?\]\(.*?\)/g, // Images
    /^[-*+]\s+/m, // Lists
    /^>\s+/m, // Blockquotes
    /```/g, // Code blocks
    /`[^`]+`/g, // Inline code
  ];

  const markdownMatches = markdownPatterns.filter(pattern => pattern.test(content)).length;

  // If multiple markdown patterns found, it's likely markdown
  if (markdownMatches >= 2) {
    return ContentFormat.MARKDOWN;
  }

  // Check for rich text structures (JSON with text/formatting)
  try {
    const parsed = JSON.parse(content);
    if (
      (Array.isArray(parsed) && parsed.some(item => typeof item === 'object' && 'text' in item)) ||
      (typeof parsed === 'object' && parsed !== null && parsed.$type === 'pub.leaflet.content') ||
      (typeof parsed === 'object' && ('content' in parsed || 'blocks' in parsed))
    ) {
      return ContentFormat.RICHTEXT;
    }
  } catch {
    // Not JSON, continue
  }

  // Default to plaintext
  return ContentFormat.PLAINTEXT;
}

/**
 * Escapes HTML special characters
 */
export function escapeHtml(text: string): string {
  const map: { [key: string]: string } = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  return text.replace(/[&<>"']/g, char => map[char]);
}

/**
 * Extracts plain text from a parsed pub.leaflet.content document for excerpts.
 */
function leafletPlainText(doc: any): string {
  const texts: string[] = [];
  const visit = (block: any) => {
    if (!block || typeof block !== 'object') return;
    const text = typeof block.plaintext === 'string' ? block.plaintext
      : typeof block.text === 'string' ? block.text : '';
    if (text.trim()) texts.push(text);
    if (block.$type === 'pub.leaflet.blocks.table' && Array.isArray(block.rows)) {
      for (const row of block.rows) {
        for (const cell of Array.isArray(row?.cells) ? row.cells : []) {
          if (typeof cell?.plaintext === 'string' && cell.plaintext.trim()) texts.push(cell.plaintext);
        }
      }
    }
    const children = Array.isArray(block.children) ? block.children : [];
    for (const child of children) {
      visit(child?.content || child);
      if (Array.isArray(child?.children)) child.children.forEach(visit);
    }
  };
  for (const page of doc.pages || []) {
    const blocks = Array.isArray(page?.blocks) ? page.blocks : [];
    for (const wrapper of blocks) visit(wrapper?.block || wrapper);
  }
  return texts.join(' ');
}

/**
 * Returns a usable plain-text description/dek. Some records store the
 * serialized content record (JSON) in `description`; in that case the JSON is
 * converted to plain text instead of being shown verbatim.
 */
export function descriptionText(description: string | undefined | null, content?: string): string {
  const raw = (description || '').trim();
  if (raw.startsWith('{') || raw.startsWith('[')) {
    return toPlainText(raw) || toPlainText(content || '');
  }
  return raw || toPlainText(content || '');
}

/**
 * True when `description` looks intentionally written rather than copied or
 * generated from the start of the article body. Older/imported records can
 * carry a leading body excerpt in the description field; treating that as an
 * authored dek makes the article header repeat the first paragraph verbatim.
 */
export function hasAuthoredDescription(description: string | undefined | null, content?: string): boolean {
  const raw = (description || '').trim();
  if (!raw || raw.startsWith('{') || raw.startsWith('[')) return false;
  const body = toPlainText(content || '');
  if (!body) return true;

  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  // Generated excerpts are often cut off mid-word and terminated with an
  // ellipsis. Compare without that terminal marker so they still match the
  // body prefix they were copied from.
  const excerptText = normalize(raw.replace(/(?:\.\.\.|…)\s*$/, ''));
  const bodyText = normalize(body);
  const duplicatesOpening = excerptText.length >= 32 && bodyText.length >= 32
    && (bodyText.startsWith(excerptText) || excerptText.startsWith(bodyText));
  return !duplicatesOpening;
}

/**
 * Converts document content to plain text for excerpts and deks.
 * Handles HTML, Markdown, and richtext/leaflet JSON payloads.
 */
export function toPlainText(content: string, mimeType?: string): string {
  const source = (content || '').trim();
  if (!source) return '';

  const format = detectFormat(source, mimeType);
  let text = source;

  if (format === ContentFormat.RICHTEXT) {
    try {
      const parsed = JSON.parse(source);
      if (parsed?.$type === 'pub.leaflet.content' && Array.isArray(parsed.pages)) {
        text = leafletPlainText(parsed);
      } else {
      const items = Array.isArray(parsed)
        ? parsed
        : parsed?.content?.items ?? parsed?.blocks ?? parsed?.items ?? [];
      text = (Array.isArray(items) ? items : [])
        .map((item: any) => (typeof item?.text === 'string' ? item.text
          : typeof item?.plaintext === 'string' ? item.plaintext : ''))
        .filter(Boolean)
        .join(' ');
      }
    } catch {
      text = '';
    }
  } else if (format === ContentFormat.HTML) {
    text = sanitizeHtml(source, { allowedTags: [], allowedAttributes: {} });
  } else {
    text = source
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, ' ')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^>\s?/gm, '')
      .replace(/^[-*+]\s+/gm, '')
      .replace(/^\d+\.\s+/gm, '')
      .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
      .replace(/(\*|_)(.*?)\1/g, '$2')
      .replace(/`([^`]*)`/g, '$1');
  }

  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Renders plaintext content with basic formatting
 */
export function renderPlaintext(content: string): string {
  const escaped = escapeHtml(content);
  const paragraphs = escaped
    .split(/\n\n+/)
    .map(para => `<p>${para.trim().replace(/\n/g, '<br>')}</p>`)
    .join('');
  return paragraphs || `<p>${escaped}</p>`;
}

/**
 * Renders HTML content with sanitization
 */
export function renderHtml(content: string): string {
  const withSafeEmbeds = content.replace(
    /<iframe\b([^>]*)>(?:[\s\S]*?<\/iframe\s*>)?|<iframe\b([^>]*)\/?>/gi,
    (_match, pairedAttributes: string | undefined, selfClosingAttributes: string | undefined) => {
      const attributes = pairedAttributes ?? selfClosingAttributes ?? '';
      const source = attributes.match(/\bsrc\s*=\s*(["'])(.*?)\1/i)?.[2]
        ?.replace(/&amp;/gi, '&')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'");
      const srcdoc = attributes.match(/\bsrcdoc\s*=\s*(["'])(.*?)\1/i)?.[2]
        ?.replace(/&amp;/gi, '&')
        ?.replace(/&quot;/gi, '"')
        ?.replace(/&#39;|&apos;/gi, "'");
      const title = attributes.match(/\btitle\s*=\s*(["'])(.*?)\1/i)?.[2]
        ?.replace(/&quot;/gi, '"')
        ?.replace(/&amp;/gi, '&');
      return renderLeafletEmbed({ url: source, title, html: srcdoc });
    },
  );

  return sanitizeContentHtml(withSafeEmbeds);
}

function safeLinkUrl(uri: unknown): string | undefined {
  if (typeof uri !== 'string') return undefined;

  try {
    const url = new URL(uri);
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') {
      return url.toString();
    }
  } catch {
    return undefined;
  }

  return undefined;
}

export type LeafletFootnote = {
  id: string;
  number: number;
  html: string;
};

type LeafletSpanFeature =
  | { kind: 'link'; href: string }
  | { kind: 'mention'; did: string }
  | { kind: 'bold' }
  | { kind: 'italic' }
  | { kind: 'code' }
  | { kind: 'strikethrough' }
  | { kind: 'underline' }
  | { kind: 'highlight' };

function leafletSpanFeature(feature: any): LeafletSpanFeature | undefined {
  const type = feature?.$type || '';
  if (type === 'pub.leaflet.richtext.facet#link') {
    const href = safeLinkUrl(feature?.uri);
    return href ? { kind: 'link', href } : undefined;
  }
  if (type === 'pub.leaflet.richtext.facet#didMention') {
    const did = typeof feature?.did === 'string' && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(feature.did)
      ? feature.did
      : undefined;
    return did ? { kind: 'mention', did } : undefined;
  }
  if (type === 'pub.leaflet.richtext.facet#bold') return { kind: 'bold' };
  if (type === 'pub.leaflet.richtext.facet#italic') return { kind: 'italic' };
  if (type === 'pub.leaflet.richtext.facet#code') return { kind: 'code' };
  if (type === 'pub.leaflet.richtext.facet#strikethrough') return { kind: 'strikethrough' };
  if (type === 'pub.leaflet.richtext.facet#underline') return { kind: 'underline' };
  if (type === 'pub.leaflet.richtext.facet#highlight') return { kind: 'highlight' };
  return undefined;
}

/**
 * Renders Leaflet richtext plaintext with facets (links, mentions, formatting,
 * footnotes). Facet byte ranges are mapped to character offsets so overlapping
 * marks nest correctly. Footnote facets register markers in `footnotes` and
 * emit <sup> references at their anchor position.
 */
export function renderLeafletText(text: string, facets: any[] = [], footnotes?: LeafletFootnote[]): string {
  const characters = Array.from(text);
  if (!characters.length) {
    if (footnotes) collectFacetFootnotes(facets, footnotes);
    return '';
  }

  const byteOffsets = [0];
  const codeUnitOffsets = [0];
  for (const character of characters) {
    const codePoint = character.codePointAt(0) || 0;
    // UTF-8 length is determined by the code point. Unpaired surrogates encode
    // as U+FFFD, which is still three bytes, so the BMP branch remains exact.
    const utf8Length = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    byteOffsets.push(byteOffsets[byteOffsets.length - 1] + utf8Length);
    codeUnitOffsets.push(codeUnitOffsets[codeUnitOffsets.length - 1] + character.length);
  }
  const characterIndexByByteOffset = new Map(byteOffsets.map((offset, index) => [offset, index]));
  const indexForByteOffset = (offset: number): number =>
    characterIndexByByteOffset.get(offset) ?? characters.length;

  const intervals: { start: number; end: number; feature: LeafletSpanFeature }[] = [];
  const footnoteMarks: { position: number; feature: any }[] = [];
  for (const facet of facets || []) {
    const byteStart = facet?.index?.byteStart;
    const byteEnd = facet?.index?.byteEnd;
    if (!Number.isInteger(byteStart) || !Number.isInteger(byteEnd) || byteStart < 0 || byteEnd < byteStart) continue;
    const start = Math.min(characters.length, indexForByteOffset(byteStart));
    const end = Math.min(characters.length, indexForByteOffset(byteEnd));
    for (const feature of facet?.features || []) {
      const type = feature?.$type || '';
      if (type === 'pub.leaflet.richtext.facet#footnote') {
        footnoteMarks.push({ position: end > start ? end : start, feature });
        continue;
      }
      const span = leafletSpanFeature(feature);
      if (span && end > start) intervals.push({ start, end, feature: span });
    }
  }

  if (!intervals.length && !footnoteMarks.length) return escapeHtml(text);

  const markersByPosition = new Map<number, any[]>();
  for (const mark of footnoteMarks) {
    const list = markersByPosition.get(mark.position) || [];
    list.push(mark.feature);
    markersByPosition.set(mark.position, list);
  }

  const emitMarkers = (position: number): string => {
    const features = markersByPosition.get(position);
    if (!features) return '';
    return features.map((feature) => {
      const id = typeof feature?.footnoteId === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(feature.footnoteId)
        ? feature.footnoteId
        : `n${(footnotes?.length || 0) + 1}`;
      const contentText = typeof feature?.contentPlaintext === 'string' ? feature.contentPlaintext : '';
      const contentHtml = renderLeafletText(contentText, feature?.contentFacets, footnotes);
      const number = (footnotes?.length || 0) + 1;
      footnotes?.push({ id, number, html: contentHtml });
      return `<sup class="prose-footnote-ref" id="fnref-${number}"><a href="#fn-${number}" aria-label="Footnote ${number}">${number}</a></sup>`;
    }).join('');
  };

  const boundaries = new Set<number>([0, characters.length]);
  intervals.forEach(({ start, end }) => { boundaries.add(start); boundaries.add(end); });
  markersByPosition.forEach((_value, position) => boundaries.add(position));
  const sorted = [...boundaries].sort((a, b) => a - b);

  const wrap = (html: string, feature: LeafletSpanFeature): string => {
    switch (feature.kind) {
      case 'link': return `<a href="${escapeHtml(feature.href)}" target="_blank" rel="noopener noreferrer">${html}</a>`;
      case 'mention': return `<a class="prose-mention" href="/user/${escapeHtml(feature.did)}" data-mention-did="${escapeHtml(feature.did)}">${html}</a>`;
      case 'bold': return `<strong>${html}</strong>`;
      case 'italic': return `<em>${html}</em>`;
      case 'code': return `<code>${html}</code>`;
      case 'strikethrough': return `<del>${html}</del>`;
      case 'underline': return `<span class="prose-underline">${html}</span>`;
      case 'highlight': return `<mark>${html}</mark>`;
    }
  };

  const order = { highlight: 0, code: 1, italic: 2, strikethrough: 3, underline: 4, bold: 5, link: 6, mention: 6 } as const;
  const orderedIntervals = intervals.map((interval, ordinal) => ({ ...interval, ordinal }));
  const startsByPosition = new Map<number, typeof orderedIntervals>();
  const endsByPosition = new Map<number, typeof orderedIntervals>();
  for (const interval of orderedIntervals) {
    const starts = startsByPosition.get(interval.start) || [];
    starts.push(interval);
    startsByPosition.set(interval.start, starts);
    const ends = endsByPosition.get(interval.end) || [];
    ends.push(interval);
    endsByPosition.set(interval.end, ends);
  }
  const compareIntervals = (a: typeof orderedIntervals[number], b: typeof orderedIntervals[number]) =>
    order[a.feature.kind] - order[b.feature.kind] || a.ordinal - b.ordinal;
  const active: typeof orderedIntervals = [];
  const insertActive = (interval: typeof orderedIntervals[number]) => {
    let index = active.length;
    while (index > 0 && compareIntervals(active[index - 1], interval) > 0) index -= 1;
    active.splice(index, 0, interval);
  };

  let rendered = '';
  for (let index = 0; index < sorted.length; index += 1) {
    const position = sorted[index];
    for (const interval of endsByPosition.get(position) || []) {
      const activeIndex = active.indexOf(interval);
      if (activeIndex >= 0) active.splice(activeIndex, 1);
    }
    for (const interval of startsByPosition.get(position) || []) insertActive(interval);
    rendered += emitMarkers(position);
    const next = sorted[index + 1];
    if (next === undefined || next <= position) continue;
    let segment = escapeHtml(text.slice(codeUnitOffsets[position], codeUnitOffsets[next]));
    // Boundary events above mean `active` is already exactly the sorted set of
    // intervals covering this segment; filtering and sorting the full facet
    // list for every segment made long rich-text documents needlessly hot.
    for (const { feature } of active) segment = wrap(segment, feature);
    rendered += segment;
  }
  return rendered;
}

function collectFacetFootnotes(facets: any[], footnotes: LeafletFootnote[]) {
  for (const facet of facets || []) {
    for (const feature of facet?.features || []) {
      if (feature?.$type !== 'pub.leaflet.richtext.facet#footnote') continue;
      const contentText = typeof feature?.contentPlaintext === 'string' ? feature.contentPlaintext : '';
      const id = typeof feature?.footnoteId === 'string' && /^[a-zA-Z0-9._-]{1,80}$/.test(feature.footnoteId)
        ? feature.footnoteId
        : `n${footnotes.length + 1}`;
      footnotes.push({
        id,
        number: footnotes.length + 1,
        html: renderLeafletText(contentText, feature?.contentFacets, footnotes),
      });
    }
  }
}

/**
 * Renders markdown content to HTML
 */
export async function renderMarkdown(content: string): Promise<string> {
  marked.setOptions({
    breaks: true,
    gfm: true,
    pedantic: false,
  });

  try {
    const html = await marked.parse(content);
    return sanitizeContentHtml(html || `<p>${escapeHtml(content)}</p>`);
  } catch (error) {
    console.error('Markdown parsing error:', error);
    return renderPlaintext(content);
  }
}

function decodeHtmlEntities(text: string): string {
  const namedEntities: Record<string, string> = {
    amp: '&',
    apos: "'",
    copy: '©',
    gt: '>',
    ldquo: '“',
    lsquo: '‘',
    lt: '<',
    mdash: '—',
    nbsp: ' ',
    ndash: '–',
    quot: '"',
    rdquo: '”',
    rsquo: '’',
  };

  return text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, value: string) => {
    if (value[0] === '#') {
      const codePoint = value[1].toLowerCase() === 'x'
        ? Number.parseInt(value.slice(2), 16)
        : Number.parseInt(value.slice(1), 10);
      return Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : entity;
    }

    return namedEntities[value.toLowerCase()] ?? entity;
  });
}

function markdownDestination(value: string): string {
  return decodeHtmlEntities(value).replace(/\s/g, '%20').replace(/[()]/g, '\\$&');
}

function htmlTextToMarkdown(html: string): string {
  let markdown = html
    .replace(/<iframe\b([^>]*)>(?:[\s\S]*?<\/iframe\s*>)?|<iframe\b([^>]*)\/?>/gi, (_match, pairedAttributes: string | undefined, selfClosingAttributes: string | undefined) => {
      const attributes = pairedAttributes ?? selfClosingAttributes ?? '';
      const getAttribute = (name: string) => attributes.match(new RegExp(`\\b${name}=["']([^"']*)["']`, 'i'))?.[1] || '';
      const src = safeEmbedUrl(decodeHtmlEntities(getAttribute('src')));
      const srcdoc = decodeHtmlEntities(getAttribute('srcdoc'));
      if (!src && !srcdoc) return '';
      const title = decodeHtmlEntities(getAttribute('title')).trim().slice(0, 200) || 'Embedded content';
      const heightValue = getAttribute('style').match(/height\s*:\s*(\d{2,4})px/i)?.[1];
      const height = heightValue ? Math.max(180, Math.min(900, Number(heightValue))) : undefined;
      const payload = encodeURIComponent(JSON.stringify({ title, src, srcdoc, height }));
      return `\n\n:::cc-embed ${payload}\n\n`;
    })
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_match, contents: string) => {
      const language = contents.match(/<code\b[^>]*class=["'][^"']*language-([^ "';]+)[^"']*["']/i)?.[1] || '';
      const code = decodeHtmlEntities(contents.replace(/<[^>]*>/g, '')).replace(/\n+$/, '');
      return `\n\n\`\`\`${language}\n${code}\n\`\`\`\n\n`;
    })
    .replace(/<img\b([^>]*)\/?>/gi, (_match, attributes: string) => {
      const getAttribute = (name: string) => attributes.match(new RegExp(`\\b${name}=["']([^"']*)["']`, 'i'))?.[1] || '';
      const alt = decodeHtmlEntities(getAttribute('alt')).replace(/([\\[\]])/g, '\\$1');
      const src = markdownDestination(getAttribute('src'));
      const title = getAttribute('title');
      return src ? `![${alt}](${src}${title ? ` "${decodeHtmlEntities(title).replace(/"/g, '\\"')}"` : ''})` : '';
    })
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi, (_match, attributes: string, contents: string) => {
      const href = attributes.match(/\bhref=["']([^"']*)["']/i)?.[1];
      const label = contents.replace(/<[^>]*>/g, '').trim();
      return href ? `[${label || markdownDestination(href)}](${markdownDestination(href)})` : label;
    })
    .replace(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi, (_match, tag: string, contents: string) => {
      const level = Number(tag[1]);
      const heading = contents.replace(/<[^>]*>/g, '').trim();
      return `\n\n${'#'.repeat(level)} ${heading}\n\n`;
    })
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_match, contents: string) => (
      `\n\n${contents.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]*>/g, '').trim().split('\n').map((line: string) => `> ${line.trim()}`).join('\n')}\n\n`
    ))
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/li\s*>/gi, '')
    .replace(/<\/?(?:ul|ol)\b[^>]*>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)\s*>/gi, '**$1**')
    .replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)\s*>/gi, '*$1*')
    .replace(/<(?:del|s|strike)\b[^>]*>([\s\S]*?)<\/(?:del|s|strike)\s*>/gi, '~~$1~~')
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_match, contents: string) => `\`${contents.replace(/`/g, '\\`')}\``)
    .replace(/<hr\b[^>]*\/?>/gi, '\n\n---\n\n')
    .replace(/<\/?(?:p|div|section|article|figure|figcaption|header|footer|main|aside)\b[^>]*>/gi, '\n\n')
    .replace(/<[^>]*>/g, '');

  return decodeHtmlEntities(markdown)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Converts sanitized article HTML into readable Markdown.
 */
export function renderHtmlAsMarkdown(html: string): string {
  return htmlTextToMarkdown(html);
}

function safeEmbedUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function renderLeafletEmbed(block: any, useSrcdoc = false): string {
  const aspectWidth = Number.isInteger(block.aspectRatio?.width) && block.aspectRatio.width > 0
    ? Math.min(block.aspectRatio.width, 10000)
    : undefined;
  const aspectHeight = Number.isInteger(block.aspectRatio?.height) && block.aspectRatio.height > 0
    ? Math.min(block.aspectRatio.height, 10000)
    : undefined;
  const ratio = aspectWidth && aspectHeight ? `${aspectWidth}/${aspectHeight}` : '16/9';
  const height = Number.isInteger(block.height) && block.height >= 16 && block.height <= 1600
    ? `height:${block.height}px;`
    : `aspect-ratio:${ratio};height:auto;`;
  const title = typeof block.title === 'string' && block.title.trim()
    ? block.title.trim().slice(0, 200)
    : typeof block.alt === 'string' && block.alt.trim()
      ? block.alt.trim().slice(0, 200)
      : 'Embedded content';

  if (useSrcdoc || typeof block.html === 'string') {
    if (typeof block.html !== 'string' || !block.html.trim()) return '';
    return `<iframe class="prose-embed" title="${escapeHtml(title)}" srcdoc="${escapeHtml(block.html)}" sandbox="allow-scripts allow-forms allow-presentation" referrerpolicy="no-referrer" loading="lazy" allow="fullscreen; picture-in-picture; encrypted-media" allowfullscreen style="width:100%;${height}"></iframe>`;
  }

  const src = safeEmbedUrl(block.url);
  if (!src) return '';

  // Uploads land at /video/ paths or carry a video extension — render those
  // with a native player at full column width instead of an iframe shell.
  let isVideo = false;
  try {
    const parsed = new URL(src);
    isVideo = parsed.pathname.startsWith('/video/') || /\.(mp4|webm|mov|m4v|ogv|mpg|3gp|3g2)$/i.test(parsed.pathname);
  } catch { /* safeEmbedUrl already validated the URL shape. */ }
  if (isVideo) {
    const captionText = typeof block.alt === 'string' && block.alt.trim()
      ? block.alt.trim().slice(0, 200)
      : typeof block.title === 'string' && block.title.trim() && block.title.trim() !== 'Embedded video'
        ? block.title.trim().slice(0, 200)
        : '';
    const caption = captionText ? `<figcaption class="prose-video-figure__caption">${escapeHtml(captionText)}</figcaption>` : '';
    // Width/height attributes (not an inline aspect-ratio) size the box before
    // metadata loads — the real intrinsic ratio takes over once it does.
    const ratioAttrs = aspectWidth && aspectHeight ? ` width="${aspectWidth}" height="${aspectHeight}"` : '';
    // playback: 'controls' gives the reader the full branded player (timeline,
    // volume, fullscreen, hover previews); anything else is the ambient
    // autoplay player. Autoplay loops, the controlled player does not.
    const playback = block.playback === 'controls' ? 'controls' : 'autoplay';
    const controlsAttr = playback === 'controls' ? ' controls' : '';
    const loopAttr = playback === 'controls' ? '' : ' loop';
    // Timeline-hover previews: a client-generated JPEG sprite plus the grid
    // geometry needed to slice it. Validated field by field — this data came
    // from an author-supplied record.
    let storyboardAttr = '';
    const sb = block.storyboard;
    if (sb && typeof sb === 'object') {
      const sprite = typeof sb.sprite === 'string' ? safeEmbedUrl(sb.sprite) : '';
      const num = (value: unknown, max: number) => (Number.isInteger(value) && (value as number) > 0 && (value as number) <= max ? value as number : 0);
      const meta = {
        sprite,
        // Integer milliseconds — ATProto record values can't be floats.
        interval: Number.isInteger(sb.interval) && sb.interval > 0 && sb.interval <= 3600000 ? sb.interval : 0,
        width: num(sb.width, 640),
        height: num(sb.height, 1280),
        displayWidth: num(sb.displayWidth, 640),
        displayHeight: num(sb.displayHeight, 640),
        cols: num(sb.cols, 20),
        rows: num(sb.rows, 20),
        frames: num(sb.frames, 400),
      };
      if (meta.displayWidth > meta.width) meta.displayWidth = 0;
      if (meta.displayHeight > meta.height) meta.displayHeight = 0;
      if (meta.sprite && meta.interval && meta.width && meta.height && meta.cols && meta.rows && meta.frames
        && meta.frames <= meta.cols * meta.rows) {
        storyboardAttr = ` data-storyboard="${escapeHtml(JSON.stringify(meta))}"`;
      }
    }
    return `<figure class="prose-video-figure"><video src="${escapeHtml(src)}"${controlsAttr} muted${loopAttr} playsinline preload="metadata" data-autoplay-view data-playback="${playback}"${storyboardAttr}${ratioAttrs}></video>${caption}</figure>`;
  }

  return `<iframe class="prose-embed" title="${escapeHtml(title)}" src="${escapeHtml(src)}" sandbox="allow-scripts allow-forms allow-presentation" referrerpolicy="no-referrer" loading="lazy" allow="fullscreen; picture-in-picture; encrypted-media" allowfullscreen style="width:100%;${height}"></iframe>`;
}

function renderLeafletImage(item: any, defaultAlt: string): string {
  const imageRef = item?.image?.ref?.$link;
  if (!imageRef) return '';

  const aspectRatio = item.aspectRatio;
  const imageDid = item.image?.ref?.did || item.image?.did;
  const safeImageUrl = imageDid
    ? proxyBlobUrl({ did: imageDid, cid: imageRef }, 'feed_fullsize')
    : `/api/blob/${encodeURIComponent(imageRef)}`;
  return `
    <figure class="prose-image-figure" style="aspect-ratio: ${aspectRatio?.width || 16}/${aspectRatio?.height || 9}">
      <img
        src="${escapeHtml(safeImageUrl)}"
        alt="${escapeHtml(item.alt || item.title || defaultAlt)}"
        class="prose-image"
        loading="lazy"
      />
    </figure>
  `;
}

function leafletHeadingId(text: string, used: Set<string>): string | undefined {
  const base = Array.from(text.toLowerCase())
    .map((character) => (/[a-z0-9]/.test(character) ? character : '-'))
    .join('')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  if (!base) return undefined;
  let slug = base;
  let suffix = 2;
  while (used.has(slug)) {
    slug = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(slug);
  return slug;
}

const TABLE_ALIGNMENTS = new Set(['left', 'center', 'right']);
const TABLE_MAX_ROWS = 500;
const TABLE_MAX_COLUMNS = 50;

// pub.leaflet.blocks.table: rows of cells with rich text. headerRow turns the
// first row into column headers; borders and the striped style are classes.
function renderLeafletTable(block: any, footnotes: LeafletFootnote[]): string {
  const rows: any[] = Array.isArray(block.rows) ? block.rows.slice(0, TABLE_MAX_ROWS) : [];
  if (!rows.length) return '';
  const alignments: string[] = Array.isArray(block.columnAlignments) ? block.columnAlignments : [];
  const alignAttr = (column: number) => {
    const align = alignments[column];
    return typeof align === 'string' && align !== 'left' && TABLE_ALIGNMENTS.has(align) ? ` style="text-align:${align}"` : '';
  };
  const header = block.headerRow === true;
  const renderRow = (row: any, cellTag: 'th' | 'td') => {
    const cells: any[] = Array.isArray(row?.cells) ? row.cells.slice(0, TABLE_MAX_COLUMNS) : [];
    return `<tr>${cells.map((cell, column) => {
      const text = typeof cell?.plaintext === 'string' ? cell.plaintext : '';
      return `<${cellTag}${cellTag === 'th' ? ' scope="col"' : ''}${alignAttr(column)}>${renderLeafletText(text, Array.isArray(cell?.facets) ? cell.facets : [], footnotes)}</${cellTag}>`;
    }).join('')}</tr>`;
  };
  const head = header ? `<thead>${renderRow(rows[0], 'th')}</thead>` : '';
  const bodyRows = (header ? rows.slice(1) : rows).map((row) => renderRow(row, 'td')).join('');
  const classes = ['prose-table'];
  if (block.borders === false) classes.push('prose-table--borderless');
  if (block.style === 'striped') classes.push('prose-table--striped');
  return `<div class="prose-table-wrap" tabindex="0" role="region" aria-label="Table"><table class="${classes.join(' ')}">${head}${bodyRows ? `<tbody>${bodyRows}</tbody>` : ''}</table></div>`;
}

function renderLeafletBlock(block: any, footnotes: LeafletFootnote[], headingIds: Set<string>): string {
  const blockType = block?.$type || '';
  const text = block?.plaintext || block?.text || '';

  if (blockType === 'pub.leaflet.blocks.text') {
    const sizeClass = block.textSize === 'large' ? ' prose-paragraph--large' : block.textSize === 'small' ? ' prose-paragraph--small' : '';
    return `<p class="prose-paragraph${sizeClass}">${renderLeafletText(text, block.facets, footnotes)}</p>`;
  }

  if (blockType === 'pub.leaflet.blocks.header') {
    const level = Math.min(4, Math.max(2, Number.isInteger(block.level) ? block.level + 1 : 2));
    const id = leafletHeadingId(text, headingIds);
    return `<h${level} class="prose-heading prose-heading--${level}"${id ? ` id="${id}"` : ''}>${renderLeafletText(text, block.facets, footnotes)}</h${level}>`;
  }

  if (blockType === 'pub.leaflet.blocks.blockquote') {
    return `<blockquote class="prose-blockquote">${renderLeafletText(text, block.facets, footnotes)}</blockquote>`;
  }

  if (blockType === 'pub.leaflet.blocks.unorderedList' || blockType === 'pub.leaflet.blocks.orderedList') {
    const tag = blockType === 'pub.leaflet.blocks.orderedList' ? 'ol' : 'ul';
    const items = (block.children || [])
      .map((item: any) => {
        const content = item?.content;
        const inner = content && typeof content === 'object'
          ? content.$type === 'pub.leaflet.blocks.text'
            ? renderLeafletText(content.plaintext || content.text || '', content.facets, footnotes)
            : renderLeafletBlock(content, footnotes, headingIds)
          : '';
        const nested = Array.isArray(item?.children) && item.children.length
          ? renderLeafletBlock({ $type: tag === 'ol' ? 'pub.leaflet.blocks.orderedList' : 'pub.leaflet.blocks.unorderedList', children: item.children }, footnotes, headingIds)
          : '';
        return inner || nested ? `<li>${inner}${nested}</li>` : '';
      })
      .filter(Boolean)
      .join('');
    return items ? `<${tag} class="prose-list">${items}</${tag}>` : '';
  }

  if (blockType === 'pub.leaflet.blocks.code') {
    const language = typeof block.language === 'string' && /^[a-zA-Z0-9#+_-]{1,40}$/.test(block.language) ? block.language : '';
    return `<pre class="prose-pre"><code${language ? ` class="language-${escapeHtml(language)}"` : ''}>${escapeHtml(text)}</code></pre>`;
  }

  if (blockType === 'pub.leaflet.blocks.table') {
    return renderLeafletTable(block, footnotes);
  }

  if (blockType === 'pub.leaflet.blocks.image') {
    return renderLeafletImage(block, 'Article image');
  }

  if (blockType === 'pub.leaflet.blocks.imageGallery') {
    const images = (block.images || [])
      .map((item: any) => renderLeafletImage(item, 'Article image'))
      .filter(Boolean)
      .join('');
    return images
      ? `<div class="prose-image-gallery" role="group" aria-label="Image gallery" tabindex="0">${images}</div>`
      : '';
  }

  if (blockType === 'pub.leaflet.blocks.iframe') {
    return renderLeafletEmbed(block);
  }

  if (blockType === 'pub.leaflet.blocks.html') {
    return renderLeafletEmbed(block, true);
  }

  if (blockType === 'pub.leaflet.blocks.horizontalRule') {
    return '<hr class="prose-rule">';
  }

  if (blockType === 'pub.leaflet.blocks.button') {
    const href = safeLinkUrl(block.url);
    const label = text || block.text || href;
    if (!href || !label) return '';
    return `<p class="prose-button-row"><a class="prose-button" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(String(label))}</a></p>`;
  }

  if (blockType === 'pub.leaflet.blocks.bskyPost') {
    const uri = typeof block.postRef?.uri === 'string' ? block.postRef.uri : '';
    const match = uri.match(/^at:\/\/(did:[^/]+)\/app\.bsky\.feed\.post\/([^/]+)$/);
    if (!match) return '';
    const href = `https://bsky.app/profile/${encodeURIComponent(match[1])}/post/${encodeURIComponent(match[2])}`;
    // First-party Bluesky embed iframe, mirroring what embed.bsky.app's
    // official embed.js produces. The `id` query param ties the iframe to the
    // height messages it posts back to the parent window; the listener lives
    // in the layout's shared script. Deliberately not sandboxed — a sandboxed
    // frame has an opaque origin, so its resize messages could never be
    // attributed to embed.bsky.app.
    const embedId = `ccbsky${Math.random().toString(36).slice(2, 10)}`;
    const embedSrc = `https://embed.bsky.app/embed/${match[1]}/app.bsky.feed.post/${match[2]}?colorMode=system&id=${embedId}`;
    return `<figure class="prose-bsky-embed"><iframe data-bluesky-id="${embedId}" src="${escapeHtml(embedSrc)}" scrolling="no" loading="lazy" title="Embedded Bluesky post" style="width:100%;height:220px"></iframe><figcaption><a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">View post on Bluesky</a></figcaption></figure>`;
  }

  // Fallback for text-bearing blocks (math, captions, unknown text blocks).
  if (text) {
    return `<p class="prose-paragraph">${renderLeafletText(text, block.facets, footnotes)}</p>`;
  }

  return '';
}

/**
 * Renders Leaflet document format (pub.leaflet.content) into prose HTML and
 * collects footnotes (pub.leaflet.richtext.facet#footnote) in reading order.
 */
export function renderLeafletDocument(content: string | object): { html: string; footnotes: LeafletFootnote[] } {
  const footnotes: LeafletFootnote[] = [];
  try {
    const parsed = typeof content === 'string' ? JSON.parse(content) : content;
    if (parsed.$type !== 'pub.leaflet.content' || !Array.isArray(parsed.pages)) {
      return { html: '', footnotes };
    }
    const headingIds = new Set<string>();
    const html = parsed.pages
      .map((page: any) => (Array.isArray(page?.blocks) ? page.blocks : [])
        .map((blockWrapper: any) => renderLeafletBlock(blockWrapper?.block || blockWrapper, footnotes, headingIds))
        .filter(Boolean)
        .join(''))
      .join('');
    return { html, footnotes };
  } catch (error) {
    console.error('Leaflet rendering error:', error);
    return { html: '', footnotes };
  }
}

/**
 * Renders Leaflet document format (pub.leaflet.content)
 */
export function renderLeaflet(content: string): string {
  const { html, footnotes } = renderLeafletDocument(content);
  const notes = footnotes.length
    ? `<ol class="prose-footnotes">${footnotes.map((note) => `<li id="fn-${note.number}">${note.html} <a class="prose-footnote-back" href="#fnref-${note.number}" aria-label="Back to reference ${note.number}">↩</a></li>`).join('')}</ol>`
    : '';
  return html + notes;
}

/**
 * Renders rich text content (structured blocks format)
 */
export function renderRichtext(content: string): string {
  try {
    const parsed = typeof content === 'string' ? JSON.parse(content) : content;

    // Handle array of blocks format
    if (Array.isArray(parsed)) {
      return parsed
        .map(block => {
          if (typeof block === 'string') {
            return `<p>${escapeHtml(block)}</p>`;
          }

          if (block.type === 'paragraph' || block.type === 'text') {
            const text = block.text || block.content || '';
            return `<p>${escapeHtml(text)}</p>`;
          }

          if (block.type === 'heading') {
            const level = block.level || 2;
            const text = block.text || block.content || '';
            return `<h${level}>${escapeHtml(text)}</h${level}>`;
          }

          if (block.type === 'image') {
            const src = block.src || block.url || '';
            const alt = block.alt || block.title || '';
            return `<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" />`;
          }

          if (block.type === 'link') {
            const href = block.href || block.url || '#';
            const text = block.text || block.title || href;
            return `<a href="${escapeHtml(href)}">${escapeHtml(text)}</a>`;
          }

          if (block.type === 'list' || block.type === 'ul' || block.type === 'ol') {
            const tag = block.type === 'ol' ? 'ol' : 'ul';
            const items = (block.items || [])
              .map((item: any) => {
                const itemText = typeof item === 'string' ? item : item.text || item.content || '';
                return `<li>${escapeHtml(itemText)}</li>`;
              })
              .join('');
            return `<${tag}>${items}</${tag}>`;
          }

          if (block.type === 'blockquote' || block.type === 'quote') {
            const text = block.text || block.content || '';
            return `<blockquote>${escapeHtml(text)}</blockquote>`;
          }

          if (block.type === 'code') {
            const code = block.code || block.content || '';
            const lang = block.language || '';
            return `<pre><code${lang ? ` class="language-${escapeHtml(lang)}"` : ''}>${escapeHtml(code)}</code></pre>`;
          }

          // Fallback for unknown block types
          return '';
        })
        .filter(Boolean)
        .join('');
    }

    // Handle Leaflet content format
    if (typeof parsed === 'object' && parsed.$type === 'pub.leaflet.content') {
      return renderLeaflet(parsed);
    }

    // Handle object format with content array
    if (typeof parsed === 'object' && parsed.content && Array.isArray(parsed.content)) {
      return renderRichtext(JSON.stringify(parsed.content));
    }

    // Handle object with blocks
    if (typeof parsed === 'object' && parsed.blocks && Array.isArray(parsed.blocks)) {
      return renderRichtext(JSON.stringify(parsed.blocks));
    }

    // Fallback: treat as plaintext
    return renderPlaintext(JSON.stringify(parsed));
  } catch (error) {
    console.error('Rich text parsing error:', error);
    return renderPlaintext(content);
  }
}

// ── Native Bluesky post embeds ─────────────────────────────────────────────
// bskyPost blocks render as <div data-bsky-post-uri> placeholders during the
// synchronous pass; hydrateBskyPostEmbeds then batches one AppView lookup and
// swaps each placeholder for a site-themed card. Bluesky's own iframe embed
// can't be themed — link-card images inside it are raster content no
// stylesheet can reach — which is why this exists at all.

const BSKY_POST_URI_RE = /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/app\.bsky\.feed\.post\/[a-zA-Z0-9._~:-]+$/;

function bskyPostUrl(uri: string, handle?: string): string {
  const rkey = uri.split('/').pop() || '';
  return `https://bsky.app/profile/${encodeURIComponent(handle || uri.split('/')[2])}/post/${encodeURIComponent(rkey)}`;
}

function safeHttpsUrl(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : '';
  } catch {
    return '';
  }
}

// Renders post text with link/mention/tag facets. Facet offsets are UTF-8
// byte positions, so the text is walked as bytes and decoded per segment.
function renderBskyPostText(text: string, facets: any[]): string {
  const escaped = (value: string) => escapeHtml(value).replace(/\n/g, '<br>');
  if (!Array.isArray(facets) || !facets.length) return escaped(text);
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder();
  const spans = facets
    .filter((facet) => facet && Number.isInteger(facet.index?.byteStart) && Number.isInteger(facet.index?.byteEnd)
      && facet.index.byteStart < facet.index.byteEnd && facet.index.byteEnd <= bytes.length)
    .sort((a, b) => a.index.byteStart - b.index.byteStart);
  let html = '';
  let cursor = 0;
  for (const span of spans) {
    if (span.index.byteStart < cursor) continue; // overlapping facet — drop it
    html += escaped(decoder.decode(bytes.slice(cursor, span.index.byteStart)));
    const label = decoder.decode(bytes.slice(span.index.byteStart, span.index.byteEnd));
    const features = Array.isArray(span.features) ? span.features : [];
    const link = features.find((f: any) => f?.$type === 'app.bsky.richtext.facet#link' && typeof f.uri === 'string');
    const mention = features.find((f: any) => f?.$type === 'app.bsky.richtext.facet#mention' && typeof f.did === 'string');
    const tag = features.find((f: any) => f?.$type === 'app.bsky.richtext.facet#tag' && typeof f.tag === 'string');
    const href = link ? safeHttpsUrl(link.uri)
      : mention ? `https://bsky.app/profile/${encodeURIComponent(mention.did)}`
      : tag ? `https://bsky.app/hashtag/${encodeURIComponent(tag.tag)}`
      : '';
    html += href
      ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escaped(label)}</a>`
      : escaped(label);
    cursor = span.index.byteEnd;
  }
  html += escaped(decoder.decode(bytes.slice(cursor)));
  return html;
}

function renderBskyPostCard(post: any, uri: string): string {
  const author = post.author || {};
  const handle = typeof author.handle === 'string' ? author.handle : '';
  const name = typeof author.displayName === 'string' && author.displayName ? author.displayName : handle || 'Bluesky user';
  const avatar = safeHttpsUrl(author.avatar);
  const postUrl = bskyPostUrl(uri, handle);
  const authorUrl = handle ? `https://bsky.app/profile/${encodeURIComponent(handle)}` : postUrl;
  const record = post.record || {};
  const text = typeof record.text === 'string' ? record.text.slice(0, 10000) : '';
  const createdAt = typeof record.createdAt === 'string' && !Number.isNaN(Date.parse(record.createdAt))
    ? `${new Date(record.createdAt).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })} · ${new Date(record.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`
    : '';

  const embed = post.embed;
  const images = (Array.isArray(embed?.images) ? embed.images : Array.isArray(embed?.media?.images) ? embed.media.images : [])
    .slice(0, 4)
    .flatMap((image: any) => {
      const fullsize = safeHttpsUrl(image?.fullsize);
      const thumb = safeHttpsUrl(image?.thumb) || fullsize;
      return thumb ? [{ thumb, fullsize: fullsize || thumb, alt: typeof image?.alt === 'string' ? image.alt.slice(0, 500) : '' }] : [];
    });
  const imagesHtml = images.length
    ? `<span class="prose-bsky-post__images prose-bsky-post__images--${images.length}">${images.map((image: { thumb: string; fullsize: string; alt: string }) => `<a href="${escapeHtml(image.fullsize)}" target="_blank" rel="noopener noreferrer"><img src="${escapeHtml(image.thumb)}" alt="${escapeHtml(image.alt)}" loading="lazy" decoding="async"></a>`).join('')}</span>`
    : '';

  const external = embed?.$type === 'app.bsky.embed.external#view' ? embed.external
    : embed?.media?.$type === 'app.bsky.embed.external#view' ? embed.media.external
    : undefined;
  const externalUrl = safeHttpsUrl(external?.uri);
  let externalHtml = '';
  if (external && externalUrl) {
    const domain = (() => { try { return new URL(externalUrl).hostname.replace(/^www\./, ''); } catch { return ''; } })();
    const externalText = `${typeof external.title === 'string' && external.title ? external.title.slice(0, 200) : externalUrl}`;
    externalHtml = `<a class="prose-bsky-post__external" href="${escapeHtml(externalUrl)}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(externalText)}</strong>${domain ? `<span>${escapeHtml(domain)}</span>` : ''}</a>`;
  }

  // Counts come straight from the AppView post view — the same numbers the
  // Bluesky app shows. Styled after the app's post-detail layout: header,
  // text, timestamp, a likes line, then the action bar.
  const likes = typeof post.likeCount === 'number' ? post.likeCount : 0;
  const replies = typeof post.replyCount === 'number' ? post.replyCount : 0;
  const reposts = typeof post.repostCount === 'number' ? post.repostCount : 0;
  const likesLine = likes > 0
    ? `<a class="prose-bsky-post__likes" href="${escapeHtml(postUrl)}" target="_blank" rel="noopener noreferrer"><strong>${likes.toLocaleString()}</strong> ${likes === 1 ? 'like' : 'likes'}</a>`
    : '';
  const actionCount = (value: number) => value > 0 ? `<span>${value.toLocaleString()}</span>` : '';
  return `<aside class="prose-bsky-post">
  <a class="prose-bsky-post__header" href="${escapeHtml(authorUrl)}" target="_blank" rel="noopener noreferrer">${avatar ? `<img src="${escapeHtml(avatar)}" alt="" width="46" height="46" loading="lazy" decoding="async">` : ''}<span class="prose-bsky-post__author"><strong>${escapeHtml(name)}</strong>${handle ? `<span>@${escapeHtml(handle)}</span>` : ''}</span></a>
  ${text ? `<span class="prose-bsky-post__text">${renderBskyPostText(text, record.facets)}</span>` : ''}
  ${imagesHtml}
  ${externalHtml}
  ${createdAt ? `<a class="prose-bsky-post__meta" href="${escapeHtml(postUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(createdAt)}</a>` : ''}
  ${likesLine}
  <a class="prose-bsky-post__actions" href="${escapeHtml(postUrl)}" target="_blank" rel="noopener noreferrer" aria-label="View post on Bluesky"><span class="prose-bsky-post__action"><i class="fa-regular fa-comment" aria-hidden="true"></i>${actionCount(replies)}</span><span class="prose-bsky-post__action"><i class="fa-solid fa-retweet" aria-hidden="true"></i>${actionCount(reposts)}</span><span class="prose-bsky-post__action"><i class="fa-regular fa-heart" aria-hidden="true"></i>${actionCount(likes)}</span><span class="prose-bsky-post__action prose-bsky-post__action--tail"><i class="fa-regular fa-bookmark" aria-hidden="true"></i></span><span class="prose-bsky-post__action"><i class="fa-solid fa-arrow-up-from-bracket" aria-hidden="true"></i></span></a>
</aside>`;
}

function bskyPostFallback(uri: string): string {
  return `<p class="prose-paragraph"><a href="${escapeHtml(bskyPostUrl(uri))}" target="_blank" rel="noopener noreferrer">View post on Bluesky</a></p>`;
}

/**
 * Replaces bsky-post placeholders with hydrated, site-themed post cards.
 * One batched AppView lookup covers every embed on the page; failures degrade
 * to plain links rather than breaking the article.
 */
export async function hydrateBskyPostEmbeds(html: string): Promise<string> {
  if (!html.includes('data-bsky-post-uri')) return html;
  const placeholderRe = /<div data-bsky-post-uri="([^"]+)"><\/div>/g;
  const uris = [...html.matchAll(placeholderRe)]
    .map((match) => match[1].replace(/&amp;/g, '&'))
    .filter((uri, index, all) => BSKY_POST_URI_RE.test(uri) && all.indexOf(uri) === index)
    .slice(0, 25);
  if (!uris.length) return html.replace(placeholderRe, '');

  const postsByUri = new Map<string, any>();
  try {
    const postsUrl = new URL('https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts');
    uris.forEach((uri) => postsUrl.searchParams.append('uris', uri));
    const response = await fetch(postsUrl, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
    if (response.ok) {
      const payload = await response.json() as { posts?: any[] };
      (payload.posts || []).forEach((post) => {
        if (post && typeof post.uri === 'string') postsByUri.set(post.uri, post);
      });
    }
  } catch (error) {
    console.error('Could not hydrate Bluesky post embeds:', error);
  }

  return html.replace(placeholderRe, (_match, rawUri: string) => {
    const uri = rawUri.replace(/&amp;/g, '&');
    const post = postsByUri.get(uri);
    return post ? renderBskyPostCard(post, uri) : bskyPostFallback(uri);
  });
}

/**
 * Main content renderer that auto-detects and renders based on format
 */
export async function renderContentBase(
  content: string,
  format?: ContentFormat | string,
  mimeType?: string
): Promise<string> {
  if (!content || !content.trim()) {
    return '';
  }

  // Determine format
  const detectedFormat = format
    ? (Object.values(ContentFormat).includes(format as ContentFormat)
        ? (format as ContentFormat)
        : detectFormat(content, mimeType))
    : detectFormat(content, mimeType);

  // Render based on format
  switch (detectedFormat) {
    case ContentFormat.MARKDOWN:
      return renderMarkdown(content);

    case ContentFormat.HTML:
      return renderHtml(content);

    case ContentFormat.RICHTEXT:
      return sanitizeContentHtml(renderRichtext(content));

    case ContentFormat.PLAINTEXT:
    case ContentFormat.UNKNOWN:
    default:
      return renderPlaintext(content);
  }
}

export async function renderContent(
  content: string,
  format?: ContentFormat | string,
  mimeType?: string
): Promise<string> {
  return hydrateBskyPostEmbeds(await renderContentBase(content, format, mimeType));
}

/**
 * Process images in rendered content (proxy URLs, add alt text, etc.)
 */
export function processImages(html: string, proxyImageUrl: (url: string) => string): string {
  return html.replace(/<img\b[^>]*>/gi, (tag) => {
    const sourceMatch = tag.match(/\bsrc="([^"]+)"/i);
    if (!sourceMatch) return tag;

    const proxiedTag = tag.replace(sourceMatch[1], proxyImageUrl(sourceMatch[1]));
    const attributes = /\bloading=|\bdecoding=/i.test(proxiedTag)
      ? ''
      : ' loading="lazy" decoding="async"';
    return proxiedTag.replace(/\s*\/?>$/, `${attributes}>`);
  });
}

/**
 * Add classes to rendered content for better styling
 */
export function enhanceHtmlStructure(html: string): string {
  // Add prose classes to common elements for styling
  const enhancements: [RegExp, string][] = [
    [/<p>/g, '<p class="prose-paragraph">'],
    [/<h2>/g, '<h2 class="prose-heading prose-heading--2">'],
    [/<h3>/g, '<h3 class="prose-heading prose-heading--3">'],
    [/<h4>/g, '<h4 class="prose-heading prose-heading--4">'],
    [/<blockquote>/g, '<blockquote class="prose-blockquote">'],
    [/<code>/g, '<code class="prose-code">'],
    [/<pre>/g, '<pre class="prose-pre">'],
    [/<ul>/g, '<ul class="prose-list prose-list--unordered">'],
    [/<ol>/g, '<ol class="prose-list prose-list--ordered">'],
    [/<img/g, '<img class="prose-image"'],
    [/<table>/g, '<table class="prose-table">'],
    [/<a /g, '<a class="prose-link" '],
  ];

  let enhanced = html;
  for (const [pattern, replacement] of enhancements) {
    enhanced = enhanced.replace(pattern, replacement);
  }

  return enhanced;
}

/**
 * Estimated reading time at roughly 200 words per minute.
 * Returns 0 when the content has no readable text.
 */
export function readingTimeMinutes(content: string, mimeType?: string): number {
  const words = toPlainText(content, mimeType).split(/\s+/).filter(Boolean).length;
  return words ? Math.max(1, Math.ceil(words / 200)) : 0;
}
