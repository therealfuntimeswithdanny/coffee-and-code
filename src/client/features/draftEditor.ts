import {
  accountPage,
  createTid,
  errorMessage,
  recordKeyFromUri,
  repoRequest,
  session,
} from '../atproto-auth';

// Author drafts — cc.coffeencode.author.draft records whose `document` field
// holds a pub.leaflet.document built from pub.leaflet.blocks.* blocks. The
// editor itself (ProseMirror) lives in ./editor and loads as its own chunk so
// the drafts list stays light.

const DRAFT_COLLECTION = 'cc.coffeencode.author.draft';

export async function loadDraftListPage(did: string) {
  if (!accountPage) return;
  const section = accountPage.querySelector<HTMLElement>('[data-draft-list]');
  if (!section || section.dataset.draftLoaded === did) return;
  section.dataset.draftLoaded = did;
  const list = section.querySelector<HTMLElement>('[data-drafts-list]');
  const status = section.querySelector<HTMLElement>('[data-drafts-status]');
  const newButton = section.querySelector<HTMLButtonElement>('[data-draft-new]');
  const gate = accountPage.querySelector<HTMLElement>('[data-draft-gate]');
  if (!list || !status) return;

  newButton?.addEventListener('click', () => {
    window.location.assign(`/account/author/draft/${createTid()}`);
  });

  const showGate = async () => {
    try {
      const authorResponse = await fetch(`/api/authors/check?handle=${encodeURIComponent(did)}`, { cache: 'no-store' });
      const authorResult = authorResponse.ok
        ? await authorResponse.json() as { isAuthor?: unknown }
        : null;
      if (authorResult?.isAuthor === false) {
        section.hidden = true;
        if (gate) gate.hidden = false;
        return true;
      }
    } catch { /* fall through to the generic error */ }
    return false;
  };

  try {
    const query = new URLSearchParams({ repo: did, collection: DRAFT_COLLECTION, limit: '100' });
    const postsQuery = new URLSearchParams({ repo: did, collection: 'pub.leaflet.document', limit: '100' });
    const [response, postsResponse] = await Promise.all([
      repoRequest(`com.atproto.repo.listRecords?${query}`),
      // Leaflet documents predate the draft collection — list them too so they
      // can be imported for editing.
      repoRequest(`com.atproto.repo.listRecords?${postsQuery}`).catch(() => undefined),
    ]);
    const payload = await response.json() as {
      records?: Array<{ uri?: unknown; value?: Record<string, unknown> }>;
    };
    const postsPayload = postsResponse?.ok
      ? await postsResponse.json() as { records?: Array<{ uri?: unknown; value?: Record<string, unknown> }> }
      : { records: [] };
    if (session?.did !== did) return;
    const drafts = (payload.records || []).flatMap((record) => {
      if (typeof record.uri !== 'string' || !record.value || typeof record.value !== 'object') return [];
      const value = record.value;
      let rkey: string;
      try { rkey = recordKeyFromUri(record.uri); } catch { return []; }
      const doc = value.document as Record<string, unknown> | undefined;
      const title = (typeof value.title === 'string' && value.title.trim() ? value.title.trim() : '')
        || (typeof doc?.title === 'string' && doc.title.trim() ? doc.title.trim() : 'Untitled');
      const updatedAt = typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
        ? value.updatedAt
        : typeof value.createdAt === 'string' ? value.createdAt : '';
      const publishedUri = typeof value.publishedUri === 'string' ? value.publishedUri : '';
      const postUri = typeof value.postUri === 'string' ? value.postUri : '';
      const publishedAt = typeof value.publishedAt === 'string' && Number.isFinite(Date.parse(value.publishedAt))
        ? value.publishedAt
        : '';
      return [{ uri: record.uri, rkey, title, updatedAt, published: Boolean(publishedUri || postUri), publishedUri, publishedAt }];
    }).sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    const draftedUris = new Set(drafts.map((draft) => draft.publishedUri).filter(Boolean));
    const posts = (postsPayload.records || []).flatMap((record) => {
      if (typeof record.uri !== 'string' || !record.value || typeof record.value !== 'object') return [];
      // Drafts that already point at this post are listed above as drafts.
      if (draftedUris.has(record.uri)) return [];
      const value = record.value;
      const title = typeof value.title === 'string' && value.title.trim() ? value.title.trim() : 'Untitled';
      const publishedAt = typeof value.publishedAt === 'string' && Number.isFinite(Date.parse(value.publishedAt))
        ? value.publishedAt : '';
      return [{ uri: record.uri, title, publishedAt, value }];
    }).sort((a, b) => (Date.parse(b.publishedAt) || 0) - (Date.parse(a.publishedAt) || 0));

    const publishedBadge = (label = 'Published') => {
      const badge = document.createElement('span');
      badge.className = 'draft-list__badge';
      badge.textContent = label;
      return badge;
    };
    const isFuture = (iso: string) => Date.parse(iso) > Date.now();

    list.replaceChildren();
    for (const draft of drafts) {
      const item = document.createElement('li');
      item.className = 'draft-list__item';
      const link = document.createElement('a');
      link.href = `/account/author/draft/${encodeURIComponent(draft.rkey)}`;
      const title = document.createElement('span');
      title.className = 'draft-list__title';
      title.textContent = draft.title;
      const meta = document.createElement('span');
      meta.className = 'draft-list__meta';
      meta.textContent = draft.updatedAt
        ? `Updated ${new Date(draft.updatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`
        : 'Draft';
      if (draft.published) meta.prepend(publishedBadge(draft.publishedAt && isFuture(draft.publishedAt) ? 'Scheduled' : 'Published'), ' ');
      link.append(title, meta);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'auth-signout';
      remove.textContent = 'Delete';
      remove.addEventListener('click', async () => {
        if (!window.confirm(`Delete the draft “${draft.title}”?`)) return;
        remove.disabled = true;
        try {
          await repoRequest('com.atproto.repo.deleteRecord', { repo: did, collection: DRAFT_COLLECTION, rkey: draft.rkey });
          try { localStorage.removeItem(`cc:draft-backup:${did}:${draft.rkey}`); } catch {}
          item.remove();
          if (!list.children.length) status.textContent = 'You have no drafts yet.';
        } catch (error) {
          status.textContent = errorMessage(error);
          remove.disabled = false;
        }
      });
      item.append(link, remove);
      list.append(item);
    }
    for (const post of posts) {
      const item = document.createElement('li');
      item.className = 'draft-list__item';
      const link = document.createElement('a');
      link.href = '#';
      const title = document.createElement('span');
      title.className = 'draft-list__title';
      title.textContent = post.title;
      const meta = document.createElement('span');
      meta.className = 'draft-list__meta';
      const postScheduled = post.publishedAt && isFuture(post.publishedAt);
      meta.textContent = post.publishedAt
        ? `${postScheduled ? 'Scheduled for' : 'Published'} ${new Date(post.publishedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: postScheduled ? 'short' : undefined })}`
        : 'Published post';
      meta.prepend(publishedBadge(postScheduled ? 'Scheduled' : 'Published'), ' ');
      link.append(title, meta);
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'auth-signout';
      edit.textContent = 'Edit';
      const editPost = async () => {
        edit.disabled = true;
        link.removeAttribute('href');
        status.textContent = `Preparing “${post.title}” for editing…`;
        try {
          // Wrap the published Leaflet document in a draft record so the editor
          // can load it; the draft remembers which post it came from.
          const rkey = createTid();
          const now = new Date().toISOString();
          await repoRequest('com.atproto.repo.putRecord', {
            repo: did,
            collection: DRAFT_COLLECTION,
            rkey,
            record: {
              $type: DRAFT_COLLECTION,
              createdAt: now,
              updatedAt: now,
              title: post.title,
              publishedUri: post.uri,
              ...(post.publishedAt ? { publishedAt: post.publishedAt } : {}),
              document: post.value,
            },
          });
          window.location.assign(`/account/author/draft/${encodeURIComponent(rkey)}`);
        } catch (error) {
          status.textContent = errorMessage(error);
          edit.disabled = false;
        }
      };
      edit.addEventListener('click', () => { void editPost(); });
      link.addEventListener('click', (event) => { event.preventDefault(); void editPost(); });
      item.append(link, edit);
      list.append(item);
    }
    status.textContent = drafts.length || posts.length
      ? ''
      : 'You have no drafts yet. Start a new one.';
  } catch (error) {
    if (session?.did !== did) return;
    if (await showGate()) return;
    status.textContent = errorMessage(error);
  }
}

// Re-entering the draft editor installs a fresh document-level listener; abort
// the previous one so stale sessions don't accumulate.

export async function loadDraftEditor(did: string) {
  const editor = await import('./editor/index.ts');
  await editor.loadDraftEditor(did);
}
