// @mention typeahead for <textarea> composers. Typing "@" opens a handle
// picker backed by /api/typeahead/searchActorsTypeahead; picking an actor
// inserts the mention in one of two formats:
//   format 'markdown' -> "[@handle](/user/<did>)"  (forum bodies)
//   format 'facets'   -> "@handle" text plus tracked picks readable via
//                        controller.getFacets()    (comments, bsky replies)
// Returns { getFacets(), destroy() }.

const TYPEAHEAD_API = '/api/typeahead/searchActorsTypeahead';
const HANDLE_RE = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/;
const MAX_MENTION_QUERY = 40;

function mentionQuery(textarea) {
  const caret = textarea.selectionStart ?? 0;
  const before = textarea.value.slice(0, caret);
  const match = before.match(/(^|[\s(>])@([a-zA-Z0-9.-]{0,40})$/);
  if (!match) return undefined;
  const query = match[2];
  if (query.includes('..')) return undefined;
  // start covers the "@" itself so the replacement doesn't double it.
  return { query, start: caret - query.length - 1, caret };
}

function makeList(mountRoot) {
  const list = document.createElement('ul');
  list.className = 'mention-picker';
  list.setAttribute('role', 'listbox');
  (mountRoot || document.body).append(list);
  return list;
}

export function attachMentionComposer(textarea, { format = 'markdown', mountRoot, watchRoot } = {}) {
  if (!(textarea instanceof HTMLTextAreaElement) || textarea.dataset.ccMention === '1') return undefined;
  textarea.dataset.ccMention = '1';
  const picks = new Map(); // handle(lowercased) -> did, from chosen suggestions
  const list = makeList(mountRoot);
  list.hidden = true;
  let actors = [];
  let activeIndex = -1;
  let debounce;
  let currentRange; // { start, caret } of the live "@query"

  const close = () => { list.hidden = true; list.replaceChildren(); actors = []; activeIndex = -1; currentRange = undefined; };

  const pick = (actor) => {
    if (!currentRange || !actor?.handle || !actor?.did) return;
    const handle = actor.handle;
    picks.set(handle.toLowerCase(), actor.did);
    const before = textarea.value.slice(0, currentRange.start);
    const after = textarea.value.slice(currentRange.caret);
    const inserted = format === 'markdown'
      ? `[@${handle}](/user/${actor.did}) `
      : `@${handle} `;
    textarea.value = before + inserted + after;
    const caret = (before + inserted).length;
    textarea.setSelectionRange(caret, caret);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    close();
    textarea.focus();
  };

  const positionList = () => {
    const rect = textarea.getBoundingClientRect();
    list.style.position = 'absolute';
    list.style.top = `${rect.bottom + window.scrollY + 4}px`;
    list.style.left = `${rect.left + window.scrollX}px`;
    list.style.minWidth = `${Math.min(rect.width, 320)}px`;
  };

  const render = () => {
    list.replaceChildren();
    actors.forEach((actor, index) => {
      const item = document.createElement('li');
      item.className = 'mention-picker__item';
      item.setAttribute('role', 'option');
      item.id = `mention-option-${index}`;
      if (index === activeIndex) item.classList.add('is-active');
      if (actor.avatar && actor.avatar.startsWith('https://')) {
        const img = document.createElement('img');
        img.src = actor.avatar;
        img.alt = '';
        img.className = 'mention-picker__avatar';
        item.append(img);
      }
      const name = document.createElement('strong');
      name.textContent = actor.displayName || actor.handle;
      const handle = document.createElement('span');
      handle.className = 'mention-picker__handle';
      handle.textContent = `@${actor.handle}`;
      item.append(name, handle);
      item.addEventListener('pointerdown', (event) => { event.preventDefault(); pick(actor); });
      list.append(item);
    });
  };

  const search = async (query) => {
    try {
      const response = await fetch(`${TYPEAHEAD_API}?q=${encodeURIComponent(query)}&limit=6`);
      if (!response.ok) throw new Error('typeahead failed');
      const payload = await response.json();
      actors = (payload.actors || []).filter((actor) => actor && HANDLE_RE.test(actor.handle || '') && /^did:/.test(actor.did || ''));
      activeIndex = actors.length ? 0 : -1;
      if (!actors.length) { close(); return; }
      render();
      positionList();
      list.hidden = false;
    } catch { close(); }
  };

  const onInput = () => {
    const range = mentionQuery(textarea);
    // Require at least one typed character after "@" before searching.
    if (!range || !range.query.length || range.query.length > MAX_MENTION_QUERY) { close(); return; }
    currentRange = range;
    clearTimeout(debounce);
    debounce = setTimeout(() => { if (currentRange === range) void search(range.query); }, 140);
  };

  textarea.addEventListener('input', onInput);
  textarea.addEventListener('keydown', (event) => {
    if (list.hidden) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      activeIndex = (activeIndex + (event.key === 'ArrowDown' ? 1 : -1) + actors.length) % actors.length;
      render();
    } else if (event.key === 'Enter' && activeIndex >= 0) {
      event.preventDefault();
      pick(actors[activeIndex]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Tab') {
      close();
    }
  });
  textarea.addEventListener('blur', () => setTimeout(() => { if (!list.matches(':hover')) close(); }, 120));
  document.addEventListener('click', (event) => {
    // Clicks inside a shadow root retarget to the host — walk the path instead.
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
    if (!path.includes(textarea) && !path.includes(list)) close();
  });

  const encoder = new TextEncoder();
  const controller = {
    // Seed pick records from facets already stored on a record (edit forms),
    // so re-saving keeps existing mentions instead of dropping them.
    seedFacets(facets) {
      const bytes = encoder.encode(textarea.value);
      const decoder = new TextDecoder();
      for (const facet of facets || []) {
        const feature = (facet?.features || []).find((f) => f?.$type === 'app.bsky.richtext.facet#mention' && /^did:/.test(f.did || ''));
        const { byteStart, byteEnd } = facet?.index || {};
        if (!feature || !Number.isInteger(byteStart) || !Number.isInteger(byteEnd)) continue;
        const covered = decoder.decode(bytes.slice(byteStart, byteEnd));
        const handle = covered.replace(/^@/, '');
        if (HANDLE_RE.test(handle)) picks.set(handle.toLowerCase(), feature.did);
      }
    },
    // app.bsky.richtext.facet#mention entries over the final textarea value —
    // only handles the user actually picked, so stale text can't mint links.
    getFacets() {
      if (format !== 'facets') return undefined;
      const text = textarea.value;
      const facets = [];
      for (const [handle, did] of picks) {
        // Scan the original text — toLowerCase() can change length on Unicode.
        const needle = new RegExp(`@${handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-zA-Z0-9.-])`, 'gi');
        let match;
        while ((match = needle.exec(text))) {
          const index = match.index;
          const end = index + match[0].length;
          const byteStart = encoder.encode(text.slice(0, index)).length;
          const byteEnd = encoder.encode(text.slice(0, end)).length;
          facets.push({ index: { byteStart, byteEnd }, features: [{ $type: 'app.bsky.richtext.facet#mention', did }] });
        }
      }
      return facets.length ? facets : undefined;
    },
    destroy() { close(); list.remove(); delete textarea.dataset.ccMention; detachObserver.disconnect(); },
  };
  // The composer field dies with its form — take the picker list with it.
  const detachObserver = new MutationObserver(() => {
    if (!textarea.isConnected) controller.destroy();
  });
  detachObserver.observe(watchRoot || document.body, { childList: true, subtree: true });
  textarea.__ccMention = controller;
  return controller;
}
