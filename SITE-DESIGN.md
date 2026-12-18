# Coffee & Code — Site Design Reference

> This is the implementation-accurate visual, structural, interaction, and accessibility specification for Coffee & Code. It describes the current server-rendered experience as implemented in `src/templates/layout.ts`, `src/routes/pages.ts`, `src/routes/home.ts`, `src/routes/posts.ts`, `src/routes/users.ts`, `src/routes/forum.ts`, `src/routes/search.ts`, the shared templates, and the browser components. When an older declaration is superseded by a later CSS declaration, this document records the effective final cascade. Known implementation gaps are called out explicitly instead of being described as completed behavior.

The publication is an independent technology publication built on the AT Protocol. Story, author, forum, list, and account data are dynamic; they must never be replaced with fixed design-copy examples in the UI.

## Contents

1. [Identity and design principles](#identity-and-design-principles)
2. [Document and rendering foundations](#document-and-rendering-foundations)
3. [Color tokens and themes](#color-tokens-and-themes)
4. [Typography and font personalization](#typography-and-font-personalization)
5. [Global geometry and responsive rules](#global-geometry-and-responsive-rules)
6. [Shared shell](#shared-shell)
7. [Controls, states, and accessibility](#controls-states-and-accessibility)
8. [Images, content, and media](#images-content-and-media)
9. [Route and page matrix](#route-and-page-matrix)
10. [Page specifications](#page-specifications)
11. [Client-side behavior](#client-side-behavior)
12. [Font Awesome icon inventory](#font-awesome-icon-inventory)
13. [Metadata and non-visual endpoints](#metadata-and-non-visual-endpoints)
14. [Implementation discrepancies and maintenance rules](#implementation-discrepancies-and-maintenance-rules)

---

## Identity and design principles

### Editorial character

- **Name:** Coffee & Code.
- **Tagline:** “A small tech news publication built on the AT Protocol by Daniel Morrisey.”
- **Personality:** independent, thoughtful, warm, literate, and editorial; never corporate, sales-led, or dashboard-like.
- **Mood:** quiet, confident, and considered. The interface should feel closer to a contemporary newspaper or literary journal than to a SaaS application.
- **Editorial priority:** headlines, reporting, analysis, and contributors lead. Controls and decoration remain visually subordinate.
- **Surface language:** dark coffee-brown paper, restrained sage/stone accents, fine rules, generous serif display type, readable sans-serif UI type, and real imagery where available.
- **Masthead:** the wordmark is the publication name alone. Do not add a descriptor below the masthead.

### Principles

1. Use rules, spacing, hierarchy, and typography before adding boxes or decoration.
2. Prefer a 1px fine rule or a 2px strong rule to a heavy card treatment.
3. Primary actions use the accent color as a filled surface and paper-colored text.
4. Use minimal corner rounding: most editorial surfaces are square or have a 2–6px radius; pill radii are reserved for filters, radio chips, and compact settings controls.
5. Preserve content order when responsive: lead story, supporting stories, engagement/contribution, then archive or secondary content.
6. Content-bearing images need meaningful alternative text. Covers that duplicate a linked headline are decorative and use empty `alt` text.
7. Every asynchronous operation needs a visible status, loading, empty, or error state.
8. Keyboard focus must remain visible, and motion must respect `prefers-reduced-motion`.
9. Dynamic content, including publication name, author names, handles, dates, counts, tags, and forum text, must be escaped or sanitized before rendering.

---

## Document and rendering foundations

### Document shell

- Pages are server-rendered HTML from Hono templates in a Cloudflare Worker.
- The document begins with `<!DOCTYPE html>` and `<html lang="en">`.
- The viewport is:

  ```html
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
  ```

- Pages without a cover use a 1200×630 screenshot from `/api/browser-run` (Cloudflare Browser Rendering) as their link-card image. URLs are HMAC-signed by the Worker, include a version (the post's CID or a doc's updated date) so edits get a fresh image, and renders are kept in R2 under `og/browser-run/` (deleted 30 days after upload by a bucket lifecycle rule; `npm run r2:lifecycle`) plus the edge cache.
- Browser screenshot runs add `class="browser-run"` to `<html>`. Browser-run mode hides login controls, footer, mobile tabs, recommendations, and selected article UI so screenshots remain focused on content.
- The body is designed for a minimum viewport width of 320px.
- Global `box-sizing: border-box` applies to every element and pseudo-element.
- The HTML `hidden` attribute always wins over component display styles (`[hidden] { display: none !important; }`), so signed-out controls and deferred UI cannot leak into view.
- Horizontal overflow is clipped globally (`overflow-x: clip`); below 600px it is explicitly hidden.
- The HTML theme and font attributes are applied before the page paints from the persisted `cc.preferences` value when possible.

### Head assets

The shared head provides:

- Favicon, PNG favicon, and Apple touch icon.
- RSS alternate link.
- Module preload for `/components/atproto-auth.js`.
- Conditional forum and comment component scripts.
- Font Awesome 6.7.2 preload and stylesheet from cdnjs.
- Inline `@font-face` declarations for Font Awesome 6 Free weight 900 and Font Awesome 6 Brands weight 400.
- Google Fonts preconnects and preloads for:
  - Atkinson Hyperlegible.
  - Fraunces optical-size range 9–144, weights 400/600/700.
  - Inter weights 400/500/600/700.
  - Lora regular/italic weights used by the site.
  - Merriweather regular/bold and italic.
  - Source Sans 3 weights 400/500/600/700.
- Page-specific metadata, canonical links, Open Graph fields, and Twitter card fields.

### Source-of-truth order

When documenting or changing the visual system, use this order:

1. The final cascade in `src/templates/layout.ts` for shared shell tokens and behavior.
2. Page-specific style blocks and markup in `src/routes/pages.ts`, `src/routes/posts.ts`, `src/routes/home.ts`, `src/routes/users.ts`, and `src/routes/forum.ts`.
3. Shared component styles in `media/components/`.
4. `design.md` for high-level intent only.
5. This document for the consolidated specification.

---

## Color tokens and themes

### Effective global tokens

The final effective dark-theme values are:

```css
:root {
  color-scheme: dark;
  --ink: #ffffff;
  --paper: #281914;
  --paper-deep: #3b2a1d;
  --accent: #b2ac88;
  --muted: #b2ac88;
  --line: rgba(178, 172, 136, .42);
  --line-strong: #b2ac88;
  --page-width: 1180px;
  --reader-font: 'Source Sans 3', sans-serif;
  --reader-size: 19px;
  --ui-font: 'Source Sans 3', sans-serif;
}
```

The final light-theme override is:

```css
html[data-theme="light"] {
  color-scheme: light;
  --ink: #2b1d12;
  --paper: #faf5ec;
  --paper-deep: #efe7d8;
  --accent: #6f6335;
  --muted: #6d675a;
  --line: rgba(111, 99, 53, .38);
  --line-strong: #6f6335;
}
```

An earlier `--page-width: 1100px` declaration exists in the stylesheet, but the later editorial cascade changes the effective value to `1180px`. New work must use `1180px` unless a component explicitly documents an override.

### Supporting colors

| Color | Use |
| --- | --- |
| `#eee9dc` | Dark-theme long-form article paragraphs and list items |
| `#e0d9c8` | Dark-theme lead summary/dek |
| `#d2cbb9` | Dark-theme supporting card/dek copy |
| `#463c2b` | Light-theme long-form prose |
| `#5a5342` | Light-theme supporting copy |
| `#57503f` | Light-theme article dek |
| `#f2a18d` | Dark-theme error/status text |
| `#a8462e` | Light-theme error/status text |
| `#ed6b79` | Notification badge and like emphasis |
| `#3897f0` | General author verification badge |
| `#2e8b57` | Moderator verification badge |
| `#c0564f` | Developer verification badge |
| `#b42318` | Destructive comment actions |

Selection uses a translucent accent background, approximately 30–42% opacity. Dark overlays and shadows are used sparingly; a typical raised dark shadow is `0 10px 24px rgba(0, 0, 0, .38)` and a larger dialog/document shadow is `0 10px 30px rgba(0, 0, 0, .45)`.

### Color rules

- `--paper` is the page, header, mobile-tab, and primary form background.
- `--paper-deep` is the raised surface for footer, cards, menus, placeholders, code, dialogs, and secondary panels.
- `--ink` is headline and primary UI text.
- `--muted` is metadata, explanatory copy, timestamps, and inactive controls.
- `--accent` is the link, border, focus, label, selected, and primary-action color.
- `--line` is the default 1px separator.
- `--line-strong` is the 2px section-bar or emphasized border color.
- Filled accent buttons use paper-colored text rather than black text.
- Images must not display browser broken-image styling; placeholders use paper-deep or a publication-colored treatment.

---

## Typography and font personalization

### Families and roles

- **Lora:** display headlines, wordmark, article titles, blockquotes, author names, document title, and other literary/editorial emphasis. Use regular, italic, 600, and 700 weights as needed.
- **Source Sans 3:** default UI, body, navigation, metadata, controls, labels, form fields, and supporting copy. The body base is 18px with a 1.45 line-height.
- **Atkinson Hyperlegible:** accessibility-oriented alternative for either reader or UI text.
- **Fraunces:** display-oriented alternative.
- **Inter:** neutral UI alternative.
- **Merriweather:** reading-oriented serif alternative.
- **System / monospace:** platform system UI or code-like reading mode.

The default reader font is Source Sans 3. The default reader size is 19px.

### Font attributes

The page applies these attributes to `<html>`:

- `data-ui-font` controls interface and body UI type.
- `data-reader-font` controls article prose and reader content.
- `data-theme` is the resolved theme: `dark` or `light`. The stored preference may be `system`, `dark`, or `light`; when it is `system`, the inline script resolves it from `prefers-color-scheme` before writing the attribute. Consequently a system light preference renders the light theme even though the underlying base tokens are dark-first.

Supported values for both font preferences:

| Value | Effective stack and attribute behavior |
| --- | --- |
| `sans` | `'Source Sans 3', sans-serif`; the default, and the attribute is removed rather than emitted |
| `serif` | `'Lora', Georgia, serif` |
| `monospace` | `ui-monospace, 'SF Mono', Menlo, Consolas, monospace` |
| `system` | `system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif` |
| `atkinson` | `'Atkinson Hyperlegible', 'Source Sans 3', sans-serif` |
| `merriweather` | `'Merriweather', Georgia, serif` |
| `fraunces` | `'Fraunces', Georgia, serif` |
| `inter` | `'Inter', 'Source Sans 3', sans-serif` |

The preference script validates values against the seven named non-default alternatives, treats invalid or absent values as `sans`, validates reader size from 14px through 26px, applies CSS variables before interaction, persists the resulting object as `cc.preferences`, and reapplies the resolved theme when the operating-system color scheme changes.

### Type scale and tracking

- Body: 18px, line-height 1.45.
- Section bars: 11px uppercase; desktop tracking `.14em`, reduced to `.1em` at 480px.
- Navigation/action labels: 12px, bold, uppercase, `.12em` tracking.
- Read links: 14px, bold, uppercase, `.04em` tracking.
- Header wordmark: Lora, bold, `clamp(1.8rem, 3vw, 2.45rem)`, `letter-spacing: -.07em`, line-height 1.
- Footer brand: Lora, `clamp(1.7rem, 3vw, 2.5rem)`.
- Article headline: `clamp(2.7rem, 6vw, 5rem)`, line-height 1.01, `letter-spacing: -.06em`.
- Article dek: Lora, `clamp(1.2rem, 2vw, 1.45rem)`.
- Article prose: `var(--reader-size)` (19px default), line-height 1.84; on small screens, maximum 18px and approximately 1.75 line-height.
- Article `h2`: approximately 2.1rem in the final article cascade.
- Blockquote: Lora italic, 1.35rem, with a 3px accent rule.
- Inline code: `.15rem .3rem` padding, 3px radius.
- Code blocks: 1rem padding, 1px rule, 4px radius, raised background.
- Form inputs: commonly 17px text with at least 48px height; search inputs use approximately 17px text and 50px height.
- Timestamps and small metadata: 12–14px, muted.

Headlines may wrap naturally. Do not truncate important titles with hard character limits; use line clamping only for compact supporting deks where the layout explicitly calls for it.

---

## Global geometry and responsive rules

### Centered widths and gutters

The shared content primitives are:

```css
.header-inner,
.page-content,
.footer-inner {
  width: min(var(--page-width), calc(100% - 48px));
  margin: 0 auto;
}
```

Effective defaults:

- Desktop content maximum: 1180px.
- Default desktop gutter: 24px per side.
- Below 480px: 16px per side.
- Below 360px: the header uses `calc(100% - 24px)`, approximately 12px per side.
- Account pages override the page content to `min(1440px, calc(100% - 48px))`.
- Documentation pages use `width: calc(100% - 48px)` with no max-width so the three-column documentation layout can use the viewport.

### Page shell spacing

- Desktop `.page-content`: 42px top padding and 76px bottom padding in the final cascade.
- Mobile `.page-content`: 24px top padding and 48px bottom padding.
- The fixed mobile tab bar adds body bottom padding:

  ```css
  padding-bottom: calc(70px + env(safe-area-inset-bottom, 0px));
  ```

### Breakpoint behavior

| Width | Effective behavior |
| --- | --- |
| 1440px+ | Account content may use its 1440px override. |
| 1100px | Account layout drops from three columns to two. |
| 1080px | Documentation layout becomes single-column; side notes/TOC hide. |
| 1020px | Authentication two-column layout collapses. |
| 900px | Article rail becomes a static full-width block; article rail lists use two columns. Draft preview also becomes one column. |
| 760px | Desktop nav is hidden, mobile shell appears, home lead/side stack, most grids collapse, footer simplifies, and touch targets increase. |
| 700px | Secondary editorial/card layouts make an additional compact pass where present in page-specific CSS. |
| 600px | Article rail lists become one column; article media and embeds become full width; header finger-follow behavior is active on mobile. |
| 560px | Account story covers reduce to 72px; compact account card rules apply. |
| 520px | Recommendation cards become 112px thumbnail/text rows, archive/search filters use a two-column grid, and feed offsets/panel padding reduce. |
| 480px | Outer controls tighten, section-bar padding/tracking reduces, article tables scroll horizontally, and typeahead/comments use smaller geometry. |
| 420px | Home/archive thumbnails shrink from approximately 76px to 60px, the lead image ratio becomes taller, and compact story typography reduces again. |
| 360px | Header gutters reduce to approximately 12px per side. |

All layouts must avoid horizontal page scroll. Long titles, URLs, tags, and prose links wrap naturally; tables and intentionally wide code blocks use local horizontal scrolling.

---

## Shared shell

### Header

The header is full-width, sticky, and sits at `top: 0` with `z-index: 100`.

#### Desktop geometry

- Effective desktop minimum height: 96px.
- Three-zone grid: `1fr auto 1fr`.
- Left zone: desktop navigation.
- Center zone: Lora wordmark.
- Right zone: search, notification/feed/social/subscription/auth actions.
- Background is approximately `rgba(40, 25, 20, .96)` in dark theme and `rgba(250, 245, 236, .94)` in light theme.
- `backdrop-filter: blur(14px)`.
- Bottom border: 1px `var(--line)`.
- On scroll past 80px, the header becomes compact: inner minimum height 68px, smaller wordmark, and a soft shadow.

#### Desktop navigation

The current desktop navigation is:

- Archive.
- Tags.
- Forum.
- Feed, conditionally visible for authenticated users.

Older documentation that lists Latest / Archive / Authors as desktop nav is stale. Latest is the home route; Authors is available through page navigation and the mobile menu, not the current desktop primary nav.

Navigation/action labels are 12px, bold, uppercase, with `.12em` tracking in the final finishing pass.

#### Wordmark

- Text is the publication name alone.
- Lora, bold.
- `clamp(1.8rem, 3vw, 2.45rem)`.
- `letter-spacing: -.07em`.
- `line-height: 1`.
- The compact header scales it down without changing the identity or adding a subtitle.

#### Header actions

Available actions vary by authentication state and page:

- Search — `fa-magnifying-glass`.
- Notifications — `fa-bell`, conditionally shown to authenticated users.
- Bluesky — `fa-bluesky`.
- Subscribe.
- Log in.
- Authenticated account avatar/menu.

Filled subscription/login controls use accent background, paper-colored text, uppercase bold type, and a desktop minimum height of 38px. Mobile versions have at least 44px touch height.

The notification badge is `#ed6b79`, has white text, an 18px desktop height, a 2px paper-colored border, and is positioned at the top-right of its bell/icon control.

#### Mobile header

Below 760px the header uses a four-column grid:

1. Back button.
2. Hamburger slot.
3. Centered wordmark.
4. Header actions.

The back control is 34px × 34px, circular, accent-colored, and uses `fa-arrow-left`. It calls browser history when possible and falls back to `/`. It is hidden on the home page when there is no meaningful previous page.

The mobile header is generally at least 76px high and compacts to 56px. Header actions use minimum 44px hit areas.

### Mobile navigation

`.mobile-nav` is hidden by default. When active, it is a full-width vertical menu below the header:

- Background: `var(--paper-deep)`.
- Bottom border: strong rule.
- Vertical padding: 12px.
- Link padding: 12px 24px.
- Link minimum height: 48px.
- Links: Archive, Tags, Forum, Authors, conditional Feed, Search, Subscribe, Log in, conditional Notifications, conditional Account.

The JavaScript toggles `.active`, `aria-expanded`, and the button label from `☰` to `×`; it closes on navigation, outside click, Escape, and viewport expansion above 760px.

Below 760px the final media cascade explicitly resets `.hamburger-button` to `display: inline-flex`, so the JavaScript-implemented menu trigger is available after earlier cascade rules hide it.

### Authenticated account menu

- Trigger: circular 40px avatar/control.
- Missing-avatar placeholder: `fa-user`.
- Menu surface: raised `var(--paper-deep)`.
- Border: 1px `var(--line-strong)`.
- Minimum width: 190px.
- Dark shadow: `0 10px 24px rgba(0, 0, 0, .38)`.
- Links: uppercase, 13px, 11px 16px padding.
- Current item: accent color.
- Menu items may include Account, Reading list, Recently viewed, Your feed, Author profile, and account switcher.
- Account-switcher avatars are 28px in the header menu and 34px in account/auth cards.

### Mobile bottom tab bar

The tab bar is hidden above 760px and fixed below 760px:

- `bottom: 0`, `z-index: 110`.
- `var(--paper)` background.
- 1px top rule.
- Minimum 70px tab height.
- Safe-area bottom padding via `env(safe-area-inset-bottom, 0px)`.
- Five possible tabs:
  - Today — `fa-newspaper`.
  - Archive — `fa-magnifying-glass`.
  - Forum — `fa-comments`.
  - Saved — `fa-bookmark`.
  - Authenticated Account — avatar or `fa-circle-user`.
- Icons are approximately 21px.
- Labels are 9px uppercase bold with `.5px` tracking.
- Active tab: `--ink`; inactive tabs: `--muted`.
- Authenticated notifications may badge the account tab.

### Footer

- Surface: `var(--paper-deep)`.
- Top border: 1px rule.
- Desktop top padding: 48px in the final pass.
- Desktop layout: three-column editorial structure with a full-width brand row and metadata row.
- Brand: Lora, `clamp(1.7rem, 3vw, 2.5rem)`.
- Tagline: muted/pale coffee copy.
- Social/feed controls: Bluesky, RSS, Sitemap; 38px circular controls on desktop.
- Legal links: Docs, Privacy, Terms, Feedback, System Status.
- Mobile: 18px top padding, 14px bottom padding, compact flex layout, approximately 1.1rem brand, hidden tagline, 30px social controls, smaller metadata.

### Section headings and read links

Section bars use a flex row with a 2px top rule, 1px bottom rule, 13px top padding, and 11px bottom padding on desktop. Labels are 11px uppercase with `.14em` tracking. Counts and actions sit on the right. At 480px, padding is 11px top / 9px bottom, tracking is `.1em`, and right-side counts are 10px.

`.read-link` is an inline-flex accent action with an 8px icon gap, 14px bold uppercase text, and `.04em` tracking. It generally ends with `fa-arrow-right`.

### Back-to-top control

- Hidden until `scrollY > 300`.
- Desktop: 48px circular accent control with paper-colored `fa-arrow-up`.
- Mobile: 44px circular control.
- Mobile bottom position: `calc(86px + env(safe-area-inset-bottom, 0px))` so it clears the tab bar.
- Smooth scrolling is disabled under reduced motion.

### Dialogs and overlays

Native `<dialog>` elements are used for account, list, share, auth, feed-client, block, unfollow, and other transient flows. The visual pattern is:

- Dark translucent backdrop.
- Raised paper-deep or paper card.
- Strong 1px border.
- Small radius (usually 4–10px).
- Large shadow.
- Clear heading and status region.
- Close control with a visible focus target.

Dialogs must preserve native keyboard semantics: focus moves into the dialog, Escape closes where allowed, and focus returns to the invoking control.

---

## Controls, states, and accessibility

### Baseline interaction states

Every interactive component must define or inherit the following where applicable:

- **Default:** paper or transparent surface, fine border, readable contrast.
- **Hover:** accent border or translucent accent background; no exaggerated animation.
- **Focus-visible:** 2px accent outline with 3px offset for links and buttons.
- **Pressed/selected:** accent border/background and clear text/icon contrast.
- **Disabled:** reduced opacity, no pointer affordance, and explanatory status where useful.
- **Loading:** disabled action or spinner plus live status text.
- **Empty:** explicit, polite message that explains what is absent.
- **Error:** readable error color, not color alone; preserve recovery action.
- **Modal:** backdrop, focus management, Escape behavior, and no background interaction.
- **Reduced motion:** no smooth-scroll requirement, shortened transitions, and no nonessential animation.
- **Print:** hide application chrome and interaction-only UI; preserve article content and URLs.

Global links inherit color unless a component assigns accent emphasis. Links transition color over approximately 160ms. Focus rings are visible on keyboard focus and are never removed without an equivalent replacement.

### Touch and keyboard geometry

- General desktop controls: minimum 38px height.
- Mobile controls and important form actions: minimum 44px height.
- Auth provider buttons: minimum 52px height.
- Search field: minimum 50px height; mobile filter controls: minimum 44–46px.
- Use `aria-label`, `aria-expanded`, `aria-controls`, `aria-current`, `aria-live`, `aria-pressed`, and native landmarks where relevant.
- Menus support Escape and outside-click dismissal.
- Comboboxes support ArrowUp/ArrowDown, Enter, and Escape.
- Buttons that make asynchronous changes disable while waiting and report success/failure in a live region.

### Semantics and alt text

- Use one meaningful page heading and preserve heading order.
- Use `<nav>`, `<main>`, `<header>`, `<footer>`, `<article>`, `<aside>`, `<section>`, `<ol>`, and `<time>` according to content structure.
- Decorative linked cover images use `alt=""` because the linked title is the accessible label.
- Content-bearing images, uploaded forum images, profile banners, and editor media require useful alternative text.
- Avatar images are generally decorative next to a named link and use empty alt text; avatar placeholders are `aria-hidden`.
- Icons accompanying visible labels use `aria-hidden="true"`; icon-only controls have a text label or `aria-label`.
- Async empty and error messages use polite status/live regions when content can change without navigation.

### Reduced motion and print

`prefers-reduced-motion: reduce` disables smooth scrolling and reduces transitions/animations to near-instant changes. Do not rely on a movement cue alone to communicate state.

Print removes the header, mobile navigation, mobile tabs, footer, back-to-top, reading progress, resume toast, article rail, comments, engagement/share controls, article back link/footer, recommendations, dialogs, scheduled banner, feed-client dialog, and `noscript`. Print mode uses a white background and dark text, makes the article full-width, inserts the publication name before the article, avoids page breaks after headings and inside figures/pre/blockquote, and appends external URLs after HTTP links.

---

## Images, content, and media

### AT Protocol image proxy

Images are served through the Coffee & Code proxy:

```text
https://cdn.coffeencode.cc/blob/{did}/{cid}[@ext]/{preset}
```

`src/lib/atproto.ts` builds this URL from the blob DID, CID, optional extension, and preset. `proxyImageUrl` handles source URLs and `proxyAvatarUrl` handles profile images. Use the shared proxy helpers rather than inventing a second image host.

There are **no paid Cloudflare Images or `cf.image` resizing features** in this design. Serve the original/proxied image variants selected by the existing CDN preset system.

### Presets

Current preset inventory:

- `wide_card`
- `wide_small`
- `wide_medium`
- `feed_card`
- `feed_medium`
- `feed_small`
- `feed_thumb`
- `avatar_small`
- `avatar_thumb`
- `banner_large`

Typical usage:

| Context | Preset and behavior |
| --- | --- |
| Home lead | `wide_card` source, `wide_small` 640w and `wide_medium` 1280w `srcset` |
| Home pinned card | `feed_card` |
| Home side story | `feed_thumb`, approximately 100px display width |
| Home/archive story card | `feed_small` |
| Feed image | `feed_medium`, responsive grid |
| Author/avatar card | `avatar_thumb` or default avatar proxy |
| User/profile avatar | avatar preset, 76–104px display depending on page |
| Profile banner | `banner_large`, 3:1 display ratio |

Preserve explicit dimensions whenever known. Use `object-fit: cover` for editorial crops and `object-fit: cover` with a circular radius for avatars. Use lazy loading below the fold, `decoding="async"`, and `fetchpriority="high"` only for the lead image or equivalent above-the-fold hero.

### Ratios and image geometry

- Home lead cover: approximately 1.8:1; emitted dimensions 1200 × 686; responsive full-width on mobile.
- Home/archive story cards: approximately 16:9 or 1.55–1.8:1 depending on card.
- Article cover: approximately 1.8:1, maximum 820px, `object-fit: cover`.
- Recommendations: landscape thumbnail; at 520px, 112px square thumbnail.
- Author/profile banner: 3:1.
- Feed images: responsive auto-fit grid with approximately 1.5 aspect ratio.
- Galleries: horizontal scrolling strip with 12px gaps, scroll snap, figures up to 360px wide.
- Video and embeds become full-width below the small-screen breakpoints.

### Content renderer

`src/lib/contentRenderer.ts` supports:

- Markdown.
- Sanitized HTML.
- Plaintext.
- Richtext.
- Leaflet structured JSON documents.

Sanitization permits headings, images, figures/captions, pre/code, iframes, tables, footnotes, marks, `del`, and formatting elements. URL schemes are restricted to `http`, `https`, and `mailto`. Links receive safe rel values. Iframes receive sandboxing, `no-referrer`, and lazy loading.

Rendered content classes include:

- `.prose-paragraph`
- `.prose-heading`, `.prose-heading--2`, `.prose-heading--3`, `.prose-heading--4`
- `.prose-blockquote`
- `.prose-code`, `.prose-pre`
- `.prose-list`, `.prose-list--unordered`, `.prose-list--ordered`
- `.prose-image`, `.prose-image-figure`, `.prose-image-gallery`
- `.prose-table`
- `.prose-link`
- `.prose-embed`, `.prose-video-figure`, `.prose-video-figure__caption`
- `.prose-rule`
- `.prose-button-row`, `.prose-button`
- `.prose-footnotes`, `.prose-footnote-ref`, `.prose-footnote-back`

Leaflet facets support links, DID mentions, bold, italic, inline code, strikethrough, underline, highlight, and footnotes.

### Article prose primitives

- Body text uses `var(--reader-font)` and `var(--reader-size)`.
- Headings use Lora and `var(--ink)`.
- Paragraph/list text is `#eee9dc` in dark mode and `#463c2b` in light mode.
- Links use accent text, an underline, and approximately 3px underline offset.
- Blockquotes have a 3px accent left rule, Lora italic text, 1.35rem size, and 24px left padding.
- Inline code uses a raised chip surface and 3px radius.
- Code blocks use raised background, 1px border, 4px radius, 1rem padding, and local horizontal overflow.
- Tables have collapsed borders, raised headers, `.8rem` cell padding, alternating even rows, and horizontal scrolling below 480px.
- Images fill the content width with a 4px radius.
- Links, buttons, footnotes, embeds, and media remain within the article measure unless the component explicitly becomes full width.

### Custom components

#### `<handle-typeahead>`

- Shadow DOM component with a 17px inherited input, paper background, 1px line border, 4px radius, and 12px 14px padding.
- Dropdown: paper background, 1px border, 4px radius, `0 10px 28px rgba(0, 0, 0, .14)` shadow, 340px maximum height, local vertical scrolling.
- Options: 34px circular avatar, 11px gap, 9px 13px padding; hover/active uses paper-deep.
- Display name is bold and truncated; handle is muted at 13px.
- Debounce: 160ms; search requires at least two characters; suggestion limit defaults to 8 and is clamped to 1–100.
- Statuses: Searching…, No accounts found., Search is unavailable right now.
- Keyboard: ArrowDown, ArrowUp, Enter, Escape.
- ARIA: `role="combobox"`, `aria-expanded`, `aria-autocomplete="list"`, `aria-activedescendant`, and listbox/option roles.
- Emits a composed bubbling `handle-selected` event.
- Attached mode supports comma-separated handles with a fixed-position popover, 320px maximum height, and scroll/resize repositioning.

#### `<sequoia-comments>`

The article passes these theme variables:

```text
--sequoia-fg-color: var(--ink)
--sequoia-bg-color: var(--paper-deep)
--sequoia-border-color: var(--line)
--sequoia-accent-color: var(--accent)
--sequoia-secondary-color: var(--muted)
--sequoia-border-radius: 0
```

The component has:

- Base line-height 1.5 and inherited font family.
- Comments heading around 1.35rem.
- Intro/status text around .875–.9rem.
- Comment input minimum height 5rem, `.75rem` padding, vertical resize, themed border/background.
- Accent submit/reply buttons with white text; disabled controls use reduced opacity and wait cursor.
- Comment rows: 2.5rem avatar column, `.75rem` gap, 1rem vertical padding, fine rules between root comments.
- Nested replies: left border, clamped left padding, reduced child padding.
- Circular 2.5rem avatars; below 480px, 2rem avatars and approximately .55rem gaps.
- Muted handle/time metadata at .875rem.
- Reply, like, edit, delete, and cancel controls; destructive actions use `#b42318`.
- Live status text for posting, editing, deleting, loading, and errors.
- Asynchronous verification badges in `#3897f0` with an accessible label explaining Coffee & Code verification.
- Pagination through a Load older comments control.

#### Sequoia subscribe and recommendation components

`media/components/sequoia-subscribe.js` provides Shadow DOM subscription and recommendation controls used by publication/profile subscription surfaces and embedded recommendation buttons.

Visual and behavioral details:

- Theme variables mirror the comments component: foreground, background, border, accent, secondary color, and radius.
- Buttons are inline-flex, approximately `.5rem 1rem` padding, `.875rem` type, accent-filled, and white-text by default.
- Default radius is 8px unless the host overrides it.
- Loading states use a spinner and reduced opacity; disabled controls do not appear merely dimmed without state context.
- Variants exist for Sequoia, Bluesky, Blacksky, ATmosphere, and plain-button presentations.
- The component persists DID/session hints through cookie/localStorage where appropriate and starts OAuth redirect flows for subscribe actions.
- Recommendation icons are inline SVG rather than Font Awesome: heart, star, and thumbs-up.
- Host pages should pass the same coffee palette variables used for comments so the shadow component does not introduce a foreign visual theme.

---

## Route and page matrix

| Route | Page type | Shared shell | Primary visual content |
| --- | --- | --- | --- |
| `/` | Home/latest | Full shell | Lead story, pinned stories, recent stories, more stories, most read, authors |
| `/archive` | Archive | Full shell | Search/filter bar, result count, story entries, load-more |
| `/search` | Search results | Full shell | Scope filter, ranked stories/forum results, highlights, states |
| `/tags` and `/tags?tag={tag}` | Tag directory/selected tag | Full shell | Tag search, counts, selected-tag stories/follow control |
| `/authors` | Author directory | Full shell | Contributor cards and become-author action |
| `/author/:handle` | Publication author profile | Full shell | Banner/avatar, author actions, pinned stories, archive |
| `/author/:handle/:rkey` | Canonical author article | Full shell | Article detail |
| `/post/:rkey` | Article | Full shell | Article detail and engagement |
| `/post/:handle/:rkey` | Article alias | Full shell | Redirect/rendered article |
| `/:rkey` / `/:handle/:rkey` | Article aliases | Full shell | Redirect/rendered article |
| `/preview/draft/:did/:rkey` | Draft preview | Author/editor shell | Non-public article preview |
| `/forum` | Forum index | Forum shell | Config, rules, search, topics, post cards, moderation |
| `/forum/create` | Forum composer | Forum shell | Markdown discussion composer and image alt text |
| `/forum/:handle/:rkey` | Forum thread | Forum shell | Thread, votes, replies, lock state, moderation |
| `/user/:identifier` | Public user profile | Full shell | Banner/avatar, tabs, forum posts, comments, lists |
| `/user/:identifier/lists` | Public list index | Full shell | List cards |
| `/user/:identifier/list/:rkey` | Public list detail | Full shell | Owner, description, item count, item rows, share/manage |
| `/auth` | Authentication | Reduced auth shell | Provider selection, OAuth/app-password/signup steps |
| `/email/verify` | Email result | Full shell | Auth-style confirmation/expired-link result and account-settings action |
| `/email/unsubscribe` | Email result | Full shell | Auth-style unsubscribe success/failure result and recovery action |
| `/email/manage` | Email management redirect | Full shell/redirect | Validates a management token, then redirects to account settings or shows an expired-link result |
| `/tools/typeahead` | Handle typeahead utility | Full shell | Interactive handle autocomplete demo plus public API documentation |
| `/notifications` | Notifications | Full shell | Unread/read sections, timestamps, actions |
| `/feed` | Personalized feed | Full shell | Feed actions, latest posts, load more, note panel |
| `/account` | Account overview | Account shell | Profile sidebar, saved/recent/followed/blocked content |
| `/account/saves` | Reading list | Account shell | Saved stories and remove controls |
| `/account/reads` | Recently viewed | Account shell | Recent story cards and remove controls |
| `/account/list` | Lists manager | Account shell | Owned lists and list dialogs |
| `/account/email` | Email routing | Account shell | Address routing table and save controls |
| `/account/feed` | Account feed placeholder | Account shell | “Your personal feed is coming soon.” status inside the account card |
| `/account/author` | Author profile editor | Account shell | Profile/banner/photo/pinned-post editor and preview |
| `/account/author/draft` | Draft index | Account shell | Draft records and create/edit actions |
| `/account/author/draft/:rkey` | Draft editor | Editor shell (no site header or footer) | Doc bar and menus, toolbar, document page, outline, preview, settings, version history |
| `/account/author/create` | Author creation | Account shell | Author onboarding/editor flow |
| `/become-an-author` | Contributor information | Full shell | Writer invitation and contribution guidance |
| `/docs` / `/docs/:slug` | Documentation | Docs shell | Sidebar, article, notes/TOC, previous/next |
| `/privacy` | Privacy legal page | Full shell | Narrow legal prose |
| `/terms` | Terms legal page | Full shell | Narrow legal prose |
| `/download` | Android test-build download | Full shell | Download CTA and installation help |
| any unmatched path | Not found | Full shell | 404 explanation and navigation/search actions |

---

## Page specifications

### Home — `/`

#### Ordering and selection

Selection lives in `src/lib/homeSections.ts` (`selectHomeSections`, `mostReadCandidates`, `rankMostRead`, limits in `HOME_LIMITS`), markup in `src/templates/home.ts`, and the route in `src/routes/home.ts` only fetches data and assembles the page. The home page renders, in order:

1. `Latest` section bar and story count (or “Temporarily unavailable” when the PDS can't be reached).
2. Lead column: the lead story (`posts[0]`, the newest), then up to three pinned stories in pinned order, excluding the lead.
3. Recent-stories rail beside the lead column: the next six newest stories.
4. `More stories`: the next three stories, with a `View all stories` link.
5. `Most read this week`, when at least one recent story has a recorded view.
6. `Meet the authors`.

No story appears twice: the lead and the pinned stories are excluded from the rail and from `More stories`, and rail stories are excluded from `More stories`.

Most-read candidates use stories from the last seven days, fall back to the last 30 days when fewer than three candidates exist, inspect at most 16 candidates, rank by public view backlinks (newest first on ties), and show up to six stories with at least one view. The section is omitted when no result has views. The ranking is edge-cached for ten minutes as uri/count pairs.

#### Home layout geometry

- Desktop front-page grid is an editorial two-column layout of approximately `minmax(0, 1.7fr)` for the lead and `minmax(300px, .85fr)` for the recent-story rail, with a desktop gap around 38px before later compact passes.
- Desktop grid top padding is approximately 34px in the editorial pass and is reduced through the responsive cascade.
- Lead image ratio is approximately 1.82:1 on desktop. Mobile passes make it shorter/taller by breakpoint: approximately 16:10 in the final narrow-phone cascade, with a maximum height tied to viewport width.
- Desktop lead headline is Lora, `clamp(2.35rem, 4.4vw, 3.8rem)`, with approximately `-.055em` tracking. Compact passes reduce it to `clamp(2.15rem, 10vw, 3rem)` at 480px and approximately `1.7rem` at 420px in the final cascade.
- Desktop lead summary is approximately 19px, `#e0d9c8` in dark mode, maximum width 680px; mobile passes reduce it to 18px and then 16px with 1.5 line-height.
- Lead footer has no top rule; spacing alone (approximately 18px top margin) separates it from the summary. On narrow phones the read link is hidden because metadata and the linked title/image remain available.
- Side stories use transparent editorial rows, fine rules, approximately 13px gaps, 15px vertical padding, and an 84px image column in compact mobile passes.
- Archive/home story cards in the effective editorial pass are ruled rows rather than raised cards; hover lift is suppressed in favor of subtle color/border changes.
- Home author and archive sections use `content-visibility: auto` to reduce rendering cost on long pages.

#### Lead story

- Full-width linked cover or branded screenshot placeholder.
- Source image uses `wide_card`, with 640w `wide_small` and 1280w `wide_medium` variants in `srcset`.
- Emitted image dimensions: 1200 × 686.
- `sizes`: `(max-width: 760px) 100vw, 700px`.
- `fetchpriority="high"`, `decoding="async"`, and empty alt because the linked title is the accessible label.
- Linked image has an `aria-label` of `Read {title}`.
- Lora headline and optional summary/dek.
- Footer has author/date attribution, Likes, Reposts, Comments, Saves, and Reads counts, and a `Read story` action.
- The current source does **not** emit the older “Most recent” eyebrow; documentation must not imply that it is currently present.

#### Supporting stories

- Up to six `.side-story` rows.
- Optional `feed_thumb` image, approximately 400 × 275 source dimensions and 100px display width.
- Images are lazy and async decoded.
- No-cover stories use the available excerpt in the text column.
- Story title, optional two-line clamped dek (no-cover rows only), author byline, date, and interaction counts.
- Rows use fine separators, not heavy cards.

#### Pinned and archive stories

- Pinned section heading: `Pinned stories`.
- Pinned cover: `feed_card`, emitted 600 × 340, lazy-loaded, decorative empty alt.
- No-cover pinned stories may show a short excerpt.
- Archive stories use `feed_small`, emitted 1200 × 686, responsive full-width on mobile, lazy-loaded, async decoded.
- `More stories` entries include headline, author, optional excerpt, metadata, and a `Read` link.

#### Authors and empty states

- Authors are everyone with a story on the page, deduplicated by DID, in order of first appearance.
- Author cards show avatar or placeholder, display name, handle, and the author's total story count across the publication (the same number `/authors` shows).
- `Meet the authors` includes an `All authors` action.
- If the PDS is reachable but empty, show “No stories have been published yet. Please check back soon.”
- If the Coffee & Code PDS cannot be reached, show a temporary-unavailability message instead.

#### Dates, motion, and refresh

- Story dates render as `<time datetime data-relative-time>` with the full date in `title`: “Just now”, “N min ago”, “N hours ago” (under 48 hours), “N days ago” (under a week), then the full date. `layout.js` re-derives them on load and every minute, so a copy served from the service-worker cache never shows stale ages.
- The entrance animation (`home-hero-rise`) and scroll reveal (`.home-reveal`) live in `layout.css` and `layout.js`. The hidden reveal state is only applied by script, and reduced-motion readers get the static page.
- The service worker serves the cached front page first and posts `HOME_NEW_POST` when the network copy has a different lead story. If the reader hasn't interacted yet (near the top, within about eight seconds of load) the page reloads; otherwise a “New stories have been published” toast offers a `Show` button. The worker finds the lead by `class="lead-story"` and the `lead-image` link, so those must stay on the lead markup (covered by `test/home.test.ts`).
- The front page emits schema.org `WebSite` and `NewsMediaOrganization` JSON-LD.

### Article detail

#### Routes and frame

Supported article routes include `/post/:rkey`, `/post/:handle/:rkey`, canonical `/author/:handle/:rkey`, `/:rkey`, and `/:handle/:rkey`. Draft previews use `/preview/draft/:did/:rkey`.

The article frame is a centered grid with:

- Main column: maximum 820px.
- Rail: minimum 210px, maximum 270px.
- Grid gap: `clamp(42px, 6vw, 84px)`.
- Overall article frame: maximum 1180px.

At 900px and below, the rail becomes a full-width static block. At 600px and below, rail lists become one column.

A fixed `.reading-progress` bar is 3px high, spans the viewport from left to right, sits at `top: 0`, and uses `z-index: 320`.

Scheduled articles render at their URLs but are excluded from public listings and marked noindex. A scheduled banner explains that the article is not publicly listed and can be previewed by anyone with the link. This banner is hidden in print and browser-run output.

#### Header and metadata

- Back link: `fa-arrow-left`, uppercase, 12px, `.1em` tracking; minimum 44px mobile height.
- Headline: Lora, `clamp(2.7rem, 6vw, 5rem)`, 1.01 line-height, `-.06em` tracking.
- Optional dek: Lora, responsive `clamp(1.2rem, 2vw, 1.45rem)`, muted/pale coffee color.
- Byline: small muted Source Sans 3, inline 20px avatars; supports co-authors.
- Author avatars elsewhere: approximately 36px.
- Updated articles show `fa-rotate`, update notes, and an expandable update history when available.
- Reading time is calculated at approximately 200 words per minute and shown as `N min read`.
- Tags use a fine line border, accent text, 13px type, and 4px 10px padding.
- Cover is approximately 1.8:1, maximum 820px, `object-fit: cover`, with approximately 20px vertical mobile margin.

#### Prose

- Reader font and size are controlled by `--reader-font` and `--reader-size`.
- Default: 19px, line-height 1.84.
- Small screens: cap at 18px, line-height approximately 1.75.
- Headings: Lora and ink.
- Paragraphs/list items: dark `#eee9dc`; light `#463c2b`.
- Links: accent, underlined, 3px underline offset.
- Blockquotes: 3px accent rule, Lora italic, 1.35rem, 24px left padding.
- Inline code and code panels use raised surfaces and local overflow.
- Tables have collapsed borders, raised headers, `.8rem` cell padding, alternating rows, and horizontal scrolling below 480px.
- Images are full content width with 4px radius.
- Galleries scroll horizontally with 12px gaps, scroll snap, and up to 360px figures.
- Video and embeds become full width on small screens.

#### Article rail and engagement

The rail is sticky at `top: 108px` above 900px. It uses a raised translucent coffee surface, a 3px accent top rule, and 15px 18px 18px padding.

The rail may contain:

- Engagement: Reads, Like, Dislike, Save, Add to list, Comments.
- Sources.
- Related posts.
- Up to six authors.

Engagement controls are approximately 32px high on desktop and at least 44px on mobile. They use raised backgrounds, 1px borders, 2px radii, and translucent accent/bright accent border on hover or pressed state.

Sharing offers Bluesky, Reddit, Threads, Facebook, native share when supported, copy full link, and copy short link. The copy panel is raised, bordered, 2px radius, and offers explicit full/short options. Source links use a Lora heading and `fa-arrow-up-right-from-square`.

View records, reactions, saves, lists, comments, and async counts must report loading and failure states without blocking article reading.

#### Comments and recommendations

`<sequoia-comments>` remains in the article reading flow. Its theme variables, geometry, nested replies, live statuses, editing/deleting, likes, and pagination are specified in [Custom components](#custom-components).

`Continue reading` is maximum 1180px and uses three columns on desktop, two below 760px, and compact 112px thumbnail/text rows at 520px. At 520px, excerpts hide and headlines are approximately 17px. Recommendation cards use top rules and 28px grid gaps. Recommendation selection prioritizes overlapping tags, then stories by the same author, then newest stories, while omitting the current article.

#### Reading-position resume

- Position is stored per article in localStorage.
- A saved position between 3% and 95%, less than 30 days old, produces a resume toast near the bottom center.
- Toast: raised background, strong border, `0 10px 30px rgba(0, 0, 0, .45)` shadow, Resume and Dismiss actions.
- It automatically disappears after 20 seconds.

### Archive — `/archive`

- Uses the shared search bar.
- Query placeholder: `Search stories by title, author, or keyword`.
- Filters: Author, Year, Order, With images.
- Select changes submit immediately.
- Active filters receive accent border/translucent accent background; Clear spans the filter grid when applicable.
- Search field: raised background, strong border, 3px radius, minimum 50px height, 14px left padding.
- Submit: accent background, uppercase bold 13px, 20px horizontal padding.
- At 520px: two-column filter grid, select minimum 44px, toggle minimum 46px, reduced 3px radius, Clear spans both columns.
- Results use a ruled heading, date eyebrow, Lora headline, excerpt, view count, and read action.
- Desktop archive entries use a three-column editorial grid; compact mobile passes turn entries into thumbnail/text rows.
- Mobile archive thumbnails are approximately 76px square and shrink to approximately 60px below 420px.
- Coverless archive rows omit the image column rather than showing a broken or empty image box.
- The narrowest mobile passes hide descriptions and date eyebrows so titles, metadata, and thumbnails remain scannable.
- `content-visibility: auto` is used for long archive content.
- Pagination requests `/api/archive/more` in batches of 30 and uses `Load 30 more stories`.
- Distinguish no published stories from no stories matching current filters.

### Search — `/search`

Search supports `scope=all`, `scope=stories`, and `scope=forum`.

- Scope labels: Everything, Stories, Forum.
- Story field weights: title 6, description 4, tags 4, author 3, content 1.
- Forum field weights: title 6, tags 4, author/name 3, content 1.
- Results are relevance-ranked and matched terms are highlighted with `<mark>`.
- Each result type is capped at 50 matches.
- Search pages are noindexed.
- Story results include eyebrow/byline/date, Lora title, muted snippet, and accent highlights.
- Forum results use corresponding discussion metadata.
- Empty states distinguish no query, no matches, and search failure.
- Story and forum failures are reported independently when one source is unavailable.

The header search control links to `/search` and, when JavaScript is available, lazy-loads the AI search modal. The shared `renderSearchBar` component is used by archive and forum rather than duplicating form markup.

### Tags — `/tags` and tag pages

- Heading: `Browse by tag`.
- Introductory explanatory copy.
- Search control with at least 44px control height.
- Directory of bordered tag items with label and post count.
- Selected tag uses accent border/background.
- Selected view shows matching stories and a Follow tag control.
- Story presentation reuses archive story styles.

### Authors — `/authors`

- Header has Authors heading and contributor framing.
- Two-column grid on desktop; one column on mobile.
- Card: 64px circular avatar/placeholder, 14px gap, 16px padding, Lora name around 20px, muted handle, accent story count.
- Empty state is explicit when no authors exist.
- Includes a `Become an author` action.

### Become an author — `/become-an-author`

- Uses a focused `.author-invitation` section rather than a multi-column marketing layout.
- Heading: `Become an author`.
- Intro explains that prospective writers should DM the publication owner on Bluesky with a document and publication link for review.
- External links use safe `noopener noreferrer` behavior.
- Steps render as an ordered list with Lora-style editorial subheadings:
  1. Create your publication in Leaflet.
  2. Send the post's view link by Bluesky DM.
  3. Publish stories through Leaflet after the publication is linked.
- Tone is direct and human, not conversion-oriented; there is no large promotional hero image or marketing CTA bar.

### Publication author profile — `/author/:handle`

- Canonical handle redirects to the resolved author handle.
- Optional 3:1 banner.
- 88px avatar, name, handle, pronouns.
- Actions: View user profile, Follow, Subscribe when publication metadata exists, Block, and Germ/message action where available.
- Description and pinned posts precede story archive.
- Pinned posts: two columns desktop; compact thumbnail rows below 760px; 16:9 images and 16px/18px content padding.
- Story archive reuses shared archive story styles.

### Public user profile — `/user/:identifier`

- Optional 3:1 banner.
- Desktop avatar: 104px and overlapping header by approximately `-34px 0 20px 28px`.
- Mobile avatar: 76px.
- Avatar has 4px paper-colored border.
- Coffee & Code profile override is preferred over Bluesky profile data.
- Name, handle, pronouns, description, and actions are shown.
- Actions may include Open author profile, View on Bluesky, Follow, Subscribe, Block, and Germ/message.
- Tabs: Forum, Comments, Lists.
- Tabs use uppercase Source Sans 3, 2px accent active border, 10px 2px padding, and 22px gap.
- Profile tab behavior is progressive enhancement: anchors link to hashes, JavaScript assigns `role="tab"`, toggles `aria-selected`, hides inactive panels, activates the panel named by the initial hash, updates the hash with `history.replaceState`, and responds to `hashchange`.
- Forum activity uses compact bottom-rule rows.
- Comment timeline: 130px date/body split with 20px gap and 22px 8px padding desktop; one column and 18px vertical padding mobile.
- Lists use bordered list cards.

### Lists — account and public list pages

- List records support title, about text, emoji or URL icon, and blob image.
- Index icon: generally 40px, with list cards using approximately 48px icon space.
- Detail icon: 64px.
- Empty icon: `fa-list`.
- Emoji icon: approximately 22–34px.
- Cards: 1px border, 14px/16px padding.
- Detail page shows owner, about text, item-count section heading, copy-share-link action, item rows, and optional manage controls.
- Add/remove controls appear only when authenticated and authorized.
- Account list management includes a create/edit form with Title (required, maximum 120 characters), About (optional, maximum 2000 characters), and Icon (optional emoji or HTTPS image URL, maximum 2048 characters).
- List form actions use the standard account action pattern with a submit button, conditional Cancel control, and polite status region.
- Account copy explains that lists are public, saved to the visitor's AT Protocol account, populated from story pages, and shareable by link.
- List dialogs: raised paper-deep card, strong border, dark backdrop, maximum width around 440px.

### Forum — `/forum`

#### Forum geometry

- Forum index maximum width: approximately 900px, centered.
- Thread maximum width: approximately 820px.
- Forum header uses a 1px bottom rule, approximately 28px bottom margin, and 22px bottom padding.
- Forum headings use Lora and clamp around 2.3rem upward depending on viewport.
- Rules/composer surfaces use paper-deep with 1px line borders.
- Post cards are separated by bottom rules rather than heavy shadows.
- Vote controls are transparent bordered buttons; selected votes use accent-filled treatment.
- Composer/reply forms use a grid gap around 14px; textareas resize vertically.
- Reply form surface uses paper-deep, 1px border, approximately 18px padding, and 20px vertical margin.
- Replies have a 1px strong left border, 4px vertical padding, and 16px left padding. Desktop indentation is `min(depth, 5) * 18px`; mobile indentation is reduced to approximately 8px per depth step.
- Forum figures are constrained to roughly 520px width and 600px height while preserving responsive behavior.
- Forum status text is accent-colored at 14px; error status uses a warm red (`#ffb4a8` in the dark cascade).

#### Index

- Forum configuration supplies name, description, rules, tags, and moderators.
- If configuration is missing or cannot load, show a titled 502/503 error page rather than a blank shell.
- Header contains forum name and sanitized Markdown description.
- Community rules render as an ordered list in an aside.
- `Start a discussion` is a prominent action.
- Search uses the shared search bar with:
  - Placeholder `Search discussions by title, text, or topic`.
  - Topic select from configured tags.
  - Order select: Newest or Top.
- Section bar: Discussions and count.
- Cards show 34px avatar, author link, time, optional Pinned badge, Lora title, sanitized Markdown excerpt, vote controls, topic links, and permitted moderation controls.
- Hidden posts are omitted. Pinned posts sort first. Top order uses vote score; newest order uses creation time.
- Pagination uses an Older discussions action.
- Empty state: `No discussions yet. Be the first to post.`

#### Composer

- `/forum/create` has a Back to forum link, `Start a discussion` heading, and introductory copy.
- Composer card has avatar/placeholder, title input (maximum 300 characters), Markdown textarea, attachment area, and image-alt-text textarea.
- Image input accepts PNG, JPEG, WebP, and GIF, with multiple files.
- Alt text is one line per image and is required for uploaded images.
- Toolbar includes image upload, topic tags with configured datalist, Markdown supported hint, and Post.
- Signed-in state is required to publish.

#### Thread and replies

- Canonical route: `/forum/{canonical-handle}/{rkey}`; noncanonical handles redirect.
- Thread has All discussions back link, optional Pinned discussion eyebrow, title, 40px author avatar, author/date line, sanitized Markdown, images, voting, tags, moderation controls, and Replies section/count.
- Locked threads display `Replies are locked by a forum moderator.` and omit reply composer.
- Open threads provide a reply composer with Markdown, image upload, and alt text.
- Replies are nested, visually indented with CSS depth capped at five, and recursion is guarded against malformed cycles.
- Hidden replies are omitted.
- Reply controls include vote, moderation actions, and Reply unless locked.
- Owner/moderator-only controls: pin, lock, hide, and remove.
- Coffee & Code blocks hide the blocked account’s stories, comments, forum posts and forum replies from the viewer. A separate Bluesky block is optional and independent.

### Authentication — `/auth`

- Auth page maximum width: 1020px.
- Desktop two-column layout with 48px gap; collapses below 1020px.
- Lora responsive heading; 18px intro with 1.6 line-height.
- Benefits use icon + strong/secondary-copy rows:
  - `fa-bookmark` — Build a reading list; saved stories pick back up on any device.
  - `fa-heart` — Like the work you enjoy; likes, dislikes, and reading history travel with the account.
  - `fa-comments` — Join the community; comment, reply, and post in the forum.
  - `fa-bell` — Stay in the loop; follow authors/tags and receive matching-story notifications.
  - `fa-feather` — Write with us; author accounts get a profile, drafts, and publishing tools.
- Auth card: raised paper-deep surface, accent border, 24px desktop padding, 14px small-screen padding.
- Provider buttons: paper background, fine border, minimum 52px height, icon column, provider name/description, chevron.
- Providers include Coffee & Code (`account.coffeencode.cc`), generic AT Protocol handle, Google, GitHub, app-password details, and Create Coffee & Code account.
- Signed-in state shows avatar/placeholder, `Welcome, {name}`, handle, optional pronouns, optional next-sign-in/copy detail, and `Continue to Coffee & Code`.
- Signed-out state shows a logout icon, `You've signed out`, copy explaining that identity/data remain on the visitor's server, and `Sign back in`.
- Waiting state: centered `fa-circle-notch fa-spin`, approximately 30px accent spinner, `Connecting…`, detail text, and Cancel.
- Provider-down state: disabled button, `aria-disabled`, reduced opacity, `Account host is currently down` replacing the provider description, and a title pointing readers to status information.
- App-password sign-in is a native `<details>` row with key icon, rotating chevron, handle and app-password inputs, and a warning that app-password sign-in skips the permissions screen.
- Google/GitHub signup flows may show summary avatar, password step, review step, name, email, handle, photo, and existing-account state.
- The handle signup suffix is `.coffeencode.cc`; handle input is lowercase/unspellchecked and limited to 2–20 characters in the signup review form.
- Existing-account state offers Continue with Coffee & Code, Use a handle, and Cancel.
- Invite-code creation can reveal a code panel with a monospace code and Copy invite code action.
- Inputs are paper background, fine border, minimum 48px height, and approximately 17px text.
- Signup/auth avatars are 56px or 96px depending on state.

### Email result pages — `/email/verify`, `/email/unsubscribe`, and `/email/manage`

- These pages reuse the auth-page visual pattern: centered/narrow auth page, Lora heading, `.auth-page__intro` explanatory copy, and a filled accent `.login-button` recovery action.
- Verification success says the address is confirmed and links back to account settings.
- Missing, expired, or already-used verification tokens show `Link expired` with instructions to request a new verification email.
- Unsubscribe success says email notifications are off and links to account settings.
- Invalid unsubscribe links show `Unsubscribe failed`; changed links direct the visitor to sign in and update settings.
- `/email/manage` redirects valid management links to `/account`; invalid/expired management links show the same restrained expired-link result.

### Handle typeahead utility — `/tools/typeahead`

- Maximum width: 720px, centered.
- Heading: Lora, `clamp(2.4rem, 6vw, 4rem)`, `-.04em` tracking, 1.05 line-height, 18px bottom margin.
- Intro: muted, 18px, 1.55 line-height, 26px bottom margin.
- Interactive component: `<handle-typeahead>` wired to the same-origin `/api/typeahead/searchActorsTypeahead` endpoint.
- Selection status: muted, 14px, minimum height 1.4em, polite live region.
- API section: 1px top rule, 40px top margin, 22px top padding.
- API heading: 16px uppercase with `.1em` tracking.
- API copy: muted, 15px, 1.6 line-height.
- Code examples: monospace `.92em`; blocks use paper-deep, 1px line border, 4px radius, 12px 14px padding, and horizontal overflow.
- The public API is CORS-enabled, accepts `q` and optional `limit` 1–100, and returns sanitized actor profile views.

### Notifications — `/notifications`

- Maximum width: 860px.
- Lora heading: `clamp(2.8rem, 7vw, 5rem)`.
- Intro: 19px, 1.55 line-height.
- Action controls use flex layout and stack below 600px.
- Sections: Unread and Read.
- Rows: 20px icon column, 40px avatar column, flexible content, 18px vertical padding, bottom rules.
- Like icon uses `#ed6b79`.
- Story links use accent underline.
- Timestamps are muted 12px.
- Empty states are explicit polite live-status regions.

### Account shell and pages

#### Layout

Account content overrides the normal page width to a maximum of 1440px. The main grid is:

```css
.account-layout {
  align-items: start;
  display: grid;
  gap: clamp(24px, 3vw, 40px);
  grid-template-columns:
    minmax(240px, 300px)
    minmax(0, 1.4fr)
    minmax(260px, 1fr);
}
```

- Sidebar is sticky at `top: 96px` above the mobile breakpoint.
- Cards: paper-deep, 1px line border, 4px radius, 20px padding.
- At 1100px: two columns, secondary content below the main.
- At 760px: one column, static sidebar, horizontal profile card.

#### Sidebar and navigation

Profile sidebar includes 80px avatar/placeholder, display name, handle, pronouns, bio, Edit profile, Log out, and section navigation.

Navigation icons include:

- `fa-house`
- `fa-bookmark`
- `fa-clock-rotate-left`
- `fa-list`
- `fa-rss`
- `fa-users`
- `fa-palette`
- `fa-bell`
- `fa-envelope`
- `fa-route`
- `fa-ban`
- `fa-feather`
- `fa-pen-to-square`

#### Saved and recent stories

- Story cards have 42px avatar, optional 92px cover, and 72px cover below 560px.
- Lora title is around 19px.
- Excerpt is muted.
- Remove controls are explicit and keyboard accessible.
- Cards use bottom rules and restrained surfaces rather than heavy panels.

#### Appearance

- Theme radio chips: System, Dark, Light.
- Site font chips: Sans, Serif, Mono, System, Inter, Atkinson, Merriweather, Fraunces.
- Story font has the same choices.
- Story size range: 14px–26px, default 19px.
- Chips use 999px radius, minimum 38px height, and accent selected state.
- The size control is a range input paired with a live `19px`-style output.
- Preference status uses a polite live region.
- Explanatory copy states that preferences are saved to the visitor's AT Protocol account and synced anywhere they sign in.

#### Browser notifications

- Browser-enable checkbox.
- Topics:
  - Comments on my stories.
  - Replies to my comments.
  - Likes.
  - Reads of my stories.
  - New stories from people and tags followed.
- Subscription state and browser errors use status/live regions.

#### Email notifications and routing

- Email enable/disable checkbox.
- Delivery choices: As they publish, Daily brief, Weekly brief.
- Email list, Add email form, account-email shortcut, and confirmation flow for other addresses.
- Optional filters per address.
- Delivery pills: 999px radius, minimum 32px height.
- `/account/email` explains All stories versus Only selected.
- Routing table is horizontally scrollable and includes addresses, source groups, checkboxes, and modes.
- Save routing action uses `fa-route`.

#### Blocks

- Blocked account rows show avatar/name and circular 30px Unblock controls.
- Explanatory copy is muted.
- Coffee & Code block state is separate from Bluesky block state.
- The account-page copy says Coffee & Code blocks hide that account's stories, comments, forum posts and replies for the viewer, while other people's replies under their comments stay visible.

#### Account feed placeholder

`/account/feed` uses the standard account shell and a single account card headed `Your feed`. Its current content is the status message “Your personal feed is coming soon.” Do not document it as a functional feed-management page until the implementation changes.

### Author profile editor — `/account/author`

- Two-column workspace: editable fields and sticky preview.
- Workspace gap: `clamp(24px, 4vw, 48px)`.
- Fields use two columns until 760px.
- Fields: display name, pronouns, bio, profile photo/remove, banner/remove, pinned post selection, and optional Bluesky sync.
- Preview: 3:1 banner, 76px avatar, Lora name, pronouns, bio.
- Preview becomes static below 760px.
- Profile data is written to `cc.coffeencode.profile` and is preferred on public Coffee & Code user pages.

### Drafts and editor — `/account/author/draft*`

Draft records are `cc.coffeencode.author.draft` and are noindexed.

#### Workspace

The editor page adds `layout--editor` to `<body>`, which hides the site header, mobile tab bar, footer, and back-to-top button on this page only. The editor is ProseMirror (`src/client/features/editor/`), loaded as its own chunk.

```css
body.layout--editor {
  --doc-bar-h: 58px;
  --doc-tools-h: 46px;
  --doc-side-w: 360px;
  --doc-outline-w: 230px;
  --doc-canvas: #1c110c; /* #ebe5d9 in the light theme */
}
```

- Doc bar: fixed, full width, 58px tall, paper background, bottom rule. Mug link to all drafts, Lora 17px story title (click to edit the title), save status, Docs-style menubar (File, Edit, View, Insert, Format, Table, Help), then version history, preview, and settings icon buttons, the published-story link, a pill accent Publish button, and the account avatar.
- Toolbar: fixed under the doc bar, paper-deep pill, 34px tall, 28px buttons with 4px radius; undo/redo, text style select, marks, alignment, lists and indent, inserts, clear formatting, spellcheck; table tools appear only while the cursor is in a table; outline and shortcuts sit at the right.
- Canvas: `--doc-canvas` background under the page. Page sheet: paper, 1px border, 4px radius, large shadow, max 860px, 64px/80px padding (32px/22px below 900px).
- Title: Lora 36px bold inside the document; description: 18px muted with a bottom rule. Both are part of the undoable document.
- Outline: fixed 230px left column listing headings; the current section gets an accent left rule.
- Side panels (story settings, version history): fixed 360px right column under the toolbar; the page shifts left to stay clear.
- Preview: two equal columns (editor and live preview), one column below 900px.
- Version viewer: overlays the page with a bar holding the version name, Restore, and close.
- Word count: fixed pill at bottom left; opens a word count dialog.
- Find and replace: fixed card under the toolbar at the right.
- Media and embeds are atom blocks: paper-deep card, 6px radius, uppercase label header with actions, fields below; selected blocks get an accent ring.
- Tables: full-width fixed layout; dashed cell guides when borders are off, header row on paper-deep, striped rows on request; selected cells get an accent wash.
- Menus, context menus, and the table size picker: paper surface, strong border, 8px radius, large shadow.
- Publish dialog: transparent dialog shell, dark translucent backdrop, paper card, 10px radius, large shadow, maximum 520px.
- Spellcheck popover and slash menu: paper surface, strong border, 8px radius, fixed positioning.

### Feed — `/feed`

- Maximum width: 920px.
- Heading: `A feed shaped by you.`, Lora, `clamp(2.7rem, 7vw, 5rem)`.
- Intro: 20px, 1.65 line-height.
- Actions: Open feed on Bluesky and Manage your feed.
- Primary CTA: accent background, minimum 48px, 11px 18px padding.
- Latest posts section.
- Initial rendering shows skeleton/loading structure, then hydrates from the Bluesky AppView through `/api/feed/posts`.
- Signed-out visitors receive the public fallback feed; authenticated visitors receive the personalized feed where available.
- Feed posts: 23px vertical padding, 44px avatar, 17px text, 1.65 line-height.
- Each post can show author/handle, timestamp, Bluesky link, faceted text, and up to four images.
- Images use responsive auto-fit grid and approximately 1.5 ratio.
- Load more: transparent, strong border, accent text, minimum 46px.
- Note panel: paper-deep, 22px/26px padding.
- Below 520px, text/images lose the 56px left offset and note padding reduces to 18px.

### Documentation — `/docs` and `/docs/:slug`

- Documentation page content is `calc(100% - 48px)` with no maximum width.
- Wide layout: 260px navigation, flexible article, 220px notes/TOC, gap `clamp(28px, 4vw, 64px)`.
- Landing page omits right notes column.
- Sidebar is sticky at `top: 96px`, 8px radius, 8px/10px padding, fine section top rules, and accent-tinted active state.
- Collapsible sections rotate their chevron.
- Sidebar icon mapping:
  - Services/API — `fa-server`.
  - Guides/start — `fa-rocket`.
  - Deploy/host — `fa-cloud-arrow-up`.
  - Reference — `fa-book`.
  - SDK — `fa-code`.
  - Fallback — `fa-folder-open`.
- Article has back link, heading `clamp(2rem, 4vw, 2.9rem)`, 17px dek, 13px updated date, and a bottom rule.
- Documentation prose is unconstrained inside the article column so code/reference material can use the available width.
- Right notes are sticky at `top: 96px`, muted, 13px, with a left rule.
- Previous/next links are two bordered cards, 10px radius, 14px/16px padding.
- At 1080px: single-column layout, static bordered sidebar, hidden TOC/notes, one-column previous/next cards.

### Legal pages — `/privacy` and `/terms`

- `.privacy-page` maximum width: 760px.
- Margin: approximately 18px auto 64px.
- Line-height: 1.7.
- H2: Lora, 24px desktop and 21px mobile.
- Lists: 22px left padding and 10px item margin.
- Updated date: muted, 14px.

### Download — `/download`

This is an unlinked Android test-build page.

- Maximum width: 640px, centered.
- Top padding: 48px.
- Uppercase accent eyebrow.
- Lora heading: `clamp(2.6rem, 7vw, 4.4rem)`.
- Intro: 18px, 1.55 line-height.
- Download CTA: accent background, paper text, 6px radius, 16px/36px padding, uppercase bold 15px.
- Installation help is a top-ruled expandable `<details>` block.

### Not found

- `.not-found` maximum width: 600px.
- Approximately 60px margin.
- Heading around 3rem.
- Muted explanation.
- Actions stack with 12px gap.
- Actions use `read-link`, arrow icons, Home, Browse archive, and Search articles.

---

## Client-side behavior

### Shared shell

- `/components/atproto-auth.js` is loaded for auth state and account actions.
- Page scroll positions are restored from `sessionStorage` key `cc.scrollPositions`.
- Header compacts after `scrollY > 80`.
- On mobile, the header finger-follows upward while scrolling down and restores while scrolling up.
- Back-to-top appears after `scrollY > 300`.
- Mobile nav closes on route selection, outside click, Escape, and viewport expansion.
- Umami analytics loads after page load and idle time.
- Account, block, unfollow, and feed-client dialogs are globally available where their actions require them.

### Search

The search module is loaded only when search is opened:

```text
https://4f82ebeb-ab5a-498a-a186-aad0c0dd760a.search.ai.cloudflare.com/assets/v0.0.40/search-snippet.es.js
```

`<search-modal-snippet>` uses:

- `api-url="https://search.coffeencode.cc"`.
- Placeholder `Search Coffee & Code`.
- Maximum 25 results.
- Maximum 7 rendered results.
- URL and date display enabled.

If the module fails, the visitor is redirected to `/search`, where the server-rendered search remains available.

### Reading and article engagement

- Reading progress scales from zero to one based on document scroll fraction.
- Per-article reading positions are stored locally and may produce the resume toast.
- View/comment counters on story cards load asynchronously and display a dash while pending.
- Reactions can be added, switched, or removed for signed-in readers; signed-out totals remain visible.
- Save and Add to list flows use accessible dialogs.
- Comments support load, post, reply, like, edit, delete, verification badge loading, and Load older comments.
- Recommendations and engagement UI can be hidden in browser-run screenshot mode.

### Archive, feeds, notifications, and account

- Archive load-more calls `/api/archive/more` in batches of 30.
- Feed posts load through `/api/feed/posts`; the feed supports initial and subsequent loading.
- Notification sections distinguish unread and read state.
- Appearance preferences are applied immediately and persisted under `cc.preferences`.
- Account pages restore the signed-in account and show provider/auth state where needed.
- Browser notification subscriptions and topic preferences use status/live regions.
- Email address confirmation and routing saves report their current state rather than failing silently.

### Draft editor

- Draft editor state is client-managed around the server-rendered record. The document (title, description, body) is one ProseMirror document, so undo covers text, blocks, media, and tables; story settings are outside it.
- Undo history is saved with the draft record (`editorHistory`) within the PDS request size limit, so undo survives a reload.
- Versions are `cc.coffeencode.author.draftVersion` records: saved about every minute while editing, on publish, before a restore, and on demand.
- Slash menu, spellcheck, media insertion, link cards, Bluesky embeds, and publish flow are transient fixed-position or dialog UI and must remain keyboard reachable.
- Draft preview is explicitly non-public/noindex until publication.

---

## Font Awesome icon inventory

Font Awesome 6.7.2 is loaded from cdnjs. Use the existing family/class names rather than substituting emoji for interface icons.

### Brands

```text
fa-brands fa-bluesky
fa-brands fa-facebook-f
fa-brands fa-github
fa-brands fa-google
fa-brands fa-reddit-alien
fa-brands fa-threads
```

### Regular

```text
fa-regular fa-bookmark
fa-regular fa-circle-question
fa-regular fa-clock
fa-regular fa-comment
fa-regular fa-eye
fa-regular fa-image
fa-regular fa-newspaper
fa-regular fa-rectangle-list
fa-regular fa-thumbs-down
fa-regular fa-thumbs-up
```

### Solid

```text
fa-solid fa-align-center
fa-solid fa-align-justify
fa-solid fa-align-left
fa-solid fa-align-right
fa-solid fa-arrow-down
fa-solid fa-arrow-left
fa-solid fa-arrow-right
fa-solid fa-arrow-up
fa-solid fa-arrow-up-right-from-square
fa-solid fa-arrows-rotate
fa-solid fa-at
fa-solid fa-ban
fa-solid fa-bell
fa-solid fa-bold
fa-solid fa-bolt
fa-solid fa-book
fa-solid fa-book-open
fa-solid fa-bookmark
fa-solid fa-check
fa-solid fa-chevron-right
fa-solid fa-circle-notch
fa-solid fa-circle-user
fa-solid fa-clock-rotate-left
fa-solid fa-cloud-arrow-up
fa-solid fa-code
fa-solid fa-comments
fa-solid fa-envelope
fa-solid fa-eraser
fa-solid fa-eye
fa-solid fa-feather
fa-solid fa-file-code
fa-solid fa-file-import
fa-solid fa-film
fa-solid fa-folder-open
fa-solid fa-gear
fa-solid fa-globe
fa-solid fa-heading
fa-solid fa-heart
fa-solid fa-house
fa-solid fa-image
fa-solid fa-italic
fa-solid fa-key
fa-solid fa-link
fa-solid fa-list
fa-solid fa-list-ol
fa-solid fa-list-ul
fa-solid fa-magnifying-glass
fa-solid fa-minus
fa-solid fa-mug-hot
fa-solid fa-newspaper
fa-solid fa-palette
fa-solid fa-paper-plane
fa-solid fa-paragraph
fa-solid fa-pen
fa-solid fa-pen-to-square
fa-solid fa-plus
fa-solid fa-quote-left
fa-solid fa-right-from-bracket
fa-solid fa-rocket
fa-solid fa-rotate
fa-solid fa-route
fa-solid fa-rss
fa-solid fa-server
fa-solid fa-share-nodes
fa-solid fa-spell-check
fa-solid fa-square-check
fa-solid fa-strikethrough
fa-solid fa-tag
fa-solid fa-thumbtack
fa-solid fa-trash
fa-solid fa-trash-can
fa-solid fa-underline
fa-solid fa-user
fa-solid fa-user-pen
fa-solid fa-user-plus
fa-solid fa-users
fa-solid fa-window-restore
fa-solid fa-xmark
```

Legacy aliases still used in the footer include `fas fa-rss` and `fas fa-sitemap`.

Icon rules:

- Decorative icons use `aria-hidden="true"`.
- Icon-only actions need an accessible name.
- Keep icon family consistent within a control: regular/solid state changes are intentional for selected bookmark/heart/thumb controls.
- Use `fa-arrow-right` for read/navigation actions, `fa-arrow-left` for back actions, and `fa-arrow-up` for back-to-top.

---

## Metadata and non-visual endpoints

These endpoints are part of the publication surface even though they do not render a normal page:

- `/.well-known/atproto-did`
- `/.well-known/site.standard.publication`
- `/.well-known/site.standard.publication/author/danielmorrisey.com`
- `/rss.xml`
- `/author/:handle/rss.xml`
- `/tag/:tag/rss.xml`
- `/user/:identifier/list/:rkey/rss.xml`
- `/news-sitemap.xml`
- `/robots.txt`
- `/sitemap.xml`

RSS behavior:

- Root feed: up to 10 posts.
- Author feed: up to 30 posts.
- Tag feed: up to 30 posts.
- List feed: up to 50 posts.
- Each item includes title, link, GUID, publication date, and description.

Sitemap behavior:

- Sitemap includes publication root, authors, and article URLs.
- News sitemap includes posts from the last two days.
- `robots.txt` disallows `/search` and points to sitemap URLs.

Canonical and social metadata must identify the actual page URL, title, description, type, and image; do not invent fixed story or author values in the template.

---

## Implementation discrepancies and maintenance rules

### Known discrepancies in the current implementation

1. **Mobile hamburger visibility:** Fixed in the implementation: below 760px the final media cascade now sets `.hamburger-button` to `display: inline-flex`, so the JavaScript-implemented menu is available.
2. **Home “Most recent” eyebrow:** Older design prose described an eyebrow above the lead, but `src/routes/home.ts` does not currently emit it. The effective home design is the rendered `Latest` bar plus the lead title/summary/meta.
3. **Desktop nav descriptions:** Older documents list Latest / Archive / Authors and RSS in the primary header. The current markup uses Archive / Tags / Forum, with authenticated Feed conditional; RSS remains a footer/metadata link rather than the current desktop primary-nav item.
4. **Font Awesome hosting:** The current implementation loads Font Awesome from cdnjs, despite older design prose describing it as self-hosted.
5. **Block scope:** Fixed in the implementation: story cards (home, archive, tags, author pages, recommendations, search), article comments (site and Bluesky), and profile comment lists carry `data-block-author-did`, and `src/client/blockVisibility.ts` hides them alongside forum posts and replies. A blocked comment with replies collapses to its reply thread. The article page itself still opens from a direct link, and the reader's own saved/viewed lists on `/account` are not filtered.
6. **Forum authentication initialization race:** Fixed in the implementation: `media/components/forum.js` waits for `coffee-and-code-auth-ready` before vote-state, avatar, and moderator-permission checks, so initial state no longer depends on module execution order.

### Change checklist

When a shared visual or interaction system changes, update this document and verify:

- Both dark and light token tables.
- Final cascade values, not superseded declarations.
- Font preload and validation lists when adding a font.
- Header/nav/account/mobile-tab geometry and keyboard behavior.
- All relevant route/page entries.
- Icon inventory and accessible names.
- Image preset, ratio, loading, dimension, and alt-text rules.
- Loading, empty, error, disabled, focus, reduced-motion, modal, and print states.
- Responsive breakpoints and content order.
- Metadata, canonical, RSS, sitemap, and noindex behavior when a route changes.

After documentation changes, run `git diff --check`. Do not modify `layout.ts`, route implementations, or component code merely to make the documentation sound correct; implementation fixes require a separate request.
