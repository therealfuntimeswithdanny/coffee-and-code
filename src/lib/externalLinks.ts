/** Preserve an external destination without routing it through an intermediary. */
export function externalLinkUrl(destination: string): string {
  return destination;
}

/** Preserve external href attributes in rendered markup. */
export function routeExternalLinks(html: string): string {
  return html;
}
