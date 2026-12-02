// Generates TypeScript schemas for the Coffee & Code Spaces lexicons. The
// repository contains older lexicons that the current strict lex builder rejects,
// so the generator first copies the Spaces-related subset into a temporary tree.
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const input = join(root, 'lexicons');
const output = join(root, 'src/lexicons');
const selected = [
  'cc/coffeencode/publication.json',
  'cc/coffeencode/publication/item.json',
  'cc/coffeencode/editorial.json',
  'cc/coffeencode/editorial/post.json',
  'cc/coffeencode/author/draft.json',
  'cc/coffeencode/lists.json',
  'cc/coffeencode/list.json',
  'cc/coffeencode/list/item.json',
];

const temporary = await mkdtemp(join(tmpdir(), 'cc-spaces-lexicons-'));
try {
  for (const file of selected) {
    await mkdir(dirname(join(temporary, file)), { recursive: true });
    await cp(join(input, file), join(temporary, file), { recursive: true });
  }
  execFileSync('npx', [
    'lex', 'build',
    '--lexicons', temporary,
    '--out', output,
    '--clear',
    '--index-file',
    '--lib', '@atproto/lex',
    '--import-ext', '.js',
  ], { cwd: root, stdio: 'inherit' });
} finally {
  await rm(temporary, { recursive: true, force: true });
}
