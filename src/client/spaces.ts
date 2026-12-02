import { SpaceClient, personalspace, type AccountAgent } from '@atproto/lex-space';
import type { DidString } from '@atproto/lex-client';
import { l } from '@atproto/lex';
import { cc } from '../lexicons/index.js';

export const SPACE_AUTHORITY_DID = 'did:plc:z7hzwpuv5ytin56wecfxa4mx';
export const PUBLICATION_SPACE_URI = `at:space/${SPACE_AUTHORITY_DID}/cc.coffeencode.publication/self`;
export const EDITORIAL_SPACE_URI = `at:space/${SPACE_AUTHORITY_DID}/cc.coffeencode.editorial/self`;
export const PRIVATE_LISTS_SPACE_TYPE = 'cc.coffeencode.lists';
export const privateListsSpaceUri = (did: string) => `at:space/${did}/${PRIVATE_LISTS_SPACE_TYPE}/self`;
export const privateListRecordUri = (did: string, collection: string, rkey: string) =>
  `${privateListsSpaceUri(did)}/${did}/${collection}/${rkey}`;

export function spacesClientEnabled() {
  return typeof window !== 'undefined'
    && (window.location.hostname === 'spaces.coffeencode.cc'
      || window.localStorage.getItem('cc:spaces-test') === 'true');
}

type SpaceSession = {
  did: string;
  fetchHandler: (path: string, init: RequestInit) => Promise<Response>;
};

const atUri = (value: string) => value as l.AtUriString;
const datetime = (value: string) => value as l.DatetimeString;

function agentFor(session: SpaceSession): AccountAgent {
  return {
    did: session.did as DidString,
    fetchHandler: (path, init) => session.fetchHandler(path, init),
  };
}

export function openPublicationSpace(session: SpaceSession) {
  return SpaceClient.openSpace(
    cc.coffeencode.publication.main,
    { authority: SPACE_AUTHORITY_DID as DidString, skey: 'self' },
    { agent: agentFor(session) },
  );
}

export function openEditorialSpace(session: SpaceSession) {
  return SpaceClient.openSpace(
    cc.coffeencode.editorial.main,
    { authority: SPACE_AUTHORITY_DID as DidString, skey: 'self' },
    { agent: agentFor(session) },
  );
}

function xrpcErrorName(error: unknown) {
  const value = error && typeof error === 'object'
    ? (error as { error?: unknown }).error
    : undefined;
  return typeof value === 'string' ? value : '';
}

function isSpaceMissing(error: unknown) {
  return xrpcErrorName(error) === 'SpaceNotFound';
}

function openPrivateListsSpace(session: SpaceSession) {
  return SpaceClient.openSpace(
    cc.coffeencode.lists.main,
    { authority: session.did as DidString, skey: 'self' },
    { agent: agentFor(session) },
  );
}

const privateListsSpacePromises = new WeakMap<SpaceSession, Promise<ReturnType<typeof openPrivateListsSpace>>>();

// The first private-list write creates the reader's personal Space. Later writes
// reuse the creation promise/client so concurrent checkbox changes do not race
// one another into SpaceAlreadyExists failures. The cache is keyed by the
// session object, not only the DID, so re-signing in never reuses a dead agent.
async function ensurePrivateListsSpace(session: SpaceSession) {
  const cached = privateListsSpacePromises.get(session);
  if (cached) return cached;
  const pending = (async () => {
    try {
      return await SpaceClient.createSpace(agentFor(session), cc.coffeencode.lists.main, {
        policy: personalspace.policy.$build({}),
      });
    } catch (error) {
      if (xrpcErrorName(error) !== 'SpaceAlreadyExists') throw error;
      return openPrivateListsSpace(session);
    }
  })();
  privateListsSpacePromises.set(session, pending);
  try {
    return await pending;
  } catch (error) {
    privateListsSpacePromises.delete(session);
    throw error;
  }
}

export type PrivateListRecord = {
  rkey: string;
  cid: string;
  value: cc.coffeencode.list.Main;
};

export type PrivateListItemRecord = {
  rkey: string;
  cid: string;
  value: cc.coffeencode.list.item.Main;
};

type PrivateListInput = Omit<cc.coffeencode.list.Main, '$type' | 'createdAt' | 'updatedAt'> & {
  createdAt: string;
  updatedAt?: string;
};

type PrivateListItemInput = Omit<cc.coffeencode.list.item.Main, '$type' | 'list' | 'document' | 'createdAt'> & {
  list: string;
  document: string;
  createdAt: string;
};

function buildPrivateListRecord(record: PrivateListInput) {
  return cc.coffeencode.list.$build({
    title: record.title,
    ...(record.about !== undefined ? { about: record.about } : {}),
    ...(record.icon !== undefined ? { icon: record.icon } : {}),
    ...(record.image !== undefined ? { image: record.image } : {}),
    createdAt: datetime(record.createdAt),
    ...(record.updatedAt ? { updatedAt: datetime(record.updatedAt) } : {}),
  });
}

function buildPrivateListItemRecord(record: PrivateListItemInput) {
  return cc.coffeencode.list.item.$build({
    list: atUri(record.list),
    document: atUri(record.document),
    createdAt: datetime(record.createdAt),
  });
}

export async function listPrivateLists(session: SpaceSession): Promise<PrivateListRecord[]> {
  const space = openPrivateListsSpace(session);
  try {
    const records: PrivateListRecord[] = [];
    for await (const record of space.listAll(cc.coffeencode.list.$type)) {
      if (record.valid) records.push({ rkey: record.rkey, cid: record.cid, value: record.value });
    }
    return records;
  } catch (error) {
    if (isSpaceMissing(error)) return [];
    throw error;
  }
}

export async function listPrivateListItems(session: SpaceSession): Promise<PrivateListItemRecord[]> {
  const space = openPrivateListsSpace(session);
  try {
    const records: PrivateListItemRecord[] = [];
    for await (const record of space.listAll(cc.coffeencode.list.item.$type)) {
      if (record.valid) records.push({ rkey: record.rkey, cid: record.cid, value: record.value });
    }
    return records;
  } catch (error) {
    if (isSpaceMissing(error)) return [];
    throw error;
  }
}

export async function getPrivateList(session: SpaceSession, rkey: string) {
  const space = openPrivateListsSpace(session);
  try {
    return await space.get(cc.coffeencode.list.$type, { rkey });
  } catch (error) {
    if (isSpaceMissing(error) || xrpcErrorName(error) === 'RecordNotFound') return undefined;
    throw error;
  }
}

export async function createPrivateList(
  session: SpaceSession,
  record: PrivateListInput,
) {
  const space = await ensurePrivateListsSpace(session);
  return space.create(buildPrivateListRecord(record));
}

export async function putPrivateList(
  session: SpaceSession,
  rkey: string,
  record: PrivateListInput,
) {
  const space = await ensurePrivateListsSpace(session);
  return space.put(buildPrivateListRecord(record), { rkey });
}

export async function deletePrivateList(session: SpaceSession, rkey: string) {
  const space = openPrivateListsSpace(session);
  await space.delete(cc.coffeencode.list.$type, { rkey });
}

export async function putPrivateListItem(
  session: SpaceSession,
  rkey: string,
  record: PrivateListItemInput,
) {
  const space = await ensurePrivateListsSpace(session);
  return space.put(buildPrivateListItemRecord(record), { rkey });
}

export async function deletePrivateListItem(session: SpaceSession, rkey: string) {
  const space = openPrivateListsSpace(session);
  await space.delete(cc.coffeencode.list.item.$type, { rkey });
}

type EditorialStateInput = {
  state: 'draft' | 'scheduled' | 'published' | 'removed';
  document?: string;
  leaflet?: string;
  site?: string;
  scheduledFor?: string;
  publishedAt?: string;
};

function buildEditorialPost(
  session: SpaceSession,
  rkey: string,
  draftRecord: Record<string, unknown>,
  editorialState: EditorialStateInput,
  now: string,
) {
  return cc.coffeencode.editorial.post.$build({
    state: editorialState.state,
    draft: atUri(`at:space/${SPACE_AUTHORITY_DID}/cc.coffeencode.editorial/self/${session.did}/cc.coffeencode.author.draft/${rkey}`),
    ...(editorialState.document ? { document: atUri(editorialState.document) } : {}),
    ...(editorialState.leaflet ? { leaflet: atUri(editorialState.leaflet) } : {}),
    ...(editorialState.site ? { site: atUri(editorialState.site) } : {}),
    ...(editorialState.scheduledFor ? { scheduledFor: datetime(editorialState.scheduledFor) } : {}),
    ...(editorialState.publishedAt ? { publishedAt: datetime(editorialState.publishedAt) } : {}),
    createdAt: datetime(typeof draftRecord.createdAt === 'string' ? draftRecord.createdAt : now),
    updatedAt: datetime(now),
  });
}

function buildEditorialDraftRecord(draftRecord: Record<string, unknown>) {
  return cc.coffeencode.author.draft.$build(draftRecord as Parameters<typeof cc.coffeencode.author.draft.$build>[0]);
}

export async function putEditorialDraft(
  session: SpaceSession,
  rkey: string,
  draftRecord: Record<string, unknown>,
  editorialState: EditorialStateInput,
) {
  const space = openEditorialSpace(session);
  const now = new Date().toISOString();
  // Use upserts rather than applyWrites update operations: mirrored drafts often
  // do not exist in the Space yet, and update alone is not an upsert.
  await space.put(buildEditorialDraftRecord(draftRecord), { rkey });
  await space.put(buildEditorialPost(session, rkey, draftRecord, editorialState, now), { rkey });
}

export async function putEditorialDrafts(
  session: SpaceSession,
  drafts: Array<{ rkey: string; draftRecord: Record<string, unknown>; editorialState: EditorialStateInput }>,
) {
  const space = openEditorialSpace(session);
  for (const { rkey, draftRecord, editorialState } of drafts) {
    const now = new Date().toISOString();
    await space.put(buildEditorialDraftRecord(draftRecord), { rkey });
    await space.put(buildEditorialPost(session, rkey, draftRecord, editorialState, now), { rkey });
  }
}

type PublicationReferenceInput = {
  document: string;
  leaflet?: string;
  site?: string;
  publishedAt?: string;
  createdAt: string;
};

function buildPublicationReference(reference: PublicationReferenceInput, now: string) {
  return cc.coffeencode.publication.item.$build({
    document: atUri(reference.document),
    ...(reference.leaflet ? { leaflet: atUri(reference.leaflet) } : {}),
    ...(reference.site ? { site: atUri(reference.site) } : {}),
    state: 'published',
    ...(reference.publishedAt ? { publishedAt: datetime(reference.publishedAt) } : {}),
    createdAt: datetime(reference.createdAt),
    updatedAt: datetime(now),
  });
}

export async function putPublicationReference(
  session: SpaceSession,
  rkey: string,
  reference: PublicationReferenceInput,
) {
  const space = openPublicationSpace(session);
  await space.put(buildPublicationReference(reference, new Date().toISOString()), { rkey });
}

export async function putPublicationReferences(
  session: SpaceSession,
  references: Array<{ rkey: string; reference: PublicationReferenceInput }>,
) {
  const space = openPublicationSpace(session);
  for (const { rkey, reference } of references) {
    await space.put(buildPublicationReference(reference, new Date().toISOString()), { rkey });
  }
}
