import { requireSession } from './atproto-auth';
import { isMissingRecordResponse } from '../lib/userProfile';

export const POST_METADATA_COLLECTION = 'cc.coffeencode.post.metadata';

export type PostMetadataValue = {
  sources?: string[];
  backlink?: string;
  createdAt?: string;
};

export async function fetchPostMetadataRecord(did: string, rkey: string): Promise<PostMetadataValue | undefined> {
  const activeSession = requireSession();
  const query = new URLSearchParams({ repo: did, collection: POST_METADATA_COLLECTION, rkey });
  const response = await activeSession.fetchHandler(`/xrpc/com.atproto.repo.getRecord?${query.toString()}`);
  if (response.ok) {
    const result = await response.json() as { value?: Record<string, unknown> };
    if (result.value && result.value.$type !== POST_METADATA_COLLECTION) {
      throw new Error('This story has a metadata record with an unexpected record type.');
    }
    return result.value as PostMetadataValue | undefined;
  }
  const payload = await response.json().catch(() => null) as { error?: string; message?: string } | null;
  if (isMissingRecordResponse(response.status, payload)) return undefined;
  throw new Error([payload?.error, payload?.message].filter(Boolean).join(': ') || `Could not load post metadata (${response.status}).`);
}
