// Coffee & Code blocks are enforced client-side: any element rendered with a
// data-block-author-did attribute is hidden while the signed-in reader has
// that DID in their cc.coffeencode.block records. Stories, comments, forum
// posts and forum replies all opt in through the same attribute.
//
// This module only touches the elements it is given (no DOM globals), so it
// can be unit tested in Node with stand-in elements.

export const BLOCKABLE_SELECTOR = '[data-block-author-did]';

// Threaded items keep the replies nested inside them visible: hiding a
// blocked comment must not take other people's replies down with it. Only the
// blocked author's own content is collapsed (via the is-blocked class), and a
// blocked item with no nested replies is hidden outright.
export const THREADED_BLOCKABLE_SELECTOR = '.forum-reply, .comment';

// Fired on window with { detail: { dids: string[] } } whenever the active
// block list changes, so shadow-DOM components can re-apply the filter.
export const BLOCKS_CHANGED_EVENT = 'coffee-and-code-blocks-changed';

export function updateBlockVisibility(element: HTMLElement, blocked: ReadonlySet<string>) {
  const isBlocked = blocked.has(element.dataset.blockAuthorDid || '');
  if (element.matches(THREADED_BLOCKABLE_SELECTOR)) {
    const hasNestedReplies = Boolean(element.querySelector(BLOCKABLE_SELECTOR));
    element.classList.toggle('is-blocked', isBlocked);
    element.hidden = isBlocked && !hasNestedReplies;
    return;
  }
  element.hidden = isBlocked;
}

export function applyBlockVisibility(root: ParentNode, blocked: ReadonlySet<string>) {
  Array.from(root.querySelectorAll<HTMLElement>(BLOCKABLE_SELECTOR)).forEach((element) => updateBlockVisibility(element, blocked));
}

// Returns the element itself (when it is blockable) plus every blockable
// descendant, for MutationObserver additions.
export function blockableElementsIn(node: HTMLElement): HTMLElement[] {
  return [
    ...(node.matches(BLOCKABLE_SELECTOR) ? [node] : []),
    ...Array.from(node.querySelectorAll<HTMLElement>(BLOCKABLE_SELECTOR)),
  ];
}
