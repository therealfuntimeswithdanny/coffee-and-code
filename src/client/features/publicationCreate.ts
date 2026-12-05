import {
  BrowserOAuthClient,
  type OAuthClientMetadataInput,
  type OAuthSession,
} from '@atproto/oauth-client-browser';
import rawCreateClientMetadata from '../../../media/oauth-client-metadata-create.json';
import { errorMessage, handleResolver, oauthNetworkFetch, resolveSignInPds } from '../atproto-auth';
import { draftEscapeHtml } from '../html';

// Publication creator — /account/author/create (unlinked page). Uses a
// dedicated OAuth client whose only grant is site.standard.publication plus
// image blobs, so the permission never lands in the main session's scope. Its
// OAuth callback lands back on this same page.

const createClientScope = (rawCreateClientMetadata as { scope?: string }).scope
  || 'atproto repo:site.standard.publication?action=create&action=update&action=delete blob:image/*';
let publicationClient: BrowserOAuthClient | undefined;
let publicationClientInit: Promise<Awaited<ReturnType<BrowserOAuthClient['init']>>> | undefined;

function getPublicationClient() {
  if (!publicationClient) {
    publicationClient = new BrowserOAuthClient({
      clientMetadata: rawCreateClientMetadata as OAuthClientMetadataInput,
      responseMode: 'query',
      handleResolver,
      fetch: oauthNetworkFetch,
    });
  }
  if (!publicationClientInit) publicationClientInit = publicationClient.init(false);
  return { client: publicationClient, initialized: publicationClientInit };
}

function hexToRgb(value: string): { r: number; g: number; b: number } | undefined {
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (!match) return undefined;
  const rgb = parseInt(match[1], 16);
  return { r: (rgb >> 16) & 255, g: (rgb >> 8) & 255, b: rgb & 255 };
}

export async function loadCreatePublication() {
  const page = document.querySelector<HTMLElement>('[data-publication-create]');
  if (!page || page.dataset.pubCreateLoaded) return;
  page.dataset.pubCreateLoaded = '1';

  const signinPanel = page.querySelector<HTMLElement>('[data-pub-signin]');
  const identifierInput = page.querySelector<HTMLInputElement>('[data-pub-identifier]');
  const signinButton = page.querySelector<HTMLButtonElement>('[data-pub-signin-button]');
  const form = page.querySelector<HTMLFormElement>('[data-pub-form]');
  const nameInput = page.querySelector<HTMLInputElement>('[data-pub-name]');
  const descriptionInput = page.querySelector<HTMLTextAreaElement>('[data-pub-description]');
  const iconInput = page.querySelector<HTMLInputElement>('[data-pub-icon]');
  const widthInput = page.querySelector<HTMLInputElement>('[data-pub-width]');
  const submitButton = page.querySelector<HTMLButtonElement>('[data-pub-submit]');
  const switchButton = page.querySelector<HTMLButtonElement>('[data-pub-switch]');
  const status = page.querySelector<HTMLElement>('[data-pub-status]');
  const result = page.querySelector<HTMLElement>('[data-pub-result]');
  const registeredSection = page.querySelector<HTMLElement>('[data-pub-registered]');
  const registeredList = page.querySelector<HTMLElement>('[data-pub-registered-list]');
  const adminPanel = page.querySelector<HTMLElement>('[data-pub-admin]');
  const addUriInput = page.querySelector<HTMLInputElement>('[data-pub-add-uri]');
  const addButton = page.querySelector<HTMLButtonElement>('[data-pub-add-button]');
  if (!signinPanel || !form || !nameInput || !status || !result || !submitButton) return;

  // Publications only appear on the site once the owner lists them in
  // cc.coffeencode.publications on their repo. That record is public, so the
  // list below renders for everyone; the add/remove controls need the owner's
  // session in the create client.
  const SITE_OWNER_DID = 'did:plc:l37td5yhxl2irrzrgvei4qay';
  const SITE_OWNER_PDS = 'https://account.coffeencode.cc';
  const PUBLICATIONS_COLLECTION = 'cc.coffeencode.publications';
  const publicationUriPattern = /^at:\/\/did:[a-z0-9]+:[a-zA-Z0-9._:%-]+\/site\.standard\.publication\/[a-zA-Z0-9._~:-]+$/;

  type RegisteredPublication = { uri: string; rkey: string; name?: string; owned: boolean };
  const readRegistered = async (): Promise<RegisteredPublication[]> => {
    // The list reads at://{SITE_OWNER_DID}/cc.coffeencode.publications/self —
    // its `publications` array is what this section shows and manages. The
    // site itself additionally auto-discovers publications in the owner's
    // repo; those appear here only once registered in the record.
    const configQuery = new URLSearchParams({ repo: SITE_OWNER_DID, collection: PUBLICATIONS_COLLECTION, rkey: 'self' });
    const configResponse = await fetch(`${SITE_OWNER_PDS}/xrpc/com.atproto.repo.getRecord?${configQuery}`);
    const record = configResponse.ok
      ? await configResponse.json() as { value?: { publications?: unknown } }
      : {};
    const raw = Array.isArray(record.value?.publications) ? record.value.publications : [];
    const uris = [...new Set(
      raw.filter((uri): uri is string => typeof uri === 'string' && publicationUriPattern.test(uri)),
    )];
    const entries: RegisteredPublication[] = [];
    for (const uri of uris) {
      const parts = uri.match(/^at:\/\/([^/]+)\/[^/]+\/([^/]+)$/)!;
      const owned = parts[1] === SITE_OWNER_DID;
      let name: string | undefined;
      try {
        const pds = owned ? SITE_OWNER_PDS : (await resolveSignInPds(parts[1])).pds;
        const pubQuery = new URLSearchParams({ repo: parts[1], collection: 'site.standard.publication', rkey: parts[2] });
        const pubResponse = await fetch(`${pds}/xrpc/com.atproto.repo.getRecord?${pubQuery}`);
        if (pubResponse.ok) {
          const pub = await pubResponse.json() as { value?: { name?: unknown } };
          if (typeof pub.value?.name === 'string' && pub.value.name) name = pub.value.name;
        }
      } catch { /* Name is decorative — the URI still lists. */ }
      entries.push({ uri, rkey: parts[2], name, owned });
    }
    return entries;
  };

  let pubSession: OAuthSession | undefined;
  let initError: unknown;
  try {
    const { initialized } = getPublicationClient();
    const resolved = await initialized;
    if (resolved) pubSession = resolved.session;
  } catch (error) {
    initError = error;
  }

  const writeRegistered = async (publications: string[]) => {
    const activeSession = pubSession;
    if (!activeSession || activeSession.did !== SITE_OWNER_DID) throw new Error('Only the site owner can change the publications list.');
    const query = new URLSearchParams({ repo: activeSession.did, collection: PUBLICATIONS_COLLECTION, rkey: 'self' });
    const getResponse = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query}`);
    let value: Record<string, unknown> = { $type: PUBLICATIONS_COLLECTION, publications: [] };
    if (getResponse.ok) {
      const record = await getResponse.json() as { value?: Record<string, unknown> };
      if (record.value && typeof record.value === 'object') value = record.value;
    }
    value.$type = PUBLICATIONS_COLLECTION;
    value.publications = publications;
    const putResponse = await activeSession.fetchHandler('/xrpc/com.atproto.repo.putRecord', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: activeSession.did, collection: PUBLICATIONS_COLLECTION, rkey: 'self', record: value }),
    });
    if (!putResponse.ok) {
      const payload = await putResponse.json().catch(() => null) as { error?: string; message?: string } | null;
      throw new Error([payload?.error, payload?.message].filter(Boolean).join(': ') || `The publications record could not be saved (${putResponse.status}).`);
    }
  };

  const renderRegistered = async () => {
    if (!registeredSection || !registeredList) return;
    registeredSection.hidden = false;
    const entries = await readRegistered();
    registeredList.replaceChildren();
    if (!entries.length) {
      const empty = document.createElement('li');
      empty.textContent = 'No publications are registered yet.';
      registeredList.append(empty);
      return;
    }
    for (const entry of entries) {
      const item = document.createElement('li');
      const label = document.createElement('code');
      label.textContent = `${entry.name ? `${entry.name} — ` : ''}${entry.uri}${entry.owned ? ' (site publication)' : ''}`;
      item.append(label);
      if (pubSession?.did === SITE_OWNER_DID) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Remove';
        remove.addEventListener('click', async () => {
          remove.disabled = true;
          try {
            // Removing unregisters the URI from the publications record — it
            // never deletes the site.standard.publication record itself.
            const current = await readRegistered();
            await writeRegistered(current.map((candidate) => candidate.uri).filter((uri) => uri !== entry.uri));
            await renderRegistered();
          } catch (error) {
            status.textContent = errorMessage(error);
            remove.disabled = false;
          }
        });
        item.append(remove);
      }
      registeredList.append(item);
    }
  };
  void renderRegistered();

  if (adminPanel && pubSession?.did === SITE_OWNER_DID) {
    adminPanel.hidden = false;
    addButton?.addEventListener('click', async () => {
      const uri = (addUriInput?.value || '').trim();
      if (!publicationUriPattern.test(uri)) {
        status.textContent = 'That is not a site.standard.publication URI.';
        return;
      }
      addButton.disabled = true;
      try {
        const current = await readRegistered();
        const publications = current.map((candidate) => candidate.uri);
        if (!publications.includes(uri)) publications.push(uri);
        await writeRegistered(publications);
        if (addUriInput) addUriInput.value = '';
        await renderRegistered();
        status.textContent = 'Publication added — it will list on the site within a couple of minutes.';
      } catch (error) {
        status.textContent = errorMessage(error);
      } finally {
        addButton.disabled = false;
      }
    });
  }

  if (!pubSession) {
    signinPanel.hidden = false;
    status.textContent = initError
      ? (initError instanceof Error ? initError.message : 'Publication sign-in could not initialize.')
      : '';
    signinButton?.addEventListener('click', async () => {
      const identifier = identifierInput?.value.trim() || '';
      if (!identifier) {
        status.textContent = 'Enter your handle or DID first.';
        return;
      }
      signinButton.disabled = true;
      status.textContent = 'Redirecting to your account provider…';
      try {
        await publicationClient!.signInRedirect(identifier as Parameters<BrowserOAuthClient['signInRedirect']>[0], { scope: createClientScope });
      } catch (error) {
        signinButton.disabled = false;
        status.textContent = errorMessage(error);
      }
    });
    return;
  }

  signinPanel.hidden = true;
  form.hidden = false;
  status.textContent = '';

  switchButton?.addEventListener('click', async () => {
    await pubSession!.signOut().catch(() => { /* Local sign-out is what matters. */ });
    window.location.reload();
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const activeSession = pubSession;
    if (!activeSession) return;
    submitButton.disabled = true;
    status.textContent = 'Creating your publication…';
    result.hidden = true;
    try {
      const name = nameInput.value.trim();
      if (!name) throw new Error('Give your publication a name.');
      const description = descriptionInput?.value.trim() || '';
      const pageWidth = Math.min(2000, Math.max(320, parseInt(widthInput?.value || '', 10) || 768));

      // The publication URL keys on the account's handle — that's how the site
      // mounts it under /author/{handle}.
      let handle: string = activeSession.did;
      try {
        const profileResponse = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(activeSession.did)}`);
        if (profileResponse.ok) {
          const profile = await profileResponse.json() as { handle?: unknown };
          if (typeof profile.handle === 'string' && profile.handle) handle = profile.handle;
        }
      } catch { /* A DID path works as a fallback — author pages resolve DIDs. */ }

      let iconBlob: unknown;
      const iconFile = iconInput?.files?.[0];
      if (iconFile) {
        const upload = await activeSession.fetchHandler('/xrpc/com.atproto.repo.uploadBlob', {
          method: 'POST',
          headers: { 'Content-Type': iconFile.type || 'application/octet-stream' },
          body: iconFile,
        });
        const uploadPayload = await upload.json().catch(() => null) as { blob?: unknown; error?: string; message?: string } | null;
        if (!upload.ok || !uploadPayload?.blob) {
          throw new Error([uploadPayload?.error, uploadPayload?.message].filter(Boolean).join(': ')
            || `Icon upload failed (${upload.status}).`);
        }
        iconBlob = uploadPayload.blob;
      }

      const color = (key: string) => hexToRgb(
        page.querySelector<HTMLInputElement>(`[data-pub-color="${key}"]`)?.value || '',
      );
      const accent = color('accent');
      const accentForeground = color('accentForeground');
      const background = color('background');
      const foreground = color('foreground');
      const rgb = (type: string, value?: { r: number; g: number; b: number }) => value
        ? { $type: type, ...value }
        : undefined;

      const record: Record<string, unknown> = {
        $type: 'site.standard.publication',
        name,
        url: `https://coffeencode.cc/author/${encodeURIComponent(handle)}`,
        ...(description ? { description } : {}),
        ...(iconBlob ? { icon: iconBlob } : {}),
        ...(accent && accentForeground && background && foreground
          ? {
            basicTheme: {
              $type: 'site.standard.theme.basic',
              accent: rgb('site.standard.theme.color#rgb', accent),
              accentForeground: rgb('site.standard.theme.color#rgb', accentForeground),
              background: rgb('site.standard.theme.color#rgb', background),
              foreground: rgb('site.standard.theme.color#rgb', foreground),
            },
            theme: {
              $type: 'pub.leaflet.publication#theme',
              accentBackground: rgb('pub.leaflet.theme.color#rgb', accent),
              accentText: rgb('pub.leaflet.theme.color#rgb', accentForeground),
              backgroundColor: rgb('pub.leaflet.theme.color#rgb', background),
              primary: rgb('pub.leaflet.theme.color#rgb', foreground),
              bodyFont: 'source-sans',
              headingFont: 'lora',
              pageBackground: { $type: 'pub.leaflet.theme.color#rgba', a: 100, b: 0, g: 0, r: 255 },
              pageWidth,
              showPageBackground: false,
            },
          }
          : {}),
        preferences: {
          prevNextDirection: 'rtl',
          showComments: true,
          showFirstLast: false,
          showInDiscover: true,
          showMentions: true,
          showPrevNext: true,
          showRecommends: true,
        },
      };

      const response = await activeSession.fetchHandler('/xrpc/com.atproto.repo.createRecord', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: activeSession.did, collection: 'site.standard.publication', record }),
      });
      const payload = await response.json().catch(() => null) as { uri?: unknown; error?: string; message?: string } | null;
      if (!response.ok || typeof payload?.uri !== 'string') {
        throw new Error([payload?.error, payload?.message].filter(Boolean).join(': ')
          || `The account provider did not create the record (${response.status}).`);
      }
      const uri = payload.uri;
      status.textContent = 'Publication created.';
      const isOwner = activeSession.did === SITE_OWNER_DID;
      result.innerHTML = `<strong>Publication URI</strong><br><code>${draftEscapeHtml(uri)}</code><br>`
        + `Paste this into the <strong>Publication</strong> field in your draft's document settings to publish under it. `
        + (isOwner
          ? 'It is already a site publication — the site discovers it automatically.'
          : 'The site lists it once the owner adds the URI under <em>Publications on Coffee &amp; Code</em> below. ')
        + `<a href="https://pdsls.dev/${draftEscapeHtml(uri)}" target="_blank" rel="noopener">View on PDSls <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a> · `
        + `<a href="/account/author/draft">Open your drafts <i class="fa-solid fa-arrow-right" aria-hidden="true"></i></a>`;
      result.hidden = false;
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : 'The publication could not be created.';
    } finally {
      submitButton.disabled = false;
    }
  });
}
