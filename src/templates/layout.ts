import type { Context } from 'hono';
import type { Env } from '../types';
// Explicit .ts extensions let `node --test` import this template directly.
import { externalLinkUrl } from '../lib/externalLinks.ts';
import { browserRunScreenshotUrl as signedBrowserRunUrl } from '../lib/browserRun.ts';
import { layoutScript, layoutStylesheet } from '../lib/layoutAssets.generated.ts';


/**
 * The canonical URL of a page: origin plus path, with the query string and
 * fragment dropped. Canonical links, og:url, structured data, and share links
 * use it so tracking parameters (utm_*, ref) and render switches
 * (?browserRun=true, ?viewMode=) never become part of a page's identity.
 */
export function canonicalUrl(requestUrl: string, path?: string) {
  const url = new URL(requestUrl);
  return `${url.origin}${path ?? url.pathname}`;
}

export function browserRenderOgImage(c: Context<{ Bindings: Env }>) {
  return new URL('/og.png', c.req.url).toString();
}

/**
 * Signed /api/browser-run screenshot of a page on this site, used as the
 * visual for pages that have no cover image. See lib/browserRun.ts.
 */
export function browserRunScreenshotUrl(c: Context<{ Bindings: Env }>, path: string, version = '') {
  return signedBrowserRunUrl(c.env, c.req.url, path, version);
}

export function renderLayout(
  c: Context<{ Bindings: Env }>,
  title: string,
  content: string,
  metaTags = '',
  documentTitle?: string,
  browserRun = false,
  scripts: { comments?: boolean; forum?: boolean; favorites?: boolean; bodyClass?: string } = {},
) {
  const pubName = c.env.PUB_NAME || 'Coffee and Code';
  const pubDescription = c.env.PUB_DESCRIPTION || 'A small tech news publication built on the AT Protocol by Daniel Morrisey';
  const did = c.env.OWNER_DID || '';
  const pageTitle = documentTitle || `${title} | ${pubName}`;
  const escapeHtml = (value: string) => value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const workerMeta = c.env.CF_VERSION_METADATA;
  const workerVersion = workerMeta
    ? `<span class="footer-version" data-worker-version="${escapeHtml(workerMeta.id)}"><span data-worker-version-id>${escapeHtml(workerMeta.id.slice(0, 8))}</span></span>`
    : '';
  const descriptionTag = metaTags.includes('name="description"')
    ? ''
    : `<meta name="description" content="${escapeHtml(pubDescription)}">`;

  // cc_nav is a client-written hint cookie: the nav paints signed-in chrome
  // (account menu + avatar, notifications, feed link, subscribe state) on the
  // first render instead of swapping once the auth module resolves. It is a
  // display hint only — the client re-verifies the session and subscription
  // state and corrects anything stale, and it grants no access on its own.
  let navHint: { d?: unknown; a?: unknown; n?: unknown; s?: unknown } = {};
  try {
    const cookieHeader = c.req.header('cookie') || '';
    const match = cookieHeader.match(/(?:^|;\s*)cc_nav=([^;]*)/);
    if (match) navHint = JSON.parse(decodeURIComponent(match[1])) || {};
  } catch { /* A malformed hint just renders signed-out chrome. */ }
  const navSignedIn = typeof navHint.d === 'string' && /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/.test(navHint.d);
  const navAvatar = navSignedIn && typeof navHint.a === 'string' && /^https:\/\//.test(navHint.a) ? navHint.a : '';
  const navName = navSignedIn && typeof navHint.n === 'string' ? navHint.n.slice(0, 80) : '';
  const navSubscribed = navSignedIn && navHint.s === 1;
  const navAccountLabel = escapeHtml(navName ? `Account for ${navName}` : 'Your account');
  const navWhenSignedIn = navSignedIn ? '' : ' hidden';
  const navWhenSignedOut = navSignedIn ? ' hidden' : '';
  const navSubscribeHidden = navSubscribed ? ' hidden' : '';
  const navSubscribeLabel = navSubscribed ? 'Subscribed' : 'Subscribe';
  const navSubscribePressed = navSubscribed ? 'true' : 'false';
  const navSubscribeState = navSubscribed ? 'subscribed' : 'unsubscribed';

  return `<!DOCTYPE html>
<html lang="en"${browserRun ? ' class="browser-run"' : ''}>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  <meta name="theme-color" content="#281914">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <title>${escapeHtml(pageTitle)}</title>
  ${descriptionTag}
  <link rel="icon" type="image/x-icon" href="/favicon.ico" sizes="any">
  <link rel="icon" type="image/png" href="/favicon.png">
  <link rel="apple-touch-icon" href="/favicon.png">
  <link rel="manifest" href="/manifest.webmanifest">
  ${metaTags}
  <link rel="alternate" type="application/rss+xml" title="${escapeHtml(pubName)} RSS Feed" href="/rss.xml">
  ${scripts.comments ? '<script type="module" src="/components/sequoia-comments.js"></script>' : ''}
  ${scripts.forum ? '<script type="module" src="/components/forum.js"></script>' : ''}
  ${scripts.favorites ? '<script async src="https://news.google.com/swg/js/v1/publisher.js"></script>' : ''}
  <script type="module" src="/components/mention-hover.js"></script>
  <link rel="preconnect" href="https://cdn.coffeencode.cc" crossorigin>
  <link rel="preconnect" href="https://cdnjs.cloudflare.com" crossorigin>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="preload" as="style" href="https://fonts.googleapis.com/css2?family=Lora:ital,wght@0,400;0,500;0,600;0,700;1,400;1,500&family=Source+Sans+3:wght@400;500;600;700&display=swap" onload="this.onload=null;this.rel='stylesheet'">
  <noscript><link href="https://fonts.googleapis.com/css2?family=Lora:ital,wght@0,400;0,500;0,600;0,700;1,400;1,500&family=Source+Sans+3:wght@400;500;600;700&display=swap" rel="stylesheet"></noscript>
  <link rel="preload" as="style" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.7.2/css/all.min.css" onload="this.onload=null;this.rel='stylesheet'">
  <noscript><link rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.7.2/css/all.min.css"></noscript>
  <link rel="stylesheet" href="${layoutStylesheet}">
  <script src="${layoutScript}" defer></script>
  <script type="speculationrules">{"prerender":[{"where":{"and":[{"href_matches":"/*"},{"not":{"href_matches":"/auth*"}},{"not":{"href_matches":"/account*"}},{"not":{"selector_matches":"a[target],a[download]"}}]},"eagerness":"moderate"}]}</script>
  <style>
    @media print {
      .article::before { content: "${escapeHtml(pubName)}"; display: block; font-family: Lora, serif; font-size: 22px; font-weight: 700; margin-bottom: 18px; }
    }
  </style>
  <script>
    (function () {
      var root = document.documentElement;
      var lightMedia = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : { matches: false };
      var cached = {};
      try { cached = JSON.parse(localStorage.getItem('cc.preferences') || '{}') || {}; } catch (error) {}
      var active = {};
      var preferenceFontStylesheet = null;
      function loadPreferenceFonts(prefs) {
        var specs = {
          inter: 'Inter:wght@400;500;600;700',
          atkinson: 'Atkinson+Hyperlegible:wght@400;700',
          merriweather: 'Merriweather:ital,wght@0,400;0,700;1,400',
          fraunces: 'Fraunces:opsz,wght@9..144,400;9..144,600;9..144,700'
        };
        var selected = Array.from(new Set([prefs.uiFont, prefs.postFont])).filter(function (font) { return specs[font]; });
        if (!selected.length) {
          if (preferenceFontStylesheet) preferenceFontStylesheet.remove();
          preferenceFontStylesheet = null;
          return;
        }
        var url = 'https://fonts.googleapis.com/css2?' + selected.map(function (font) { return 'family=' + specs[font]; }).join('&') + '&display=swap';
        if (preferenceFontStylesheet && preferenceFontStylesheet.href === url) return;
        if (preferenceFontStylesheet) preferenceFontStylesheet.remove();
        preferenceFontStylesheet = document.createElement('link');
        preferenceFontStylesheet.rel = 'stylesheet';
        preferenceFontStylesheet.href = url;
        document.head.appendChild(preferenceFontStylesheet);
      }
      window.coffeeAndCodePreferences = {
        get: function () { return active; },
        apply: function (prefs) {
          var next = prefs && typeof prefs === 'object' ? prefs : {};
          var theme = next.theme === 'light' || next.theme === 'dark' || next.theme === 'system' ? next.theme : 'system';
          var fontChoices = { serif: 1, monospace: 1, system: 1, atkinson: 1, merriweather: 1, fraunces: 1, inter: 1 };
          var postFont = fontChoices[next.postFont] ? next.postFont : 'sans';
          var uiFont = fontChoices[next.uiFont] ? next.uiFont : 'sans';
          var size = Number(next.postFontSize);
          var hasSize = Number.isFinite(size) && size >= 14 && size <= 26;
          active = { theme: theme, uiFont: uiFont, postFont: postFont, postFontSize: hasSize ? size : undefined };
          loadPreferenceFonts(active);
          root.dataset.theme = theme === 'system' ? (lightMedia.matches ? 'light' : 'dark') : theme;
          if (uiFont === 'sans') delete root.dataset.uiFont;
          else root.dataset.uiFont = uiFont;
          if (postFont === 'sans') delete root.dataset.readerFont;
          else root.dataset.readerFont = postFont;
          if (hasSize) root.style.setProperty('--reader-size', size + 'px');
          else root.style.removeProperty('--reader-size');
          try { localStorage.setItem('cc.preferences', JSON.stringify(active)); } catch (error) {}
        }
      };
      window.coffeeAndCodePreferences.apply(cached);
      if (lightMedia.addEventListener) {
        lightMedia.addEventListener('change', function () { window.coffeeAndCodePreferences.apply(active); });
      }
    })();
  </script>
</head>
<body${scripts.bodyClass ? ` class="${escapeHtml(scripts.bodyClass)}"` : ''}>
  <a class="skip-link" href="#main-content">Skip to content</a>
  <header class="site-header"><div class="header-inner"><button type="button" class="header-back" data-header-back aria-label="Go back" title="Go back"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i></button><nav class="site-nav" aria-label="Main navigation"><a href="/archive">Archive</a><a href="/tags">Tags</a><a href="/forum">Forum</a><a href="/feed" data-feed-client-picker${navWhenSignedIn}>Feed</a></nav><a href="/" class="site-brand">${escapeHtml(pubName)}</a><div class="header-links"><div class="header-icon-actions"><a href="/search" class="search-button-icon" id="open-search" data-open-search aria-label="Search articles" aria-keyshortcuts="/ Control+K Meta+K" title="Search articles (/)"><i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i></a><div class="header-notifications" data-notifications-popover><a href="/notifications" class="search-button-icon header-notifications-icon" data-notifications-link aria-label="Notifications" title="Notifications"${navWhenSignedIn} aria-haspopup="true" aria-expanded="false"><i class="fa-solid fa-bell" aria-hidden="true"></i><span class="notification-badge" data-notifications-badge hidden></span></a><section class="notifications-preview" data-notifications-preview hidden aria-label="Recent notifications"><p class="notifications-preview__status" data-notifications-preview-status>Loading notifications…</p><ul data-notifications-preview-list></ul><a class="notifications-preview__all" href="/notifications">View all notifications</a></section></div><a class="pds-link" href="${externalLinkUrl(`https://bsky.app/profile/${did}`)}" target="_blank" rel="noopener" aria-label="Coffee and Code on Bluesky" title="Coffee and Code on Bluesky"><i class="fab fa-bluesky" aria-hidden="true"></i></a></div><button type="button" class="login-button install-app-button" data-install-app hidden>Install</button><span class="publication-subscribe" data-publication-subscribe data-nav-subscribe data-publication-uri="at://did:plc:l37td5yhxl2irrzrgvei4qay/site.standard.publication/3myy27riph22b" data-subscription-state="${navSubscribeState}"${navSubscribeHidden}><button type="button" class="login-button subscribe-button" data-publication-subscribe-button aria-pressed="${navSubscribePressed}">${navSubscribeLabel}</button></span><a href="/auth" class="login-button" data-login-link${navWhenSignedOut}>Log in</a><div class="header-account-menu" data-account-link${navWhenSignedIn}><button type="button" class="header-account" data-account-menu-button aria-label="${navAccountLabel}" title="${navAccountLabel}" aria-haspopup="true" aria-expanded="false"><span class="header-account__placeholder" data-account-placeholder aria-hidden="true"${navAvatar ? ' hidden' : ''}><i class="fa-solid fa-user"></i></span><img data-account-avatar alt=""${navAvatar ? ` src="${escapeHtml(navAvatar)}"` : ' hidden'}></button><nav class="header-account-menu__nav" data-account-menu aria-label="Account menu" hidden><a href="/account"><i class="fa-solid fa-user-gear" aria-hidden="true"></i> Account</a><a href="/account/saves"><i class="fa-solid fa-bookmark" aria-hidden="true"></i> Reading list</a><a href="/account/reads"><i class="fa-solid fa-clock-rotate-left" aria-hidden="true"></i> Recently viewed</a><a href="/account/feed"><i class="fa-solid fa-rss" aria-hidden="true"></i> Your feed</a><a href="/account/author" data-account-author-link hidden><i class="fa-solid fa-pen-to-square" aria-hidden="true"></i> Author profile</a><button type="button" class="header-account-menu__signout" data-auth-signout><i class="fa-solid fa-right-from-bracket" aria-hidden="true"></i> Sign out</button></nav></div></div><button type="button" class="hamburger-button" id="hamburgerBtn" aria-label="Open navigation" aria-controls="mobileNav" aria-expanded="false">☰</button></div><nav class="mobile-nav" id="mobileNav" aria-label="Mobile navigation"><a href="/archive">Archive</a><a href="/tags">Tags</a><a href="/forum">Forum</a><a href="/authors">Authors</a><a href="/feed" data-feed-client-picker${navWhenSignedIn}>Feed</a><a href="/search" class="search-button-icon" id="open-search-mobile" data-open-search aria-label="Search articles"><i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i> Search</a><button type="button" class="mobile-nav__install" data-install-app hidden>Install Coffee &amp; Code</button><a href="/install">Install help</a><span class="publication-subscribe" data-publication-subscribe data-nav-subscribe data-publication-uri="at://did:plc:l37td5yhxl2irrzrgvei4qay/site.standard.publication/3myy27riph22b" data-subscription-state="${navSubscribeState}"${navSubscribeHidden}><button type="button" class="login-button subscribe-button" data-publication-subscribe-button aria-pressed="${navSubscribePressed}">${navSubscribeLabel}</button></span><a href="/auth" class="login-button" data-login-link${navWhenSignedOut}>Log in</a><a href="/notifications" data-notifications-link${navWhenSignedIn}>Notifications <span class="notification-badge" data-notifications-badge hidden></span></a><a href="/account" data-mobile-account-link${navWhenSignedIn}>Account${navName ? ` (${escapeHtml(navName)})` : ''}</a></nav></header>
  <nav class="mobile-tab-bar" aria-label="Primary"><a href="/"><span class="mobile-tab-bar__icon"><i class="fa-solid fa-newspaper" aria-hidden="true"></i></span><span class="mobile-tab-bar__label">Today</span></a><a href="/archive"><span class="mobile-tab-bar__icon"><i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i></span><span class="mobile-tab-bar__label">Archive</span></a><a href="/forum"><span class="mobile-tab-bar__icon"><i class="fa-solid fa-comments" aria-hidden="true"></i></span><span class="mobile-tab-bar__label">Forum</span></a><a href="/account/saves"><span class="mobile-tab-bar__icon"><i class="fa-solid fa-bookmark" aria-hidden="true"></i></span><span class="mobile-tab-bar__label">Saved</span></a><a href="/account" data-mobile-account-link${navWhenSignedIn}><span class="mobile-tab-bar__icon"><img class="mobile-tab-bar__avatar" data-tab-avatar alt=""${navAvatar ? ` src="${escapeHtml(navAvatar)}"` : ' hidden'}><i class="fa-solid fa-circle-user" data-tab-avatar-placeholder aria-hidden="true"${navAvatar ? ' hidden' : ''}></i></span><span class="mobile-tab-bar__label">Account</span></a></nav>
  <main class="page-content" id="main-content" tabindex="-1">${content}</main>
  <dialog class="block-dialog lexicon-migration-dialog" data-lexicon-migration-dialog aria-labelledby="lexicon-migration-title" aria-describedby="lexicon-migration-description">
    <h2 id="lexicon-migration-title">Lexicon Migration!</h2>
    <p id="lexicon-migration-description">Looks like you have some old lexicons/records that we no longer use. Migrate to the new record/lexicon.</p>
    <p class="lexicon-migration-dialog__count" data-lexicon-migration-count></p>
    <p class="block-dialog__status" data-lexicon-migration-status role="status" aria-live="polite"></p>
    <div class="block-dialog__actions"><button type="button" class="author-follow__button" data-lexicon-migration-start>Migrate now</button><button type="button" class="auth-signout" data-lexicon-migration-later>Not now</button></div>
  </dialog>
  <dialog class="block-dialog" data-scope-update-dialog aria-labelledby="scope-update-title" aria-describedby="scope-update-description">
    <h2 id="scope-update-title">New permissions available</h2>
    <p id="scope-update-description">Coffee &amp; Code updated the access it asks for. Approve the new permissions to use the latest features — your current sign-in keeps working for everything it already covers.</p>
    <p class="block-dialog__status" data-scope-update-status role="status" aria-live="polite"></p>
    <div class="block-dialog__actions"><button type="button" class="author-follow__button" data-scope-update-accept>Review permissions</button><button type="button" class="auth-signout" data-scope-update-later>Not now</button></div>
  </dialog>
  <dialog class="block-dialog" data-block-dialog aria-labelledby="block-dialog-title" aria-describedby="block-dialog-description">
    <h2 id="block-dialog-title" data-block-dialog-title>Block this account?</h2>
    <p id="block-dialog-description">Their stories, comments, forum posts and replies will be hidden from you on Coffee &amp; Code. Bluesky blocks are managed separately.</p>
    <label class="block-dialog__option"><input type="checkbox" data-block-on-bluesky><span>Also block this account on Bluesky</span></label>
    <p class="block-dialog__status" data-block-dialog-status role="status" aria-live="polite"></p>
    <div class="block-dialog__actions"><button type="button" class="author-follow__button" data-confirm-block>Confirm block</button><button type="button" class="auth-signout" data-cancel-block>Cancel</button></div>
  </dialog>
  <dialog class="block-dialog" data-unfollow-dialog aria-labelledby="unfollow-dialog-title" aria-describedby="unfollow-dialog-description">
    <h2 id="unfollow-dialog-title" data-unfollow-dialog-title>Unfollow this author?</h2>
    <p id="unfollow-dialog-description">You will stop following their stories on Coffee &amp; Code.</p>
    <label class="block-dialog__option"><input type="checkbox" data-unfollow-on-bluesky checked><span>Also unfollow on Bluesky</span></label>
    <p class="block-dialog__status" data-unfollow-dialog-status role="status" aria-live="polite"></p>
    <div class="block-dialog__actions"><button type="button" class="author-follow__button" data-confirm-unfollow>Unfollow</button><button type="button" class="auth-signout" data-cancel-unfollow>Cancel</button></div>
  </dialog>
  <dialog class="block-dialog" data-follow-dialog aria-labelledby="follow-dialog-title" aria-describedby="follow-dialog-description">
    <h2 id="follow-dialog-title" data-follow-dialog-title>Follow this author?</h2>
    <p id="follow-dialog-description">Do you want to follow this author or just the user? Pick what you want notifications about.</p>
    <label class="block-dialog__option"><input type="checkbox" data-follow-type-author checked><span><strong>Author</strong> &mdash; new stories, plus a Bluesky follow</span></label>
    <label class="block-dialog__option"><input type="checkbox" data-follow-type-user checked><span><strong>User</strong> &mdash; forum posts and replies</span></label>
    <p class="block-dialog__status" data-follow-dialog-status role="status" aria-live="polite"></p>
    <div class="block-dialog__actions"><button type="button" class="author-follow__button" data-confirm-follow>Follow</button><button type="button" class="auth-signout" data-cancel-follow>Cancel</button></div>
  </dialog>
  <dialog class="feed-client-dialog" data-feed-client-dialog aria-labelledby="feed-client-title" aria-describedby="feed-client-description">
    <h2 id="feed-client-title">Choose your Social App</h2>
    <p id="feed-client-description">Open the Coffee &amp; Code following feed in your preferred client.</p>
    <div class="feed-client-dialog__options">
      <a href="https://bsky.app/profile/coffeencode.cc/feed/following" target="_blank" rel="noopener">Bluesky (bsky.app)</a>
      <a href="https://mu.social/profile/coffeencode.cc/feed/following" target="_blank" rel="noopener">Mu<i>.social</i></a>
      <a href="https://anisota.net/profile/coffeencode.cc/feed/following" target="_blank" rel="noopener">Anisota</a>
      <a href="https://app.coffeencode.cc" target="_blank" rel="noopener">Coffee &amp; Code</a>
      <a href="https://witchsky.app/profile/coffeencode.cc/feed/following" target="_blank" rel="noopener">Witchsky</a>
    </div>
  </dialog>
  <search-modal-snippet class="search-modal" api-url="https://search.coffeencode.cc" placeholder="Search Coffee &amp; Code" max-results="25" max-render-results="7" show-url="true" show-date="true"></search-modal-snippet>
  <button class="back-to-top" id="backToTop" aria-label="Back to top" title="Back to top"><i class="fa-solid fa-arrow-up" aria-hidden="true"></i></button>
  <footer class="site-footer"><div class="footer-inner"><div class="footer-brand-block"><p class="footer-brand">${escapeHtml(pubName)}</p><p class="footer-tagline">${escapeHtml(pubDescription)}</p><div class="footer-social"><a href="${externalLinkUrl(`https://bsky.app/profile/${did}`)}" target="_blank" rel="noopener" aria-label="Coffee and Code on Bluesky" title="Coffee and Code on Bluesky"><i class="fab fa-bluesky" aria-hidden="true"></i></a><a href="/rss.xml" aria-label="RSS feed" title="RSS feed"><i class="fas fa-rss" aria-hidden="true"></i></a><a href="/sitemap.xml" aria-label="Sitemap" title="Sitemap"><i class="fas fa-sitemap" aria-hidden="true"></i></a></div><nav class="footer-legal" aria-label="Legal"><a href="/docs">Docs</a><a href="/privacy">Privacy</a><a href="/terms">Terms</a><a href="https://userinput.app/s/did:plc:l37td5yhxl2irrzrgvei4qay/3mxrdfzksld24" target="_blank" rel="noopener">Feedback</a><a href="https://status.coffeencode.cc" target="_blank" rel="noopener">System Status</a></nav></div><p class="footer-meta">© ${new Date().getFullYear()} ${escapeHtml(pubName)}${workerVersion ? ` &middot; ${workerVersion} &middot; <a href="/changelog">Changelog</a>` : ` &middot; <a href="/changelog">Changelog</a>`}</p></div></footer>
</body>
</html>`;
}
