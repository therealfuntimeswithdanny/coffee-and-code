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
| `/` | Home/latest | Full shell | Lead story, recent stories, pinned, most read, authors, archive, writers callout |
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
| `/account/author/draft/:rkey` | Draft editor | Editor shell | Toolbar, document sheet, preview, settings |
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

The home page renders, in order:

1. `Latest` section bar and story count.
2. Lead story (`posts[0]`).
3. Up to four recent side stories.
4. Up to three pinned stories, excluding the hero if duplicated.
5. `Most read this week`, when at least one recent story has a recorded view.
6. `Meet the authors`.
7. Up to nine remaining archive stories.
8. Writers callout.

The lead is excluded from side, pinned, and archive collections. Side stories are excluded from the archive collection. Pinned stories other than the hero remain eligible for chronological lists as implemented.

Most-read candidates use stories from the last seven days, fall back to the last 30 days when fewer than three candidates exist, inspect at most 16 candidates, rank by public view backlinks, and show up to six stories with at least one view. The section is omitted when no result has views.

#### Home layout geometry

- Desktop front-page grid is an editorial two-column layout of approximately `minmax(0, 1.7fr)` for the lead and `minmax(300px, .85fr)` for the recent-story rail, with a desktop gap around 38px before later compact passes.
- Desktop grid top padding is approximately 34px in the editorial pass and is reduced through the responsive cascade.
- Lead image ratio is approximately 1.82:1 on desktop. Mobile passes make it shorter/taller by breakpoint: approximately 16:10 in the final narrow-phone cascade, with a maximum height tied to viewport width.
- Desktop lead headline is Lora, `clamp(2.35rem, 4.4vw, 3.8rem)`, with approximately `-.055em` tracking. Compact passes reduce it to `clamp(2.15rem, 10vw, 3rem)` at 480px and approximately `1.7rem` at 420px in the final cascade.
- Desktop lead summary is approximately 19px, `#e0d9c8` in dark mode, maximum width 680px; mobile passes reduce it to 18px and then 16px with 1.5 line-height.
- Lead footer has a 1px top rule, approximately 20px top margin, and 13px padding. On narrow phones the read link is hidden because metadata and the linked title/image remain available.
- Side stories use transparent editorial rows, fine rules, approximately 13px gaps, 15px vertical padding, and an 84px image column in compact mobile passes.
- Archive/home story cards in the effective editorial pass are ruled rows rather than raised cards; hover lift is suppressed in favor of subtle color/border changes.
- Writers callout uses a raised paper-deep surface with an accent left emphasis, approximately 46px top margin desktop and 24px padding before compact passes; at 480px it is approximately 38px top margin and 20px padding.
- Home author and archive sections use `content-visibility: auto` to reduce rendering cost on long pages.

#### Lead story

- Full-width linked cover or branded screenshot placeholder.
- Source image uses `wide_card`, with 640w `wide_small` and 1280w `wide_medium` variants in `srcset`.
- Emitted image dimensions: 1200 × 686.
- `sizes`: `(max-width: 760px) 100vw, 700px`.
- `fetchpriority="high"`, `decoding="async"`, and empty alt because the linked title is the accessible label.
- Linked image has an `aria-label` of `Read {title}`.
- Lora headline and optional summary/dek.
- Footer has author/date attribution, Reads count, Comments count, and `Read story` action.
- The current source does **not** emit the older “Most recent” eyebrow; documentation must not imply that it is currently present.

#### Supporting stories

- Up to four `.side-story` rows.
- Optional `feed_thumb` image, approximately 400 × 275 source dimensions and 100px display width.
- Images are lazy and async decoded.
- No-cover stories use the available excerpt in the text column.
- Story title, optional two-line clamped dek, author byline, date, reads, and comments.
- Rows use fine separators, not heavy cards.

#### Pinned and archive stories

- Pinned section heading: `Pinned stories`.
- Pinned cover: `feed_card`, emitted 600 × 340, lazy-loaded, decorative empty alt.
- No-cover pinned stories may show a short excerpt.
- Archive stories use `feed_small`, emitted 1200 × 686, responsive full-width on mobile, lazy-loaded, async decoded.
- Archive entries include headline, author, optional excerpt, metadata, and a `Read` link.

#### Authors, contribution, and empty states

- Authors are deduplicated by DID across displayed stories.
- Author cards show avatar or placeholder, display name, handle, and story count.
- `Meet the authors` includes an `All authors` action.
- Writers callout says “We're looking for writers” and invites visitors to contribute through `/become-an-author`.
- If the PDS is reachable but empty, show “No stories have been published yet. Please check back soon.”
- If the Coffee & Code PDS cannot be reached, show a temporary-unavailability message instead.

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
- Coffee & Code blocks hide forum posts/replies from the viewer; stories and comments remain visible. A separate Bluesky block is optional and independent.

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
- The account-page copy currently says Coffee & Code blocks hide that account's forum posts and replies for the viewer while stories and comments remain visible.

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

Draft records are `cc.coffeencode.author.draft` and every draft page is noindexed. All client logic lives in `src/client/atproto-auth.ts` (`loadDraftListPage`, `loadDraftEditor`, and the upload/storyboard helpers); server markup and styles live in `src/routes/pages.ts`.

#### Data model

A draft is a `cc.coffeencode.author.draft` record (TID-keyed) in the author's own repository:

- `createdAt` / `updatedAt` — datetimes, both required.
- `title` / `description` — mirrors of the embedded document's fields so drafts can be listed without unwrapping (title maximum 5000 characters / 500 graphemes; description maximum 30000 / 3000).
- `document` — a `pub.leaflet.document`-shaped LexMap whose pages are a single `pub.leaflet.pages.linearDocument` of `pub.leaflet.blocks.*` blocks. The document carries `author` (the author's DID), `title`, optional `description`, `tags` (maximum 25), `publication` (at:// URI), and `coverImage` (blob).
- `publishedUri` — at:// URI of the `pub.leaflet.document` record produced by the last publish.
- `postUri` — at:// URI of the `site.standard.document` record produced by the last publish to Coffee & Code.
- `publishedAt` — datetime of the last publish; a future value means the story is scheduled.
- The sync additionally writes `sources` (array of URLs) and `backlink` onto the draft record, plus `coauthors` (array of handle/DID tokens), even though these are not in the lexicon type.

The block types are `text`, `header` (level 1–6, default 2), `blockquote`, `code` (optional `language`), `unorderedList` / `orderedList` (nested `children` of text content; ordered lists may carry `startIndex`), `horizontalRule`, `image` (blob + `aspectRatio` + optional `alt`), `video` and `embed` (both serialize as `pub.leaflet.blocks.iframe`), `button` (`text` + `url`), `website` (link card: `src` + optional `title`/`description`), `bskyPost` (`postRef` uri/cid plus `clientHost: 'coffeencode.cc'`), and `math` (`tex`). Block alignment is stored on the Leaflet block wrapper as `alignment` with values `#textAlignLeft|Center|Right|Justify`; left is the default and is never serialized.

Rich text inside text-like blocks serializes to plaintext plus `pub.leaflet.richtext.facet` facets with byte offsets. Supported features: `#bold`, `#italic`, `#underline`, `#strikethrough`, `#code`, `#highlight`, and `#link` (`uri`). Facets are produced by walking the contenteditable DOM: `B`/`STRONG`, `I`/`EM`, `U`/`INS`, `S`/`STRIKE`/`DEL`, `CODE`, `MARK`, and `A` map to features; `DIV`/`P` containers and `BR` emit newlines.

Video blocks round-trip through `pub.leaflet.blocks.iframe`: on load, an iframe URL whose path starts with `/video/` or ends in a video extension (`.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`, `.mpg`, `.3gp`, `.3g2`) hydrates as a video block; every other iframe URL hydrates as a website embed.

#### Draft index — `/account/author/draft`

- Standard account card with `fa-pen-to-square` Drafts heading, a `New draft` button, a polite live status (`Loading your drafts…`), and a footer note explaining that drafts are `cc.coffeencode.author.draft` records that sync automatically and that published posts appear too.
- `New draft` navigates to `/account/author/draft/{createTid()}` — the record does not exist until the first autosync writes it.
- The list combines two queries (limit 100 each): the draft collection and legacy `pub.leaflet.document` records, which predate the draft collection. Posts already referenced by a draft's `publishedUri` are excluded from the second group.
- Draft rows link to the editor, show the title (truncated), `Updated {date}` at medium date/short time, a `Scheduled` or `Published` badge (`draft-list__badge`: 10px uppercase accent chip) when the draft has been published, and a Delete button. Deleting asks `Delete the draft "{title}"?`, removes the record, and clears the local backup key.
- Published-post rows show `Published {date}` or `Scheduled for {date time}` and an Edit button that wraps the Leaflet document in a new draft record (copying `title`, `publishedUri`, `publishedAt`, and the document verbatim) before navigating to the editor.
- Empty state: `You have no drafts yet. Start a new one.`
- Author gating: when loading fails, `/api/authors/check` decides whether to hide the list and show the gate card ("Author tools appear here once your publication is linked on Coffee & Code or you have published a story") with a `/become-an-author` link.
- When the Spaces client is enabled, a `Mirror posts to Spaces` button appears next to New draft. It scans `site.standard.document` and `pub.leaflet.document` records, pairs Leaflet documents to their posts via `postRef`, writes publication-Space references, and reports progress in the status line (`Scanning…`, `Writing N publication Space references…`, `Mirrored N posts into the publication Space.`).

#### Editor shell — `/account/author/draft/:rkey`

- The rkey is validated server-side against `^[a-zA-Z0-9._~:-]{1,512}$`; anything else renders a 404 `Draft not found` page.
- The page uses the account shell without the sidebar (`hideSidebar`), maximum width 1400px, and custom properties `--doc-canvas: #1c110c`, `--doc-page: var(--paper)`, `--doc-width: 860px`.
- The top bar holds, in order: `All drafts` back link, the Preview toggle, the live status line (right-aligned, `role="status"`), and the action cluster: Copy Preview Link (hidden until the draft exists), View Published post (hidden until published), Import, Settings, Delete, Save, Publish.
- The Preview control is a visually hidden checkbox whose label is a bordered pill; the `:checked` state fills it with accent and expands the workspace grid to `1.35fr` editor / `1fr` preview with a 28px gap (one column below 900px). The toggle itself is `aria-hidden` and removed from tab order; the label carries the `fa-eye` icon.
- The workspace is a dark `#1c110c` canvas with 1px border, 10px radius, 14px horizontal padding (up to 28px), and 48px bottom padding.
- `Copy Preview Link` writes `/preview/draft/{did}/{rkey}` to the clipboard and swaps the label to `Copied` for 2 seconds; if the clipboard is unavailable it falls back to `window.prompt`. The link only works once the draft record has synced, because drafts are public records on the author's PDS — the unguessable TID is the sharing mechanism.
- A hidden file input accepting `.md`, `.markdown`, `.mdx`, and `.docx` backs the Import button.
- `<script type="module" src="/components/typeahead.js">` loads for the co-authors typeahead.

#### Toolbar

- Surface: raised paper-deep pill (999px radius), sticky at top 80px desktop / 68px mobile, horizontal scrolling with a thin scrollbar, `0 6px 18px rgba(0,0,0,.35)` shadow, `width: fit-content` centered.
- Buttons are transparent, minimum 32×32px, 6px radius, 14px; hover uses paper background; `aria-pressed="true"` uses paper background with accent text. `draft-toolbar__sep` separators are 22px vertical rules.
- `mousedown` on the toolbar is prevented so clicking a button never blurs the editable selection.
- Control order: bold, italic, underline, strikethrough, inline code, link, clear formatting ‖ paragraph, H1, H2, H3, quote, code block, bulleted list, numbered list ‖ divider, image, video, website embed, button, link card, Bluesky post, math (∑), spell/grammar check ‖ align left/center/right/justify ‖ keyboard shortcuts (`fa-circle-question`).
- Inline controls run `document.execCommand` (`bold`, `italic`, `underline`, `strikeThrough`). Inline code is a custom toggle that wraps the selection in `<code>` (`surroundContents` with an extract/insert fallback) or unwraps an existing `<code>` ancestor. Link prompts `Link URL (leave empty to remove a link):` — empty input runs `unlink`, text runs `createLink`.
- Clear formatting strips pasted/foreign markup back to the editor's inline vocabulary (`B/STRONG/I/EM/U/INS/S/STRIKE/DEL/CODE/MARK/A/BR`); links keep only `href` and only when it is `http(s)` or `mailto`, everything else is unwrapped, and scripts/media/svg are dropped entirely. With a non-collapsed selection it applies to the selection only, otherwise to the whole block.
- Block-type buttons convert the block containing the caret (`convertBlock` preserves the editable HTML, re-creates the element, restores focus) or insert a new block when no block is active. Structural blocks (divider, image, video, embed, button, link card, Bluesky post, math) always insert a fresh block after the current one, plus an empty paragraph below it so writing can continue.
- Alignment buttons toggle `block.alignment` — pressing the active alignment again clears it — and mirror the state onto the element's `data-align` attribute.

#### Document sheet and settings

- The sheet is the paper page inside the dark canvas: 1px border, 6px radius, `0 10px 30px rgba(0,0,0,.45)` shadow, minimum height 70vh, maximum width 860px, centered, responsive padding up to 68px vertical / 88px horizontal.
- Title input: Lora 32px bold, transparent, borderless, placeholder `Untitled story`, maxlength 5000. Description textarea: Source Sans 3 16px muted, bottom rule, placeholder `Add a short description…`, maxlength 30000, no resize.
- The Settings button toggles a `<details>` panel (`aria-expanded` tracked) containing the document-settings grid: two columns until 700px, uppercase 11px muted labels.
- Settings fields: Tags (comma-separated textarea, maximum 25 used), Publication (select populated from the author's `site.standard.publication` and `pub.leaflet.publication` records, labeled by `name`/`title`, with `No publication` / `No publications found in your repository` empty options; a stored URI missing from the list is appended verbatim so it is never silently dropped), Co-authors (comma-separated handles or DIDs with the handle typeahead attached, multiple mode, limit 6 shown; maximum 8 tokens used), Cover image (file input, 80px-max preview thumbnail, `Remove current cover` checkbox), and a Sources subsection (`fa-book-open`) with source links (one URL per line) and a source document/backlink input accepting a URL or at:// URI.
- Sources/backlink validation runs before publishing: every source must be a valid http(s) URL, and the backlink must be a URL or a well-formed at:// URI. Violations are reported in the status line and block the publish dialog.
- Co-author tokens are trimmed, stripped of a leading `@`, capped at 8, deduplicated, and the author's own DID is dropped. Handles resolve through `public.api.bsky.app` `resolveHandle`; unresolvable or malformed tokens throw `"{token}" is not a handle or a DID."` / `Could not resolve the co-author "{token}".`
- Cover upload goes through `uploadAuthorImage` (`com.atproto.repo.uploadBlob`); a 401/403 is translated to `Your account has not granted image upload permission. Sign out and back in to approve the updated permissions.` The preview object URL is revoked when replaced or removed.

#### Block editing behavior

- Blocks are `div.draft-block` rows with `data-block-id`/`data-type`/`data-level`/`data-align` attributes, 4px radius, paper-deep hover background, and a `×` remove button that fades in on hover. Text-like blocks use a contenteditable `div.draft-block__editable` with `min-height: 1.4em`, 1.7 line-height, `white-space: pre-wrap`, `overflow-wrap: anywhere`, and an empty-placeholder `:empty::before` drawn from `data-placeholder` (`Write something…`, `Heading`, `Quote`, `Code`, `List item`).
- Heading sizes in the editor: H1 30px, H2 25px, H3 21px, all Lora bold. Blockquote: 3px accent left rule, muted, 12px left padding. Code: paper-deep panel, ui-monospace 14px, plus a `Language` input below the editable. Ordered lists number themselves with a CSS counter; unordered rows use `•`.
- Enter inside a text-like block splits it at the caret: content after the caret moves into a new paragraph block below (or, inside a list item row, into a new item row). Enter is not intercepted in code blocks, and Shift+Enter falls through to the native newline.
- Backspace at the start of a block merges its content into the previous block's editable and removes the block, restoring the caret at the join point. Backspace in an empty block removes it (never the last remaining block). Inside a list item row, Backspace at the start of an empty row removes the row; when only one row remains, the whole list converts back to a paragraph.
- Arrow-key navigation crosses block boundaries: Up/Down on the first/last visual line (detected by comparing caret and edge client rects within 4px) and Left/Right at the text edges move the caret into the adjacent block.
- Non-text blocks render labeled inputs in a `.draft-block__fields` grid: image (file picker, preview, `Alt text` — placeholder `Describe this image`), video (file picker, preview player, `Video description`, playback select, and a generate/regenerate storyboard button for existing videos), button (`Button text`, `Button link URL`), link card (`Link URL`, optional title/description), Bluesky post (`Bluesky post URL or at:// URI`), website embed (`Embed URL`, optional title, optional `Height in px` numeric input — placeholder `Default 16:9`), math (`TeX expression` — placeholder `e = mc^2`).
- Empty or incomplete structural blocks serialize to nothing: images require a blob and aspect ratio, buttons require label and URL, link cards and embeds require a URL, math requires TeX, Bluesky posts require a resolved `postRef`, list blocks drop empty rows and disappear entirely when no rows remain.

#### Keyboard shortcuts

The shortcuts dialog (question-mark toolbar button, same dialog shell as publish) lists: Bold/Italic/Underline `⌘/Ctrl B/I/U`, Strikethrough `⌘/Ctrl ⇧ X`, Link `⌘/Ctrl K`, Clear formatting `⌘/Ctrl \`, Paragraph `⌘/Ctrl ⌥/Alt 0`, Headings `⌘/Ctrl ⌥/Alt 1–3`, Bulleted list `⌘/Ctrl ⇧ 8`, Numbered list `⌘/Ctrl ⇧ 7`, Align left/center/right/justify `⌘/Ctrl ⇧ L/E/R/J`, Block menu (type `/`), New block `Enter`, Undo/redo `⌘/Ctrl Z` / `⇧ Z`. Bold/italic/underline/undo come free with contenteditable; the rest are implemented in the editor's keydown handler. The link shortcut uses the same empty-means-unlink prompt as the toolbar.

#### Slash menu

- Typing `/` at the start of a word (`/(?:^|\s)\/([a-z0-9]*)$/i` against the text before the caret) opens the menu; the typed query filters commands by name plus keywords. Code blocks never open it.
- The complete command inventory, with the exact filter keywords each command matches (the query is tested against `"{name} {keywords}"`, lowercased, substring match):

  | Command | Keywords | Icon | Action |
  | --- | --- | --- | --- |
  | Paragraph | `text p` | `fa-solid fa-paragraph` | Insert paragraph block |
  | Heading 1 | `h1 title` | `fa-solid fa-heading` (fallback) | Insert H1 block |
  | Heading 2 | `h2 subtitle` | `fa-solid fa-heading` (fallback) | Insert H2 block |
  | Heading 3 | `h3 section` | `fa-solid fa-heading` (fallback) | Insert H3 block |
  | Quote | `blockquote callout` | `fa-solid fa-quote-left` | Insert blockquote block |
  | Code block | `code pre` | `fa-solid fa-file-code` | Insert code block |
  | Bulleted list | `list bullet ul` | `fa-solid fa-list-ul` | Insert unordered list |
  | Numbered list | `list number ol` | `fa-solid fa-list-ol` | Insert ordered list |
  | Divider | `hr rule line separator` | `fa-solid fa-minus` | Insert horizontal rule |
  | Image | `picture photo img` | `fa-solid fa-image` | Insert image block |
  | Video | `film movie` | `fa-solid fa-film` | Insert video block |
  | Website embed | `embed iframe site` | `fa-solid fa-window-restore` | Insert iframe embed block |
  | Link card | `website url card link` | `fa-solid fa-globe` | Insert link-card block |
  | Button | `cta link button` | `fa-solid fa-square-check` | Insert button block |
  | Bluesky post | `bsky skeet bluesky` | `fa-brands fa-bluesky` | Insert Bluesky post block |
  | Math | `tex equation formula sum` | `fa-solid fa-heading` (fallback) | Insert math block |
  | Spell check | `check spelling grammar harper` | `fa-solid fa-spell-check` | Toggle Harper checking on/off |

- Menu surface: paper background, strong border, 8px radius, `0 12px 32px rgba(0,0,0,.5)` shadow, fixed width 250px, maximum height 300px with vertical scrolling, z-index 400, anchored under the caret and clamped to the viewport (8px minimum left margin, right edge at viewport width − 268px, bottom clamped to viewport height − 320px). Items are 14px rows with 7px 10px padding, 10px gaps, and 16px-wide centered accent icons; the active item uses `aria-selected="true"` and a paper-deep background, as does hover. Empty result: a muted `No matching blocks` message.
- ArrowUp/ArrowDown cycle the selection, Enter or Tab applies, Escape closes. Applying deletes the `/query` text and inserts the block after the current one; structural blocks get a fresh paragraph underneath, and focus lands in the new block's editable or first input. The menu closes when the caret leaves the `/query` text, on scroll, or 120ms after blur.

#### Spell and grammar checking (Harper)

- The checker is [Harper](https://writewithharper.com) running locally in the browser as WASM (`/components/harper_wasm_slim_bg.wasm`, `LocalLinter`, American dialect). Nothing leaves the device: lints, the personal dictionary, and ignored-lint hashes live in localStorage plus the author's own repo.
- Underlines are painted with the CSS Custom Highlight API, never by mutating the editable DOM: `::highlight(draft-spell)` is a wavy `#e5484d` 1.5px underline and `::highlight(draft-grammar)` the same in `#d9a441`, both with `text-decoration-skip-ink: none`.
- The toolbar spellcheck button is `aria-pressed` and defaults on; the preference persists in `cc:draft-spellcheck` (`on`/`off`). While Harper is off, editables fall back to the browser's native spellcheck (`editable.spellcheck = true`); while it is on, native checking is suppressed.
- The linter loads once, lazily, prewarmed with `requestIdleCallback` (4s timeout). Startup imports the local word list (`cc:harper-words`) and ignored lints (`cc:harper-ignored`), then fetches the author's dictionary record `cc.coffeencode.dictionary/self` — falling back to the legacy `cc.coffeencode.author.dictionary/self` — merges remote words into local storage, and imports remote ignored lints. Offline or WASM failure silently disables checking.
- Dictionary writes are debounced 1500ms: the record (`words`, `ignored`, `updatedAt`) is the cross-device source of truth, localStorage the cache. A successful write also deletes the legacy record so it cannot resurrect as a stale fallback. Sessions without the dictionary permission simply stay local.
- Linting is debounced 600ms per editable (1500ms on block creation, 900ms for lint-all, 250ms after applying a fix). Code blocks are never linted. Header blocks lint with `forceAllHeadings`. Each run is versioned per editable so out-of-order async results cannot overwrite newer ones; a failed pass keeps the previous marks. Lint results for disconnected elements are dropped.
- The popover opens when the selection touches a lint: paper surface, strong border, 8px radius, `0 12px 32px rgba(0,0,0,.5)` shadow, maximum width 300px, fixed positioning anchored to the flagged range and clamped to the viewport. It shows a `Spelling`/`Grammar` kind eyebrow, Harper's message, up to five suggestion buttons, and an action row.
- Applying a suggestion goes through `document.execCommand('insertText')` so the fix is undoable with Cmd/Ctrl+Z, with a manual DOM insert fallback (the code verifies the DOM actually changed — `execCommand` can report success without effect). `Remove` suggestions delete the span entirely and render as `Remove "{word}"`; `InsertAfter` collapses to the end of the flagged span.
- Actions: `Add to dictionary` (spelling lints only — imports the flagged word and syncs the dictionary) and `Ignore` (Harper's ignoreLint hash, also synced). Both re-lint immediately.
- The popover hides on scroll, 120ms after blur, and whenever the selection leaves the lint. Document-level listeners are bound through an AbortController that is reset each time the editor initializes, so stale sessions never accumulate listeners.

#### Import (Markdown / Word)

- Accepts `.md`, `.markdown`, `.mdx` (parsed with `marked`) and `.docx` (converted with the `mammoth` browser bundle, dynamically imported). Status reports `Importing {file}…` then `Imported {file}.`
- Imported HTML is sanitized to the editor's inline vocabulary before block conversion (same rules as clear formatting). Headings H1–H6 become header blocks at their level, paragraphs become text blocks, blockquotes flatten nested paragraphs into line breaks, `pre/code` becomes a code block with the `language-*` class extracted as the language, UL/OL become list blocks with one row per non-empty item, HR becomes a divider, and container elements (`div`, `section`, `article`, `main`, `body`) are recursed into. Empty text is dropped.
- If the document is a single empty starter paragraph, the import replaces it instead of appending. An untitled draft inherits the file name (minus extension) as its title. A file with nothing importable throws `Nothing importable was found in that file.`

#### Autosave, backup, and sync

- Every edit bumps a dirty counter (`state.version`), queues the live preview (coalesced through `requestAnimationFrame`), and queues a local backup.
- The backup is a full serialized draft record plus `savedAt` timestamp in `localStorage` under `cc:draft-backup:{did}:{rkey}`, written 1 second after the last edit. A successful sync clears it — but only when no edits arrived mid-sync.
- Autosync runs every 15 seconds while the draft is dirty (`DRAFT_SYNC_INTERVAL_MS`). The Save button forces an immediate sync. Concurrent syncs are guarded by a `syncing` flag.
- Sync resolves pending Bluesky post references, writes the draft record with `putRecord` (title/description mirrored to the top level, plus sources/backlink/coauthors), mirrors it into the editorial Space when the Spaces client is enabled (state `draft`/`scheduled`/`published` with the post/leaflet/publication URIs — failures degrade to a `Space mirror warning:` suffix on the status rather than failing the sync), runs deferred video cleanup, keeps the published story's metadata record in step, and reports `Synced at {time}.` Errors write the backup and surface the message in the status line.
- On load, a backup newer than the remote record's `updatedAt` wins: it hydrates the editor, stays dirty, and immediately syncs back up with the status `Restored unsaved changes from this browser — syncing…`. Otherwise the stored record hydrates. A draft missing from the PDS (404 or `RecordNotFound`) still hydrates from backup when one exists; brand-new drafts show `New draft — it will sync automatically.` A 401/403 shows `Your account needs author permissions for drafts. Sign out, then sign in again and approve the requested permissions.` plus the author gate.
- `beforeunload` warns while unsynced changes exist; `pagehide` stops the autosync timer and flushes a last-chance backup.
- Hydration fetches blobs for the cover image and image blocks through the session's PDS fetch handler and displays them as object URLs; list children flatten nested ordered/unordered children into flat rows.
- The published story's sources card lives in a separate `cc.coffeencode.post.metadata` record keyed by the post rkey. Whenever a published draft syncs and validation passes, the metadata record is rewritten only when its content actually changed; clearing both fields deletes the record. Older drafts hydrate the fields from that record so the editor matches what readers see.

#### Media uploads and video pipeline

- Images upload to the author's PDS with `com.atproto.repo.uploadBlob`. Status shows `Uploading image…` / `Uploading cover image…`; the aspect ratio is measured from the local object URL (fallback 1:1).
- Videos bypass the PDS: the browser requests a short-lived presigned R2 URL from `/api/video/upload-url` (did, mimeType, size), PUTs the bytes directly to R2, then finalizes with `/api/video/complete`, which returns the public URL. Maximum size is 1 GB (`Video must be larger than zero and no larger than 1 GB.`). This avoids both the Worker proxy body limit and the PDS blob-size limit.
- Video blocks serialize as `pub.leaflet.blocks.iframe` with `title` (the description, or `Embedded video`), `playback` (`autoplay` — loops muted with minimal controls, or `controls` — timeline, volume, fullscreen), the aspect ratio, and the storyboard when one exists. The editor playback select labels are `Auto play — loops muted, minimal controls` and `Viewer controls — timeline, volume, fullscreen`.
- Timeline-hover previews (the storyboard) are generated in the author's browser while the local file is still warm: a hidden muted player scrubs the video, painting `max(2, min(100, round(duration/3)))` frames into a JPEG sprite grid of at most 10 columns. Cells capture at 320px wide (2× the 160px display size for HiDPI) with height forced even. The JPEG quality steps down 0.86 → 0.78 → 0.68 → 0.58 until the sprite fits comfortably under the worker's 3 MiB limit. Metadata stores the interval as integer milliseconds (ATProto has no float type), the cell/display geometry, cols/rows/frames. Generation is skipped for files over 700 MiB or durations over 30 minutes (`Video uploaded — timeline previews skipped for a video this large.`), capped at 120 seconds, and the author can cancel it with a `Skip` button in the status line. Progress reads `Generating timeline previews… {done}/{total}`.
- The sprite uploads as a data URL to `/api/video/storyboard` and is stored next to the video in R2. Storyboards generated before the interval unit moved to milliseconds are migrated on serialize (intervals of 30 or smaller are multiplied by 1000).
- Videos already in a draft from before the feature existed get a `Generate timeline previews` / `Regenerate timeline previews` button, which downloads the bytes back from R2 with CORS and runs the same capture. A network failure there is explained as `Could not download the video — the storage bucket CORS rules need GET access for coffeencode.cc.`
- R2 cleanup is deferred and reference-checked: removing or replacing a video only queues its URL for deletion. Queued objects are deleted with `/api/video/delete` once the draft syncs without them — except URLs the live published story still references, which wait until a successful publish/update removes the reference too. At publish time the previous live Leaflet document is re-read so even videos removed in another session are collected. Cleanup failures never fail a sync or publish.

#### Live preview pane

- The preview renders inside the workspace as a paper sheet (1px border, 6px radius, 30px padding, same shadow as the document sheet) and regenerates on every change.
- It reproduces the published reading experience approximately: cover image, Lora 34px title (`Untitled` fallback), muted description, then per-block output — paragraphs/headings/blockquotes with facet-rendered rich text and alignment styles, code in paper-deep `pre`, lists, `hr`, image and video figures with the alt text as `figcaption`, accent-filled button links, bordered link cards with title/description/URL, a Bluesky embed placeholder row, centered monospace math, and sandboxed (`allow-scripts allow-forms allow-presentation`, `no-referrer`, lazy) iframes for website embeds sized by explicit height (16–1600px), aspect ratio, or 16:9 default.
- A Sources section (top rule, 15px heading) renders when sources or a backlink exist: links labeled by hostname with `www.` stripped; an at:// backlink links to `https://pdsls.dev/{uri}` labeled `Original document`, a URL backlink is labeled `Source document`.
- Empty state: `Start writing to see a preview.`

#### Publish flow

- The Publish button first validates sources/backlink metadata, then opens the publish dialog — a transparent `<dialog>` shell with a dark `rgba(10,6,4,.72)` backdrop, paper card (strong border, 10px radius, `0 24px 60px rgba(0,0,0,.55)` shadow, 26px padding), maximum width 520px. It closes on Cancel, backdrop click, or confirm.
- The dialog heading and intro switch between first publish (`Publish post` — "Publishing this post will publish it as a record on your account, and it will be shown on the Coffee & Code home page.") and update (`Update post` — "This will update the existing record on your account — the link stays the same and the Coffee & Code home page will show the latest version.").
- A share-card preview shows how the story will read: cover image at 1.91:1, bold title, two-line-clamped description, and a `{handle} · coffeencode.cc` meta line.
- `Publish at` is an optional `datetime-local` input (minimum now + 5 minutes) prefilled with the existing schedule for scheduled stories. The hint explains: a future time keeps the story off the home page until then while its link works as a preview immediately, and republishing with the field cleared publishes a scheduled story early. A time less than 30 seconds in the future is treated as "now".
- For stories already on the site, an `Update note` row appears (maximum 500 characters, placeholder `What changed? For example: corrected the benchmark numbers`) — the note is shown to readers under the headline.
- The confirm button label reflects the action: `Schedule` (clock icon), `Update` (rotate icon), or `Publish` (paper-plane). The main Publish button likewise becomes `Update` once the draft has been published.
- Publishing writes up to two records. When the publication is a `site.standard.publication`, a `site.standard.document` is written (putRecord at the existing rkey, or a new TID) with: `site`, a `path` of `/author/{handle}/{rkey}` relativized against the publication's base URL path, `title`, `publishedAt`, `author`, `content` (`pub.leaflet.content` of the same pages), optional `authors` (the author plus resolved co-author DIDs), `description` (falling back to the first 300 characters of extracted plaintext), `tags`, `coverImage`, and `textContent` (full extracted plaintext, maximum 30000 characters). The handle resolution falls back to the publication's `/author/{handle}` URL hint when the profile lookup fails, so the canonical path never embeds a DID.
- Republishing an existing site document stamps `updatedAt`, appends `{at, note}` to the `updates` history (capped at the most recent 20 entries), and sets `updateNote`. Prior history is preserved even when no new note is given.
- The `pub.leaflet.document` is then created or replaced with the same content plus `publishedAt` and, for site publishes, a `postRef` pointing at the standard document. Republishing reuses the existing rkey, so the canonical story URL never changes.
- `publishedAt` logic: the scheduled future time if set, otherwise the original timestamp for stories already live, otherwise now.
- When the Spaces client is enabled, a publication-Space reference (`document`, `leaflet`, `site`, `publishedAt`, `createdAt`) is written; failures degrade to a `Space mirror warning` suffix.
- After the write, the editor purges the edge cache with `/api/author/cache/purge` (did, rkey, site, canonical path) so readers see the new version immediately, runs published-video cleanup, syncs the draft record, and clears the update-note field.
- Status outcomes: scheduled — `Scheduled for {date time} — the story link works as a preview now and the story lists itself when the time comes.`; updated — `Updated the published post — same link, latest content.`; first site publish — `Published to Coffee & Code. The story link is live next to the Save button.`; Leaflet-only publish — `Published as a Leaflet document. Add a site.standard.publication URI in metadata to also publish it to Coffee & Code.`
- `View Published post` links to the canonical `/author/{handle}/{rkey}` (the DID is swapped for the resolved handle asynchronously) when a site document exists, or to `https://pdsls.dev/{publishedUri}` for Leaflet-only publishes.
- Delete asks `Delete this draft? This cannot be undone.`, removes the record when it exists, clears the backup, and navigates back to the draft index.

#### Public draft preview — `/preview/draft/:did/:rkey`

- Server-rendered at [posts.ts](../src/routes/posts.ts): validates the DID and rkey formats, fetches the draft record from the author's PDS (drafts are public records; the unguessable TID is the share control), and renders the embedded Leaflet content through the standard content renderer.
- The page is noindexed and shows a paper-deep banner: `Draft preview — this story isn't published yet. Anyone with this link can view it.` plus `It is scheduled to publish {date time}.` when a future `publishedAt` exists.
- Title falls back through draft title → document title → `Untitled draft`; the byline reads `Drafted by {name} · updated {date time}` with verification decoration; reading time is calculated as on articles. The cover uses the `wide_medium` proxy preset. Images referenced as `/api/blob/{cid}` are resolved against the author's PDS and proxied.
- Invalid links and deleted drafts render the `Draft not found` page with a `Back to publication` action.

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

- Draft editor state is client-managed around the server-rendered record; the full specification — data model, block editing, toolbar, slash menu, Harper spell/grammar checking, import, autosave/backup, video pipeline, publish flow, and preview — is in [Drafts and editor](#drafts-and-editor--accountauthordraft).
- Editing is a continuous sync loop, not a save-then-leave workflow: dirty state autosyncs every 15 seconds, a localStorage backup is written 1 second after each edit, `pagehide` flushes a last-chance backup, and a backup newer than the PDS record is restored and re-synced on the next visit.
- The preview checkbox toggles the split editor/preview layout; the preview itself regenerates through `requestAnimationFrame` on every change.
- Slash menu, spellcheck popover, media insertion, link cards, Bluesky embeds, and the publish/shortcuts dialogs are transient fixed-position or `<dialog>` UI and must remain keyboard reachable; both transient popovers close on scroll and are clamped to the viewport.
- Spellcheck document listeners are bound through an AbortController reset on each editor initialization, so re-entering the editor never duplicates listeners.
- Draft preview is explicitly non-public/noindex until publication; the shareable `/preview/draft/:did/:rkey` link relies on the unguessable TID because draft records are public on the author's PDS.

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
5. **Block scope:** Coffee & Code blocks currently hide forum posts and replies only. The block dialog and account copy both state that scope explicitly; stories and comments are not yet filtered client-side. Broader story/comment filtering would be a separate feature change.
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
