import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

// scripts/check-readme.mjs, as part of pnpm test: the README names only scripts and commands that
// exist, and links only to files and headings that exist.
type Facts = { scripts: Set<string>; builtins: Set<string>; ops: Set<string> };
type Check = { checkReadme: (text: string, root?: string, facts?: Facts) => string[]; repoFacts: () => Facts; anchorOf: (h: string) => string };
const load = async (): Promise<Check> => (await import(new URL('../scripts/check-readme.mjs', import.meta.url).href)) as Check;

test('the README: every pnpm script, upfund command and relative link exists', async () => {
  const { checkReadme } = await load();
  assert.deepEqual(checkReadme(readFileSync(new URL('../README.md', import.meta.url), 'utf8')), []);
});

test('the checker reads the CLI and the registry, and catches what is missing', async () => {
  const { checkReadme, repoFacts, anchorOf } = await load();
  const facts = repoFacts();
  for (const b of ['init', 'demo', 'doctor', 'mcp', 'discover', 'pledge']) assert.ok(facts.builtins.has(b), 'built-in ' + b);
  for (const o of ['items search', 'items retry-charges', 'github connect', 'projects create']) assert.ok(facts.ops.has(o), 'op ' + o);
  assert.ok(!facts.ops.has('audit get'), 'owner-only ops are web only, never CLI commands');
  assert.equal(anchorOf("What has and hasn't been tested"), 'what-has-and-hasnt-been-tested');

  const bad = [
    '# Title',
    '```bash',
    'pnpm install && pnpm dev && pnpm deploy',
    'upfund items explode',
    'upfund doctor',
    '```',
    'Run `pnpm run test:perf`, `pnpm --dir <some dir> link --global`, `upfund frobnicate` and `upfund items search`.',
    'See [the doc](docs/nope.md), [the title](#title), [nowhere](#nowhere) and [a site](https://example.com).',
  ].join('\n');
  assert.deepEqual(checkReadme(bad).sort(), [
    '#nowhere: no heading in the README has this anchor',
    'docs/nope.md: no such file',
    'pnpm deploy: no such script in package.json',
    'upfund frobnicate: not a CLI command',
    'upfund items explode: not a CLI command',
  ]);
});

test('every environment variable the code reads is documented, and so is every gate script', () => {
  const root = new URL('../', import.meta.url);
  const files = (dir: string): string[] => readdirSync(new URL(dir, root), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(`${dir}${e.name}/`) : [`${dir}${e.name}`]));
  const src = files('src/').filter((f) => f.endsWith('.ts')).map((f) => readFileSync(new URL(f, root), 'utf8')).join('\n');
  const read = new Set([...src.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|\b(?:env|origin)\('([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1] ?? m[2]));
  assert.ok(read.has('PUBLIC_URL') && read.has('PAYPAL_SECRET') && read.has('UPFUND_GITHUB_API'), 'the scan finds them');
  for (const set of ['NODE_ENV', 'FLY_MACHINE_ID', 'PATH']) read.delete(set); // set by the platform, not by a person
  const example = readFileSync(new URL('.env.example', root), 'utf8');
  const readme = readFileSync(new URL('README.md', root), 'utf8');
  const documented = (name: string) => new RegExp(`^(# )?${name}=`, 'm').test(example) || readme.includes(`\`${name}`);
  assert.deepEqual([...read].filter((n) => !documented(n)), []);
  const gates = readdirSync(new URL('scripts/', root)).filter((f) => f.endsWith('.mjs'));
  assert.deepEqual(gates.filter((f) => !readme.includes(`| \`node scripts/${f}\` |`)), []);
});
