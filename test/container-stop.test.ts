import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// What a host does to stop the container: a signal to its main process. That process must be node
// (not a package manager in front of it), or the server is cut off mid-request and the database's
// writer lease stays behind. This runs the Dockerfile's own command and stops it both ways.
const root = fileURLToPath(new URL('..', import.meta.url));
const cmd = JSON.parse(/^CMD (\[.*\])$/m.exec(readFileSync(join(root, 'Dockerfile'), 'utf8'))![1]) as string[];

const freePort = async () => {
  const s = createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as AddressInfo;
  s.close();
  await once(s, 'close');
  return port;
};

test("the container's main process is node itself", () => assert.equal(cmd[0], 'node'));

// Windows has no such signals: kill() there always ends the process at once.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`${signal} closes the server cleanly and frees the database`, { skip: process.platform === 'win32' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'upfund-stop-'));
    const dbFile = join(dir, 'hub.sqlite');
    const port = await freePort();
    const { PATH, HOME } = process.env;
    const child = spawn(process.execPath, cmd.slice(1), {
      cwd: root,
      stdio: 'ignore',
      env: {
        PATH, HOME, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), UPFUND_DB_PATH: dbFile,
        PUBLIC_URL: 'https://fund.example.test', UPFUND_SECRET: 'x'.repeat(40), RELAY_RANGES_URL: 'off',
      },
    });
    const exited = once(child, 'exit') as Promise<[number | null, string | null]>;
    try {
      const until = Date.now() + 30_000;
      for (;;) {
        if (await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false)) break;
        assert.ok(child.exitCode === null && Date.now() < until, 'the server started');
        await new Promise((r) => setTimeout(r, 100));
      }
      child.kill(signal);
      assert.deepEqual(await exited, [0, null]);
      const db = new DatabaseSync(dbFile);
      const { n } = db.prepare('SELECT COUNT(*) AS n FROM writer_lease').get() as { n: number };
      db.close();
      assert.equal(Number(n), 0, 'the writer lease is free, so the next start is immediate');
    } finally {
      child.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}

test('Fly keeps the one machine running: deadlines and post-ship charges are timers inside it', () => {
  const http = /\[http_service\]([\s\S]*?)\n\[mounts\]/.exec(readFileSync(join(root, 'fly.toml'), 'utf8'))![1];
  assert.match(http, /^\s*min_machines_running = 1$/m);
  assert.match(http, /^\s*auto_stop_machines = "off"$/m);
});
