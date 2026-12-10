import { attachMentionComposer } from './mentions.js';

function forumAuth() {
  if (!window.coffeeAndCodeAuth) throw new Error('The sign-in service is still loading. Refresh and try again.');
  return window.coffeeAndCodeAuth;
}

// This module evaluates concurrently with the dynamically loaded auth module,
// so window.coffeeAndCodeAuth may not exist yet at eval time. Eval-time work
// (vote state, composer avatars, moderator controls) must wait for the
// coffee-and-code-auth-ready event instead of calling forumAuth() directly —
// otherwise an unlucky load order silently kills all forum enhancement.
// Resolves with undefined if auth never becomes available.
function whenForumAuth() {
  if (window.coffeeAndCodeAuth) return Promise.resolve(window.coffeeAndCodeAuth);
  return new Promise((resolve) => {
    const finish = () => resolve(window.coffeeAndCodeAuth);
    window.addEventListener('coffee-and-code-auth-ready', finish, { once: true });
    // The event normally fires even when the auth module fails to load, but
    // never leave eval-time promises dangling if it does not.
    setTimeout(finish, 10000);
  });
}

async function requireForumDid() {
  const did = await forumAuth().getDid();
  if (did) return did;
  const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  window.location.assign(`/auth?returnTo=${encodeURIComponent(returnTo)}`);
  throw new Error('Taking you to sign in before continuing.');
}

function forumStatus(container, message, isError = false) {
  let status = container.querySelector('[data-forum-status]');
  if (!status && isError) {
    status = document.createElement('p');
    status.className = 'forum-status';
    status.setAttribute('role', 'status');
    container.append(status);
  }
  if (!status) return;
  status.textContent = message;
  status.dataset.error = String(isError);
}

function enhanceComposer(form) {
  // Only the body textarea gets the mention typeahead (alt-text stays plain).
  const bodyField = form.querySelector('textarea[name="content"]');
  if (bodyField) attachMentionComposer(bodyField, { format: 'markdown' });
  form.querySelectorAll('textarea[data-autogrow]').forEach((el) => {
    const grow = () => {
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    };
    el.addEventListener('input', grow);
    grow();
  });

  const fileInput = form.querySelector('input[name="images"]');
  const attachments = form.querySelector('[data-attachments]');
  const altField = form.querySelector('[data-alt-field]');
  const count = form.querySelector('[data-image-count]');
  if (fileInput) {
    // Preview object URLs must be revoked when the selection changes — an
    // unrevoked URL keeps the whole image in memory until page unload.
    let previewUrls = [];
    fileInput.addEventListener('change', () => {
      previewUrls.forEach((objectUrl) => URL.revokeObjectURL(objectUrl));
      previewUrls = [];
      const files = Array.from(fileInput.files || []);
      if (attachments) {
        attachments.replaceChildren();
        attachments.hidden = !files.length;
        files.forEach((file) => {
          if (!file.type.startsWith('image/')) return;
          const img = document.createElement('img');
          const objectUrl = URL.createObjectURL(file);
          previewUrls.push(objectUrl);
          img.src = objectUrl;
          img.alt = '';
          attachments.append(img);
        });
      }
      if (altField) altField.hidden = !files.length;
      if (count) {
        count.hidden = !files.length;
        count.textContent = String(files.length);
      }
    });
  }

  const avatar = form.querySelector('[data-composer-avatar]');
  if (avatar && !avatar.dataset.filled) {
    avatar.dataset.filled = '1';
    void (async () => {
      try {
        const auth = await whenForumAuth();
        if (!auth) return;
        const did = await auth.getDid();
        if (!did) return;
        const response = await fetch(`https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`);
        if (!response.ok) return;
        const profile = await response.json();
        if (typeof profile?.avatar !== 'string') return;
        avatar.src = profile.avatar;
        avatar.hidden = false;
        avatar.nextElementSibling?.setAttribute('hidden', '');
      } catch {
        // Avatar is decorative; leave the placeholder.
      }
    })();
  }
}

document.querySelectorAll('[data-forum-post], [data-forum-reply]').forEach(enhanceComposer);

function forumImages(form, maximum) {
  const files = Array.from(form.querySelector('input[name="images"]')?.files || []);
  if (files.length > maximum) throw new Error(`Choose no more than ${maximum} images.`);
  const altText = form.querySelector('[name="imageAlts"]')?.value || '';
  const alts = altText.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  if (files.length !== alts.length) {
    throw new Error(files.length ? 'Provide one non-empty alt text line for each image.' : 'Remove the unused image alt text.');
  }
  return files.map((file, index) => ({ file, alt: alts[index] }));
}

function forumTags(form) {
  const tags = String(new FormData(form).get('tags') || '')
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
  const unique = [...new Set(tags.map((tag) => tag.toLowerCase()))];
  if (tags.length > 8 || unique.length !== tags.length || tags.some((tag) => tag.length > 32)) {
    throw new Error('Use up to eight unique tags, each no longer than 32 characters.');
  }
  return tags;
}

function showForumError(container, error) {
  const message = error instanceof Error ? error.message : 'The forum action could not be completed.';
  forumStatus(container, `${message} Sign in with an account that has the required permissions, then try again.`, true);
}

document.querySelectorAll('[data-forum-post]').forEach((form) => {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!(form instanceof HTMLFormElement)) return;
    const button = form.querySelector('button[type="submit"]');
    if (button) button.disabled = true;
    try {
      const data = new FormData(form);
      const images = forumImages(form, 10);
      await requireForumDid();
      await forumAuth().createForumPost(
        form.dataset.forumUri,
        String(data.get('title') || ''),
        String(data.get('content') || ''),
        forumTags(form),
        images,
      );
      forumStatus(form, 'Your post is published. Reloading…');
      window.location.reload();
    } catch (error) {
      showForumError(form, error);
      if (button) button.disabled = false;
    }
  });
});

function makeReplyForm(thread, parentUri, parentCid) {
  const form = document.createElement('form');
  form.className = 'forum-reply-form forum-composer-ui';
  form.dataset.forumReplyInline = '';
  form.dataset.parentUri = parentUri;
  form.dataset.parentCid = parentCid;
  form.innerHTML = `
    <p class="forum-status" data-forum-status role="status"></p>
    <div class="forum-composer-ui__card">
      <span class="forum-composer-ui__avatar"><img data-composer-avatar alt="" hidden><i class="fa-solid fa-user" data-composer-avatar-icon aria-hidden="true"></i></span>
      <div class="forum-composer-ui__body">
        <textarea name="content" rows="3" maxlength="30000" placeholder="Write a reply…" required aria-label="Reply" data-autogrow></textarea>
        <div class="forum-composer-ui__attachments" data-attachments hidden></div>
        <label class="forum-composer-ui__alts" data-alt-field hidden>Alt text — one line per image
          <textarea name="imageAlts" rows="2" placeholder="Describe each image for readers using assistive technology"></textarea>
        </label>
      </div>
    </div>
    <div class="forum-composer-ui__toolbar">
      <label class="forum-composer-ui__tool" title="Add images" aria-label="Add images">
        <i class="fa-regular fa-image" aria-hidden="true"></i>
        <input type="file" name="images" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>
        <span class="forum-composer-ui__count" data-image-count hidden></span>
      </label>
      <button type="submit" class="forum-composer-ui__post">Reply</button>
    </div>`;
  const threadUri = thread.dataset.rootUri;
  if (!threadUri) throw new Error('The thread root is missing.');
  enhanceComposer(form);
  return form;
}

document.querySelectorAll('[data-reply-to]').forEach((button) => {
  button.addEventListener('click', () => {
    const article = button.closest('.forum-reply');
    const thread = button.closest('[data-forum-thread]');
    if (!(article instanceof HTMLElement) || !(thread instanceof HTMLElement)) return;
    const existing = article.querySelector('[data-forum-reply-inline]');
    if (existing) {
      existing.remove();
      return;
    }
    const parentUri = button.dataset.replyTo;
    const parentCid = button.dataset.replyCid;
    if (!parentUri || !parentCid) return;
    const form = makeReplyForm(thread, parentUri, parentCid);
    button.insertAdjacentElement('afterend', form);
    form.querySelector('textarea[name="content"]')?.focus();
  });
});

document.querySelectorAll('[data-forum-reply]').forEach((form) => {
  form.addEventListener('submit', (event) => submitForumReply(event, form));
});

document.addEventListener('submit', (event) => {
  const form = event.target;
  if (form instanceof HTMLFormElement && form.matches('[data-forum-reply-inline]')) {
    void submitForumReply(event, form);
  }
});

async function submitForumReply(event, form) {
  event.preventDefault();
  const thread = form.closest('[data-forum-thread]');
  if (!(thread instanceof HTMLElement)) return;
  const button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = true;
  try {
    const data = new FormData(form);
    const images = forumImages(form, 4);
    const root = { uri: thread.dataset.rootUri, cid: thread.dataset.rootCid };
    const parent = form.dataset.parentUri
      ? { uri: form.dataset.parentUri, cid: form.dataset.parentCid }
      : root;
    if (!root.uri || !root.cid || !parent.uri || !parent.cid) {
      throw new Error('The reply target could not be validated. Reload the discussion and try again.');
    }
    await requireForumDid();
    await forumAuth().createForumReply(root, parent, String(data.get('content') || ''), images);
    forumStatus(form, 'Your reply is published. Reloading…');
    window.location.reload();
  } catch (error) {
    showForumError(form, error);
    if (button) button.disabled = false;
  }
}

const voteContainers = Array.from(document.querySelectorAll('[data-forum-vote]'));
void (async () => {
  const auth = await whenForumAuth();
  if (!auth) return;
  const did = await auth.getDid();
  if (!did) return;
  const subjectUris = voteContainers.map((container) => container.dataset.subjectUri).filter(Boolean);
  const currentVotes = await auth.getForumVotes(subjectUris);
  for (const container of voteContainers) {
    const current = currentVotes[container.dataset.subjectUri];
    container.querySelectorAll('[data-vote]').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.vote === current));
    });
  }
})().catch((error) => console.error('Could not load forum vote state:', error));

voteContainers.forEach((container) => {
  const subjectUri = container.dataset.subjectUri;
  const subjectCid = container.dataset.subjectCid;
  if (!subjectUri || !subjectCid) return;
  const buttons = Array.from(container.querySelectorAll('[data-vote]'));
  buttons.forEach((button) => {
    button.addEventListener('click', async () => {
      const direction = button.dataset.vote;
      if (direction !== 'up' && direction !== 'down') return;
      const score = container.querySelector('[data-vote-score]');
      const previous = buttons.find((item) => item.getAttribute('aria-pressed') === 'true')?.dataset.vote;
      const next = previous === direction ? undefined : direction;
      buttons.forEach((item) => { item.disabled = true; });
      try {
        await requireForumDid();
        await forumAuth().setForumVote({ uri: subjectUri, cid: subjectCid }, next);
        buttons.forEach((item) => item.setAttribute('aria-pressed', String(item.dataset.vote === next)));
        if (score) {
          const change = (next === 'up' ? 1 : next === 'down' ? -1 : 0)
            - (previous === 'up' ? 1 : previous === 'down' ? -1 : 0);
          score.textContent = String((Number(score.textContent) || 0) + change);
        }
      } catch (error) {
        showForumError(container.closest('article') || container, error);
      } finally {
        buttons.forEach((item) => { item.disabled = false; });
      }
    });
  });
});

document.querySelectorAll('[data-forum-moderation]').forEach((controls) => {
  const moderators = (controls.dataset.moderators || '').split(',').map((did) => did.toLowerCase());
  void (async () => {
    const auth = await whenForumAuth();
    if (!auth) return;
    const did = await auth.getDid();
    if (did && moderators.includes(did.toLowerCase())) controls.classList.add('is-visible');
  })().catch((error) => console.error('Could not check forum moderator permissions:', error));
  controls.querySelectorAll('[data-moderation-action]').forEach((button) => {
    button.addEventListener('click', async () => {
      const requestedAction = button.dataset.moderationAction;
      const actions = {
        pin: controls.dataset.pinned === 'true' ? 'unpin' : 'pin',
        lock: controls.dataset.locked === 'true' ? 'unlock' : 'lock',
        hide: controls.dataset.hidden === 'true' ? 'unhide' : 'hide',
        remove: 'remove',
      };
      const action = actions[requestedAction];
      const forumUri = controls.dataset.forumUri;
      const subjectUri = controls.dataset.subjectUri;
      const subjectCid = controls.dataset.subjectCid;
      if (!action || !forumUri || !subjectUri || !subjectCid) return;
      if (action === 'remove' && !window.confirm('Remove this forum post or reply?')) return;
      button.disabled = true;
      try {
        await requireForumDid();
        await forumAuth().createForumModeration(
          forumUri,
          { uri: subjectUri, cid: subjectCid },
          action,
          moderators,
        );
        window.location.reload();
      } catch (error) {
        showForumError(controls.closest('article') || controls, error);
        button.disabled = false;
      }
    });
  });
});
