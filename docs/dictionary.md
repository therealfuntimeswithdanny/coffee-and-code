---
title: Personal Dictionary
description: Read and write an author's spell-check dictionary (cc.coffeencode.dictionary)
section: Lexicons
sectionIcon: fa-book
icon: fa-spell-check
order: 1
updated: 2026-12-17
---
Coffee & Code stores each author's personal spell-check dictionary as a
record in **their own AT Protocol repo**, so any app can share it. When a writer
adds a word in your editor, it stops being flagged in Coffee & Code too, and
words they add in Coffee & Code stop being flagged in your app.

## The record

| | |
|---|---|
| **NSID** | `cc.coffeencode.dictionary` |
| **Record key** | `self` (always one record per account) |
| **AT URI** | `at://<did>/cc.coffeencode.dictionary/self` |
| **Schema** | [`lexicons/cc/coffeencode/dictionary.json`](https://github.com/therealfuntimeswithdanny/coffee-and-code/blob/main/lexicons/cc/coffeencode/dictionary.json) |

```json
{
  "$type": "cc.coffeencode.dictionary",
  "words": ["Bluesky", "atproto", "Leaflet"],
  "ignored": "<opaque string>",
  "updatedAt": "2026-12-17T12:00:00.000Z"
}
```

| Field | Type | Limits | Meaning |
|---|---|---|---|
| `words` | `string[]` | up to 10,000 items, each up to 200 chars | Words the spell checker should accept. |
| `ignored` | `string` | up to 200,000 chars | Warnings the author chose to ignore, in a serialized form. See below. |
| `updatedAt` | `datetime` | | When the record was last written. |

All fields are optional. A missing record means the author has no saved
words yet.

### About `ignored`

`ignored` is the output of
[Harper](https://writewithharper.com)'s `exportIgnoredLints()`. It holds
hashes of specific warnings in specific text, not plain words. Unless your app
also uses Harper, treat it as **opaque**: never parse it, never change it, and
always write back the value you read.

## Reading

No login is needed. The record is public, like everything else in the repo.

```ts
const res = await fetch(
  `${pdsUrl}/xrpc/com.atproto.repo.getRecord?` +
    new URLSearchParams({ repo: did, collection: 'cc.coffeencode.dictionary', rkey: 'self' }),
);
const words: string[] = res.ok ? ((await res.json()).value?.words ?? []) : [];
```

Don't trust what you read: drop entries that aren't strings and cut the
list down to the limits above.

> **Legacy collection.** Accounts that haven't opened the Coffee & Code editor
> since the rename may only have `cc.coffeencode.author.dictionary/self`, which
> has the same shape. If you want those words, read it when the main record
> isn't there, but **don't write to it**. Coffee & Code moves it to the new
> collection and deletes it.

## Writing

### Permissions

With OAuth, request create and update access to the collection:

```
repo:cc.coffeencode.dictionary?action=create&action=update
```

Never delete the record. It belongs to the author, and other apps rely on it.

### Merge, never overwrite

Several apps share this one record, so **always read, merge, then
write**. Never `putRecord` only your app's local word list, because
that erases words the author added somewhere else.

```ts
import { Agent } from '@atproto/api';

async function addWords(agent: Agent, did: string, newWords: string[]) {
  let current: { words?: unknown; ignored?: unknown } = {};
  let swapRecord: string | undefined;
  try {
    const { data } = await agent.com.atproto.repo.getRecord({
      repo: did, collection: 'cc.coffeencode.dictionary', rkey: 'self',
    });
    current = data.value as typeof current;
    swapRecord = data.cid;
  } catch { /* no record yet */ }

  const existing = Array.isArray(current.words)
    ? current.words.filter((w): w is string => typeof w === 'string')
    : [];
  const words = [...new Set([...existing, ...newWords])]
    .filter((w) => w.length > 0 && w.length <= 200)
    .slice(0, 10_000);

  await agent.com.atproto.repo.putRecord({
    repo: did,
    collection: 'cc.coffeencode.dictionary',
    rkey: 'self',
    swapRecord, // fails if someone else wrote in between, so read again and retry
    record: {
      $type: 'cc.coffeencode.dictionary',
      words,
      ...(typeof current.ignored === 'string' ? { ignored: current.ignored } : {}),
      updatedAt: new Date().toISOString(),
    },
  });
}
```

Checklist:

- **Merge, don't replace.** Add to the words that are already there, without duplicates.
- **Write back `ignored` exactly as you read it**, unless your app uses Harper and is merging into it on purpose.
- **Use `swapRecord`** (the CID you read) so two apps writing at once can't erase each other's changes. If the write fails, read again and retry.
- **Respect the limits.** A record over the limits fails validation.
- **Always set `updatedAt`.**
- **Wait before writing.** Collect several additions into one write, as Coffee & Code does, waiting about 1.5 s.

### Removing words

Coffee & Code currently only ever **adds** words. When it loads the dictionary,
it combines the repo copy with its local cache, so a word you remove from the
record can come back the next time someone uses Coffee & Code on a device
whose cache still has it. Removing words works, but for now it isn't reliable
across devices.

## Matching

Coffee & Code passes `words` straight to Harper using the American English
dialect. Keep each entry as the author typed it, without changing its case or
form. How you match them in your own checker is up to you.
