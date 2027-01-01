/**
 * The triage session's launch files (its MCP config and its permission settings) live OUTSIDE the
 * maintainer's repo, in a per-user config folder (security N1). The triage session reads strangers'
 * text and may write drafts in the repo; if its own launch files sat in the repo too, an injected
 * session could rewrite its next launch (a `sh -c` MCP command, wider permissions). Out here it
 * can't touch them: its settings allow writes only under `.upfund/drafts/`.
 *
 *   $XDG_CONFIG_HOME/upfund/<project>/   (else ~/.config/upfund/<project>/)
 *     triage-mcp.json        the MCP server the session may use (Upfund's, nothing else)
 *     triage-settings.json   its permissions
 *     launch.sha256.json     the files' hashes when `upfund init` wrote them; `upfund doctor` and
 *                            `upfund mcp` warn loudly if either file has changed since
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DEPENDENCY_TOOL_RULES, TRIAGE_MCP, TRIAGE_SETTINGS } from './templates';

export const LAUNCH_FILES = ['triage-mcp.json', 'triage-settings.json'] as const;
const HASHES = 'launch.sha256.json';
/** Where the launch files used to be written (inside the repo). */
export const OLD_LAUNCH_FILES = LAUNCH_FILES.map((f) => `.upfund/${f}`);

/** A project slug as a single safe folder name (never `..`, never a path). */
export const folderName = (slug: string) =>
  slug
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[.-]+/, '')
    .slice(0, 100) || 'default';

/** The project the launch folder is named after: the one given, else the repo folder's name. */
export const launchProject = (project: string | undefined, cwd: string) => folderName(project ?? basename(resolve(cwd)));

/** The per-user config folder for one project's launch files. */
export function launchDir(project: string, env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg && isAbsolute(xdg) ? xdg : join(env.HOME?.trim() || homedir(), '.config');
  return join(base, 'upfund', folderName(project));
}

/** A path with symlinks resolved as far as it exists (macOS: /var is /private/var). */
function real(p: string): string {
  const abs = resolve(p);
  if (existsSync(abs)) return realpathSync(abs);
  const parent = dirname(abs);
  return parent === abs ? abs : join(real(parent), basename(abs));
}
const inside = (child: string, parent: string) => {
  const r = relative(real(parent), real(child));
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

/** The launch command, as the docs and `upfund init` print it. No user name or home path in it. */
export const launchCommand = (project: string) => {
  const dir = `"\${XDG_CONFIG_HOME:-$HOME/.config}/upfund/${folderName(project)}"`;
  return [
    `UPFUND_TOKEN="$UPFUND_TRIAGE_TOKEN" claude --restricted \\`,
    `  --strict-mcp-config --mcp-config ${dir}/triage-mcp.json \\`,
    `  --settings ${dir}/triage-settings.json \\`,
    `  "Follow .upfund/prompts/triage-week.md"`,
  ].join('\n');
};

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const texts = (): Record<(typeof LAUNCH_FILES)[number], string> => ({
  'triage-mcp.json': JSON.stringify(TRIAGE_MCP, null, 2) + '\n',
  'triage-settings.json': JSON.stringify(TRIAGE_SETTINGS, null, 2) + '\n',
});

/**
 * Write the launch files and record their hashes. Refuses a folder inside the repo (a mis-set
 * XDG_CONFIG_HOME or HOME), and removes the old in-repo copies, which a session could have edited.
 */
export function writeLaunchFiles(cwd: string, project: string, env: NodeJS.ProcessEnv = process.env, log: string[] = []) {
  const dir = launchDir(project, env);
  if (inside(dir, cwd)) throw new Error(`Refusing to write the triage launch files to ${dir}: it is inside this repo, where the triage session could edit them. Set XDG_CONFIG_HOME to a folder outside it.`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const hashes: Record<string, string> = {};
  for (const [name, text] of Object.entries(texts())) {
    writeFileSync(join(dir, name), text, { mode: 0o600 });
    hashes[name] = sha256(text);
    log.push(`wrote ${join(dir, name)}`);
  }
  writeFileSync(join(dir, HASHES), JSON.stringify({ _note: 'Hashes of the triage launch files when `upfund init` wrote them. `upfund doctor` warns if they change.', files: hashes }, null, 2) + '\n', { mode: 0o600 });
  for (const old of OLD_LAUNCH_FILES) {
    const f = join(cwd, old);
    if (existsSync(f)) {
      rmSync(f);
      log.push(`removed ${f} (the launch files now live outside the repo)`);
    }
  }
  return { dir, log };
}

/**
 * What's wrong with the launch files, if anything: missing, changed since init, a policy that lets
 * the session write outside its drafts folder, or old copies still in the repo.
 */
export function launchProblems(cwd: string, project: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const dir = launchDir(project, env);
  const problems: string[] = [];
  if (inside(dir, cwd)) problems.push(`the launch folder ${dir} is inside the repo`);
  for (const old of OLD_LAUNCH_FILES) if (existsSync(join(cwd, old))) problems.push(`${old} is still in the repo (an old launch file a session could edit); delete it and launch from ${dir}`);
  let recorded: Record<string, string> = {};
  try {
    recorded = JSON.parse(readFileSync(join(dir, HASHES), 'utf8')).files ?? {};
  } catch {
    problems.push(`no record of the launch files in ${dir} (run \`upfund init\`)`);
    return problems;
  }
  for (const name of LAUNCH_FILES) {
    const f = join(dir, name);
    if (!existsSync(f)) {
      problems.push(`${f} is missing`);
      continue;
    }
    const text = readFileSync(f, 'utf8');
    if (sha256(text) !== recorded[name]) problems.push(`${f} CHANGED since \`upfund init\` wrote it`);
    if (name === 'triage-settings.json') {
      try {
        problems.push(...policyProblems(JSON.parse(text)));
      } catch {
        problems.push(`${f} isn't valid JSON`);
      }
    }
  }
  return problems;
}

const WRITE_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit)(\(|$)/;
/** Only `Edit(./.upfund/drafts/**)` / `Write(./.upfund/drafts/**)` may allow a write. */
export const ALLOWED_WRITES = ['Edit(./.upfund/drafts/**)', 'Write(./.upfund/drafts/**)'];

/** A settings object's permission rules against the triage policy. */
export function policyProblems(settings: { permissions?: { allow?: unknown; deny?: unknown; defaultMode?: unknown } }): string[] {
  const p = settings?.permissions ?? {};
  const allow = Array.isArray(p.allow) ? p.allow.map(String) : [];
  const deny = Array.isArray(p.deny) ? p.deny.map(String) : [];
  const out: string[] = [];
  for (const rule of allow) if (WRITE_TOOLS.test(rule) && !ALLOWED_WRITES.includes(rule)) out.push(`triage-settings.json allows a write outside .upfund/drafts/: ${rule}`);
  for (const rule of allow) if (/^Bash|^WebFetch|^WebSearch/.test(rule)) out.push(`triage-settings.json allows ${rule}`);
  for (const must of ['Bash', 'WebFetch', 'WebSearch', ...DEPENDENCY_TOOL_RULES, 'Read(./.env*)', 'Read(**/.env*)']) if (!deny.includes(must)) out.push(`triage-settings.json no longer denies ${must}`);
  if (p.defaultMode !== 'dontAsk') out.push('triage-settings.json no longer refuses unlisted tools (defaultMode dontAsk)');
  return out;
}
