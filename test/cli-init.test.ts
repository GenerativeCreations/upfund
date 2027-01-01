import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { approve, createTestApp, TRIAGE_TOKEN, type TestApp } from './helpers';
import { startFakeGitHub, type FakeGitHub } from '../src/dev/fake-github';

// `upfund init` in a repo: it reads the github.com remote and package.json (no network beyond
// the Upfund server), proposes the project if none has that repo, or links the one that does.
// The server asks (the fake) GitHub whether the repo is public before proposing (security L8).
const BIN = resolve(import.meta.dirname, '..', 'bin', 'upfund.mjs');
let ctx: TestApp;
let gh: FakeGitHub;
let url: string;
const dirs: string[] = [];
before(async () => {
  gh = await startFakeGitHub();
  ctx = await createTestApp({ env: { UPFUND_GITHUB_API: gh.origin } });
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(ctx.app.server.address() as { port: number }).port}`;
});
after(async () => {
  await ctx.close();
  await gh.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function repo(remote: string | null, pkg?: object) {
  const dir = mkdtempSync(join(tmpdir(), 'upfund-init-'));
  dirs.push(dir);
  execFileSync('git', ['init', '-q', dir]);
  if (remote) execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', remote]);
  if (pkg) writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
  return dir;
}
function run(cwd: string, args: string[]) {
  const xdg = mkdtempSync(join(tmpdir(), 'upfund-xdg-'));
  dirs.push(xdg);
  return new Promise<{ code: number; stdout: string; stderr: string }>((done) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', XDG_CONFIG_HOME: xdg, UPFUND_URL: url, UPFUND_TOKEN: TRIAGE_TOKEN } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('exit', (code) => done({ code: code ?? -1, stdout, stderr }));
  });
}
const projectRow = async (slug: string) => (await import('../src/db')).db.prepare('SELECT name, tagline, repo_url, site_url FROM projects WHERE slug = ?').get(slug) as Record<string, string | null> | undefined;

test('init proposes the project from the git remote and package.json; the maintainer confirms it', async () => {
  const dir = repo('git@github.com:octo-org/widget.git', { name: '@octo/widget', description: 'A small widget library for terminals.', homepage: 'https://github.com/octo-org/widget#readme' });
  const r = await run(dir, ['init']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /Found octo-org\/widget \(git remote "origin"\) and package\.json/);
  assert.match(r.stderr, /waits for your one-click confirm/);
  const out = JSON.parse(r.stdout).result;
  assert.equal(out.project, 'widget');
  assert.deepEqual(out.detected.github, { owner: 'octo-org', repo: 'widget', remote: 'origin' });
  assert.equal(out.proposal.tier, 'confirm');
  assert.equal(await projectRow('widget'), undefined, 'nothing is created before the click');

  assert.equal((await approve(ctx, out.proposal.id)).status, 'done');
  // The scope is dropped from the name; npm's homepage pointing at the repo isn't a website.
  assert.deepEqual({ ...(await projectRow('widget')) }, { name: 'widget', tagline: 'A small widget library for terminals.', repo_url: 'https://github.com/octo-org/widget', site_url: null });
});

test('init links a repo that already has a project (another clone, any URL form)', async () => {
  const dir = repo('https://github.com/Octo-Org/widget');
  const r = await run(dir, ['init']);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout).result;
  assert.equal(out.project, 'widget');
  assert.equal(out.linked, true);
  assert.equal(out.proposal, undefined, 'nothing proposed');
  assert.match(r.stderr, /already the project "widget"/);
});

test('init: a taken address asks for another; --no-propose only says what it would do; other hosts fall back', async () => {
  const taken = repo('git@github.com:someone-else/widget.git');
  const t = await run(taken, ['init']);
  assert.equal(t.code, 2);
  assert.match(t.stderr, /upfund init --slug <new-slug>/);
  // GitHub doesn't show someone-else/widget publicly: linking it needs an explicit yes (L8).
  const unticked = await run(taken, ['init', '--slug', 'widget-fork']);
  assert.equal(unticked.code, 2);
  assert.match(unticked.stderr, /GitHub doesn’t show someone-else\/widget publicly[\s\S]*upfund init --confirm-private/);
  const renamed = await run(taken, ['init', '--slug', 'widget-fork', '--confirm-private']);
  assert.equal(renamed.code, 0, renamed.stderr);
  assert.equal(JSON.parse(renamed.stdout).result.proposal.op, 'projects.create');

  const quiet = await run(repo('git@github.com:octo-org/other.git'), ['init', '--no-propose']);
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.match(quiet.stderr, /Not proposing one/);
  assert.equal(JSON.parse(quiet.stdout).result.project, null);

  const gitlab = await run(repo('git@gitlab.com:octo-org/widget.git'), ['init']);
  assert.match(gitlab.stderr, /not on github\.com \(origin\)/);
  assert.doesNotMatch(gitlab.stderr, /Found /, 'a lookalike remote is never read as GitHub');
});
