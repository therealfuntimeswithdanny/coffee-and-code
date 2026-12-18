// "On this page" for long stories: gives every h2/h3 in rendered story HTML
// an id (Leaflet headings already have one; Markdown and HTML stories don't)
// and returns the headings as an outline for the story rail.

export type OutlineItem = { level: 2 | 3; id: string; text: string };

/** Stories with fewer sections than this don't get an outline. */
export const MIN_OUTLINE_ITEMS = 3;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ' };

function headingText(innerHtml: string) {
  return innerHtml
    .replace(/<sup\b[\s\S]*?<\/sup>/gi, '') // footnote markers
    .replace(/<[^>]+>/g, '')
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, name: string) => ENTITIES[name])
    .replace(/\s+/g, ' ')
    .trim();
}

// Same slug shape as the Leaflet renderer's heading ids.
function slugify(text: string) {
  return Array.from(text.toLowerCase())
    .map((character) => (/[a-z0-9]/.test(character) ? character : '-'))
    .join('')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
}

export function addHeadingIds(html: string): { html: string; outline: OutlineItem[] } {
  const used = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
  const outline: OutlineItem[] = [];
  const withIds = html.replace(/<h([23])(\s[^>]*)?>([\s\S]*?)<\/h\1>/gi, (heading, level: string, attributes = '', inner: string) => {
    const text = headingText(inner);
    if (!text) return heading;
    let id = attributes.match(/\sid="([^"]+)"/)?.[1];
    let tag = heading;
    if (!id) {
      const base = slugify(text) || 'section';
      id = base;
      for (let suffix = 2; used.has(id); suffix += 1) id = `${base}-${suffix}`;
      used.add(id);
      tag = `<h${level}${attributes} id="${id}">${inner}</h${level}>`;
    }
    outline.push({ level: Number(level) as 2 | 3, id, text });
    return tag;
  });
  return { html: withIds, outline };
}

function escapeHtml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The rail section, or '' when the story is too short to need one. */
export function renderOutline(outline: OutlineItem[]) {
  if (outline.length < MIN_OUTLINE_ITEMS) return '';
  const items = outline.map((item) => `<li class="story-outline__item story-outline__item--h${item.level}"><a href="#${encodeURIComponent(item.id)}">${escapeHtml(item.text)}</a></li>`).join('');
  return `<nav class="story-outline" aria-labelledby="story-outline-title" data-story-outline><h2 id="story-outline-title">On this page</h2><ol>${items}</ol></nav>`;
}
