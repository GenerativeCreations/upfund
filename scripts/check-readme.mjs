// The README checks itself: every `pnpm <script>` and `upfund <command>` it names exists, and every
// relative link resolves (to a file in the repo, or to a heading in the README).
//
//   node scripts/check-readme.mjs        # prints each problem; exit 1 if there are any
//
// pnpm test runs it too (test/readme.test.ts). Commands are read from code only (fenced blocks and
// `inline code`), never from prose. An `upfund` command is a built-in (the CLI's own switch) or a
// registry operation the CLI offers (two words: `items.retryCharges` is `items retry-charges`).
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** pnpm's own commands that may appear before a script name, or instead of one. */
const PNPM_OWN = new Set(['install', 'i', 'add', 'exec', 'dlx', 'link', 'run', 'store', 'why', 'list', 'outdated', 'update']);

/** The repo's facts the README is checked against. */
export function repoFacts(root = ROOT) {
  const scripts = new Set(Object.keys(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts ?? {}));
  const main = readFileSync(join(root, 'src/cli/main.ts'), 'utf8');
  const builtins = new Set([...main.matchAll(/^\s*case '([a-z-]+)':/gm)].map((m) => m[1]));
  const kebab = (w) => w.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
  const ops = new Set();
  const dir = join(root, 'src/registry/ops');
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts'))) {
    // One defineOp({ … }) block per op; owner-only ones are REST only, never CLI commands.
    for (const block of readFileSync(join(dir, f), 'utf8').split(/defineOp\(\{/).slice(1)) {
      const name = /^\s*name: '([a-z]+\.[A-Za-z]+)'/.exec(block);
      if (name && !/^\s*ownerOnly: true/m.test(block.split(/\n\s*run:/)[0])) ops.add(name[1].split('.').map(kebab).join(' '));
    }
  }
  return { scripts, builtins, ops };
}

/** GitHub's heading anchors: lowercase, punctuation dropped, spaces to hyphens. */
export const anchorOf = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/`/g, '')
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');

/** Every problem in `text` (a README at `root`), as sentences. Empty means it checks out. */
export function checkReadme(text, root = ROOT, facts = repoFacts(root)) {
  const problems = [];
  const code = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const prose = text.replace(/```[^\n]*\n[\s\S]*?```/g, '');
  code.push(...[...prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]));

  for (const c of code) {
    for (const m of c.matchAll(/(?:^|[\s(;&|"'])pnpm((?: --?[a-z-]+(?:[ =](?:<[^>]*>|[^\s<-]\S*))?)*) ([a-z][\w:-]*)(?: ([a-z][\w:-]*))?/gm)) {
      const [, , first, second] = m;
      const name = first === 'run' ? second : first;
      if (!name || (first !== 'run' && PNPM_OWN.has(first))) continue;
      if (!facts.scripts.has(name)) problems.push(`pnpm ${name}: no such script in package.json`);
    }
    for (const m of c.matchAll(/(?:^|[\s(;&|"'])upfund ([a-z][a-z-]*)(?: ([a-z][a-z-]*))?/gm)) {
      const [, first, second] = m;
      if (facts.builtins.has(first)) continue;
      if (second && facts.ops.has(first + ' ' + second)) continue;
      problems.push(`upfund ${first}${second ? ' ' + second : ''}: not a CLI command`);
    }
  }

  const anchors = new Set([...prose.matchAll(/^#{1,6} (.+)$/gm)].map((m) => anchorOf(m[1])));
  for (const m of prose.matchAll(/\]\(([^)\s]+)(?: "[^"]*")?\)/g)) {
    const target = m[1];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue; // https:, mailto: and the like
    const [path, hash] = target.split('#');
    if (!path) {
      if (!anchors.has(hash)) problems.push(`#${hash}: no heading in the README has this anchor`);
    } else if (!existsSync(join(root, decodeURIComponent(path)))) problems.push(`${target}: no such file`);
  }
  return [...new Set(problems)];
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = checkReadme(readFileSync(join(ROOT, 'README.md'), 'utf8'));
  for (const p of problems) console.error('README: ' + p);
  if (problems.length) process.exit(1);
  console.log('README: every pnpm script, upfund command and relative link checks out.');
}
