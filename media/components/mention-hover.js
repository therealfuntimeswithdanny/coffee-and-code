// Profile hover cards for mentions. Auto-installs on the document for links to
// /user/<handle-or-did> and any [data-mention-did] anchor; sequoia-comments also
// installs it inside its shadow root via installMentionHover(root).

const PROFILE_API = '/api/typeahead/profile';
const SHOW_DELAY_MS = 180;
const HIDE_DELAY_MS = 220;
const profileCache = new Map(); // actor -> Promise<profile | undefined>

function actorFromLink(link) {
  const did = link.dataset?.mentionDid;
  if (typeof did === 'string' && did.startsWith('did:')) return did;
  const href = link.getAttribute?.('href') || '';
  if (!href.startsWith('/user/')) return '';
  const id = decodeURIComponent(href.slice('/user/'.length).split('/')[0] || '');
  return id && !id.includes(' ') ? id : '';
}

function fetchProfile(actor) {
  if (!profileCache.has(actor)) {
    profileCache.set(actor, fetch(`${PROFILE_API}?actor=${encodeURIComponent(actor)}`)
      .then((response) => (response.ok ? response.json() : undefined))
      .catch(() => undefined));
  }
  return profileCache.get(actor);
}

function installMentionHover(root) {
  if (root.dataset?.ccMentionHover === '1') return;
  if (root.dataset) root.dataset.ccMentionHover = '1';
  let card;
  let showTimer;
  let hideTimer;
  let activeLink;

  const removeCard = () => {
    clearTimeout(showTimer);
    card?.remove();
    card = undefined;
    activeLink = undefined;
  };
  const scheduleHide = () => {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(removeCard, HIDE_DELAY_MS);
  };
  const cancelHide = () => clearTimeout(hideTimer);

  const openFor = (link) => {
    const actor = actorFromLink(link);
    if (!actor) return;
    activeLink = link;
    void fetchProfile(actor).then((profile) => {
      if (activeLink !== link || !profile) return;
      card?.remove();
      card = document.createElement('div');
      card.className = 'mention-card';
      card.setAttribute('role', 'tooltip');
      if (typeof profile.avatar === 'string' && profile.avatar.startsWith('https://')) {
        const img = document.createElement('img');
        img.className = 'mention-card__avatar';
        img.src = profile.avatar;
        img.alt = '';
        img.loading = 'lazy';
        card.append(img);
      } else {
        const empty = document.createElement('span');
        empty.className = 'mention-card__avatar mention-card__avatar--empty';
        card.append(empty);
      }
      const body = document.createElement('span');
      body.className = 'mention-card__body';
      const name = document.createElement('strong');
      name.textContent = profile.displayName || profile.handle || actor;
      const handle = document.createElement('span');
      handle.className = 'mention-card__handle';
      handle.textContent = `@${profile.handle || actor}`;
      body.append(name, handle);
      if (typeof profile.description === 'string' && profile.description.trim()) {
        const bio = document.createElement('span');
        bio.className = 'mention-card__bio';
        bio.textContent = profile.description;
        body.append(bio);
      }
      card.append(body);
      const view = document.createElement('a');
      view.className = 'mention-card__view';
      view.href = `/user/${encodeURIComponent(profile.did || actor)}`;
      view.textContent = 'View profile';
      card.append(view);
      document.body.append(card);
      const rect = link.getBoundingClientRect();
      const top = rect.bottom + window.scrollY + 8;
      const left = Math.max(12, Math.min(rect.left + window.scrollX, window.scrollX + window.innerWidth - card.offsetWidth - 12));
      card.style.top = `${top}px`;
      card.style.left = `${left}px`;
      card.addEventListener('mouseenter', cancelHide);
      card.addEventListener('mouseleave', scheduleHide);
    });
  };

  root.addEventListener('mouseover', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a') : null;
    if (!link || !actorFromLink(link)) return;
    clearTimeout(hideTimer);
    if (activeLink === link) return;
    clearTimeout(showTimer);
    showTimer = setTimeout(() => openFor(link), SHOW_DELAY_MS);
  });
  root.addEventListener('mouseout', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a') : null;
    if (link && link === activeLink) scheduleHide();
  });
  root.addEventListener('focusin', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a') : null;
    if (!link || !actorFromLink(link)) return;
    clearTimeout(hideTimer);
    clearTimeout(showTimer);
    openFor(link);
  });
  root.addEventListener('focusout', scheduleHide);
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') removeCard(); });
}

if (typeof document !== 'undefined') installMentionHover(document);
export { installMentionHover, fetchProfile };
