import {
  accountPage,
  errorMessage,
  listGraphFollows,
  listSiteAuthors,
  listTagFollows,
  requireSession,
  session,
  siteApiFetch,
  type GraphFollowRecord,
  type SiteAuthor,
} from '../atproto-auth';

type EmailAddressEntry = { address: string; verified: boolean; account: boolean; tags?: string[]; authors?: string[] };
type EmailSettingsResponse = {
  enabled: boolean;
  frequency?: 'instant' | 'daily' | 'weekly';
  emails: EmailAddressEntry[];
  verificationSent?: boolean;
  alreadyVerified?: boolean;
};

// Collapsible per-address routing editor: checkboxes built from the account's
// followed tags and authors; leaving everything unchecked means the address
// receives every story.
function buildEmailFilters(
  entry: EmailAddressEntry,
  did: string,
  renderEmails: (settings: EmailSettingsResponse) => void,
  status: HTMLElement,
) {
  const filters = document.createElement('details');
  filters.className = 'account-email__filters';
  const filterSummary = document.createElement('summary');
  const activeFilters = (entry.tags?.length || 0) + (entry.authors?.length || 0);
  filterSummary.textContent = activeFilters ? `Filters (${activeFilters})` : 'Filters — all stories';
  const options = document.createElement('div');
  options.className = 'account-email__filter-options';
  const optionsStatus = document.createElement('p');
  optionsStatus.className = 'account-email__filters-status';
  const saveFilters = document.createElement('button');
  saveFilters.type = 'button';
  saveFilters.className = 'auth-signout';
  saveFilters.hidden = true;
  saveFilters.innerHTML = '<i class="fa-solid fa-check" aria-hidden="true"></i> Save filters';
  const filtersStatus = document.createElement('small');
  filters.append(filterSummary, options, optionsStatus, saveFilters, filtersStatus);

  const selectedTags = new Set((entry.tags || []).map((tag) => tag.toLowerCase()));
  const selectedAuthors = new Set((entry.authors || []).map((author) => author.toLowerCase()));
  let optionsLoaded = false;

  const option = (value: string, label: string, checked: boolean, hint?: string) => {
    const wrapper = document.createElement('label');
    wrapper.className = 'account-email__option';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = value;
    input.checked = checked;
    const text = document.createElement('span');
    text.textContent = label;
    wrapper.append(input, text);
    if (hint) wrapper.title = hint;
    return wrapper;
  };

  filters.addEventListener('toggle', async () => {
    if (!filters.open || optionsLoaded) return;
    optionsLoaded = true;
    optionsStatus.textContent = 'Loading your follows…';
    try {
      const [tagRecords, followRecords, siteAuthors] = await Promise.all([
        listTagFollows(did),
        listGraphFollows(did).catch(() => [] as GraphFollowRecord[]),
        listSiteAuthors().catch(() => new Map<string, SiteAuthor>()),
      ]);
      if (session?.did !== did) return;
      const followedAuthors = [...new Map(followRecords
        .map((record) => siteAuthors.get(record.subject.toLowerCase()))
        .filter((author): author is SiteAuthor => Boolean(author))
        .map((author) => [author.did.toLowerCase(), author])).values()]
        .sort((a, b) => a.displayName.localeCompare(b.displayName));

      options.replaceChildren();
      const tagGroup = document.createElement('div');
      tagGroup.className = 'account-email__filter-group';
      tagGroup.append(Object.assign(document.createElement('p'), { className: 'account-email__filter-heading', textContent: 'Tags you follow' }));
      const tagOptions = document.createElement('div');
      tagOptions.className = 'account-email__options';
      const knownTags = new Set(tagRecords.map((record) => record.tag.toLowerCase()));
      tagRecords
        .slice()
        .sort((a, b) => a.tag.localeCompare(b.tag))
        .forEach((record) => tagOptions.append(option(record.tag, record.tag, selectedTags.has(record.tag.toLowerCase()))));
      // Keep any saved filters that are no longer followed visible and checked.
      selectedTags.forEach((tag) => {
        if (!knownTags.has(tag)) tagOptions.append(option(tag, tag, true, 'Saved filter you no longer follow'));
      });
      tagGroup.append(tagOptions);
      if (!tagOptions.children.length) {
        tagGroup.append(Object.assign(document.createElement('p'), {
          className: 'account-email__filters-status',
          textContent: 'You do not follow any tags yet.',
        }));
      }

      const authorGroup = document.createElement('div');
      authorGroup.className = 'account-email__filter-group';
      authorGroup.append(Object.assign(document.createElement('p'), { className: 'account-email__filter-heading', textContent: 'Authors you follow' }));
      const authorOptions = document.createElement('div');
      authorOptions.className = 'account-email__options';
      const knownAuthors = new Set(followedAuthors.map((author) => author.did.toLowerCase()));
      followedAuthors.forEach((author) => authorOptions.append(
        option(author.did, `${author.displayName} (@${author.handle})`, selectedAuthors.has(author.did.toLowerCase()) || selectedAuthors.has(author.handle.toLowerCase())),
      ));
      selectedAuthors.forEach((author) => {
        if (!knownAuthors.has(author)) authorOptions.append(option(author, author, true, 'Saved filter you no longer follow'));
      });
      authorGroup.append(authorOptions);
      if (!authorOptions.children.length) {
        authorGroup.append(Object.assign(document.createElement('p'), {
          className: 'account-email__filters-status',
          textContent: 'You do not follow any authors yet.',
        }));
      }

      options.append(tagGroup, authorGroup);
      optionsStatus.textContent = 'Leave everything unchecked to receive all stories at this address.';
      saveFilters.hidden = false;
    } catch (error) {
      optionsLoaded = false;
      optionsStatus.textContent = errorMessage(error);
    }
  });

  saveFilters.addEventListener('click', async () => {
    saveFilters.disabled = true;
    filtersStatus.textContent = 'Saving filters…';
    const checked = (group: number) => {
      const container = options.children[group];
      return container
        ? [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked')].map((input) => input.value)
        : [];
    };
    try {
      const response = await siteApiFetch('/api/email/addresses', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ did, email: entry.address, tags: checked(0), authors: checked(1) }),
      });
      const result = await response.json() as EmailSettingsResponse & { error?: string };
      if (!response.ok) throw new Error(result.error || 'Could not save your filters.');
      if (session?.did !== did) return;
      renderEmails(result);
      status.textContent = `Filters updated for ${entry.address}.`;
    } catch (error) {
      filtersStatus.textContent = errorMessage(error);
      saveFilters.disabled = false;
    }
  });
  return filters;
}

type EmailRouteSource = { kind: 'tag' | 'author'; value: string; label: string; stale?: boolean };

// The /account/email routing matrix: followed tags and authors down the left,
// addresses across the top. Checking a cell routes that source to that
// address. An address in "All stories" mode has empty filters and receives
// everything; "Selected sources only" narrows it to its checked rows.
export async function loadEmailRouting(did: string) {
  const container = accountPage?.querySelector<HTMLElement>('[data-email-routing]');
  const status = accountPage?.querySelector<HTMLElement>('[data-email-routing-status]');
  const saveButton = accountPage?.querySelector<HTMLButtonElement>('[data-email-routing-save]');
  if (!container || !status || !saveButton) return;

  let settings: EmailSettingsResponse;
  let sources: EmailRouteSource[];
  try {
    const [settingsResponse, tagRecords, followRecords, siteAuthors] = await Promise.all([
      siteApiFetch(`/api/email/settings?did=${encodeURIComponent(did)}`, { cache: 'no-store' }),
      listTagFollows(did),
      listGraphFollows(did).catch(() => [] as GraphFollowRecord[]),
      listSiteAuthors().catch(() => new Map<string, SiteAuthor>()),
    ]);
    if (!settingsResponse.ok) throw new Error(`Could not load your email settings (${settingsResponse.status}).`);
    settings = await settingsResponse.json() as EmailSettingsResponse;
    if (session?.did !== did) return;

    const tags = new Map<string, EmailRouteSource>();
    tagRecords.forEach((record) => tags.set(record.tag.toLowerCase(), { kind: 'tag', value: record.tag, label: `#${record.tag}` }));
    const authors = new Map<string, EmailRouteSource>();
    followRecords.forEach((record) => {
      const author = siteAuthors.get(record.subject.toLowerCase());
      if (!author) return;
      authors.set(author.did.toLowerCase(), {
        kind: 'author', value: author.did, label: `${author.displayName} (@${author.handle})`,
      });
    });
    // Keep sources saved in a filter but no longer followed so they can be
    // unchecked instead of silently disappearing.
    settings.emails.forEach((entry) => {
      (entry.tags || []).forEach((tag) => {
        if (!tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), { kind: 'tag', value: tag, label: `#${tag}`, stale: true });
      });
      (entry.authors || []).forEach((author) => {
        const key = author.toLowerCase();
        if (!authors.has(key)) authors.set(key, { kind: 'author', value: author, label: author, stale: true });
      });
    });
    sources = [...tags.values(), ...authors.values()];
  } catch (error) {
    status.textContent = errorMessage(error);
    return;
  }

  if (!settings.emails.length) {
    status.textContent = 'Add an email address above, then choose where each kind of story goes.';
    return;
  }
  if (!sources.length) {
    status.textContent = 'You are not following any tags or authors yet, so every address gets every story. Follow some, then come back to route them.';
    return;
  }

  const selectedFor = (entry: EmailAddressEntry) => {
    const tags = new Set((entry.tags || []).map((tag) => tag.toLowerCase()));
    const authors = new Set((entry.authors || []).map((author) => author.toLowerCase()));
    return (source: EmailRouteSource) => (source.kind === 'tag' ? tags : authors).has(source.value.toLowerCase());
  };
  const receivesAll = (entry: EmailAddressEntry) => !(entry.tags?.length || entry.authors?.length);

  const table = document.createElement('table');
  table.className = 'email-routing__table';
  const head = document.createElement('thead');
  const headRow = document.createElement('tr');
  headRow.append(Object.assign(document.createElement('th'), { scope: 'col', textContent: 'Stories about…' }));
  const modeSelects: HTMLSelectElement[] = [];
  settings.emails.forEach((entry) => {
    const th = document.createElement('th');
    th.scope = 'col';
    const name = document.createElement('span');
    name.className = 'email-routing__address';
    name.textContent = entry.address;
    th.append(name);
    if (!entry.verified) {
      const badge = document.createElement('small');
      badge.className = 'email-routing__badge';
      badge.textContent = 'unconfirmed';
      th.append(badge);
    }
    const select = document.createElement('select');
    select.className = 'email-routing__mode';
    select.setAttribute('aria-label', `What ${entry.address} receives`);
    [['all', 'All stories'], ['custom', 'Only selected']].forEach(([value, label]) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      select.append(option);
    });
    select.value = receivesAll(entry) ? 'all' : 'custom';
    modeSelects.push(select);
    th.append(select);
    headRow.append(th);
  });
  head.append(headRow);
  table.append(head);

  const body = document.createElement('tbody');
  const tagSources = sources.filter((source) => source.kind === 'tag');
  const authorSources = sources.filter((source) => source.kind === 'author');
  const groupHeader = (label: string) => {
    const row = document.createElement('tr');
    row.className = 'email-routing__group';
    const cell = document.createElement('th');
    cell.colSpan = settings.emails.length + 1;
    cell.scope = 'rowgroup';
    cell.textContent = label;
    row.append(cell);
    body.append(row);
  };
  const sourceRow = (source: EmailRouteSource) => {
    const row = document.createElement('tr');
    const label = document.createElement('th');
    label.scope = 'row';
    label.textContent = source.label;
    if (source.stale) {
      label.title = 'Saved route for something you no longer follow';
      const stale = document.createElement('small');
      stale.className = 'email-routing__badge';
      stale.textContent = 'no longer followed';
      label.append(document.createTextNode(' '), stale);
    }
    row.append(label);
    settings.emails.forEach((entry) => {
      const cell = document.createElement('td');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.emailRoutingAddress = entry.address;
      input.dataset.emailRoutingKind = source.kind;
      input.dataset.emailRoutingValue = source.value;
      input.checked = receivesAll(entry) || selectedFor(entry)(source);
      input.disabled = receivesAll(entry);
      input.setAttribute('aria-label', `Send stories about ${source.label} to ${entry.address}`);
      cell.append(input);
      row.append(cell);
    });
    body.append(row);
  };
  if (tagSources.length) { groupHeader('Tags you follow'); tagSources.forEach(sourceRow); }
  if (authorSources.length) { groupHeader('Authors you follow'); authorSources.forEach(sourceRow); }
  table.append(body);
  container.replaceChildren(table);

  modeSelects.forEach((select, column) => {
    select.addEventListener('change', () => {
      const all = select.value === 'all';
      const entry = settings.emails[column];
      const selected = selectedFor(entry);
      table.querySelectorAll<HTMLInputElement>(`input[data-email-routing-address="${CSS.escape(entry.address)}"]`)
        .forEach((input) => {
          input.disabled = all;
          input.checked = all || selected({
            kind: input.dataset.emailRoutingKind === 'tag' ? 'tag' : 'author',
            value: input.dataset.emailRoutingValue || '',
            label: '',
          });
        });
      status.textContent = all
        ? `${entry.address} will receive every story.`
        : `${entry.address} will only receive the sources checked below. Save routing to apply.`;
    });
  });
  container.hidden = false;
  saveButton.hidden = false;
  status.textContent = 'Check where each tag and author should be delivered, then save. Columns on “All stories” receive everything regardless of the checks.';
  saveButton.onclick = async () => {
    saveButton.disabled = true;
    status.textContent = 'Saving your routing…';
    try {
      for (let column = 0; column < settings.emails.length; column += 1) {
        const entry = settings.emails[column];
        const all = modeSelects[column].value === 'all';
        const tags: string[] = [];
        const authors: string[] = [];
        if (!all) {
          table.querySelectorAll<HTMLInputElement>(`input[data-email-routing-address="${CSS.escape(entry.address)}"]:checked`)
            .forEach((input) => {
              if (input.dataset.emailRoutingKind === 'tag') tags.push(input.dataset.emailRoutingValue || '');
              else if (input.dataset.emailRoutingKind === 'author') authors.push(input.dataset.emailRoutingValue || '');
            });
        }
        const response = await siteApiFetch('/api/email/addresses', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ did, email: entry.address, tags, authors }),
        });
        const result = await response.json() as EmailSettingsResponse & { error?: string };
        if (!response.ok) throw new Error(result.error || `Could not save the route for ${entry.address}.`);
        if (session?.did !== did) return;
        settings = result;
      }
      status.textContent = 'Routing saved. Stories will be delivered where you selected.';
      saveButton.disabled = false;
      await loadEmailRouting(did);
    } catch (error) {
      status.textContent = errorMessage(error);
      saveButton.disabled = false;
    }
  };
}

// --- Browser push notifications (Web Push) -------------------------------------
// Which events push at all is a user-level setting in cc.coffeencode.preferences
// (see the Notifications panel); this section only manages the per-browser
// subscription.

function vapidKeyToBytes(value: string) {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function loadPushSettings(did: string) {
  if (!accountPage) return;
  const section = accountPage.querySelector<HTMLElement>('[data-push-settings]');
  const status = accountPage.querySelector<HTMLElement>('[data-push-status]');
  const toggle = accountPage.querySelector<HTMLInputElement>('[data-push-enabled]');
  if (!section || !status || !toggle) return;

  const setStatus = (message: string) => { status.textContent = message; };

  if (!window.isSecureContext || !('serviceWorker' in navigator) || !('PushManager' in window) || typeof Notification === 'undefined') {
    setStatus('This browser can’t receive push notifications.');
    return;
  }

  let registration: ServiceWorkerRegistration;
  try {
    registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  } catch {
    setStatus('Notifications could not start in this browser.');
    return;
  }
  if (session?.did !== did) return;
  section.hidden = false;

  const registerSubscription = async (subscription: PushSubscription) => {
    const keys = subscription.toJSON().keys;
    const response = await siteApiFetch('/api/push/web/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ did, endpoint: subscription.endpoint, keys }),
    });
    if (!response.ok) throw new Error('Could not save this browser’s subscription.');
  };

  // Reflect the subscription this browser already holds, healing any drift
  // (KV record lost, or a different account now signed in).
  const existing = await registration.pushManager.getSubscription().catch(() => null);
  toggle.checked = Boolean(existing) && Notification.permission === 'granted';
  if (existing) {
    try {
      const infoResponse = await siteApiFetch(`/api/push/web/subscription?endpoint=${encodeURIComponent(existing.endpoint)}`, { cache: 'no-store' });
      const info = infoResponse.ok ? await infoResponse.json() as { subscribed?: boolean; did?: string } : null;
      if (session?.did !== did) return;
      if (!info?.subscribed || info.did !== did) await registerSubscription(existing);
    } catch (error) {
      setStatus(errorMessage(error));
    }
  } else if (Notification.permission === 'denied') {
    setStatus('Notifications are blocked in this browser. Allow them in the browser’s site settings to turn them on.');
  }

  if (section.dataset.pushBound !== '1') {
    section.dataset.pushBound = '1';
    toggle.addEventListener('change', async () => {
      const activeDid = session?.did;
      if (!activeDid) { toggle.checked = false; return; }
      toggle.disabled = true;
      try {
        if (toggle.checked) {
          setStatus('Turning on notifications…');
          const keyResponse = await fetch('/api/push/web/key', { cache: 'no-store' });
          if (!keyResponse.ok) throw new Error('Browser notifications are not configured on this site.');
          const { publicKey } = await keyResponse.json() as { publicKey?: string };
          if (!publicKey) throw new Error('Browser notifications are not configured on this site.');
          const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
          if (permission !== 'granted') {
            throw new Error('Notifications were not allowed. Allow them in the browser’s site settings, then try again.');
          }
          let subscription = await registration.pushManager.getSubscription();
          if (!subscription) {
            subscription = await registration.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: vapidKeyToBytes(publicKey) as BufferSource,
            });
          }
          await registerSubscription(subscription);
          if (session?.did !== activeDid) return;
          setStatus('Notifications are on for this browser.');
        } else {
          setStatus('Turning off notifications…');
          const subscription = await registration.pushManager.getSubscription();
          if (subscription) {
            await siteApiFetch('/api/push/web/unregister', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ endpoint: subscription.endpoint }),
            }).catch(() => {});
            await subscription.unsubscribe().catch(() => {});
          }
          setStatus('Notifications are off for this browser.');
        }
      } catch (error) {
        toggle.checked = false;
        if (session?.did === activeDid) setStatus(errorMessage(error));
      } finally {
        toggle.disabled = false;
      }
    });
  }
  if (!status.textContent) {
    setStatus(toggle.checked
      ? 'Notifications are on for this browser.'
      : 'Notifications are off for this browser.');
  }
}

export async function loadEmailSettings(did: string) {
  if (!accountPage) return;
  const section = accountPage.querySelector<HTMLElement>('[data-email-settings]');
  const status = accountPage.querySelector<HTMLElement>('[data-email-status]');
  const list = accountPage.querySelector<HTMLElement>('[data-email-list]');
  const form = accountPage.querySelector<HTMLFormElement>('[data-email-form]');
  const toggle = accountPage.querySelector<HTMLInputElement>('[data-email-enabled]');
  const accountButton = accountPage.querySelector<HTMLButtonElement>('[data-email-account-button]');
  const frequencyField = accountPage.querySelector<HTMLElement>('[data-email-frequency]');
  if (!section || !status || !list || !form || !toggle || !accountButton) return;

  const renderEmails = (settings: EmailSettingsResponse) => {
    toggle.checked = settings.enabled;
    frequencyField?.querySelectorAll<HTMLInputElement>('input[name="email-frequency"]').forEach((input) => {
      input.checked = input.value === (settings.frequency || 'instant');
    });
    list.replaceChildren();
    settings.emails.forEach((entry) => {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.textContent = entry.address;
      const badge = document.createElement('small');
      badge.textContent = entry.verified
        ? (entry.account ? 'account email' : 'verified')
        : 'pending confirmation';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'auth-signout';
      remove.innerHTML = '<i class="fa-solid fa-trash" aria-hidden="true"></i> Remove';
      const resend = !entry.verified ? document.createElement('button') : null;
      if (resend) {
        resend.type = 'button';
        resend.className = 'auth-signout';
        resend.innerHTML = '<i class="fa-solid fa-paper-plane" aria-hidden="true"></i> Resend';
        resend.addEventListener('click', async () => {
          resend.disabled = true;
          status.textContent = `Resending the confirmation email to ${entry.address}…`;
          try {
            const response = await siteApiFetch('/api/email/addresses', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ did, email: entry.address }),
            });
            const result = await response.json() as EmailSettingsResponse & { error?: string };
            if (!response.ok) throw new Error(result.error || `Could not resend to ${entry.address}.`);
            if (session?.did !== did) return;
            renderEmails(result);
            status.textContent = result.verificationSent
              ? `Confirmation email sent to ${entry.address}. Open the link in it to verify the address.`
              : `The confirmation email could not be sent right now. Try again shortly.`;
          } catch (error) {
            status.textContent = errorMessage(error);
            resend.disabled = false;
          }
        });
      }
      remove.addEventListener('click', async () => {
        remove.disabled = true;
        status.textContent = `Removing ${entry.address}…`;
        try {
          const response = await siteApiFetch('/api/email/addresses', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ did, email: entry.address }),
          });
          const result = await response.json() as EmailSettingsResponse & { error?: string };
          if (!response.ok) throw new Error(result.error || `Could not remove ${entry.address}.`);
          if (session?.did !== did) return;
          renderEmails(result);
          status.textContent = `Removed ${entry.address}.`;
        } catch (error) {
          status.textContent = errorMessage(error);
          remove.disabled = false;
        }
      });
      const filters = buildEmailFilters(entry, did, renderEmails, status);
      item.append(label, badge, ...(resend ? [resend] : []), remove, filters);
      list.append(item);
    });
  };

  try {
    const response = await siteApiFetch(`/api/email/settings?did=${encodeURIComponent(did)}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Could not load your email settings (${response.status}).`);
    const settings = await response.json() as EmailSettingsResponse;
    if (session?.did !== did) return;
    renderEmails(settings);
    section.hidden = false;
    status.textContent = settings.emails.length
      ? ''
      : 'Add an email address to get new stories in your inbox.';
  } catch (error) {
    status.textContent = errorMessage(error);
    return;
  }

  // The account's own email comes from its PDS session (granted by the
  // transition:email scope). The site still sends its own confirmation link,
  // because a PDS session proves account control, not control of arbitrary
  // client-supplied email data. When the session predates the scope the button
  // simply stays hidden.
  void requireSession().fetchHandler('/xrpc/com.atproto.server.getSession')
    .then(async (response) => {
      if (!response.ok) return;
      const result = await response.json() as { email?: unknown; emailConfirmed?: unknown };
      if (session?.did !== did || typeof result.email !== 'string' || !result.email) return;
      const accountEmail = result.email;
      const confirmedOnPds = result.emailConfirmed === true;
      accountButton.hidden = false;
      const emailIcon = document.createElement('i');
      emailIcon.className = 'fa-solid fa-at';
      emailIcon.setAttribute('aria-hidden', 'true');
      accountButton.replaceChildren(emailIcon, document.createTextNode(` Add ${accountEmail} (confirmation email required)`));
      accountButton.addEventListener('click', async () => {
        accountButton.disabled = true;
        status.textContent = `Adding ${accountEmail}…`;
        try {
          const addResponse = await siteApiFetch(confirmedOnPds ? '/api/email/account-email' : '/api/email/addresses', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ did, email: accountEmail }),
          });
          const payload = await addResponse.json() as EmailSettingsResponse & {
            error?: string; verificationSent?: boolean; alreadyVerified?: boolean;
          };
          if (!addResponse.ok) throw new Error(payload.error || 'Could not add your account email.');
          if (session?.did !== did) return;
          renderEmails(payload);
          status.textContent = payload.alreadyVerified
            ? `${accountEmail} is already verified.`
            : payload.verificationSent
              ? `Confirmation email sent to ${accountEmail}. Open the link in it to verify the address.`
              : `${accountEmail} was saved, but the confirmation email could not be sent. Try again shortly.`;
          if (payload.alreadyVerified) accountButton.hidden = true;
          else accountButton.disabled = false;
        } catch (error) {
          status.textContent = errorMessage(error);
          accountButton.disabled = false;
        }
      });
    })
    .catch(() => { /* Account email unavailable; manual addresses still work. */ });

  toggle.addEventListener('change', async () => {
    const enabled = toggle.checked;
    toggle.disabled = true;
    status.textContent = enabled ? 'Turning email notifications on…' : 'Turning email notifications off…';
    try {
      const response = await siteApiFetch('/api/email/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ did, enabled }),
      });
      const result = await response.json() as EmailSettingsResponse & { error?: string };
      if (!response.ok) throw new Error(result.error || 'Could not update your email settings.');
      if (session?.did !== did) return;
      renderEmails(result);
      status.textContent = enabled
        ? (result.emails.some((entry) => entry.verified)
          ? 'Email notifications are on. New stories will arrive in your inbox.'
          : 'Email notifications are on. Confirm or add an email address below to receive them.')
        : 'Email notifications are off.';
    } catch (error) {
      status.textContent = errorMessage(error);
      toggle.checked = !enabled;
    } finally {
      toggle.disabled = false;
    }
  });

  frequencyField?.querySelectorAll<HTMLInputElement>('input[name="email-frequency"]').forEach((input) => {
    input.addEventListener('change', async () => {
      if (!input.checked) return;
      const frequency = input.value;
      input.disabled = true;
      status.textContent = 'Saving your delivery preference…';
      try {
        const response = await siteApiFetch('/api/email/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ did, frequency }),
        });
        const result = await response.json() as EmailSettingsResponse & { error?: string };
        if (!response.ok) throw new Error(result.error || 'Could not save your delivery preference.');
        if (session?.did !== did) return;
        renderEmails(result);
        status.textContent = frequency === 'instant'
          ? 'Emails will arrive as stories publish.'
          : `You'll get a ${frequency} brief in your inbox.`;
      } catch (error) {
        status.textContent = errorMessage(error);
      } finally {
        input.disabled = false;
      }
    });
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const input = form.elements.namedItem('email') as HTMLInputElement;
    const address = input.value.trim();
    if (!address) return;
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submit) submit.disabled = true;
    status.textContent = `Sending a confirmation email to ${address}…`;
    try {
      const response = await siteApiFetch('/api/email/addresses', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ did, email: address }),
      });
      const result = await response.json() as EmailSettingsResponse & { error?: string };
      if (!response.ok) throw new Error(result.error || 'Could not add that email address.');
      if (session?.did !== did) return;
      renderEmails(result);
      input.value = '';
      status.textContent = result.alreadyVerified
        ? `${address} is already verified.`
        : result.verificationSent
          ? `Confirmation email sent to ${address}. Open the link in it to verify the address.`
          : `${address} saved, but the confirmation email could not be sent. Try again shortly.`;
    } catch (error) {
      status.textContent = errorMessage(error);
    } finally {
      if (submit) submit.disabled = false;
    }
  });
}

