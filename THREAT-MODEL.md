# Threat model: Coffee & Code
<!-- threat-model-format: 1 -->

## System
Coffee & Code is a Cloudflare Worker publication and AT Protocol client, with a web UI and an Expo iOS client.
The Worker serves public publication pages and APIs, and scheduled jobs dispatch notification digests.
Web and mobile account actions use AT Protocol sessions and a short-lived site capability for Worker-managed account data.
The repository also contains build scripts, generated assets/docs, native app projects, and tests; tests and build tooling do not ship as request handlers.

## Principals
- P1 Unauthenticated visitor: controls HTTP requests, query/path/body values, and public content submitted through AT Protocol. Trusted for: public reads only.
- P2 Signed-in account holder: controls their own AT Protocol records, OAuth/app-password credentials, and site API requests. Trusted for: actions on their own DID and records.
- P3 Publication author: controls published documents and author uploads in their account. Trusted for: publishing and managing their own content and media.
- P4 Publication owner: controls publication configuration and owner-only administration. Trusted for: site-wide publication settings and cache administration.
- P5 Upstream AT Protocol providers and public services: supply identity, records, profiles, backlink, and OAuth responses. Trusted for: their respective protocol/service responses, not arbitrary site policy.
- P6 Worker operator: controls deployment bindings, secrets, and Cloudflare resource configuration. Trusted for: production configuration.

## Assets
- A1 Account authority: AT Protocol sessions, short-lived site capabilities, and authorization to mutate a user's records or settings.
- A2 Private account settings: email addresses, notification preferences, push subscriptions, and account-specific activity.
- A3 Publication integrity and availability: published content, author media, forum content/moderation, and public APIs.
- A4 Operational authority: storage, cache, email, push, and third-party API credentials and their permitted actions.

## Wanted
- W1 (assumed) Unauthorized access to or mutation of another account's private settings or account-scoped data. Where: S2, S3. Why: account authority and private settings are assets.
- W2 (assumed) Unauthorized use of author or owner operations, including media deletion/upload quota use or site-wide cache administration. Where: S2, S3. Why: operational authority and publication integrity are assets.
- W3 (assumed) Attacker-controlled publication content causing script execution or unsafe active content in readers' browsers. Where: S4. Why: untrusted published records are rendered to visitors.
- W4 (assumed) Forged account proof or cross-account use of site capabilities. Where: S1, S2. Why: the proof flow bridges AT Protocol account control to Worker authorization.
- W5 (assumed) Untrusted request data causing unintended upstream requests or resource consumption on public API surfaces. Where: S3, S5. Why: public handlers perform remote lookups and storage operations.

## Not wanted

## Validation
- V1 A finding should identify the lower-trust principal, request or record input, handler path, violated control, and concrete affected account, resource, or user-visible result.
- V2 For account operations, trace the capability or session identity check to the protected storage or mutation; do not treat display-only client state as authorization.
- V3 For rendered content, trace attacker-controlled protocol fields through the rendering path to HTML or a browser-active sink and identify the sanitizer/escaping control on that path.
- V4 Confirm route and input constraints in source; deployment reachability, proxy identity headers, and secret/binding configuration not established by source remain assumptions for owner validation.

## Surfaces
### S1 Site account proof and capability issuance
- paths: `src/routes/authProof.ts`, `src/lib/siteAuth.ts`, `mobile/src/siteApi.js`
- reached by: P1, P2
- input: DID, proof purpose, challenge ID, and the account's proof record.
- invariants:
  - I1 Proof challenges are limited to supported purposes, bound to a DID, and expire. Enforced: `src/lib/siteAuth.ts` `createSiteProofChallenge`, `verifySiteProof`.
  - I2 Capabilities are issued only after the configured proof record matches the challenge marker and are stored/checked by token digest with expiry. Enforced: `src/lib/siteAuth.ts` `verifySiteProof`, `getSiteCapabilityDid`.
  - I3 Mobile proof restores the previous record only while the temporary marker remains current. Enforced: `mobile/src/siteApi.js` `obtainCapability`.
- sinks: issuing bearer capabilities used for private or mutating Worker APIs.

### S2 Account-scoped Worker operations
- paths: `src/routes/api.ts`, `src/routes/email.ts`, `src/routes/push.ts`
- reached by: P1, P2, P3, P4
- input: JSON bodies, query values, bearer capability, upload keys, endpoints, and push subscription data.
- invariants:
  - I4 Account-specific API operations compare the verified capability DID with the requested DID before returning or mutating account data. Enforced: `src/routes/api.ts` `getSiteCapabilityDid` checks in handlers; `src/routes/email.ts` `requireAccountCapability`; `src/routes/push.ts` route handlers.
  - I5 Email addresses are validated and confirmation/manage/unsubscribe actions require their respective tokens. Enforced: `src/routes/email.ts` handlers; `src/lib/emailSubscriptions.ts` `confirmEmailVerification`, `checkManageToken`, `unsubscribeByToken`.
  - I6 Video upload authorization is DID-bound, upload sizes and keys are constrained, and completion checks stored object size and quota. Enforced: `src/routes/api.ts` `POST /video/upload-url`, `POST /video/complete`, `POST /video/delete`.
  - I7 Web Push endpoints and key material are normalized/validated, and subscription access is bound to the capability DID. Enforced: `src/routes/push.ts` `parseEndpoint`, `parseWebKeys`, route handlers.
- sinks: private KV data, email/push settings, R2 video objects, signed R2 PUT URLs, and outbound email/push delivery.

### S3 Public and privileged Worker APIs
- paths: `src/routes/api.ts`, `src/routes/browserRun.ts`, `src/routes/authProof.ts`, `src/routes/forumApi.ts`, `src/routes/comments.ts`, `src/routes/reactions.ts`, `src/routes/typeahead.ts`
- reached by: P1, P2, P3, P4
- input: HTTP paths, query strings, JSON bodies, identifiers, cursors, and content references.
- invariants:
  - I8 Public document identifiers and pagination limits are validated before upstream reads. Enforced: `src/routes/api.ts` `decodeDocumentCursor`, `/documents` handlers.
  - I9 Site-wide cache purge requires the configured site-owner capability; document purge resolves the exact account-owned document and derives purge path server-side. Enforced: `src/routes/api.ts` `POST /author/cache/purge`, `POST /author/cache/purge-shared`.
  - I10 Public comments validate AT URIs, page limits, and backlink records before hydrating records. Enforced: `src/routes/comments.ts` `validAtUri`, GET handlers.
  - I11 Forum API reads apply moderation state and validate supplied record identifiers. Enforced: `src/routes/forumApi.ts` GET handlers.
  - I11a Page screenshots (`/api/browser-run`) render only same-site paths whose HMAC signature (`BROWSER_RUN_SIGNING_KEY`) verifies, so only URLs the Worker emitted can spend Browser Rendering time. Enforced: `src/lib/browserRun.ts` `isRenderablePath`, `verifyBrowserRun`; `src/routes/browserRun.ts` `renderTarget`.
- sinks: upstream PDS/AppView/Constellation lookups, cache invalidation, and public response data.

### S4 Public publication pages and content rendering
- paths: `src/routes/posts.ts`, `src/routes/pages.ts`, `src/routes/forum.ts`, `src/lib/contentRenderer.ts`, `src/templates/**`
- reached by: P1, P2, P3, P4, P5
- input: public AT Protocol documents, forum records, route parameters, and upstream profile/embed data.
- invariants:
  - I12 HTML and Markdown content passes through the HTML sanitizer; links are restricted to allowed schemes and non-Bluesky iframes are sandboxed. Enforced: `src/lib/contentRenderer.ts` `sanitizeContentHtml`, `renderHtml`, `renderMarkdown`.
  - I13 Rich-text text and attributes are escaped, and generated links accept only safe URL schemes. Enforced: `src/lib/contentRenderer.ts` `escapeHtml`, `safeLinkUrl`, `renderLeafletText`.
- sinks: generated HTML, iframe/video embeds, links, and browser-rendered public content.

### S5 Browser and mobile authentication clients
- paths: `src/client/atproto-auth.ts`, `src/client/**`, `mobile/oauth.js`, `mobile/src/**`
- reached by: P1, P2, P3, P4, P5
- input: OAuth callbacks, account identifiers, app passwords, provider responses, stored browser/mobile sessions, and UI actions.
- invariants:
  - I14 Return paths are restricted to same-origin paths (and the Notes handoff is limited to its expected path). Enforced: `src/client/atproto-auth.ts` `safeReturnPath`, `safeDriveReturnPath`.
  - I15 App-password sessions are sent only to the resolved HTTPS PDS and use bearer credentials for authenticated requests. Enforced: `src/client/atproto-auth.ts` `resolveSignInPds`, `createPasswordSession`.
  - I16 OAuth session initialization/callback handling is delegated to the OAuth client and uses the configured client metadata and state. Enforced: `src/client/atproto-auth.ts` `initializeOAuthClientWithRecovery`, `beginOAuthRedirect`.
- sinks: provider authorization flows, browser storage, and signed AT Protocol record/blob operations.

### S6 Scheduled notification dispatch and deployment configuration
- paths: `src/index.ts`, `src/lib/push.ts`, `src/lib/emailSubscriptions.ts`, `src/lib/webpush.ts`, `src/types.ts`, `wrangler.toml`
- reached by: P5, P6
- input: scheduled events, stored subscription/settings records, and operator-controlled bindings/secrets.
- invariants:
  - I17 The scheduled handler invokes notification dispatch using the Worker environment bindings; dispatchers read stored recipients and send through configured providers. Enforced: `src/index.ts` default export `scheduled`; `src/lib/push.ts` `dispatchPushNotifications`; `src/lib/emailSubscriptions.ts` `dispatchEmailNotifications`.
  - I18 Secret bindings are represented separately from public configuration values. Enforced: `src/types.ts` `Env`; `wrangler.toml` `[vars]` and secret-setting comments.
- sinks: outbound push/email providers, KV, R2, and Cloudflare APIs.

## Global invariants
- G1 Public HTML cache excludes auth, account, and email paths, and does not cache responses that set cookies. Enforced: `src/index.ts` middleware.
- G2 Public navigation-cookie data is a display hint and is not accepted as account authorization. Enforced: `src/client/atproto-auth.ts` `updateNavCookie`; Worker authorization uses `src/lib/siteAuth.ts` `getSiteCapabilityDid`.
