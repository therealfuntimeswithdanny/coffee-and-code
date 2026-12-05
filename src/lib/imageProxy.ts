const imageCdnUrl = 'https://cdn.coffeencode.cc';

function atprotoBlobParts(imageUrl: string, baseUrl?: string): { did: string; cid: string; extension?: string } | undefined {
  try {
    const url = new URL(imageUrl, baseUrl);
    const did = url.searchParams.get('did');
    const cid = url.searchParams.get('cid');
    if (did && cid && url.pathname.endsWith('/xrpc/com.atproto.sync.getBlob')) return { did, cid };

    const match = url.pathname.match(/\/img\/[^/]+\/plain\/([^/]+)\/([^/]+)$/i)
      || url.pathname.match(/\/blob\/([^/]+)\/([^/]+)(?:\/[^/]+)?$/i);
    if (!match) return undefined;
    const [blobCid, extension] = decodeURIComponent(match[2]).split('@', 2);
    if (!blobCid) return undefined;
    return {
      did: decodeURIComponent(match[1]),
      cid: blobCid,
      extension,
    };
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
