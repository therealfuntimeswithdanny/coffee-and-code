// Server-side half of Coffee & Code blocking. Blocks are private records in
// the reader's own repo, so pages are rendered (and edge-cached) for everyone
// and the browser hides blocked authors' items. Every story card, comment and
// forum item carries data-block-author-did so src/client/blockVisibility.ts
// can find it.

const DID_PATTERN = /^did:[a-z0-9]+:[a-zA-Z0-9._:%-]+$/;
const AT_URI_DID_PATTERN = /^at:\/\/(did:[a-z0-9]+:[a-zA-Z0-9._:%-]+)\//;

type StoryAuthorFields = {
  uri?: string;
  author?: { did?: string };
  repoDid?: string;
  authorDid?: string;
};

/** The DID a story is blocked by: its primary author, else the repo it lives in. */
export function storyAuthorDid(story: StoryAuthorFields): string | undefined {
  const candidates = [story.author?.did, story.authorDid, story.repoDid, story.uri?.match(AT_URI_DID_PATTERN)?.[1]];
  return candidates.find((value): value is string => typeof value === 'string' && DID_PATTERN.test(value));
}

/**
 * ` data-block-author-did="did:…"` for an element's opening tag, or '' when
 * there is no valid DID. DIDs are validated against a character set that
 * needs no HTML escaping, so the value is safe to interpolate as-is.
 */
export function blockAuthorAttribute(did: string | undefined): string {
  return did && DID_PATTERN.test(did) ? ` data-block-author-did="${did}"` : '';
}

export function storyBlockAttribute(story: StoryAuthorFields): string {
  return blockAuthorAttribute(storyAuthorDid(story));
}
