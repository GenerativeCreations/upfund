/**
 * `upfund`: the maintainer's (and their agent's) command line. A few built-in commands, and one
 * command per operation, generated at run time from the server's own `GET /v1/ops`.
 *
 * Output: data on stdout, as JSON, always (`{ "status": … }`, the explicit completion signal);
 * the server's guidance and anything for a human on stderr. Strings written by the public stay in
 * their `{ "untrusted": … }` fields. Exit codes: 0 done, 10 parked for the maintainer (not a
 * failure), 1 failed, 2 usage.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { help, inputFor, splitArgs } from './args';
import { callOp, defaultProject, type Envelope, fetchOps, type OpDescription, request, serverUrl, token } from './http';
import { scanDir } from './secret-check';
import { launchCommand, launchDir, launchProblems, launchProject, writeLaunchFiles } from './launch';
import { AGENTS_SNIPPET } from './templates';
import { detectRepo } from './detect';
import { repoKey } from '../github/names';
import { readMirror, writeMirror, writeUpfundDir } from './upfund-dir';
import { agentFromEnv, ask, discoverCmd, draftPledge, vote, type Result } from '../agents/client';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXIT = { done: 0, approval_required: 10, failed: 1, usage: 2 } as const;

const out = (v: unknown) => process.stdout.write(JSON.stringify(v, null, 2) + '\n');
const say = (s: string) => process.stderr.write(s + '\n');

class Usage extends Error {}

/** Print an envelope: data to stdout, the server's `next` guidance to stderr. */
function emit(e: Envelope): number {
  const { next, ...data } = e as Envelope & { next?: string };
  out(data);
  if (e.status === 'approval_required') say(`Waiting for the maintainer (${e.approval.tier}): ${e.approval.effect}`);
  if (next) say(next);
  if (e.status === 'failed') say(`Failed: ${e.error}${(e as { hint?: string }).hint ? ` (${(e as { hint?: string }).hint})` : ''}`);
  return EXIT[e.status] ?? 1;
}

async function projectOrFail(explicit?: unknown): Promise<string> {
  if (typeof explicit === 'string' && explicit) return explicit;
  const d = defaultProject();
  if (d) return d;
  const r = await request('GET', '/v1/projects', undefined, 'cli');
  const projects = (r.json?.result?.projects ?? []) as { slug: string }[];
  if (projects.length === 1) return projects[0].slug;
  throw new Usage(`Which project? Pass --project <slug> or set UPFUND_PROJECT (this server has: ${projects.map((p) => p.slug).join(', ') || 'none'}).`);
}

function opsHelp(ops: OpDescription[]) {
  const lines = ops.map((o) => `  upfund ${o.cli.join(' ').padEnd(28)} ${o.approval === 'passkey' ? '[propose] ' : o.approval === 'confirm' ? '[confirm] ' : ''}${o.summary.split('. ')[0]}`);
  return lines.join('\n');
}

const BUILTIN_HELP = `upfund: Upfund for maintainers and their coding agents.

  upfund init [--project <slug>] [--force]   write .upfund/ in this repo (and the AGENTS.md note); with a
                                             github.com remote, links the project for that repo or
                                             proposes one from the remote and package.json
                                             [--slug <s>] [--name <n>] [--no-propose]
  upfund dev                                 run a local server (dev-mock payments)
  upfund demo [--port <n>]                   try Upfund with sample data: its own throwaway server
                                             and database, deleted when you stop it
  upfund doctor                              check the setup; prints fixes
  upfund status                              server, who you are, what's waiting, mirror in sync?
  upfund context [--since <ISO date>]        the briefing (counts and ids; no public text)
  upfund config pull | push                  sync .upfund/config.json with the server
  upfund ops                                 every operation, with its schema (JSON)
  upfund mcp                                 run the MCP server on stdio
  upfund help <command…>                     one command's options

For agents, on a dependency's board (another project's Upfund; your token is never sent there):
  upfund discover <npm-package | owner/repo | url>   find its board: the open roadmap and endpoints
  upfund ask --board <url> --title "…" --why "…" [--workaround "…"] [--anyway]
                                             request a feature, as a declared agent
  upfund vote --board <url> <item#>          vote, as a declared agent (counted apart from people)
  upfund pledge draft --board <url> --item <#> --amount <usd> --why "…"
                                             a link for your human to review; never pays
  [--agent-name <n>] [--operator <o>], or UPFUND_AGENT_NAME / UPFUND_AGENT_OPERATOR, say who is asking.

Environment: UPFUND_URL (default http://127.0.0.1:4000), UPFUND_TOKEN (the triage token),
UPFUND_PROJECT (default project; else .upfund/config.json).
Output is JSON on stdout; guidance on stderr. Exit 0 done, 10 waiting for the maintainer, 1 failed.
[propose] = waits for the maintainer's passkey; [confirm] = waits for their one click.`;

// ─── Built-ins ────────────────────────────────────────────────────────────────────────────────

/**
 * Which project this repo is. Explicit (`--project`, UPFUND_PROJECT, an existing mirror) wins.
 * Otherwise, in a repo with a github.com remote: the project already linked to that repo, or a
 * proposed `projects.create` from the remote and package.json (it waits for the maintainer's one
 * click). Otherwise the server's only project, as before.
 */
async function initProject(flags: Record<string, unknown>, cwd: string) {
  if (typeof flags.project === 'string' && flags.project) return { project: flags.project };
  const known = defaultProject(cwd);
  if (known) return { project: known };
  const detected = detectRepo(cwd);
  if (!detected.github || !detected.suggested) {
    if (detected.otherRemotes.length) say(`Remotes not on github.com (${detected.otherRemotes.join(', ')}) aren't read.`);
    return { project: await projectOrFail(), detected };
  }
  const s = detected.suggested;
  say(`Found ${detected.github.owner}/${detected.github.repo} (git remote "${detected.github.remote}")${detected.pkg ? ' and package.json' : ''}:`);
  say(`  name     ${s.name}\n  address  /p/${s.slug}${s.tagline ? `\n  line     ${s.tagline}` : ''}\n  repo     ${s.repoUrl}${s.siteUrl ? `\n  website  ${s.siteUrl}` : ''}`);

  const list = await request('GET', '/v1/projects?includeArchived=true', undefined, 'cli');
  const projects = (list.json?.result?.projects ?? []) as { slug: string; repo_url: string | null; archived_at: string | null }[];
  const key = `${detected.github.owner}/${detected.github.repo}`.toLowerCase();
  const linked = projects.find((p) => repoKey(p.repo_url) === key);
  if (linked) {
    say(`That repo is already the project "${linked.slug}"${linked.archived_at ? ' (archived: restore it in Settings, or with `upfund projects restore`)' : ''}. Linking this folder to it.`);
    return { project: linked.slug, detected, linked: true };
  }
  const input = { ...s, ...(typeof flags.slug === 'string' && flags.slug ? { slug: flags.slug } : {}), ...(typeof flags.name === 'string' && flags.name ? { name: flags.name } : {}) };
  if (flags.propose === false) {
    say(`No project for this repo yet. Not proposing one (--no-propose). To propose it:\n  upfund projects create --slug ${input.slug} --name "${input.name}" --repo-url ${input.repoUrl}`);
    return { project: undefined, detected };
  }
  const ops = await fetchOps('cli');
  const create = ops.find((o) => o.name === 'projects.create');
  if (!create) throw new Error('This server has no projects.create operation.');
  const { slugTaken: _t, ...body } = input as typeof input & { slugTaken?: boolean };
  const e = await callOp(create, { ...body, ...(flags.confirmPrivate === true ? { confirmPrivate: true } : {}) }, 'cli');
  if (e.status === 'failed') {
    if (e.error === 'slug_taken') throw new Usage(`The address /p/${input.slug} belongs to another project. Pick another: upfund init --slug <new-slug>`);
    // Security L8: GitHub didn't confirm the repo is public, so linking it needs an explicit yes.
    if (e.error === 'private_repo_needs_confirm') throw new Usage(`${String((e as { wording?: string }).wording ?? 'GitHub does not show this repo publicly.')}\nTo link it anyway: upfund init --confirm-private`);
    throw new Error(`Proposing the project failed: ${e.error}`);
  }
  if (e.status === 'approval_required') say(`Proposed the project "${input.name}" at /p/${input.slug}. It waits for your one-click confirm: ${e.approval.url ?? 'your Upfund inbox'}`);
  else say(`Created the project "${input.name}" at /p/${input.slug}.`);
  return { project: input.slug, detected, proposal: e.status === 'approval_required' ? e.approval : null };
}

async function cmdInit(argv: string[]) {
  const { flags } = splitArgs(argv, new Set(['force', 'propose', 'confirmPrivate']));
  const cwd = process.cwd();
  let project: string | undefined;
  let mirror;
  let found: Awaited<ReturnType<typeof initProject>> | undefined;
  try {
    found = await initProject(flags, cwd);
    project = found.project;
    if (project) {
      const r = await request('GET', `/v1/projects/${encodeURIComponent(project)}/config`, undefined, 'cli');
      if (r.json?.status === 'done') mirror = { project, revision: r.json.result.revision, config: r.json.result.config };
      else if (found.proposal) say('Once you confirm it, run `upfund config pull` to write .upfund/config.json.');
      else say(`Config not pulled (${r.json?.error ?? r.code}); run \`upfund config pull\` once UPFUND_TOKEN is set.`);
    }
  } catch (e) {
    if (e instanceof Usage) throw e;
    say(`${(e as Error).message}\nWriting the templates without the config mirror; run \`upfund config pull\` later.`);
  }
  const log = writeUpfundDir(cwd, { mirror, force: flags.force === true, project });
  // The triage session's launch files go outside the repo, where that session can't edit them.
  const launch = writeLaunchFiles(cwd, launchProject(project, cwd), process.env, log);
  for (const l of log) say(l);
  say(`\nStart triage with:\n\n${launchCommand(launchProject(project, cwd))}\n`);
  out({
    status: 'done',
    result: {
      project: project ?? null,
      ...(found?.detected ? { detected: { github: found.detected.github, package: found.detected.pkg } } : {}),
      ...(found?.linked ? { linked: true } : {}),
      ...(found?.proposal ? { proposal: found.proposal } : {}),
      files: log,
      launchDir: launch.dir,
    },
  });
  return 0;
}

function cmdDev() {
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', '--experimental-sqlite', '--no-warnings', '--import', 'tsx', 'src/server.ts'], { cwd: ROOT, stdio: 'inherit' });
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => child.kill(sig));
  return new Promise<number>((done) => child.on('exit', (code) => done(code ?? 0)));
}

/** The demo: its own process (src/demo/main.ts), never .env, never the configured database. */
function cmdDemo(args: string[]) {
  const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', '--import', 'tsx', 'src/demo/main.ts', ...args], { cwd: ROOT, stdio: 'inherit' });
  // Ctrl+C reaches the demo through the terminal's process group; this passes on the rest.
  for (const sig of ['SIGTERM', 'SIGHUP'] as const) process.on(sig, () => child.kill(sig));
  process.on('SIGINT', () => {});
  return new Promise<number>((done) => child.on('exit', (code) => done(code ?? 0)));
}

async function cmdStatus() {
  const health = await request('GET', '/api/health', undefined, 'cli');
  const who = await request('GET', '/v1/whoami', undefined, 'cli');
  const project = defaultProject();
  const result: Record<string, unknown> = { server: serverUrl(), ok: health.json?.ok === true, principal: who.json?.principal, project: project ?? null };
  if (project && who.json?.principal !== 'public') {
    const ctx = await request('GET', `/v1/projects/${encodeURIComponent(project)}/context`, undefined, 'cli');
    result.counts = ctx.json?.result?.counts;
    const cfg = await request('GET', `/v1/projects/${encodeURIComponent(project)}/config`, undefined, 'cli');
    const m = readMirror(process.cwd());
    result.mirror = m ? { revision: m.revision, serverRevision: cfg.json?.result?.revision, inSync: m.revision === cfg.json?.result?.revision } : 'no .upfund/config.json';
  }
  out({ status: 'done', result });
  return 0;
}

async function cmdDoctor() {
  const checks: { check: string; ok: boolean; fix?: string }[] = [];
  const add = (check: string, ok: boolean, fix?: string) => checks.push({ check, ok, ...(ok ? {} : { fix }) });
  const [maj, min] = process.versions.node.split('.').map(Number);
  add(`Node ${process.versions.node} (22.5+ for node:sqlite)`, maj > 22 || (maj === 22 && min >= 5), 'Install Node 22.5 or newer.');
  let reachable = false;
  try {
    reachable = (await request('GET', '/api/health', undefined, 'cli')).json?.ok === true;
  } catch {
    /* reported below */
  }
  add(`Server reachable at ${serverUrl()}`, reachable, 'Start it with `upfund dev`, or set UPFUND_URL.');
  add('UPFUND_TOKEN is set', Boolean(token()), "Set UPFUND_TOKEN to the server's triage token (UPFUND_TRIAGE_TOKEN).");
  if (reachable && token()) {
    const who = (await request('GET', '/v1/whoami', undefined, 'cli')).json;
    add('The token is accepted, as an agent', who?.principal === 'agent', 'The token was refused: check it matches the server\'s UPFUND_TRIAGE_TOKEN.');
  }
  const dir = join(process.cwd(), '.upfund');
  add('.upfund/ exists in this directory', existsSync(dir), 'Run `upfund init` in your repo.');
  const leaks = scanDir(dir);
  add('.upfund/ holds no secret', leaks.length === 0, `Remove: ${leaks.map((l) => `${l.file} (${l.findings.join(', ')})`).join('; ')}`);
  const launchFor = launchProject(defaultProject(), process.cwd());
  const launch = launchProblems(process.cwd(), launchFor);
  add(
    `The triage launch files (${launchDir(launchFor)}) are outside the repo and unchanged since init`,
    launch.length === 0,
    `WARNING: ${launch.join('; ')}. If you didn't make these changes, something did: don't start a triage session until you have looked, then run \`upfund init\` to rewrite them.`,
  );
  const m = existsSync(dir) ? readMirror(process.cwd()) : undefined;
  if (m && reachable && token()) {
    const r = (await request('GET', `/v1/projects/${encodeURIComponent(m.project)}/config`, undefined, 'cli')).json;
    add(`config.json is at the server's revision (${r?.result?.revision ?? '?'})`, r?.result?.revision === m.revision, 'Run `upfund config pull` (and merge any local edits).');
  }
  const onPath = (process.env.PATH ?? '').split(':').some((p) => p && existsSync(join(p, 'upfund')));
  add('`upfund` is on PATH (the MCP configs call it by name)', onPath, `Link it: \`pnpm --dir ${ROOT} link --global\`, or alias upfund="node ${join(ROOT, 'bin', 'upfund.mjs')}".`);
  const ok = checks.every((c) => c.ok);
  out({ status: ok ? 'done' : 'failed', ...(ok ? {} : { error: 'setup_incomplete' }), result: { checks } });
  for (const c of checks) say(`${c.ok ? 'ok  ' : 'FIX '} ${c.check}${c.fix ? `\n     ${c.fix}` : ''}`);
  return ok ? 0 : 1;
}

async function cmdContext(argv: string[]) {
  const { flags } = splitArgs(argv, new Set(['json']));
  const ops = await fetchOps('cli');
  const op = ops.find((o) => o.name === 'context.get')!;
  const e = await callOp(op, { project: await projectOrFail(flags.project), ...(typeof flags.since === 'string' ? { since: flags.since } : {}) }, 'cli');
  if (flags.json || e.status !== 'done') return emit(e);
  // The briefing is server-written text with counts and ids only, so it prints as Markdown.
  process.stdout.write(String((e.result as { markdown: string }).markdown) + '\n');
  return 0;
}

const SECTIONS: Record<string, (changed: Record<string, unknown>, whole: unknown) => Record<string, unknown>> = {
  voting: (changed) => ({ changes: changed }),
  funding: (changed) => ({ changes: changed }),
  support: (_changed, whole) => ({ support: whole }),
  display: (changed) => ({ changes: changed }),
  trust: (changed) => ({ changes: changed }),
};

async function cmdConfig(argv: string[]) {
  const [sub] = argv;
  const cwd = process.cwd();
  if (sub === 'pull') {
    const project = await projectOrFail(splitArgs(argv.slice(1)).flags.project);
    const r = await request('GET', `/v1/projects/${encodeURIComponent(project)}/config`, undefined, 'cli');
    if (r.json?.status !== 'done') return emit(r.json);
    const log = writeMirror(cwd, { project, revision: r.json.result.revision, config: r.json.result.config });
    for (const l of log) say(l);
    out({ status: 'done', result: { project, revision: r.json.result.revision } });
    return 0;
  }
  if (sub === 'push') {
    const m = readMirror(cwd);
    if (!m) throw new Usage('No .upfund/config.json here. Run `upfund config pull` first.');
    const r = await request('GET', `/v1/projects/${encodeURIComponent(m.project)}/config`, undefined, 'cli');
    if (r.json?.status !== 'done') return emit(r.json);
    const server = r.json.result as { revision: number; config: Record<string, Record<string, unknown>> };
    if (server.revision !== m.revision) {
      out({ status: 'failed', error: 'config_revision_behind', yourRevision: m.revision, serverRevision: server.revision, server: server.config });
      say(`The server is at revision ${server.revision}; your file is at ${m.revision}. Pull, merge your change, and push again.`);
      return 1;
    }
    const proposals: unknown[] = [];
    let worst = 0;
    for (const [section, body] of Object.entries(SECTIONS)) {
      const mine = (m.config[section] ?? {}) as Record<string, unknown>;
      const theirs = server.config[section] ?? {};
      const changed = Object.fromEntries(Object.entries(mine).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(theirs[k])));
      if (!Object.keys(changed).length) continue;
      const res = await request('POST', `/v1/projects/${encodeURIComponent(m.project)}/config/${section}`, { revision: m.revision, ...body(changed, mine) }, 'cli');
      proposals.push({ section, ...res.json });
      if (res.json?.next) say(`${section}: ${res.json.next}`);
      if (res.json?.status === 'failed') say(`${section}: failed (${res.json.error})`);
      worst = Math.max(worst, res.json?.status === 'failed' ? 1 : res.json?.status === 'approval_required' ? 10 : 0);
    }
    if (!proposals.length) say('Nothing to push: the file matches the server.');
    else if (worst === 10) say('Once the maintainer approves, run `upfund config pull` to take the new revision.');
    out({ status: worst === 1 ? 'failed' : worst === 10 ? 'approval_required' : 'done', result: { proposals } });
    return worst === 1 ? 1 : worst;
  }
  throw new Usage('upfund config pull | push');
}

// ─── An agent on a dependency's board ─────────────────────────────────────────────────────────

/** Print an agent command's result: data to stdout, guidance to stderr. */
function emitAgent(r: Result): number {
  const { next, ...data } = r as Result & { next?: string };
  out(data);
  if (next) say(next);
  if (r.status === 'failed') say(`Failed: ${r.error}. ${r.message}`);
  return r.status === 'done' ? EXIT.done : EXIT.failed;
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const itemNumber = (v: unknown) => Number(String(v ?? '').replace(/^#/, ''));

async function cmdDiscover(argv: string[]) {
  const { positionals } = splitArgs(argv);
  if (positionals.length !== 1) throw new Usage('upfund discover <npm-package | owner/repo | url>');
  return emitAgent(await discoverCmd(positionals[0]));
}

async function cmdAsk(argv: string[]) {
  const { flags } = splitArgs(argv, new Set(['anyway']));
  const board = str(flags.board);
  if (!board || !str(flags.title) || !str(flags.why)) throw new Usage('upfund ask --board <url> --title "…" --why "…" [--workaround "…"] [--anyway]');
  return emitAgent(await ask({ board, title: str(flags.title)!, why: str(flags.why)!, workaround: str(flags.workaround), anyway: flags.anyway === true }, agentFromEnv(flags)));
}

async function cmdVote(argv: string[]) {
  const { flags, positionals } = splitArgs(argv);
  const board = str(flags.board);
  const n = itemNumber(positionals[0] ?? flags.item);
  if (!board || !n) throw new Usage('upfund vote --board <url> <item#>');
  return emitAgent(await vote({ board, number: n }, agentFromEnv(flags)));
}

async function cmdPledge(argv: string[]) {
  const [sub, ...rest] = argv;
  // `upfund pledge …` is only ever a draft: no command pledges or pays.
  if (sub !== 'draft') throw new Usage('upfund pledge draft --board <url> --item <#> --amount <usd> --why "…"  (agents only draft; your human decides)');
  const { flags } = splitArgs(rest);
  const board = str(flags.board);
  const n = itemNumber(flags.item);
  const amount = Number(flags.amount);
  if (!board || !n || !Number.isFinite(amount) || !str(flags.why)) throw new Usage('upfund pledge draft --board <url> --item <#> --amount <usd> --why "…"');
  return emitAgent(await draftPledge({ board, number: n, amountUsd: amount, why: str(flags.why)! }, agentFromEnv(flags)));
}

// ─── Generated operations ─────────────────────────────────────────────────────────────────────

async function cmdOp(argv: string[]) {
  const ops = await fetchOps('cli');
  const op = ops
    .filter((o) => o.cli.every((w, i) => argv[i] === w))
    .sort((a, b) => b.cli.length - a.cli.length)[0];
  if (!op) {
    const group = ops.filter((o) => o.cli[0] === argv[0]);
    throw new Usage(`Unknown command: upfund ${argv.join(' ')}\n\n${opsHelp(group.length ? group : ops)}`);
  }
  const rest = argv.slice(op.cli.length);
  if (rest.includes('--help')) {
    say(help(op));
    return 0;
  }
  const props = op.input.properties ?? {};
  const project = 'project' in props ? (defaultProject() ?? undefined) : undefined;
  let input: Record<string, unknown>;
  try {
    input = inputFor(op, rest, project);
  } catch (e) {
    throw new Usage((e as Error).message);
  }
  return emit(await callOp(op, input, 'cli'));
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    switch (cmd) {
      case undefined:
      case '--help':
      case 'help': {
        if (rest.length) return cmdOp([...rest, '--help']);
        say(BUILTIN_HELP);
        try {
          say('\nOperations on ' + serverUrl() + ':\n' + opsHelp(await fetchOps('cli')));
        } catch (e) {
          say(`\n(${(e as Error).message})`);
        }
        return 0;
      }
      case 'init':
        return await cmdInit(rest);
      case 'dev':
        return await cmdDev();
      case 'demo':
        return await cmdDemo(rest);
      case 'doctor':
        return await cmdDoctor();
      case 'status':
        return await cmdStatus();
      case 'context':
        return await cmdContext(rest);
      case 'config':
        return await cmdConfig(rest);
      case 'ops':
        out({ status: 'done', result: { ops: await fetchOps('cli') } });
        return 0;
      case 'discover':
        return await cmdDiscover(rest);
      case 'ask':
        return await cmdAsk(rest);
      case 'vote':
        return await cmdVote(rest);
      case 'pledge':
        return await cmdPledge(rest);
      case 'agents-snippet':
        process.stdout.write(AGENTS_SNIPPET);
        return 0;
      case 'mcp': {
        const { runMcp } = await import('../mcp/server');
        await runMcp();
        return 0;
      }
      default:
        return await cmdOp(argv);
    }
  } catch (e) {
    say((e as Error).message);
    if (!(e instanceof Usage)) out({ status: 'failed', error: 'cli_error', message: (e as Error).message });
    return e instanceof Usage ? EXIT.usage : EXIT.failed;
  }
}
