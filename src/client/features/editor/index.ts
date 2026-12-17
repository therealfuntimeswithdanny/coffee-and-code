import { dropCursor } from 'prosemirror-dropcursor';
import { gapCursor } from 'prosemirror-gapcursor';
import { closeHistory, redoDepth, undoDepth } from 'prosemirror-history';
import type { Node as PMNode } from 'prosemirror-model';
import { liftListItem, sinkListItem } from 'prosemirror-schema-list';
import { AllSelection, EditorState, NodeSelection, TextSelection, type Command, type Transaction } from 'prosemirror-state';
import {
  addColumnAfter, addColumnBefore, addRowAfter, addRowBefore, deleteColumn, deleteRow, deleteTable,
  isInTable, selectedRect, tableEditing,
} from 'prosemirror-tables';
import { EditorView } from 'prosemirror-view';
import {
  accountPage,
  createTid,
  DICTIONARY_COLLECTION,
  DICTIONARY_RKEY,
  errorMessage,
  LEGACY_DICTIONARY_COLLECTION,
  loadKnownAccounts,
  repoRequest,
  requireSession,
  session,
  siteApiFetch,
} from '../../atproto-auth';
import { uploadAuthorImage } from '../../authorMedia';
import { draftEscapeHtml } from '../../html';
import { fetchPostMetadataRecord, POST_METADATA_COLLECTION } from '../../postMetadata';
import {
  buildMenubar, isMac, keyLabel, renderShortcutList, showContextMenu, showTablePicker, type MenuState,
} from './chrome.ts';
import {
  clearFormatting, currentAlignment, currentBlockKind, editorKeymap, insertBlock, insertTable,
  linkAtSelection, markActive, markdownInputRules, moveBlock, setAlignment, setBlock, setLink,
  tableColumnAlign, tableToggle, toggle, type BlockKind,
} from './commands.ts';
import { historyPlugins, redoCommand, restoreHistory, serializeHistory, undoCommand } from './history.ts';
import {
  docDescription, docFromLeaflet, docTitle, isVideoEmbedUrl, leafletBlocksFromDoc,
} from './leaflet.ts';
import {
  fetchRemoteImage, generateVideoStoryboard, STORYBOARD_SKIP_DURATION_SECONDS, STORYBOARD_SKIP_FILE_BYTES,
  UploadRegistry, uploadVideoStoryboard,
} from './media.ts';
import { bubblePlugin, mentionPlugin, slashMenuPlugin, type SlashItem } from './menus.ts';
import { focusAtomField, nodeViews, type EditorContext } from './nodeViews.ts';
import { insertBlocksAt, pastePlugin } from './paste.ts';
import {
  findKey, findPlugin, placeholderPlugin, replaceFindMatch, selectFindMatch, setFind, tableAlignPlugin,
} from './plugins.ts';
import { documentToHtml, hydratePreviewImages } from './preview.ts';
import { schema } from './schema.ts';
import { createSpellcheck } from './spellcheck.ts';
import { createVersionHistory, VERSION_INTERVAL_MS } from './versions.ts';

const DRAFT_COLLECTION = 'cc.coffeencode.author.draft';
const DRAFT_SYNC_INTERVAL_MS = 15000;
// The reference PDS rejects JSON request bodies over 150 KB; leave headroom for
// the putRecord envelope.
const RECORD_BYTE_BUDGET = 140 * 1024;
const OUTLINE_PREF_KEY = 'cc:editor-outline';

export async function loadDraftEditor(did: string) {
  if (!accountPage) return;
  const page = accountPage.querySelector<HTMLElement>('[data-draft-editor]');
  if (!page || page.dataset.draftLoaded === did) return;
  page.dataset.draftLoaded = did;
  const rkey = page.dataset.draftRkey || '';
  if (!/^[a-zA-Z0-9._~:-]+$/.test(rkey)) return;
  const $ = <T extends HTMLElement = HTMLElement>(selector: string) => page.querySelector<T>(selector);

  const statusEl = $('[data-draft-status]');
  const workspace = $('[data-draft-workspace]');
  const gate = $('[data-draft-gate]');
  const mount = $('[data-editor-mount]');
  const toolbar = $('[data-draft-toolbar]');
  const menubar = $('[data-doc-menubar]');
  const previewEl = $('[data-draft-preview]');
  const publishButton = $<HTMLButtonElement>('[data-draft-publish]');
  const publishedLink = $<HTMLAnchorElement>('[data-draft-published-link]');
  const settingsPanel = $('[data-draft-settings-panel]');
  const metaForm = settingsPanel;
  if (!statusEl || !workspace || !mount || !toolbar || !menubar || !previewEl || !publishButton || !metaForm || !settingsPanel) return;

  const setStatus = (text: string) => { statusEl.textContent = text; };
  const barTitle = $('[data-doc-bar-title]');
  const outlineEl = $('[data-doc-outline]');
  const outlineList = $('[data-outline-list]');
  const wordCountEl = $<HTMLButtonElement>('[data-doc-wordcount]');
  const wordCountDialog = $<HTMLDialogElement>('[data-wordcount-dialog]');
  const shortcutsDialog = $<HTMLDialogElement>('[data-draft-shortcuts-dialog]');
  const importInput = $<HTMLInputElement>('[data-draft-import-file]');
  const blockStyle = $<HTMLSelectElement>('[data-block-style]');
  const avatar = $<HTMLImageElement>('[data-doc-avatar]');

  // The site header is hidden on this page; mirror its avatar into the bar.
  const headerAvatar = document.querySelector<HTMLImageElement>('.site-header [data-account-avatar]');
  const copyAvatar = () => {
    if (!avatar || !headerAvatar?.src || headerAvatar.hidden) return;
    avatar.src = headerAvatar.src;
    avatar.hidden = false;
    $('[data-doc-avatar-placeholder]')?.setAttribute('hidden', '');
  };
  copyAvatar();
  if (headerAvatar) new MutationObserver(copyAvatar).observe(headerAvatar, { attributes: true, attributeFilter: ['src', 'hidden'] });

  // --- Story settings (outside the editor document and its undo history) ---
  const field = <T extends HTMLElement>(name: string) => metaForm.querySelector<T>(`[data-draft-field="${name}"]`)!;
  const tagsInput = field<HTMLTextAreaElement>('tags');
  const publicationInput = field<HTMLSelectElement>('publication');
  const coverInput = field<HTMLInputElement>('cover');
  const coverPreview = metaForm.querySelector<HTMLImageElement>('[data-draft-cover-preview]');
  const coverRemoveInput = field<HTMLInputElement>('coverRemove');
  const sourcesInput = field<HTMLTextAreaElement>('sources');
  const backlinkInput = field<HTMLInputElement>('backlink');
  const coauthorsInput = metaForm.querySelector<HTMLInputElement>('[data-draft-field="coauthors"]');
  const coauthorTokens = () => (coauthorsInput?.value || '')
    .split(',')
    .map((token) => token.trim().replace(/^@/, ''))
    .filter(Boolean)
    .slice(0, 8);
  const resolveCoauthorDids = async () => {
    const dids: string[] = [];
    for (const token of coauthorTokens()) {
      if (/^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(token)) {
        if (token !== did && !dids.includes(token)) dids.push(token);
        continue;
      }
      if (!/^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(token)) {
        throw new Error(`“${token}” is not a handle or a DID.`);
      }
      const res = await fetch(`https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(token)}`);
      const data = await res.json().catch(() => ({})) as { did?: unknown };
      if (!res.ok || typeof data.did !== 'string') throw new Error(`Could not resolve the co-author “${token}”.`);
      if (data.did !== did && !dids.includes(data.did)) dids.push(data.did);
    }
    return dids;
  };

  const state = {
    createdAt: undefined as string | undefined,
    cover: undefined as unknown,
    coverObjectUrl: undefined as string | undefined,
    version: 0,
    savedVersion: -1,
    syncing: false,
    exists: false,
    publishedUri: undefined as string | undefined,
    publishedAt: undefined as string | undefined,
    postUri: undefined as string | undefined,
    metadataExisted: false,
    metadataCreatedAt: undefined as string | undefined,
    lastVersionedAt: 0,
  };

  // --- Blob display ---
  const uploads = new UploadRegistry();
  const blobUrlCache = new Map<string, Promise<string | undefined>>();
  const blobUrlForCid = (cid: string) => {
    const local = uploads.blobUrls.get(cid);
    if (local) return Promise.resolve(local);
    let pending = blobUrlCache.get(cid);
    if (!pending) {
      pending = (async () => {
        try {
          const response = await requireSession().fetchHandler(`/xrpc/com.atproto.sync.getBlob?${new URLSearchParams({ did, cid })}`);
          return response.ok ? URL.createObjectURL(await response.blob()) : undefined;
        } catch { return undefined; }
      })();
      blobUrlCache.set(cid, pending);
    }
    return pending;
  };
  const blobUrl = (blob: unknown) => {
    const cid = (blob as { ref?: { $link?: unknown } } | null)?.ref?.$link;
    return typeof cid === 'string' ? blobUrlForCid(cid) : Promise.resolve(undefined);
  };

  // --- Video storage cleanup ---
  // Removing a video only makes it a candidate for deletion. It's deleted
  // once nothing references it: not the draft, not the undo history (so Ctrl+Z
  // can still bring it back), and not the live published story.
  const knownVideoUrls = new Set<string>();
  const publishedVideoUrls = new Set<string>();
  const collectVideoUrls = (node: unknown, output = new Set<string>()): Set<string> => {
    if (Array.isArray(node)) { node.forEach((child) => collectVideoUrls(child, output)); return output; }
    if (!node || typeof node !== 'object') return output;
    const record = node as Record<string, unknown>;
    if (record.$type === 'pub.leaflet.blocks.iframe' && typeof record.url === 'string' && isVideoEmbedUrl(record.url)) output.add(record.url);
    Object.values(record).forEach((child) => collectVideoUrls(child, output));
    return output;
  };
  const docVideoUrls = (doc: PMNode) => {
    const urls = new Set<string>();
    doc.descendants((node) => { if (node.type === schema.nodes.video && node.attrs.url) urls.add(node.attrs.url); });
    return urls;
  };
  const videoKeyFromUrl = (url: string) => {
    try {
      const key = new URL(url).pathname.replace(/^\/+/, '');
      return key.startsWith(`video/${did}/`) && key.length <= 300 && !/[^A-Za-z0-9/_.:%-]/.test(key) ? key : '';
    } catch { return ''; }
  };
  const deleteVideoUrl = async (url: string) => {
    const key = videoKeyFromUrl(url);
    if (!key) return;
    const response = await siteApiFetch('/api/video/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ did, key }),
    });
    if (!response.ok) throw new Error(`Could not delete video storage (${response.status}).`);
  };
  const cleanupVideos = async (historyJson: string, protectPublished: boolean) => {
    const current = docVideoUrls(view.state.doc);
    for (const url of [...knownVideoUrls]) {
      if (current.has(url) || historyJson.includes(url)) continue;
      if (protectPublished && publishedVideoUrls.has(url)) continue;
      try {
        await deleteVideoUrl(url);
        knownVideoUrls.delete(url);
      } catch { /* Retry on the next sync. */ }
    }
  };

  // --- Editor ---
  const pickFile = (accept: string, multiple = false) => new Promise<File[]>((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.addEventListener('change', () => resolve([...(input.files || [])]));
    input.click();
  });

  let view: EditorView;
  const dispatchCommand = (command: Command) => {
    const ok = command(view.state, view.dispatch, view);
    view.focus();
    return ok;
  };

  const uploadImages = (files: File[], pos: number, replaceSelection: boolean) => {
    const nodes = files.map((file) => schema.nodes.image.create({ uploadId: uploads.start('image', file) }));
    if (nodes.length) insertBlocksAt(view, pos, nodes, replaceSelection);
  };
  const uploadVideos = (files: File[], pos: number) => {
    const nodes = files.map((file) => schema.nodes.video.create({ uploadId: uploads.start('video', file) }));
    if (nodes.length) insertBlocksAt(view, pos, nodes);
  };
  const setNodeAttrsWhere = (match: (node: PMNode) => boolean, attrs: (node: PMNode) => Record<string, unknown>, addToHistory = false) => {
    const tr = view.state.tr;
    view.state.doc.descendants((node, pos) => {
      if (match(node)) tr.setNodeMarkup(pos, null, { ...node.attrs, ...attrs(node) });
      return !node.isAtom;
    });
    if (!tr.docChanged) return;
    if (!addToHistory) tr.setMeta('addToHistory', false);
    view.dispatch(tr);
  };

  const storyboardFor = async (videoUrl: string, file: Blob, duration: number) => {
    const tooBig = file.size > STORYBOARD_SKIP_FILE_BYTES || (Number.isFinite(duration) && duration > STORYBOARD_SKIP_DURATION_SECONDS);
    if (tooBig) { setStatus('Video uploaded — timeline previews are skipped for a video this large.'); return; }
    let skipRequested = false;
    statusEl.replaceChildren();
    const previewStatus = document.createElement('span');
    previewStatus.textContent = 'Generating timeline previews…';
    const skipButton = document.createElement('button');
    skipButton.type = 'button';
    skipButton.className = 'doc-bar__skip';
    skipButton.textContent = 'Skip';
    skipButton.addEventListener('click', () => { skipRequested = true; });
    statusEl.append(previewStatus, ' ', skipButton);
    try {
      const generated = await generateVideoStoryboard(
        file,
        (done, total) => { previewStatus.textContent = `Generating timeline previews… ${done}/${total}`; },
        () => skipRequested,
      );
      if (generated) {
        const storyboard = await uploadVideoStoryboard(videoUrl, generated.blob, generated.meta);
        if (storyboard) setNodeAttrsWhere((node) => node.type === schema.nodes.video && node.attrs.url === videoUrl, () => ({ storyboard }));
      }
    } catch { /* previews are optional */ }
    setStatus('');
  };

  uploads.onChange((entry) => {
    if (!view || entry.status !== 'done' || !entry.result) return;
    const result = entry.result;
    if (result.kind === 'image') {
      setNodeAttrsWhere((node) => node.attrs.uploadId === entry.id, () => ({
        blob: result.blob, width: result.width, height: result.height, uploadId: null,
      }));
    } else {
      knownVideoUrls.add(result.url);
      setNodeAttrsWhere((node) => node.attrs.uploadId === entry.id, () => ({
        url: result.url, width: result.width, height: result.height, uploadId: null, storyboard: null,
      }));
      void storyboardFor(result.url, result.file, result.duration);
    }
  });

  // Patch nodes whose uploads already finished (redo can bring a placeholder
  // back) and start copying images pasted from other sites.
  const reconcileMedia = () => {
    const finished: string[] = [];
    const remote: Array<{ src: string }> = [];
    view.state.doc.descendants((node) => {
      if (node.attrs.uploadId) {
        const entry = uploads.get(node.attrs.uploadId);
        if (entry?.status === 'done') finished.push(entry.id);
      } else if (node.type === schema.nodes.image && node.attrs.remoteSrc && !node.attrs.blob) {
        remote.push({ src: node.attrs.remoteSrc });
      }
      return !node.isAtom;
    });
    for (const id of finished) {
      const entry = uploads.get(id)!;
      const result = entry.result!;
      setNodeAttrsWhere((node) => node.attrs.uploadId === id, () => (result.kind === 'image'
        ? { blob: result.blob, width: result.width, height: result.height, uploadId: null }
        : { url: result.url, width: result.width, height: result.height, uploadId: null }));
    }
    for (const { src } of remote) {
      const id = uploads.start('image', () => fetchRemoteImage(src));
      setNodeAttrsWhere((node) => node.type === schema.nodes.image && node.attrs.remoteSrc === src && !node.attrs.uploadId, () => ({ uploadId: id, remoteSrc: null }));
    }
  };
  // Images that can't be copied disappear with a notice rather than linger.
  uploads.onChange((entry) => {
    if (entry.status !== 'error' || !view) return;
    let isRemote = false;
    view.state.doc.descendants((node) => { if (node.attrs.uploadId === entry.id && !node.attrs.blob) isRemote = true; return !node.isAtom; });
    if (isRemote && /copy the image|proxy/i.test(entry.error || '')) setStatus(`An image could not be copied: ${entry.error}`);
  });

  const resolveBskyPostRef = async (input: string): Promise<{ uri: string; cid: string }> => {
    let uri = input.trim();
    const web = uri.match(/^https?:\/\/(?:www\.)?bsky\.app\/profile\/([^/]+)\/post\/([a-zA-Z0-9._~:-]+)/);
    if (web) {
      const profile: { did?: string } = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(web[1])}`)
        .then(async (response): Promise<{ did?: string }> => (response.ok ? await response.json() as { did?: string } : {}));
      if (!profile.did) throw new Error(`Could not resolve the Bluesky account "${web[1]}".`);
      uri = `at://${profile.did}/app.bsky.feed.post/${web[2]}`;
    }
    if (!/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/app\.bsky\.feed\.post\/[a-zA-Z0-9._~:-]+$/.test(uri)) {
      throw new Error('Use a bsky.app post link or an at:// post URI.');
    }
    const posts: { posts?: Array<{ cid?: string }> } = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?uris=${encodeURIComponent(uri)}`)
      .then(async (response): Promise<{ posts?: Array<{ cid?: string }> }> => (response.ok ? await response.json() as { posts?: Array<{ cid?: string }> } : {}));
    const cid = posts.posts?.[0]?.cid;
    if (!cid) throw new Error('That Bluesky post could not be found.');
    return { uri, cid };
  };

  const ctx: EditorContext = {
    uploads,
    blobUrl,
    pickFile: async (accept) => (await pickFile(accept))[0],
    startImageUpload: (file, pos) => {
      if (pos === undefined) { uploadImages([file], view.state.selection.from, true); return; }
      const node = view.state.doc.nodeAt(pos);
      if (node?.type !== schema.nodes.image) return;
      view.dispatch(view.state.tr.setNodeMarkup(pos, null, { ...node.attrs, uploadId: uploads.start('image', file), blob: null, remoteSrc: null }));
    },
    replaceVideo: (pos, file) => {
      const node = view.state.doc.nodeAt(pos);
      if (node?.type !== schema.nodes.video) return;
      view.dispatch(view.state.tr.setNodeMarkup(pos, null, { ...node.attrs, uploadId: uploads.start('video', file), url: '', storyboard: null }));
    },
    generateStoryboard: async (pos) => {
      const node = view.state.doc.nodeAt(pos);
      const url = node?.attrs.url as string | undefined;
      if (!url) return;
      try {
        setStatus('Downloading video…');
        const response = await fetch(url, { mode: 'cors' });
        if (!response.ok) throw new Error(`Could not download the video (${response.status}).`);
        const bytes = await response.blob();
        await storyboardFor(url, bytes, 0);
      } catch (error) {
        setStatus(error instanceof TypeError
          ? 'Could not download the video — the storage bucket CORS rules need GET access for coffeencode.cc.'
          : errorMessage(error));
      }
    },
    resolveBskyPostRef,
  };

  // --- Spellcheck ---
  const spell = createSpellcheck({
    loadRemoteDictionary: async () => {
      let response = await repoRequest(`com.atproto.repo.getRecord?${new URLSearchParams({ repo: did, collection: DICTIONARY_COLLECTION, rkey: DICTIONARY_RKEY })}`)
        .catch(() => undefined);
      if (!response?.ok) {
        response = await repoRequest(`com.atproto.repo.getRecord?${new URLSearchParams({ repo: did, collection: LEGACY_DICTIONARY_COLLECTION, rkey: DICTIONARY_RKEY })}`)
          .catch(() => undefined);
      }
      if (!response?.ok) return { words: [], ignored: '' };
      const payload = await response.json() as { value?: { words?: unknown; ignored?: unknown } };
      return {
        words: Array.isArray(payload.value?.words) ? payload.value.words.filter((word): word is string => typeof word === 'string') : [],
        ignored: typeof payload.value?.ignored === 'string' ? payload.value.ignored : '',
      };
    },
    saveRemoteDictionary: async (words, ignored) => {
      await repoRequest('com.atproto.repo.putRecord', {
        repo: did,
        collection: DICTIONARY_COLLECTION,
        rkey: DICTIONARY_RKEY,
        record: { $type: DICTIONARY_COLLECTION, words, ignored, updatedAt: new Date().toISOString() },
      });
      void repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection: LEGACY_DICTIONARY_COLLECTION, rkey: DICTIONARY_RKEY }).catch(() => {});
    },
  });

  // --- Actions (menus, toolbar, shortcuts) ---
  const insertAtom = (type: keyof typeof schema.nodes) => {
    const node = schema.nodes[type].create();
    if (!insertBlock(node)(view.state, view.dispatch)) return;
    const pos = view.state.selection instanceof NodeSelection ? view.state.selection.from : -1;
    if (pos >= 0) window.setTimeout(() => focusAtomField(view, pos));
  };
  const promptLink = () => {
    const current = linkAtSelection(view.state);
    const url = window.prompt(current ? 'Edit the link (leave empty to remove it):' : 'Link URL:', current || 'https://');
    if (url === null) { view.focus(); return; }
    if (!url.trim() || url.trim() === 'https://') {
      if (current) dispatchCommand(setLink(''));
      else view.focus();
      return;
    }
    dispatchCommand(setLink(url));
  };
  const openTablePicker = (anchor?: DOMRect) => {
    const rect = anchor || toolbar.querySelector('[data-action="table"]')?.getBoundingClientRect() || toolbar.getBoundingClientRect();
    showTablePicker(rect, (rows, columns) => dispatchCommand(insertTable(rows, columns)));
  };

  let previewOpen = false;
  let outlineOpen = (() => { try { return localStorage.getItem(OUTLINE_PREF_KEY) === 'on'; } catch { return false; } })();
  const sidePanels = { settings: settingsPanel, versions: $('[data-doc-versions]') };
  const showSide = (name: 'settings' | 'versions' | undefined) => {
    for (const [key, panel] of Object.entries(sidePanels)) {
      if (!panel) continue;
      const open = key === name;
      if (key === 'versions') {
        if (open) versions.openPanel(); else if (!panel.hidden) versions.closePanel();
      } else {
        panel.hidden = !open;
      }
    }
    page.querySelector('[data-action="settings"]')?.setAttribute('aria-pressed', String(name === 'settings'));
    page.querySelector('[data-action="versionHistory"]')?.setAttribute('aria-pressed', String(name === 'versions'));
  };

  const findBar = $('[data-find-bar]');
  const findInput = findBar?.querySelector<HTMLInputElement>('[data-find-input]');
  const replaceInput = findBar?.querySelector<HTMLInputElement>('[data-replace-input]');
  const openFind = (withReplace: boolean) => {
    if (!findBar || !findInput) return;
    findBar.hidden = false;
    findBar.querySelector<HTMLElement>('[data-replace-row]')!.hidden = !withReplace;
    const { from, to, empty } = view.state.selection;
    if (!empty) findInput.value = view.state.doc.textBetween(from, to, ' ').slice(0, 200);
    view.dispatch(setFind(view.state, { query: findInput.value }));
    findInput.focus();
    findInput.select();
  };
  const closeFind = () => {
    if (!findBar) return;
    findBar.hidden = true;
    view.dispatch(setFind(view.state, { query: '' }));
    view.focus();
  };

  const tableCommand = (command: Command): Command => (s, d, v) => (isInTable(s) ? command(s, d, v) : false);
  const blockActions: Record<string, BlockKind> = {
    paragraph: 'paragraph', heading1: 'heading1', heading2: 'heading2', heading3: 'heading3',
    bulletList: 'bullet_list', orderedList: 'ordered_list', quote: 'blockquote', codeBlock: 'code_block',
  };
  const commands: Record<string, Command> = {
    undo: undoCommand,
    redo: redoCommand,
    bold: toggle(schema.marks.strong),
    italic: toggle(schema.marks.em),
    underline: toggle(schema.marks.underline),
    strike: toggle(schema.marks.strike),
    highlight: toggle(schema.marks.highlight),
    code: toggle(schema.marks.code),
    clear: clearFormatting,
    alignLeft: setAlignment('left'),
    alignCenter: setAlignment('center'),
    alignRight: setAlignment('right'),
    alignJustify: setAlignment('justify'),
    indent: sinkListItem(schema.nodes.list_item),
    outdent: liftListItem(schema.nodes.list_item),
    moveUp: moveBlock(-1),
    moveDown: moveBlock(1),
    rowAbove: tableCommand(addRowBefore),
    rowBelow: tableCommand(addRowAfter),
    colLeft: tableCommand(addColumnBefore),
    colRight: tableCommand(addColumnAfter),
    deleteRow: tableCommand(deleteRow),
    deleteCol: tableCommand(deleteColumn),
    deleteTable: tableCommand(deleteTable),
    colAlignLeft: tableColumnAlign('left'),
    colAlignCenter: tableColumnAlign('center'),
    colAlignRight: tableColumnAlign('right'),
    headerRow: tableToggle('headerRow'),
    borders: tableToggle('borders'),
    striped: tableToggle('striped'),
    selectAll: (s, d) => { if (d) d(s.tr.setSelection(new AllSelection(s.doc))); return true; },
  };
  for (const [id, kind] of Object.entries(blockActions)) commands[id] = setBlock(kind);
  commands.divider = (s, d) => insertBlock(schema.nodes.horizontal_rule.create())(s, d);

  let versions: ReturnType<typeof createVersionHistory>;
  const actions: Record<string, () => void> = {
    save: () => { void sync(true).catch(() => {}); },
    saveVersion: () => {
      const name = window.prompt('Name this version:', '');
      if (name === null) return;
      setStatus('Saving version…');
      void versions.save('manual', name.trim() || undefined)
        .then(() => setStatus(`Saved version${name.trim() ? ` “${name.trim()}”` : ''}.`))
        .catch((error) => setStatus(errorMessage(error)));
    },
    versionHistory: () => showSide(sidePanels.versions?.hidden === false ? undefined : 'versions'),
    settings: () => showSide(settingsPanel.hidden ? 'settings' : undefined),
    import: () => importInput?.click(),
    copyPreviewLink: () => void copyPreviewLink(),
    viewPublished: () => { if (publishedLink?.href) window.open(publishedLink.href, '_blank', 'noopener'); },
    publish: () => publishButton.click(),
    delete: () => void deleteDraft(),
    find: () => openFind(false),
    findReplace: () => openFind(true),
    preview: () => {
      previewOpen = !previewOpen;
      workspace.classList.toggle('is-previewing', previewOpen);
      previewEl.hidden = !previewOpen;
      page.querySelector('[data-action="preview"]')?.setAttribute('aria-pressed', String(previewOpen));
      if (previewOpen) renderPreview();
    },
    outline: () => {
      outlineOpen = !outlineOpen;
      try { localStorage.setItem(OUTLINE_PREF_KEY, outlineOpen ? 'on' : 'off'); } catch { /* best effort */ }
      renderOutline();
    },
    wordCount: () => showWordCount(),
    spellcheck: () => spell.setEnabled(view, !spell.isEnabled(view.state)),
    image: () => void pickFile('image/*', true).then((files) => { if (files.length) uploadImages(files, view.state.selection.from, false); }),
    video: () => void pickFile('video/*').then((files) => { if (files.length) uploadVideos(files, view.state.selection.from); }),
    table: () => (isInTable(view.state) ? undefined : openTablePicker()),
    link: promptLink,
    embed: () => insertAtom('embed'),
    linkCard: () => insertAtom('link_card'),
    button: () => insertAtom('button'),
    bskyPost: () => insertAtom('bsky_post'),
    math: () => insertAtom('math'),
    shortcuts: () => shortcutsDialog?.showModal(),
  };
  const run = (id: string) => {
    const action = actions[id];
    if (action) { action(); return; }
    const command = commands[id];
    if (command) dispatchCommand(command);
  };
  const menuState = (id: string): MenuState => {
    if (!view) return { enabled: true };
    const s = view.state;
    switch (id) {
      case 'undo': return { enabled: undoDepth(s) > 0 };
      case 'redo': return { enabled: redoDepth(s) > 0 };
      case 'preview': return { enabled: true, checked: previewOpen };
      case 'outline': return { enabled: true, checked: outlineOpen };
      case 'spellcheck': return { enabled: true, checked: spell.isEnabled(s) };
      case 'viewPublished': return { enabled: Boolean(publishedLink && !publishedLink.hidden) };
      case 'copyPreviewLink': return { enabled: state.exists };
      case 'table': return { enabled: !isInTable(s) };
      case 'headerRow': case 'borders': case 'striped': {
        if (!isInTable(s)) return { enabled: false };
        const table = selectedRect(s).table;
        const checked = id === 'striped' ? table.attrs.style === 'striped' : Boolean(table.attrs[id]);
        return { enabled: true, checked };
      }
      default: {
        const command = commands[id];
        if (command) return { enabled: command(s, undefined, view) };
        return { enabled: true };
      }
    }
  };
  const handlers = { run, state: menuState };
  buildMenubar(menubar, handlers);

  const slashItems = (): SlashItem[] => {
    const item = (name: string, keywords: string, icon: string, id: string): SlashItem => ({ name, keywords, icon, run: () => run(id) });
    return [
      item('Normal text', 'paragraph text p', 'fa-solid fa-paragraph', 'paragraph'),
      item('Heading 1', 'h1 title', 'fa-solid fa-heading', 'heading1'),
      item('Heading 2', 'h2 subtitle', 'fa-solid fa-heading', 'heading2'),
      item('Heading 3', 'h3 section', 'fa-solid fa-heading', 'heading3'),
      item('Bulleted list', 'list bullet ul', 'fa-solid fa-list-ul', 'bulletList'),
      item('Numbered list', 'list number ol', 'fa-solid fa-list-ol', 'orderedList'),
      item('Quote', 'blockquote callout', 'fa-solid fa-quote-left', 'quote'),
      item('Code block', 'code pre', 'fa-solid fa-file-code', 'codeBlock'),
      item('Table', 'table grid rows columns', 'fa-solid fa-table', 'table'),
      item('Image', 'picture photo img upload', 'fa-solid fa-image', 'image'),
      item('Video', 'film movie upload', 'fa-solid fa-film', 'video'),
      item('Divider', 'hr rule line separator', 'fa-solid fa-minus', 'divider'),
      item('Website embed', 'embed iframe site', 'fa-solid fa-window-restore', 'embed'),
      item('Link card', 'website url card link', 'fa-solid fa-globe', 'linkCard'),
      item('Button', 'cta link button', 'fa-solid fa-square-check', 'button'),
      item('Bluesky post', 'bsky skeet bluesky', 'fa-brands fa-bluesky', 'bskyPost'),
      item('Math', 'tex equation formula sum', 'fa-solid fa-square-root-variable', 'math'),
    ];
  };

  const keyCommand = (id: string): Command => () => { run(id); return true; };
  const extraKeys: Record<string, Command> = {
    'Mod-s': keyCommand('save'),
    'Mod-k': keyCommand('link'),
    'Mod-f': keyCommand('find'),
    [isMac ? 'Shift-Mod-h' : 'Mod-h']: keyCommand('findReplace'),
    'Shift-Mod-c': keyCommand('wordCount'),
    'Mod-/': keyCommand('shortcuts'),
    'Shift-Alt-Mod-h': keyCommand('versionHistory'),
  };
  // On a Mac ⌘H hides the browser, so find & replace takes ⌘⇧H (as in Docs)
  // and highlight moves to ⌃⌘H.
  if (isMac) extraKeys['Ctrl-Mod-h'] = toggle(schema.marks.highlight);

  const createState = (doc: PMNode) => EditorState.create({
    doc,
    plugins: [
      ...historyPlugins(),
      slashMenuPlugin(slashItems),
      mentionPlugin(),
      ...editorKeymap(extraKeys),
      markdownInputRules(),
      pastePlugin({ uploadImages, uploadVideos }),
      dropCursor({ color: 'var(--accent)', width: 2 }),
      gapCursor(),
      tableEditing(),
      placeholderPlugin(),
      tableAlignPlugin(),
      findPlugin(),
      spell.plugin,
      bubblePlugin([
        { id: 'bold', icon: 'fa-solid fa-bold', label: 'Bold', run: () => run('bold'), active: (s) => markActive(s, schema.marks.strong) },
        { id: 'italic', icon: 'fa-solid fa-italic', label: 'Italic', run: () => run('italic'), active: (s) => markActive(s, schema.marks.em) },
        { id: 'underline', icon: 'fa-solid fa-underline', label: 'Underline', run: () => run('underline'), active: (s) => markActive(s, schema.marks.underline) },
        { id: 'strike', icon: 'fa-solid fa-strikethrough', label: 'Strikethrough', run: () => run('strike'), active: (s) => markActive(s, schema.marks.strike) },
        { id: 'highlight', icon: 'fa-solid fa-highlighter', label: 'Highlight', run: () => run('highlight'), active: (s) => markActive(s, schema.marks.highlight) },
        { id: 'code', icon: 'fa-solid fa-code', label: 'Inline code', run: () => run('code'), active: (s) => markActive(s, schema.marks.code) },
        { id: 'link', icon: 'fa-solid fa-link', label: 'Link', run: () => run('link'), active: (s) => markActive(s, schema.marks.link) },
      ]),
    ],
  });

  // --- Dirty tracking, preview, outline, word count, toolbar state ---
  const markDirty = () => { state.version += 1; queueBackup(); };
  let previewQueued = false;
  const queuePreview = () => {
    if (!previewOpen || previewQueued) return;
    previewQueued = true;
    requestAnimationFrame(() => { previewQueued = false; renderPreview(); });
  };

  const bodyText = (doc: PMNode, from = 0, to = doc.content.size) => doc.textBetween(from, to, '\n', ' ');
  const countWords = (text: string) => (text.match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu) || []).length;
  const bodyStart = (doc: PMNode) => doc.child(0).nodeSize + doc.child(1).nodeSize;
  const updateWordCount = () => {
    if (!wordCountEl) return;
    const doc = view.state.doc;
    const words = countWords(bodyText(doc, bodyStart(doc)));
    const { from, to, empty } = view.state.selection;
    const selected = empty ? 0 : countWords(bodyText(doc, from, to));
    wordCountEl.textContent = selected ? `${selected} of ${words} words` : `${words} ${words === 1 ? 'word' : 'words'}`;
  };
  const showWordCount = () => {
    if (!wordCountDialog) return;
    const doc = view.state.doc;
    const text = bodyText(doc, bodyStart(doc));
    const words = countWords(text);
    const body = wordCountDialog.querySelector<HTMLElement>('[data-wordcount-body]');
    const { from, to, empty } = view.state.selection;
    const rows: Array<[string, string]> = [
      ['Words', words.toLocaleString()],
      ['Characters', text.replace(/\n/g, '').length.toLocaleString()],
      ['Characters excluding spaces', text.replace(/\s/g, '').length.toLocaleString()],
      ['Reading time', `${Math.max(1, Math.round(words / 238))} min`],
    ];
    if (!empty) rows.unshift(['Words in selection', countWords(bodyText(doc, from, to)).toLocaleString()]);
    if (body) body.innerHTML = rows.map(([label, value]) => `<div><dt>${draftEscapeHtml(label)}</dt><dd>${draftEscapeHtml(value)}</dd></div>`).join('');
    wordCountDialog.showModal();
  };

  const renderOutline = () => {
    if (!outlineEl || !outlineList) return;
    outlineEl.hidden = !outlineOpen;
    workspace.classList.toggle('has-outline', outlineOpen);
    if (!outlineOpen) return;
    const items: Array<{ text: string; level: number; pos: number }> = [];
    view.state.doc.forEach((node, offset) => {
      if (node.type === schema.nodes.heading && node.textContent.trim()) items.push({ text: node.textContent.trim(), level: node.attrs.level, pos: offset });
    });
    const cursor = view.state.selection.from;
    const activeIndex = items.reduce((found, item, index) => (item.pos <= cursor ? index : found), -1);
    outlineList.replaceChildren();
    if (!items.length) {
      const empty = document.createElement('p');
      empty.className = 'doc-outline__empty';
      empty.textContent = 'Headings you add appear here.';
      outlineList.append(empty);
      return;
    }
    items.forEach((item, index) => {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = `doc-outline__item doc-outline__item--${Math.min(3, item.level)}`;
      if (index === activeIndex) link.setAttribute('aria-current', 'true');
      link.textContent = item.text;
      link.addEventListener('click', () => {
        const tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, item.pos + 1));
        view.dispatch(tr);
        (view.nodeDOM(item.pos) as HTMLElement | null)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
        view.focus();
      });
      outlineList.append(link);
    });
  };

  const updateToolbar = () => {
    const s = view.state;
    const kind = currentBlockKind(s);
    const align = currentAlignment(s) || 'left';
    const inTable = isInTable(s);
    toolbar.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((button) => {
      const id = button.dataset.action || '';
      let pressed: boolean | undefined;
      switch (id) {
        case 'bold': pressed = markActive(s, schema.marks.strong); break;
        case 'italic': pressed = markActive(s, schema.marks.em); break;
        case 'underline': pressed = markActive(s, schema.marks.underline); break;
        case 'strike': pressed = markActive(s, schema.marks.strike); break;
        case 'highlight': pressed = markActive(s, schema.marks.highlight); break;
        case 'code': pressed = markActive(s, schema.marks.code); break;
        case 'link': pressed = markActive(s, schema.marks.link); break;
        case 'bulletList': pressed = kind === 'bullet_list'; break;
        case 'orderedList': pressed = kind === 'ordered_list'; break;
        case 'alignLeft': pressed = align === 'left'; break;
        case 'alignCenter': pressed = align === 'center'; break;
        case 'alignRight': pressed = align === 'right'; break;
        case 'alignJustify': pressed = align === 'justify'; break;
        case 'spellcheck': pressed = spell.isEnabled(s); break;
        case 'undo': button.disabled = undoDepth(s) === 0; break;
        case 'redo': button.disabled = redoDepth(s) === 0; break;
        default: break;
      }
      if (pressed !== undefined) button.setAttribute('aria-pressed', String(pressed));
    });
    if (blockStyle) {
      const value = kind && !['bullet_list', 'ordered_list'].includes(kind) ? kind : kind ? 'paragraph' : '';
      const name = s.selection.$from.parent.type.name;
      blockStyle.disabled = name === 'title' || name === 'description' || s.selection instanceof NodeSelection;
      blockStyle.value = value || 'paragraph';
    }
    toolbar.querySelectorAll<HTMLElement>('[data-table-only]').forEach((element) => { element.hidden = !inTable; });
  };

  let lastTitle = '';
  const afterChange = (tr: Transaction, previous: EditorState) => {
    if (tr.docChanged) {
      markDirty();
      queuePreview();
      const title = docTitle(view.state.doc);
      if (title !== lastTitle) {
        lastTitle = title;
        if (barTitle) barTitle.textContent = title || 'Untitled story';
        document.title = `${title || 'Untitled story'} — Coffee & Code`;
      }
      window.setTimeout(reconcileMedia);
    }
    if (tr.docChanged || tr.selectionSet || previous.storedMarks !== view.state.storedMarks || tr.getMeta('ccSpell')) {
      updateToolbar();
      updateWordCount();
      if (outlineOpen) renderOutline();
    }
    const find = findKey.getState(view.state);
    const countEl = findBar?.querySelector<HTMLElement>('[data-find-count]');
    if (countEl && find) countEl.textContent = find.query ? (find.matches.length ? `${find.current + 1} of ${find.matches.length}` : 'No results') : '';
  };

  // --- Serialization ---
  const draftSources = () => [...new Set(
    sourcesInput.value.split('\n')
      .flatMap((line) => line.split(/%0a/i))
      .map((line) => line.trim())
      .filter(Boolean),
  )];
  const draftBacklink = () => backlinkInput.value.trim();
  const draftSourceLabel = (value: string) => {
    if (value.startsWith('at://')) return value;
    try { return new URL(value).hostname.replace(/^www\./, ''); } catch { return value; }
  };
  const isHttpUrl = (value: string) => {
    try { const url = new URL(value); return url.protocol === 'https:' || url.protocol === 'http:'; } catch { return false; }
  };
  const metadataValidationError = () => {
    const invalid = draftSources().find((source) => !isHttpUrl(source));
    if (invalid) return `"${invalid}" is not a valid http(s) URL.`;
    const backlink = draftBacklink();
    if (backlink && !isHttpUrl(backlink) && !/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/[a-zA-Z0-9.]+\/[a-zA-Z0-9._~:-]+$/.test(backlink)) {
      return 'The source document must be a valid URL or at:// URI.';
    }
    return '';
  };

  const serializeDraft = () => {
    const doc = view.state.doc;
    const document: Record<string, unknown> = {
      $type: 'pub.leaflet.document',
      author: did,
      title: docTitle(doc) || 'Untitled',
      pages: [{ $type: 'pub.leaflet.pages.linearDocument', blocks: leafletBlocksFromDoc(doc) }],
    };
    const description = docDescription(doc);
    if (description) document.description = description;
    const tags = tagsInput.value.split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 25);
    if (tags.length) document.tags = tags;
    const publication = publicationInput.value.trim();
    if (publication) {
      if (!/^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/(pub\.leaflet\.publication|site\.standard\.publication)\/[a-zA-Z0-9._~:-]+$/.test(publication)) {
        throw new Error('The publication must be an at:// URI of a pub.leaflet.publication or site.standard.publication record.');
      }
      document.publication = publication;
    }
    if (state.cover) document.coverImage = state.cover;
    return document;
  };

  const draftRecord = (now: string) => {
    const draftDocument = serializeDraft();
    const sources = draftSources();
    const backlink = draftBacklink();
    const record: Record<string, unknown> = {
      $type: DRAFT_COLLECTION,
      createdAt: state.createdAt || now,
      updatedAt: now,
      title: draftDocument.title,
      ...(typeof draftDocument.description === 'string' ? { description: draftDocument.description } : {}),
      ...(sources.length ? { sources } : {}),
      ...(backlink ? { backlink } : {}),
      ...(state.publishedUri ? { publishedUri: state.publishedUri } : {}),
      ...(state.postUri ? { postUri: state.postUri } : {}),
      ...(state.publishedAt ? { publishedAt: state.publishedAt } : {}),
      ...(coauthorTokens().length ? { coauthors: coauthorTokens() } : {}),
      document: draftDocument,
    };
    // Undo history rides along in whatever room the PDS request limit leaves.
    const used = new TextEncoder().encode(JSON.stringify(record)).length;
    const history = serializeHistory(view.state, RECORD_BYTE_BUDGET - used);
    if (history) record.editorHistory = history;
    return record;
  };

  // Local backup: unsynced changes are mirrored to localStorage so losing the
  // session never loses writing. A successful sync clears it.
  const backupKey = `cc:draft-backup:${did}:${rkey}`;
  const writeBackup = () => {
    try {
      localStorage.setItem(backupKey, JSON.stringify({ savedAt: Date.now(), record: draftRecord(new Date().toISOString()) }));
    } catch { /* A draft that can't serialize yet isn't worth backing up. */ }
  };
  const loadBackup = (): { savedAt: number; record: Record<string, unknown> } | undefined => {
    try {
      const parsed = JSON.parse(localStorage.getItem(backupKey) || 'null') as { savedAt?: unknown; record?: unknown } | null;
      if (!parsed || typeof parsed.savedAt !== 'number' || !parsed.record || typeof parsed.record !== 'object') return undefined;
      return { savedAt: parsed.savedAt, record: parsed.record as Record<string, unknown> };
    } catch { return undefined; }
  };
  const clearBackup = () => { try { localStorage.removeItem(backupKey); } catch { /* ignore */ } };
  let backupTimer: number | undefined;
  const queueBackup = () => {
    if (backupTimer) window.clearTimeout(backupTimer);
    backupTimer = window.setTimeout(writeBackup, 1000);
  };

  const renderPreview = () => {
    if (!previewOpen) return;
    let document: Record<string, unknown>;
    try { document = serializeDraft(); } catch { return; }
    const sources = draftSources();
    const backlink = draftBacklink();
    let sourcesHtml = '';
    if (sources.length || backlink) {
      const items = sources.map((source) => `<li><a href="${draftEscapeHtml(source)}">${draftEscapeHtml(draftSourceLabel(source))}</a></li>`);
      if (backlink) items.push(`<li><a href="${draftEscapeHtml(backlink.startsWith('at://') ? `https://pdsls.dev/${backlink}` : backlink)}">${backlink.startsWith('at://') ? 'Original document' : 'Source document'}</a> <span>${draftEscapeHtml(draftSourceLabel(backlink))}</span></li>`);
      sourcesHtml = `<section class="draft-preview__sources"><h2>Sources</h2><ul>${items.join('')}</ul></section>`;
    }
    previewEl.innerHTML = documentToHtml(document, { coverUrl: state.coverObjectUrl, sourcesHtml });
    hydratePreviewImages(previewEl, blobUrlForCid);
  };

  // --- Sync ---
  let lastWrittenMetadata = '';
  const syncPostMetadata = async () => {
    const postRkey = state.postUri?.split('/').pop() || '';
    if (!postRkey) return;
    const sources = draftSources();
    const backlink = draftBacklink();
    const key = JSON.stringify({ postRkey, sources, backlink });
    if (key === lastWrittenMetadata) return;
    if (!sources.length && !backlink) {
      if (state.metadataExisted) await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection: POST_METADATA_COLLECTION, rkey: postRkey });
      state.metadataExisted = false;
      state.metadataCreatedAt = undefined;
      lastWrittenMetadata = key;
      return;
    }
    state.metadataCreatedAt = state.metadataCreatedAt || new Date().toISOString();
    const record: Record<string, unknown> = { $type: POST_METADATA_COLLECTION, createdAt: state.metadataCreatedAt };
    if (sources.length) record.sources = sources;
    if (backlink) record.backlink = backlink;
    await repoRequest('com.atproto.repo.putRecord', { repo: did, collection: POST_METADATA_COLLECTION, rkey: postRkey, record });
    state.metadataExisted = true;
    lastWrittenMetadata = key;
  };

  const resolvePendingPostRefs = async () => {
    const pending: Array<{ url: string }> = [];
    view.state.doc.descendants((node) => {
      if (node.type === schema.nodes.bsky_post && node.attrs.url && !node.attrs.cid) pending.push({ url: node.attrs.url });
      return !node.isAtom;
    });
    for (const { url } of pending) {
      const ref = await resolveBskyPostRef(url);
      setNodeAttrsWhere((node) => node.type === schema.nodes.bsky_post && node.attrs.url === url && !node.attrs.cid, () => ref);
    }
  };

  const sync = async (manual = false) => {
    if (state.syncing) return;
    state.syncing = true;
    const versionAtStart = state.version;
    setStatus('Saving…');
    try {
      await resolvePendingPostRefs();
      const now = new Date().toISOString();
      state.createdAt = state.createdAt || now;
      const record = draftRecord(now);
      await repoRequest('com.atproto.repo.putRecord', { repo: did, collection: DRAFT_COLLECTION, rkey, record });
      void cleanupVideos(JSON.stringify(record.editorHistory || ''), true);
      if (state.postUri && !metadataValidationError()) {
        try { await syncPostMetadata(); } catch (error) { console.warn('Post metadata could not be synced:', error); }
      }
      state.exists = true;
      state.savedVersion = versionAtStart;
      if (state.version === state.savedVersion) clearBackup();
      setStatus(`Saved to your PDS at ${new Date().toLocaleTimeString(undefined, { timeStyle: 'short' })}`);
    } catch (error) {
      writeBackup();
      setStatus(error instanceof Error ? error.message : 'The draft could not be saved.');
      if (manual) throw error;
    } finally {
      state.syncing = false;
    }
  };

  const copyPreviewLink = async () => {
    // Draft records are public on the author's repo; this link renders the
    // unpublished draft on the site (noindexed) for anyone you share it with.
    const url = `${window.location.origin}/preview/draft/${encodeURIComponent(did)}/${encodeURIComponent(rkey)}`;
    try {
      await navigator.clipboard.writeText(url);
      setStatus('Preview link copied.');
    } catch {
      window.prompt('Copy the draft preview link', url);
    }
  };

  const deleteDraft = async () => {
    if (!window.confirm('Delete this draft? This cannot be undone.')) return;
    try {
      if (state.exists) await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection: DRAFT_COLLECTION, rkey });
      clearBackup();
      state.savedVersion = state.version;
      window.location.assign('/account/author/draft');
    } catch (error) {
      setStatus(errorMessage(error));
    }
  };

  // --- Import (Markdown / Word) ---
  const importFile = async (file: File) => {
    setStatus(`Importing ${file.name}…`);
    let html = '';
    if (/\.docx$/i.test(file.name)) {
      await import('mammoth/mammoth.browser.js');
      const mammoth = (window as { mammoth?: { convertToHtml: (input: { arrayBuffer: ArrayBuffer }) => Promise<{ value: string }> } }).mammoth;
      if (!mammoth) throw new Error('The Word importer failed to load.');
      html = (await mammoth.convertToHtml({ arrayBuffer: await file.arrayBuffer() })).value;
    } else {
      const { marked } = await import('marked');
      html = await marked.parse(await file.text());
    }
    const { cleanPastedHtml } = await import('./paste.ts');
    const { DOMParser: PMDOMParser } = await import('prosemirror-model');
    const container = document.createElement('div');
    container.innerHTML = cleanPastedHtml(html);
    const slice = PMDOMParser.fromSchema(schema).parseSlice(container);
    if (!slice.content.size) throw new Error('Nothing importable was found in that file.');
    const doc = view.state.doc;
    const start = bodyStart(doc);
    const bodyEmpty = doc.childCount === 3 && doc.child(2).content.size === 0 && doc.child(2).isTextblock;
    const tr = view.state.tr;
    if (bodyEmpty) tr.replace(start, doc.content.size, slice);
    else tr.replace(doc.content.size, doc.content.size, slice);
    if (!docTitle(doc)) tr.insertText(file.name.replace(/\.(md|markdown|mdx|docx)$/i, ''), 1);
    view.dispatch(tr.scrollIntoView());
    setStatus(`Imported ${file.name}. Press Ctrl+Z to undo.`);
  };
  importInput?.addEventListener('change', () => {
    const file = importInput.files?.[0];
    importInput.value = '';
    if (file) importFile(file).catch((error) => setStatus(errorMessage(error)));
  });

  // --- Publication picker ---
  const publicationUrls = new Map<string, string>();
  const loadDraftPublications = async () => {
    const publications: Array<{ uri: string; label: string }> = [];
    for (const collection of ['site.standard.publication', 'pub.leaflet.publication'] as const) {
      try {
        const response = await repoRequest(`com.atproto.repo.listRecords?${new URLSearchParams({ repo: did, collection, limit: '100' })}`);
        const payload = await response.json() as { records?: Array<{ uri?: unknown; value?: Record<string, unknown> }> };
        for (const record of payload.records || []) {
          if (typeof record.uri !== 'string') continue;
          const value = record.value || {};
          if (typeof value.url === 'string' && value.url) publicationUrls.set(record.uri, value.url);
          const name = typeof value.name === 'string' && value.name.trim() ? value.name.trim()
            : typeof value.title === 'string' && value.title.trim() ? value.title.trim()
              : record.uri.split('/').pop() || record.uri;
          publications.push({ uri: record.uri, label: name });
        }
      } catch { /* A missing collection just means none of that type. */ }
    }
    const previous = publicationInput.value;
    publicationInput.replaceChildren();
    const none = document.createElement('option');
    none.value = '';
    none.textContent = publications.length ? 'No publication' : 'No publications found in your repository';
    publicationInput.append(none);
    for (const publication of publications) {
      const option = document.createElement('option');
      option.value = publication.uri;
      option.textContent = publication.label;
      publicationInput.append(option);
    }
    if (previous && !publications.some((publication) => publication.uri === previous)) {
      const option = document.createElement('option');
      option.value = previous;
      option.textContent = previous;
      publicationInput.append(option);
    }
    publicationInput.value = previous;
  };

  [tagsInput, publicationInput, sourcesInput, backlinkInput, ...(coauthorsInput ? [coauthorsInput] : [])]
    .forEach((input) => input.addEventListener('input', () => { markDirty(); queuePreview(); }));
  coverInput.addEventListener('change', async () => {
    const picked = coverInput.files?.[0];
    if (!picked) return;
    setStatus('Uploading cover image…');
    try {
      state.cover = await uploadAuthorImage(picked);
      if (state.coverObjectUrl) URL.revokeObjectURL(state.coverObjectUrl);
      state.coverObjectUrl = URL.createObjectURL(picked);
      coverRemoveInput.checked = false;
      if (coverPreview) { coverPreview.src = state.coverObjectUrl; coverPreview.hidden = false; }
      setStatus('');
      markDirty();
      queuePreview();
    } catch (error) {
      setStatus(errorMessage(error));
    }
  });
  coverRemoveInput.addEventListener('change', () => {
    if (coverRemoveInput.checked) {
      state.cover = undefined;
      if (state.coverObjectUrl) { URL.revokeObjectURL(state.coverObjectUrl); state.coverObjectUrl = undefined; }
      if (coverPreview) coverPreview.hidden = true;
    }
    markDirty();
    queuePreview();
  });
  settingsPanel.querySelector('[data-settings-close]')?.addEventListener('click', () => showSide(undefined));

  // --- Publishing ---
  let cachedAuthorHandle: string | undefined;
  const draftAuthorHandle = async (): Promise<string> => {
    if (cachedAuthorHandle) return cachedAuthorHandle;
    const known = loadKnownAccounts().find((account) => account.did === did)?.handle;
    if (known) { cachedAuthorHandle = known; return known; }
    try {
      const response = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`);
      if (response.ok) {
        const profile = await response.json() as { handle?: unknown };
        if (typeof profile.handle === 'string' && profile.handle) { cachedAuthorHandle = profile.handle; return profile.handle; }
      }
    } catch { /* Fall through to the DID. */ }
    return did;
  };
  const draftPlainText = (pages: unknown): string => {
    const texts: string[] = [];
    const read = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(read); return; }
      const record = node as Record<string, unknown>;
      if (typeof record.plaintext === 'string' && record.plaintext.trim()) texts.push(record.plaintext.trim());
      read(record.children); read(record.content); read(record.block); read(record.pages); read(record.blocks);
      read(record.rows); read(record.cells);
    };
    read(pages);
    return texts.join('\n\n').slice(0, 30000);
  };
  const showPublishedLink = () => {
    publishButton.innerHTML = state.publishedUri
      ? '<i class="fa-solid fa-rotate" aria-hidden="true"></i> Update'
      : '<i class="fa-solid fa-paper-plane" aria-hidden="true"></i> Publish';
    if (!publishedLink) return;
    const postMatch = state.postUri?.match(/^at:\/\/[^/]+\/site\.standard\.document\/([a-zA-Z0-9._~:-]+)$/);
    if (postMatch) {
      const postRkey = postMatch[1];
      publishedLink.href = `/author/${encodeURIComponent(cachedAuthorHandle || did)}/${encodeURIComponent(postRkey)}`;
      publishedLink.hidden = false;
      void draftAuthorHandle().then((handle) => {
        if (handle !== did && state.postUri?.endsWith(`/${postRkey}`)) publishedLink.href = `/author/${encodeURIComponent(handle)}/${encodeURIComponent(postRkey)}`;
      });
      return;
    }
    if (state.publishedUri) {
      publishedLink.href = `https://pdsls.dev/${state.publishedUri}`;
      publishedLink.hidden = false;
      return;
    }
    publishedLink.hidden = true;
    publishedLink.removeAttribute('href');
  };

  const publishDialog = $<HTMLDialogElement>('[data-draft-publish-dialog]');
  const publishPreview = publishDialog?.querySelector<HTMLElement>('[data-draft-publish-preview]');
  const publishConfirm = publishDialog?.querySelector<HTMLButtonElement>('[data-draft-publish-confirm]');
  const scheduleInput = publishDialog?.querySelector<HTMLInputElement>('[data-draft-schedule]');
  const updateNoteRow = publishDialog?.querySelector<HTMLElement>('[data-draft-update-note-row]');
  const updateNoteInput = publishDialog?.querySelector<HTMLInputElement>('[data-draft-update-note]');
  const toLocalInputValue = (date: Date) => {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  };
  const scheduledFromInput = () => {
    const value = scheduleInput?.value ? new Date(scheduleInput.value) : undefined;
    return value && Number.isFinite(value.getTime()) && value.getTime() > Date.now() + 30000 ? value : undefined;
  };
  const refreshPublishConfirmLabel = (updating: boolean) => {
    if (!publishConfirm) return;
    publishConfirm.innerHTML = scheduledFromInput()
      ? '<i class="fa-regular fa-clock" aria-hidden="true"></i> Schedule'
      : updating
        ? '<i class="fa-solid fa-rotate" aria-hidden="true"></i> Update'
        : '<i class="fa-solid fa-paper-plane" aria-hidden="true"></i> Publish';
  };

  const publishDraft = async () => {
    state.syncing = true;
    publishButton.disabled = true;
    setStatus('Publishing…');
    try {
      await resolvePendingPostRefs();
      const now = new Date().toISOString();
      const draftDocument = serializeDraft();
      const publication = publicationInput.value.trim();
      const site = /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/site\.standard\.publication\/[a-zA-Z0-9._~:-]+$/.test(publication) ? publication : undefined;
      const scheduleValue = scheduleInput?.value ? new Date(scheduleInput.value) : undefined;
      const scheduledFor = scheduleValue && Number.isFinite(scheduleValue.getTime()) && scheduleValue.getTime() > Date.now() + 30000
        ? scheduleValue.toISOString()
        : undefined;
      const existingDocRkey = state.publishedUri?.match(/^at:\/\/[^/]+\/pub\.leaflet\.document\/([a-zA-Z0-9._~:-]+)$/)?.[1];
      const existingPostRkey = state.postUri?.match(/^at:\/\/[^/]+\/site\.standard\.document\/([a-zA-Z0-9._~:-]+)$/)?.[1];
      const priorPublishedVideos = new Set<string>();
      if (existingDocRkey) {
        try {
          const priorResponse = await repoRequest(`com.atproto.repo.getRecord?${new URLSearchParams({ repo: did, collection: 'pub.leaflet.document', rkey: existingDocRkey })}`);
          if (priorResponse.ok) collectVideoUrls((await priorResponse.json() as { value?: unknown }).value, priorPublishedVideos);
        } catch { /* best effort */ }
      }
      // Keep the original publishedAt for stories already live; a cleared
      // schedule on a scheduled story means "publish now".
      const publishedAt = scheduledFor
        || (state.publishedAt && Date.parse(state.publishedAt) <= Date.now() ? state.publishedAt : now);
      let postRef: { uri: string; cid: string } | undefined;
      if (site) {
        const docRkey = existingPostRkey || createTid();
        let documentPath = '';
        let priorUpdates: Array<{ at: string; note?: string }> = [];
        if (existingPostRkey) {
          try {
            const existingResponse = await repoRequest(`com.atproto.repo.getRecord?${new URLSearchParams({ repo: did, collection: 'site.standard.document', rkey: existingPostRkey })}`);
            if (existingResponse.ok) {
              const existingValue = (await existingResponse.json() as { value?: { path?: unknown; updates?: unknown } }).value;
              if (typeof existingValue?.path === 'string' && existingValue.path) documentPath = existingValue.path;
              if (Array.isArray(existingValue?.updates)) {
                priorUpdates = existingValue.updates.filter((entry): entry is { at: string; note?: string } => Boolean(entry) && typeof (entry as { at?: unknown }).at === 'string');
              }
            }
          } catch { /* Update history is best-effort. */ }
        }
        // Cardyb verifies a page by checking publication.url + document.path
        // against the pasted URL, so the path must be the page's path minus the
        // publication url's path. Resolve the url even for a typed at:// URI.
        if (!publicationUrls.has(site)) {
          try {
            const parts = site.split('/');
            const pubResponse = await repoRequest(`com.atproto.repo.getRecord?${new URLSearchParams({ repo: parts[2], collection: parts[3], rkey: parts[4] })}`);
            if (pubResponse.ok) {
              const pubValue = (await pubResponse.json() as { value?: { url?: unknown } }).value;
              if (typeof pubValue?.url === 'string' && pubValue.url) publicationUrls.set(site, pubValue.url);
            }
          } catch { /* Unresolvable publication urls fall back to the full path. */ }
        }
        let basePath = '';
        let publicationOrigin = '';
        try {
          const pubUrl = new URL(publicationUrls.get(site) || '');
          basePath = pubUrl.pathname.replace(/\/+$/, '');
          publicationOrigin = pubUrl.origin;
        } catch { /* Publications without a resolvable url keep the full path. */ }
        let authorHandle = await draftAuthorHandle();
        if (authorHandle === did) {
          const hinted = basePath.match(/^\/author\/([^/]+)/)?.[1];
          if (hinted) authorHandle = decodeURIComponent(hinted);
        }
        const pagePath = `/author/${encodeURIComponent(authorHandle)}/${encodeURIComponent(docRkey)}`;
        const expectedPath = basePath && pagePath.startsWith(`${basePath}/`) ? pagePath.slice(basePath.length) : pagePath;
        if (!documentPath) {
          documentPath = expectedPath;
        } else if (documentPath !== expectedPath && publicationOrigin === window.location.origin) {
          // Repair a stored path that no longer resolves to this page.
          documentPath = expectedPath;
        }
        const standardRecord: Record<string, unknown> = {
          $type: 'site.standard.document',
          site,
          path: documentPath,
          title: draftDocument.title,
          publishedAt,
          author: did,
          content: { $type: 'pub.leaflet.content', pages: draftDocument.pages },
        };
        const coAuthorDids = await resolveCoauthorDids();
        if (coAuthorDids.length) standardRecord.authors = [did, ...coAuthorDids];
        if (existingPostRkey) {
          standardRecord.updatedAt = now;
          const note = updateNoteInput?.value.trim() || '';
          if (note) {
            standardRecord.updates = [...priorUpdates, { at: now, note }].slice(-20);
            standardRecord.updateNote = note;
          } else if (priorUpdates.length) {
            standardRecord.updates = priorUpdates;
          }
        }
        const textContent = draftPlainText(draftDocument.pages);
        const description = typeof draftDocument.description === 'string' && draftDocument.description.trim()
          ? draftDocument.description.trim()
          : textContent.slice(0, 300).trim();
        if (description) standardRecord.description = description;
        if (Array.isArray(draftDocument.tags)) standardRecord.tags = draftDocument.tags;
        if (draftDocument.coverImage) standardRecord.coverImage = draftDocument.coverImage;
        if (textContent) standardRecord.textContent = textContent;
        const standardResponse = await repoRequest('com.atproto.repo.putRecord', { repo: did, collection: 'site.standard.document', rkey: docRkey, record: standardRecord });
        const standardResult = await standardResponse.json() as { uri?: unknown; cid?: unknown };
        if (typeof standardResult.uri !== 'string' || typeof standardResult.cid !== 'string') throw new Error('The account provider did not return the published story record.');
        state.postUri = standardResult.uri;
        postRef = { uri: standardResult.uri, cid: standardResult.cid };
      }
      const leafRecord = { ...draftDocument, publishedAt, ...(postRef ? { postRef } : {}) };
      const response = existingDocRkey
        ? await repoRequest('com.atproto.repo.putRecord', { repo: did, collection: 'pub.leaflet.document', rkey: existingDocRkey, record: leafRecord })
        : await repoRequest('com.atproto.repo.createRecord', { repo: did, collection: 'pub.leaflet.document', record: leafRecord });
      const result = await response.json() as { uri?: unknown };
      if (typeof result.uri !== 'string') throw new Error('The account provider did not return the published document URI.');
      state.publishedUri = result.uri;
      state.publishedAt = publishedAt;
      // The live story now uses exactly the editor's videos.
      publishedVideoUrls.clear();
      docVideoUrls(view.state.doc).forEach((url) => publishedVideoUrls.add(url));
      priorPublishedVideos.forEach((url) => knownVideoUrls.add(url));
      showPublishedLink();
      void versions.save('publish', scheduledFor ? 'Scheduled' : existingDocRkey ? 'Updated' : 'Published').catch(() => {});
      const publishedPostRkey = state.postUri?.split('/').pop() || '';
      if (publishedPostRkey) {
        void (async () => {
          const handle = await draftAuthorHandle();
          await siteApiFetch('/api/author/cache/purge', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ did, rkey: publishedPostRkey, ...(site ? { site } : {}), path: `/author/${encodeURIComponent(handle)}/${encodeURIComponent(publishedPostRkey)}` }),
          });
        })().catch(() => { /* the cache ages out */ });
      }
      state.syncing = false;
      await sync();
      if (updateNoteInput) updateNoteInput.value = '';
      setStatus(scheduledFor
        ? `Scheduled for ${scheduleValue!.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.`
        : existingDocRkey
          ? 'Updated the published story — same link, latest content.'
          : state.postUri
            ? 'Published to Coffee & Code.'
            : 'Published as a Leaflet document. Choose a site.standard publication in story settings to also publish it to Coffee & Code.');
    } catch (error) {
      state.syncing = false;
      setStatus(error instanceof Error ? error.message : 'The draft could not be published.');
    } finally {
      publishButton.disabled = false;
    }
  };

  const openPublishDialog = async () => {
    if (!publishDialog || !publishPreview || !publishConfirm) { await publishDraft(); return; }
    const title = docTitle(view.state.doc) || 'Untitled';
    const description = docDescription(view.state.doc);
    const handle = await draftAuthorHandle();
    const updating = Boolean(state.publishedUri);
    const dialogTitle = publishDialog.querySelector<HTMLElement>('#draft-publish-dialog-title');
    if (dialogTitle) dialogTitle.textContent = updating ? 'Update post' : 'Publish post';
    const dialogIntro = publishDialog.querySelector<HTMLElement>('.draft-publish-dialog__intro');
    if (dialogIntro) {
      dialogIntro.textContent = updating
        ? 'This will update the existing record on your account — the link stays the same and the Coffee & Code home page will show the latest version.'
        : 'Publishing this post will publish it as a record on your account, and it will be shown on the Coffee & Code home page.';
    }
    if (scheduleInput) {
      scheduleInput.min = toLocalInputValue(new Date(Date.now() + 5 * 60 * 1000));
      scheduleInput.value = state.publishedAt && Date.parse(state.publishedAt) > Date.now() ? toLocalInputValue(new Date(state.publishedAt)) : '';
      scheduleInput.oninput = () => refreshPublishConfirmLabel(updating);
    }
    refreshPublishConfirmLabel(updating);
    if (updateNoteRow) updateNoteRow.hidden = !(updating && state.postUri);
    publishPreview.replaceChildren();
    if (state.coverObjectUrl) {
      const image = document.createElement('img');
      image.className = 'draft-share-card__image';
      image.src = state.coverObjectUrl;
      image.alt = '';
      publishPreview.append(image);
    }
    const cardBody = document.createElement('div');
    cardBody.className = 'draft-share-card__body';
    const cardTitle = document.createElement('span');
    cardTitle.className = 'draft-share-card__title';
    cardTitle.textContent = title;
    cardBody.append(cardTitle);
    if (description) {
      const cardDescription = document.createElement('p');
      cardDescription.className = 'draft-share-card__description';
      cardDescription.textContent = description;
      cardBody.append(cardDescription);
    }
    const cardMeta = document.createElement('span');
    cardMeta.className = 'draft-share-card__meta';
    cardMeta.textContent = `${handle === did ? did : `@${handle}`} · coffeencode.cc`;
    cardBody.append(cardMeta);
    publishPreview.append(cardBody);
    publishConfirm.disabled = false;
    publishDialog.showModal();
  };
  publishDialog?.querySelector<HTMLButtonElement>('[data-draft-publish-cancel]')?.addEventListener('click', () => publishDialog.close());
  publishDialog?.addEventListener('click', (event) => { if (event.target === publishDialog) publishDialog.close(); });
  publishConfirm?.addEventListener('click', () => { publishDialog?.close(); void publishDraft(); });
  publishButton.addEventListener('click', () => {
    if (state.syncing) return;
    const metaError = metadataValidationError();
    if (metaError) { setStatus(metaError); showSide('settings'); return; }
    void openPublishDialog();
  });

  // Dialog close buttons.
  page.querySelectorAll<HTMLButtonElement>('[data-dialog-close]').forEach((button) => {
    button.addEventListener('click', () => button.closest('dialog')?.close());
  });
  page.querySelectorAll<HTMLDialogElement>('dialog').forEach((dialog) => {
    dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => { if (view) view.focus(); });
  });
  const shortcutList = shortcutsDialog?.querySelector<HTMLElement>('[data-shortcut-list]');
  if (shortcutList) renderShortcutList(shortcutList);

  // --- Load the draft ---
  let initialDoc: PMNode = docFromLeaflet({});
  let initialHistory: unknown;
  let restoredFromBackup = false;
  const syncedDraftVideoUrls = new Set<string>();
  try {
    await loadDraftPublications();
    const activeSession = requireSession();
    const hydrateDraft = async (value: Record<string, unknown>) => {
      if (typeof value.createdAt === 'string' && !state.createdAt) state.createdAt = value.createdAt;
      const doc = value.document as Record<string, unknown> | undefined;
      tagsInput.value = Array.isArray(doc?.tags) ? doc.tags.filter((tag): tag is string => typeof tag === 'string').join(', ') : '';
      const storedPublication = typeof doc?.publication === 'string' ? doc.publication : '';
      if (storedPublication && ![...publicationInput.options].some((option) => option.value === storedPublication)) {
        const option = document.createElement('option');
        option.value = storedPublication;
        option.textContent = storedPublication;
        publicationInput.append(option);
      }
      publicationInput.value = storedPublication;
      if (Array.isArray(value.sources)) sourcesInput.value = value.sources.filter((source): source is string => typeof source === 'string').join('\n');
      if (typeof value.backlink === 'string') backlinkInput.value = value.backlink;
      if (coauthorsInput) {
        coauthorsInput.value = Array.isArray(value.coauthors) ? value.coauthors.filter((token): token is string => typeof token === 'string').join(', ') : '';
      }
      if (state.postUri) {
        try {
          const postRkey = state.postUri.split('/').pop() || '';
          const meta = postRkey ? await fetchPostMetadataRecord(did, postRkey) : undefined;
          state.metadataExisted = Boolean(meta);
          state.metadataCreatedAt = typeof meta?.createdAt === 'string' ? meta.createdAt : undefined;
          if (!sourcesInput.value.trim() && Array.isArray(meta?.sources)) sourcesInput.value = meta.sources.join('\n');
          if (!backlinkInput.value.trim() && typeof meta?.backlink === 'string') backlinkInput.value = meta.backlink;
          if (meta) lastWrittenMetadata = JSON.stringify({ postRkey, sources: draftSources(), backlink: draftBacklink() });
          else if (draftSources().length || draftBacklink()) void syncPostMetadata().catch((error) => console.warn('Post metadata could not be synced:', error));
        } catch { /* fields stay as stored */ }
      }
      if (doc?.coverImage && typeof doc.coverImage === 'object') {
        state.cover = doc.coverImage;
        const cid = (doc.coverImage as { ref?: { $link?: unknown } }).ref?.$link;
        if (typeof cid === 'string') {
          state.coverObjectUrl = await blobUrlForCid(cid);
          if (coverPreview && state.coverObjectUrl) { coverPreview.src = state.coverObjectUrl; coverPreview.hidden = false; }
        }
      }
      initialDoc = docFromLeaflet(doc);
      initialHistory = value.editorHistory;
    };

    const response = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.getRecord?${new URLSearchParams({ repo: did, collection: DRAFT_COLLECTION, rkey })}`);
    if (response.ok) {
      const payload = await response.json() as { value?: Record<string, unknown> };
      const remoteValue = payload.value;
      collectVideoUrls(remoteValue?.document, syncedDraftVideoUrls);
      if (session?.did !== did) return;
      state.exists = true;
      state.createdAt = typeof remoteValue?.createdAt === 'string' ? remoteValue.createdAt : undefined;
      if (typeof remoteValue?.publishedAt === 'string') state.publishedAt = remoteValue.publishedAt;
      if (typeof remoteValue?.publishedUri === 'string' && /^at:\/\//.test(remoteValue.publishedUri)) state.publishedUri = remoteValue.publishedUri;
      if (typeof remoteValue?.postUri === 'string' && /^at:\/\//.test(remoteValue.postUri)) state.postUri = remoteValue.postUri;
      const backup = loadBackup();
      const remoteUpdatedAt = Date.parse(typeof remoteValue?.updatedAt === 'string' ? remoteValue.updatedAt : '') || 0;
      if (backup && backup.savedAt > remoteUpdatedAt) {
        restoredFromBackup = true;
        await hydrateDraft(backup.record);
      } else {
        await hydrateDraft(remoteValue || {});
      }
    } else {
      const payload = await response.json().catch(() => null) as { error?: string } | null;
      const missing = response.status === 404 || (response.status === 400 && payload?.error === 'RecordNotFound');
      if (!missing) {
        if (response.status === 401 || response.status === 403) {
          setStatus('Your account needs author permissions for drafts. Sign out, then sign in again and approve the requested permissions.');
          if (gate) gate.hidden = false;
          return;
        }
        throw new Error(payload?.error || `Could not load the draft (${response.status}).`);
      }
      const backup = loadBackup();
      if (backup) {
        restoredFromBackup = true;
        await hydrateDraft(backup.record);
      }
    }
  } catch (error) {
    setStatus(error instanceof Error ? error.message : 'Could not load the draft.');
    return;
  }

  const restoredState = initialHistory ? restoreHistory(initialHistory, initialDoc, createState) : undefined;
  if (initialHistory && !restoredState) console.warn('Saved undo history did not match this draft; starting a fresh history.');
  const editorState = restoredState || createState(initialDoc);
  view = new EditorView(mount, {
    state: editorState,
    nodeViews: nodeViews(ctx),
    attributes: { class: 'doc-page__editor', 'aria-label': 'Story', spellcheck: 'false' },
    dispatchTransaction(tr) {
      const previous = view.state;
      view.updateState(view.state.apply(tr));
      afterChange(tr, previous);
    },
    handleDOMEvents: {
      contextmenu: (editorView, event) => {
        if (!isInTable(editorView.state)) return false;
        const target = event.target as HTMLElement;
        if (!target.closest('td, th')) return false;
        const pos = editorView.posAtCoords({ left: event.clientX, top: event.clientY });
        if (pos && !(editorView.state.selection.from <= pos.pos && editorView.state.selection.to >= pos.pos)) {
          editorView.dispatch(editorView.state.tr.setSelection(TextSelection.near(editorView.state.doc.resolve(pos.pos))));
        }
        event.preventDefault();
        showContextMenu(event.clientX, event.clientY, [
          { id: 'rowAbove', label: 'Insert row above' }, { id: 'rowBelow', label: 'Insert row below' },
          { id: 'colLeft', label: 'Insert column left' }, { id: 'colRight', label: 'Insert column right' },
          'separator',
          { id: 'deleteRow', label: 'Delete row' }, { id: 'deleteCol', label: 'Delete column' }, { id: 'deleteTable', label: 'Delete table' },
          'separator',
          { id: 'colAlignLeft', label: 'Align column left' }, { id: 'colAlignCenter', label: 'Align column center' }, { id: 'colAlignRight', label: 'Align column right' },
          'separator',
          { id: 'headerRow', label: 'Header row' }, { id: 'borders', label: 'Borders' }, { id: 'striped', label: 'Striped rows' },
        ], handlers);
        return true;
      },
    },
  });

  versions = createVersionHistory({
    did,
    draftRkey: rkey,
    currentDocument: serializeDraft,
    restore: (document) => {
      const restored = docFromLeaflet(document);
      // Its own undo step, never merged with typing just before it.
      const tr = closeHistory(view.state.tr).replaceWith(0, view.state.doc.content.size, restored.content);
      tr.setSelection(TextSelection.near(tr.doc.resolve(1)));
      view.dispatch(tr.scrollIntoView());
    },
    blobUrl: blobUrlForCid,
    setStatus,
    panel: $('[data-doc-versions]')!,
    viewer: $('[data-version-viewer]')!,
    onViewerToggle: (open) => {
      workspace.classList.toggle('is-viewing-version', open);
      // Back in the editor (after a restore too), so undo works straight away.
      if (!open) view.focus();
    },
  });

  // Toolbar wiring.
  toolbar.addEventListener('mousedown', (event) => {
    if ((event.target as HTMLElement).closest('button')) event.preventDefault();
  });
  toolbar.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-action]');
    if (!button || !toolbar.contains(button)) return;
    if (button.dataset.action === 'table') { openTablePicker(button.getBoundingClientRect()); return; }
    run(button.dataset.action || '');
  });
  blockStyle?.addEventListener('change', () => {
    run(blockStyle.value === 'blockquote' ? 'quote' : blockStyle.value === 'code_block' ? 'codeBlock' : blockStyle.value);
  });
  page.querySelectorAll<HTMLButtonElement>('.doc-bar [data-action], .doc-side [data-action], .doc-outline [data-action]').forEach((button) => {
    button.addEventListener('click', () => run(button.dataset.action || ''));
  });
  wordCountEl?.addEventListener('click', showWordCount);
  barTitle?.addEventListener('click', () => {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1 + view.state.doc.child(0).content.size)));
    view.focus();
  });

  // Find bar wiring.
  if (findBar && findInput && replaceInput) {
    findInput.addEventListener('input', () => view.dispatch(setFind(view.state, { query: findInput.value, current: 0 })));
    findInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        const tr = selectFindMatch(view.state, event.shiftKey ? -1 : 1);
        if (tr) view.dispatch(tr);
      }
      if (event.key === 'Escape') { event.preventDefault(); closeFind(); }
    });
    replaceInput.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); closeFind(); } });
    findBar.querySelector('[data-find-next]')?.addEventListener('click', () => { const tr = selectFindMatch(view.state, 1); if (tr) view.dispatch(tr); });
    findBar.querySelector('[data-find-prev]')?.addEventListener('click', () => { const tr = selectFindMatch(view.state, -1); if (tr) view.dispatch(tr); });
    findBar.querySelector('[data-replace-one]')?.addEventListener('click', () => { const tr = replaceFindMatch(view.state, replaceInput.value, false); if (tr) view.dispatch(tr); });
    findBar.querySelector('[data-replace-all]')?.addEventListener('click', () => { const tr = replaceFindMatch(view.state, replaceInput.value, true); if (tr) view.dispatch(tr); });
    findBar.querySelector<HTMLInputElement>('[data-find-case]')?.addEventListener('change', (event) => {
      view.dispatch(setFind(view.state, { matchCase: (event.target as HTMLInputElement).checked }));
    });
    findBar.querySelector('[data-find-close]')?.addEventListener('click', closeFind);
  }

  // Page-wide shortcuts that should work even when focus is in a side panel.
  document.addEventListener('keydown', (event) => {
    if (!(event.metaKey || event.ctrlKey)) return;
    const inEditor = view.dom.contains(event.target as Node);
    if (inEditor) return; // the editor keymap handles these
    const key = event.key.toLowerCase();
    const id = key === 's' && !event.shiftKey ? 'save'
      : key === '/' ? 'shortcuts'
        : key === 'h' && event.altKey && event.shiftKey ? 'versionHistory'
          : key === 'c' && event.shiftKey ? 'wordCount'
            : key === 'f' && !event.shiftKey ? 'find'
              : undefined;
    if (!id) return;
    if (id === 'find' && findBar?.contains(event.target as Node)) { event.preventDefault(); findInput?.select(); return; }
    event.preventDefault();
    run(id);
  });

  // Keyboard hints in toolbar tooltips.
  toolbar.querySelectorAll<HTMLElement>('[data-shortcut]').forEach((button) => {
    button.title = `${button.title} (${keyLabel(button.dataset.shortcut || '')})`;
  });

  // Unsaved-change protection and periodic saves.
  window.addEventListener('beforeunload', (event) => {
    if (state.version !== state.savedVersion && !state.syncing) { event.preventDefault(); event.returnValue = ''; }
  });
  const timer = window.setInterval(() => { if (state.version !== state.savedVersion) void sync(); }, DRAFT_SYNC_INTERVAL_MS);
  const versionTimer = window.setInterval(() => {
    if (state.exists && !versions.saving) void versions.save('auto');
  }, VERSION_INTERVAL_MS);
  window.addEventListener('pagehide', () => {
    window.clearInterval(timer);
    window.clearInterval(versionTimer);
    if (state.version !== state.savedVersion) writeBackup();
  }, { once: true });

  // Videos the synced draft had but the loaded copy doesn't (removed in
  // another browser, or by a restored backup) become cleanup candidates.
  syncedDraftVideoUrls.forEach((url) => knownVideoUrls.add(url));
  docVideoUrls(view.state.doc).forEach((url) => knownVideoUrls.add(url));
  if (state.publishedUri) docVideoUrls(view.state.doc).forEach((url) => publishedVideoUrls.add(url));
  try { versions.markSaved(serializeDraft()); } catch { /* first auto version will capture it */ }

  lastTitle = docTitle(view.state.doc);
  if (barTitle) barTitle.textContent = lastTitle || 'Untitled story';
  document.title = `${lastTitle || 'Untitled story'} — Coffee & Code`;
  if (restoredFromBackup) {
    markDirty();
    void sync();
  } else {
    state.savedVersion = state.version;
  }
  workspace.hidden = false;
  showPublishedLink();
  updateToolbar();
  updateWordCount();
  renderOutline();
  setStatus(restoredFromBackup
    ? 'Restored unsaved changes from this browser — saving…'
    : state.exists ? 'All changes saved to your PDS' : 'New draft — it saves automatically');
  // Start in the title for a new draft, otherwise at the top of the body.
  const focusPos = docTitle(view.state.doc) ? bodyStart(view.state.doc) + 1 : 1;
  view.dispatch(view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(focusPos))).setMeta('addToHistory', false));
  view.focus();
}
