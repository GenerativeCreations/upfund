import './temp-db';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

// src/server.ts itself, as a process: what it refuses, what it does as it starts, and what its timers
// do, with its clock moved by the test (fake-clock.mjs). Every address it is given is closed or local.
const DB = process.env.UPFUND_DB_PATH!; // temp-db.ts
const root = fileURLToPath(new URL('..', import.meta.url));
let port = 0;
let server: ChildProcess;
let log = '';
let db: typeof import('../src/db').db;
let pid = '';

const HOUR = 3_600_000;
const start = (env: Record<string, string> = {}) =>
  spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', '--import', './test/fake-clock.mjs', '--import', 'tsx', 'src/server.ts'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PORT: String(port), UPFUND_DB_PATH: DB, UPFUND_SECRET: 'x'.repeat(40),
      RELAY_RANGES_URL: 'off', UPFUND_FAKE_STRIPE: '0', UPFUND_GITHUB_API: 'http://127.0.0.1:9', UPFUND_GITHUB_WEB: 'http://127.0.0.1:9', ...env,
    },
  });
/** What a server that won't start says, and its exit code. */
async function refused(env: Record<string, string>) {
  const child = start(env);
  let said = '';
  child.stdout!.on('data', (d) => (said += d));
  child.stderr!.on('data', (d) => (said += d));
  const [code] = (await once(child, 'exit')) as [number | null];
  return { code, said };
}
async function until(what: string, ok: () => boolean) {
  const by = Date.now() + 30_000;
  while (!ok()) {
    assert.ok(Date.now() < by && server.exitCode === null, `${what}\n${log}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
const tell = async (m: { advance?: number; fire?: number }) => {
  server.send(m);
  return ((await once(server, 'message')) as [{ timers: number[] }])[0].timers;
};
/** An answered message: what the server was doing is done, so a write from here can't land in the middle of it. */
const idle = () => tell({});
/** A priced item whose deadline is this far away (negative: already past). */
function priced(ms: number) {
  const id = crypto.randomUUID();
  const at = (t: number) => new Date(Date.now() + t).toISOString().replace(/\.\d{3}Z$/, 'Z');
  db.prepare("INSERT INTO features (id, project_id, title, status, source, goal_cents, accepted_at, deadline_at) VALUES (?, ?, 'Priced', 'accepted', 'maintainer', 5000, ?, ?)").run(id, pid, at(-40 * 24 * HOUR), at(ms));
  return id;
}
const status = (id: string) => (db.prepare('SELECT status FROM features WHERE id = ?').get(id) as { status: string }).status;
const one = <T>(sql: string, ...a: string[]) => db.prepare(sql).get(...a) as T;

let late = '';
before(async () => {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  port = (s.address() as AddressInfo).port;
  s.close();
  await once(s, 'close');
  // The database as a server left it: a deadline passed while it was down.
  const m = await import('../src/db');
  db = m.db;
  db.exec('PRAGMA busy_timeout = 5000'); // the server writes to the same file
  await import('../src/app'); // makes the feature modules' tables too
  pid = m.uid();
  db.prepare("INSERT INTO projects (id, slug, name, repo_url, trust) VALUES (?, 'p', 'P', 'https://github.com/octo/repo', ?)").run(pid, JSON.stringify({ enabled: true }));
  late = priced(-HOUR);
  server = start();
  server.stdout!.on('data', (d) => (log += d));
  server.stderr!.on('data', (d) => (log += d));
  await until('it starts', () => log.includes('upfund API on'));
});
after(async () => {
  if (server.exitCode === null) {
    server.kill('SIGKILL');
    await once(server, 'exit');
  }
});

test('at boot: the setup code, then the catch-up sweep and the circles of trust', async () => {
  await until('the setup code is printed', () => /one-time setup code:\s+\S{8,}/.test(log));
  await until('the deadline that passed while it was down is acted on', () => status(late) === 'expired');
  await until('the public numbers are refreshed', () => Boolean(one<{ t: string | null }>('SELECT tallied_at AS t FROM projects').t));
  await until('the trust lists are looked for', () => Boolean(one("SELECT 1 AS x FROM trust_state WHERE project_id = ? AND refreshed_at IS NOT NULL", pid)));
});

test('one writer: a second server on the same database refuses to start, and the first keeps running', async () => {
  const other = await refused({ PORT: '0' });
  assert.equal(other.code, 1);
  assert.match(other.said, /not starting: this database is in use by proc-[0-9a-f]{12}/);
  assert.equal(server.exitCode, null);
});

test('half-configured, it says everything that is missing and does not start', async () => {
  const r = await refused({ PUBLIC_URL: 'https://fund.example.test', UPFUND_SECRET: '', PLEDGE_MERCHANT_NAME: 'n'.repeat(400) });
  assert.equal(r.code, 1);
  assert.match(r.said, /not starting\.\n  - UPFUND_SECRET must be set.*\n  - PLEDGE_MERCHANT_NAME is 400 characters/);
});

test('between hourly sweeps, a look at a board catches up, at most every ten minutes', async () => {
  const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`).then((r) => r.status);
  await idle();
  const soon = priced(60_000);
  assert.equal(await get('/p/p'), 200);
  await tell({ advance: 5 * 60_000 }); // past its deadline, five minutes since the last sweep
  await get('/p/p');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(status(soon), 'accepted', 'swept too recently');
  await tell({ advance: 6 * 60_000 });
  await get('/api/health');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(status(soon), 'accepted', 'a health check is not a look at a board');
  await get('/p/p');
  await until('the page view sweeps', () => status(soon) === 'expired');
});

test('the timers: the hourly sweep, GitHub every 20 seconds, the trust lists every ten minutes', async () => {
  await idle();
  const at = priced(2 * HOUR);
  const timers = await tell({ advance: 3 * HOUR });
  for (const ms of [HOUR, 20_000, 10 * 60_000]) assert.ok(timers.includes(ms), `${ms} ms`);
  assert.equal(status(at), 'accepted');
  await tell({ fire: HOUR });
  await until('the hourly sweep', () => status(at) === 'expired');

  await idle();
  // GitHub connected and one repo synced: each pass is due when its safety net says so. Its keys here
  // can't be opened, so the pass fails, which is recorded like any other failure.
  db.prepare("INSERT INTO github_app (id, app_id, slug, name, owner_login, owner_type, html_url, secrets, permissions, created_at) VALUES ('app', '1', 's', 'n', 'octo', 'User', 'https://x', 'not-sealed', '{\"issues\":\"write\"}', 'x')").run();
  db.prepare("INSERT INTO github_installations (id, account_login, account_type, permissions, created_at, updated_at) VALUES ('1', 'octo', 'User', '{\"issues\":\"write\"}', 'x', 'x')").run();
  db.prepare("INSERT INTO tracker_repos (project_id, tracker, repo, private, settings, created_at) VALUES (?, 'github', 'octo/repo', 0, '{\"sync\":true}', 'x')").run(pid);
  await tell({ fire: 20_000 });
  await until('the GitHub pass', () => Boolean(one<{ t: string | null }>('SELECT last_synced_at AS t FROM tracker_repos').t));

  const refreshed = () => one<{ t: string }>('SELECT refreshed_at AS t FROM trust_state').t;
  const before = refreshed();
  await tell({ advance: 25 * HOUR, fire: 10 * 60_000 }); // daily by default
  await until('the trust lists again', () => refreshed() > before);
});
