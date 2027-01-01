/** Writing `.upfund/` in the maintainer's repo: `upfund init` and the config mirror. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertNoSecret } from './secret-check';
import { launchCommand, launchProject } from './launch';
import { AGENTS_MARK_START, AGENTS_SNIPPET, CONTEXT_MD, PROMPTS, README_MD, triageSessionMd } from './templates';

export interface Mirror {
  project: string;
  revision: number;
  config: Record<string, unknown>;
}

const MIRROR_NOTE = 'A mirror of the Upfund server config (the server is the source of truth). Edit, then `upfund config push`. Never put a secret here.';

function write(file: string, text: string, overwrite: boolean, log: string[]) {
  assertNoSecret(file, text);
  if (existsSync(file) && !overwrite) {
    log.push(`kept ${file}`);
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  log.push(`wrote ${file}`);
}

export const mirrorPath = (cwd: string) => join(cwd, '.upfund', 'config.json');

export function readMirror(cwd: string): Mirror | undefined {
  const f = mirrorPath(cwd);
  if (!existsSync(f)) return undefined;
  const m = JSON.parse(readFileSync(f, 'utf8'));
  if (typeof m.project !== 'string' || !Number.isInteger(m.revision) || !m.config || typeof m.config !== 'object') throw new Error(`${f} isn't a valid Upfund mirror (needs project, revision and config).`);
  return m as Mirror;
}

export function writeMirror(cwd: string, m: Mirror, log: string[] = []) {
  write(mirrorPath(cwd), JSON.stringify({ _note: MIRROR_NOTE, project: m.project, revision: m.revision, config: m.config }, null, 2) + '\n', true, log);
  return log;
}

export function writeUpfundDir(cwd: string, o: { mirror?: Mirror; force?: boolean; project?: string }) {
  const log: string[] = [];
  const dir = join(cwd, '.upfund');
  write(join(dir, 'README.md'), README_MD, true, log);
  write(join(dir, 'context.md'), CONTEXT_MD, Boolean(o.force), log);
  for (const [name, text] of Object.entries(PROMPTS)) write(join(dir, 'prompts', name), text, Boolean(o.force), log);
  write(join(dir, 'triage-session.md'), triageSessionMd(launchCommand(launchProject(o.project ?? o.mirror?.project, cwd))), true, log);
  if (o.mirror) writeMirror(cwd, o.mirror, log);

  const target = ['AGENTS.md', 'CLAUDE.md'].map((n) => join(cwd, n)).find((f) => existsSync(f));
  if (target) {
    const text = readFileSync(target, 'utf8');
    if (text.includes(AGENTS_MARK_START)) log.push(`kept ${target} (already mentions Upfund)`);
    else {
      writeFileSync(target, text.replace(/\n*$/, '\n\n') + AGENTS_SNIPPET);
      log.push(`added the Upfund note to ${target}`);
    }
  } else log.push('no AGENTS.md or CLAUDE.md here; add this note to yours:\n' + AGENTS_SNIPPET);
  return log;
}
