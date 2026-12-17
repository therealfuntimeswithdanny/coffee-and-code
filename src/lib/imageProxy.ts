const imageCdnUrl = 'https://cdn.coffeencode.cc';

// Same shapes the CDN accepts. Anything else is not an AT Protocol blob, and
// rewriting it would hand the CDN a URL it rejects (a broken image).
const DID_RE = /^did:(?:plc:[a-z2-7]{24}|web:[A-Za-z0-9._:%-]+)$/;
const CID_RE = /^[A-Za-z0-9]{10,128}$/;

function validBlobParts(did: string, cid: string, extension?: string): { did: string; cid: string; extension?: string } | undefined {
  if (!DID_RE.test(did) || !CID_RE.test(cid)) return undefined;
  return extension && /^\w+$/.test(extension) ? { did, cid, extension } : { did, cid };
}

function atprotoBlobParts(imageUrl: string, baseUrl?: string): { did: string; cid: string; extension?: string } | undefined {
  try {
    const url = new URL(imageUrl, baseUrl);
    const did = url.searchParams.get('did');
    const cid = url.searchParams.get('cid');
    if (did && cid && url.pathname.endsWith('/xrpc/com.atproto.sync.getBlob')) return validBlobParts(did, cid);

    // A bare "/blob/x/y" path is common outside AT Protocol (GitHub's
    // ".../blob/main/image.png", for one), so the DID segment must look like a DID.
    const match = url.pathname.match(/\/img\/[^/]+\/plain\/([^/]+)\/([^/]+)$/i)
      || url.pathname.match(/\/blob\/(did(?::|%3a)[^/]+)\/([^/]+)(?:\/[^/]+)?$/i);
    if (!match) return undefined;
    const [blobCid, extension] = decodeURIComponent(match[2]).split('@', 2);
    if (!blobCid) return undefined;
    return validBlobParts(decodeURIComponent(match[1]), blobCid, extension);
  } catch {
    return undefined;
  }
}

export function proxyBlobUrl(parts: { did: string; cid: string; extension?: string }, preset = 'feed_medium'): string {
  const blob = `${parts.cid}${parts.extension ? `@${parts.extension}` : ''}`;
  return `${imageCdnUrl}/blob/${encodeURIComponent(parts.did)}/${blob}/${encodeURIComponent(preset)}`;
}

export function proxyImageUrl(imageUrl: string, baseUrl?: string, preset = 'feed_medium'): string {
  const blob = atprotoBlobParts(imageUrl, baseUrl);
  if (blob) return proxyBlobUrl(blob, preset);

  if (imageUrl.startsWith('/') && baseUrl) {
    return new URL(imageUrl, baseUrl).toString();
  }
  return imageUrl;
}

export function proxyAvatarUrl(avatarUrl: string, preset = 'avatar_small'): string {
  const blob = atprotoBlobParts(avatarUrl);
  if (blob) return proxyBlobUrl(blob, preset);
  return avatarUrl;
}
