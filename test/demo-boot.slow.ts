import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `pnpm demo` booted for real: Driftwood loaded through the real flows, a one-time sign-in, and the
// temp database deleted on Ctrl+C. It takes ~20 s alone and much longer when every test file runs
// in parallel, so it lives outside `pnpm test` and runs with `pnpm test:slow` (as part of the gates).
// Parallel agents each get their own port range: DEMO_TEST_PORT moves this test into yours.
const PORT = Number(process.env.DEMO_TEST_PORT) || 4085;
const ROOT = fileURLToPath(new URL('..', import.meta.url));

const demoDirs = (tmp: string) => readdirSync(tmp).filter((n) => n.startsWith('upfund-demo-'));

/** Run the demo entry in a clean environment with its own temp folder. */
function runDemo(env: Record<string, string>, args: string[] = [], tmp = mkdtempSync(join(tmpdir(), 'upfund-demo-test-'))) {
  const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', '--import', 'tsx', 'src/demo/main.ts', ...args], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: tmp, TEMP: tmp, TMP: tmp, ...env },
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
  return { child, tmp, out: () => out, exited };
}

test('pnpm demo: its own loopback server with Driftwood loaded, a one-time sign-in, and the temp database deleted on Ctrl+C', { timeout: 120_000 }, async () => {
  // A configured Stripe key must not reach the demo: it clears provider keys and uses the fake.
  const run = runDemo({ STRIPE_SECRET_KEY: 'sk_test_should_be_ignored', UPFUND_TRIAGE_TOKEN: 'a-token-that-must-not-work-here' }, ['--port', String(PORT)]);
  try {
    const deadline = Date.now() + 90_000;
    while (!/Press Ctrl\+C/.test(run.out())) {
      if (Date.now() > deadline || run.child.exitCode !== null) throw new Error('the demo did not start:\n' + run.out());
      await new Promise((r) => setTimeout(r, 200));
    }
    const out = run.out();
    const dbFile = /Temporary database: (\S+)/.exec(out)![1];
    const admin = /(http:\/\/localhost:\d+\/demo\/enter\?key=\S+)/.exec(out)![1];
    const base = new URL(admin).origin;
    assert.ok(dbFile.startsWith(run.tmp), 'in the OS temp folder');
    assert.ok(existsSync(dbFile));
    const got = Number(new URL(base).port);
    assert.ok(got >= PORT && got <= PORT + 20, `on ${PORT} or the next free port, got ${got}`);
    assert.match(out, new RegExp(`${base}/p/driftwood`));

    const board = (await (await fetch(`${base.replace('localhost', '127.0.0.1')}/api/projects/driftwood`)).json()) as { project: { tagline: string }; features: { title: string; status: string; interest: number; pledged_cents: number; backers: number; goal_cents: number | null }[] };
    const byTitle = Object.fromEntries(board.features.map((f) => [f.title, f]));
    assert.equal(board.project.tagline, 'A fast, friendly static site generator.');
    assert.deepEqual([byTitle['Incremental builds'].goal_cents, byTitle['Incremental builds'].pledged_cents, byTitle['Incremental builds'].backers], [40000, 27500, 3]);
    assert.deepEqual([byTitle['Built-in image optimisation'].goal_cents, byTitle['Built-in image optimisation'].pledged_cents, byTitle['Built-in image optimisation'].backers], [25000, 6000, 1]);
    assert.equal(byTitle['Plugin API'].status, 'roadmap');
    assert.equal(byTitle['Plugin API'].goal_cents, null);
    for (const t of ['RSS and Atom feeds', 'Dark mode for the default theme', 'Deploy to Cloudflare Pages in one command']) assert.equal(byTitle[t].status, 'staged', t);
    assert.deepEqual([byTitle['RSS and Atom feeds'].interest, byTitle['Dark mode for the default theme'].interest, byTitle['Deploy to Cloudflare Pages in one command'].interest], [3, 2, 1]);

    const page = await (await fetch(`${base.replace('localhost', '127.0.0.1')}/p/driftwood`)).text();
    assert.match(page, /DEMO<\/strong> — sample data, nothing is real, deleted when you stop it/);
    const health = (await (await fetch(`${base.replace('localhost', '127.0.0.1')}/api/health`)).json()) as { pledges: { rails: { label: string }[] } };
    assert.deepEqual(health.pledges.rails.map((r) => r.label), ['stripe (dev fake)'], 'the fake Stripe, never the key from the shell');
    const agent = await fetch(`${base.replace('localhost', '127.0.0.1')}/v1/whoami`, { headers: { authorization: 'Bearer a-token-that-must-not-work-here' } });
    assert.equal(((await agent.json()) as { principal: string }).principal, 'public', 'no token from the shell works');

    // The sign-in link: once, then refused.
    const first = await fetch(admin.replace('localhost', '127.0.0.1'), { redirect: 'manual' });
    assert.equal(first.status, 303);
    assert.match(String(first.headers.get('set-cookie')), /upfund_session=[^;]+; HttpOnly; SameSite=Strict/);
    const cookie = /upfund_session=[^;]+/.exec(String(first.headers.get('set-cookie')))![0];
    assert.equal((await (await fetch(`${base.replace('localhost', '127.0.0.1')}/v1/whoami`, { headers: { cookie } })).json() as { principal: string }).principal, 'owner');
    assert.equal((await fetch(admin.replace('localhost', '127.0.0.1'), { redirect: 'manual' })).status, 403, 'the link works once');
    // The demo's signer signs only challenges this server issued, for the signed-in maintainer.
    assert.equal((await fetch(`${base.replace('localhost', '127.0.0.1')}/api/demo/assert`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"challenge":"x"}' })).status, 401);
    assert.equal((await fetch(`${base.replace('localhost', '127.0.0.1')}/api/demo/assert`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{"challenge":"made-up"}' })).status, 400);

    run.child.kill('SIGINT');
    if (process.platform === 'win32') {
      // Windows has no signal to send a child: this kill is outright, as in a crash, so nothing can
      // clean up at once. The promise that holds there is that the next demo clears it away.
      await run.exited;
      const next = runDemo({}, ['--port', String(PORT)], run.tmp);
      const until = Date.now() + 30_000;
      while (existsSync(dbFile) && Date.now() < until && next.child.exitCode === null) await new Promise((r) => setTimeout(r, 200));
      const gone = !existsSync(dbFile);
      next.child.kill('SIGKILL');
      await next.exited;
      assert.ok(gone, 'the next demo deletes the database a killed one left:\n' + next.out());
      return;
    }
    assert.equal(await run.exited, 0);
    assert.ok(!existsSync(dbFile), 'the database is gone');
    assert.deepEqual(demoDirs(run.tmp), [], 'no demo folder is left');
    assert.match(run.out(), /Demo stopped\. Deleted its database/);
    const { portFree } = await import('../src/port');
    assert.equal(await portFree(Number(new URL(base).port), '127.0.0.1'), true, 'nothing is listening');
  } finally {
    if (run.child.exitCode === null) run.child.kill('SIGKILL');
    rmSync(run.tmp, { recursive: true, force: true });
  }
});
