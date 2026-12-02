// Creates or updates the two Coffee & Code Spaces on the dedicated authority
// account. This uses a legacy app-password session because space creation is an
// administrative one-off; application users authorize through OAuth instead.
//
// Usage:
//   SPACE_ADMIN_HANDLE=coffeencode.cc SPACE_ADMIN_PASSWORD=xxxx node scripts/setup-spaces.mjs
// Optional:
//   SPACE_MEMBER_DIDS=did:plc:one,did:plc:two node scripts/setup-spaces.mjs

const AUTHORITY_DID = 'did:plc:z7hzwpuv5ytin56wecfxa4mx';
const PDS = process.env.SPACE_ADMIN_PDS || 'https://account.coffeencode.cc';
const OWNER_DID = process.env.OWNER_DID || 'did:plc:l37td5yhxl2irrzrgvei4qay';
const handle = process.env.SPACE_ADMIN_HANDLE || process.env.LEXICON_PUBLISH_HANDLE;
const password = process.env.SPACE_ADMIN_PASSWORD || process.env.LEXICON_PUBLISH_PASSWORD;

if (!handle || !password) {
  console.error('Set SPACE_ADMIN_HANDLE and SPACE_ADMIN_PASSWORD for the coffeencode.cc authority account.');
  process.exit(1);
}

async function xrpc(endpoint, body, accessJwt) {
  const response = await fetch(`${PDS}/xrpc/${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(accessJwt ? { Authorization: `Bearer ${accessJwt}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = [payload.error, payload.message].filter(Boolean).join(': ');
    throw new Error(`${endpoint} failed (${response.status}): ${detail || response.statusText}`);
  }
  return payload;
}

async function getRecord(repo, collection, rkey, accessJwt) {
  const query = new URLSearchParams({ repo, collection, rkey });
  const response = await fetch(`${PDS}/xrpc/com.atproto.repo.getRecord?${query}`, {
    headers: accessJwt ? { Authorization: `Bearer ${accessJwt}` } : undefined,
  });
  if (!response.ok) return undefined;
  return response.json();
}

async function publicationOwnerDids(accessJwt) {
  const explicit = process.env.SPACE_MEMBER_DIDS?.split(',').map((did) => did.trim()).filter(Boolean);
  if (explicit?.length) return [...new Set(explicit)];
  const dids = new Set();
  const configured = await getRecord(OWNER_DID, 'cc.coffeencode.publications', 'self', accessJwt).catch(() => undefined);
  for (const uri of configured?.value?.publications || []) {
    const match = typeof uri === 'string' && uri.match(/^at:\/\/(did:[^/]+)\/site\.standard\.publication\//);
    if (match) dids.add(match[1]);
  }
  // nullrequest.com is already a member of the manually created test Space but
  // does not currently own a configured publication. Keep it in the prototype
  // writer set so that account can test drafting.
  dids.add('did:plc:wg6cfmy4pfwksioa7ftba7w2');
  return [...dids];
}

const session = await xrpc('com.atproto.server.createSession', { identifier: handle, password });
if (session.did !== AUTHORITY_DID) {
  console.error(`Signed in as ${session.did}, but the Space authority must be ${AUTHORITY_DID}.`);
  process.exit(1);
}
const accessJwt = session.accessJwt;
console.log(`Signed in as ${session.did}`);

const members = (await publicationOwnerDids(accessJwt)).map((did) => ({ did, read: true, write: true }));
if (!members.length) {
  console.error('No writer DIDs found. Set SPACE_MEMBER_DIDS explicitly.');
  process.exit(1);
}
console.log(`Writers: ${members.map((member) => member.did).join(', ')}`);

const spaces = [
  {
    label: 'publication',
    spaceType: 'cc.coffeencode.publication',
    policy: {
      $type: 'com.atproto.memberspace.policy',
      publicRead: true,
      publicWrite: false,
      publishPolicy: true,
      publishMembers: true,
    },
  },
  {
    label: 'editorial',
    spaceType: 'cc.coffeencode.editorial',
    policy: {
      $type: 'com.atproto.memberspace.policy',
      publicRead: false,
      publicWrite: false,
      publishPolicy: true,
      publishMembers: true,
    },
  },
];

for (const item of spaces) {
  const body = { spaceType: item.spaceType, skey: 'self', policy: item.policy };
  let space = `at:space/${AUTHORITY_DID}/${item.spaceType}/self`;
  try {
    const created = await xrpc('com.atproto.space.createSpace', body, accessJwt);
    space = created.space || space;
    console.log(`✓ Created ${item.label} Space ${space}`);
  } catch (error) {
    if (!/SpaceAlreadyExists/.test(error instanceof Error ? error.message : String(error))) throw error;
    await xrpc('com.atproto.space.updateSpace', { space, policy: item.policy }, accessJwt);
    console.log(`✓ Updated existing ${item.label} Space ${space}`);
  }
  await xrpc('com.atproto.memberspace.putMembers', { space, members }, accessJwt);
  console.log(`✓ Updated ${item.label} members (${members.length})`);
}
