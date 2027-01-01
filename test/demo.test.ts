import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { createTestApp } from './helpers';
import { demoRefusal } from '../src/demo/checks';

// `pnpm demo`: its own throwaway server, never the default. Refused where it could touch anything
// real; unreachable from a normal server by any environment variable or request; its temporary
// database gone when it stops.
const ROOT = fileURLToPath(new URL('..', import.meta.url));

const demoDirs = (tmp: string) => readdirSync(tmp).filter((n) => n.startsWith('upfund-demo-'));

/** Run the demo entry in a clean environment with its own temp folder. */
function runDemo(env: Record<string, string>, args: string[] = []) {
  const tmp = mkdtempSync(join(tmpdir(), 'upfund-demo-test-'));
  const child = spawn(process.execPath, ['--experimental-sqlite', '--no-warnings', '--import', 'tsx', 'src/demo/main.ts', ...args], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', TMPDIR: tmp, ...env },
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
  return { child, tmp, out: () => out, exited };
}

test('the demo refuses production, an https PUBLIC_URL and an explicit database path', async () => {
  assert.equal(demoRefusal({}), null);
  assert.equal(demoRefusal({ PUBLIC_URL: 'http://localhost:4000' }), null);
  for (const [env, why] of [
    [{ NODE_ENV: 'production' }, /NODE_ENV is production/],
    [{ PUBLIC_URL: 'https://fund.example.com' }, /PUBLIC_URL is an https address/],
    [{ PUBLIC_URL: 'HTTPS://localhost:4000' }, /https/],
    [{ UPFUND_DB_PATH: '/srv/upfund/hub.sqlite' }, /UPFUND_DB_PATH is set/],
  ] as const) {
    assert.match(String(demoRefusal(env)), why);
    const run = runDemo(env);
    assert.equal(await run.exited, 2, 'exits with a usage error');
    assert.match(run.out(), /upfund demo: not starting\./);
    assert.deepEqual(demoDirs(run.tmp), [], 'no temporary database was made');
    rmSync(run.tmp, { recursive: true, force: true });
  }
});

test('a normal server cannot be put into demo mode by any environment variable or request', async () => {
  const ctx = await createTestApp({ env: { UPFUND_DEMO: '1', DEMO: '1', UPFUND_DEMO_MODE: 'true', DEMO_MODE: '1', NODE_ENV: 'demo' } });
  try {
    const probes = [
      { method: 'GET', url: '/demo/enter?key=x' },
      { method: 'GET', url: '/demo/enter?key=' },
      { method: 'GET', url: '/demo/demo.js' },
      { method: 'GET', url: '/demo/demo.css' },
      { method: 'POST', url: '/api/demo/assert', payload: { challenge: 'x' }, headers: ctx.owner },
      { method: 'POST', url: '/api/demo/assert?demo=1', payload: { challenge: 'x' }, headers: { ...ctx.owner, 'x-upfund-demo': '1' } },
    ] as const;
    for (const p of probes) assert.equal((await ctx.app.inject(p as never)).statusCode, 404, `${p.method} ${p.url}`);
    for (const url of ['/admin', '/admin?demo=1', '/admin/approve', `/p/${ctx.projectSlug}`, `/p/${ctx.projectSlug}?demo=1`]) {
      const page = await ctx.app.inject({ method: 'GET', url, headers: { ...ctx.owner, 'x-upfund-demo': '1', cookie: `${ctx.owner.cookie}; upfund_demo=1` } });
      assert.doesNotMatch(page.body, /upfund-demo-banner|\/demo\/demo\.js|DEMO —/, `${url} has no demo banner or script`);
    }
    // A money approval still needs a real passkey assertion: no demo shortcut exists.
    const { demoArmed } = await import('../src/demo/gate');
    assert.equal(demoArmed(), false);
    const { installDemo } = await import('../src/demo/routes');
    assert.throws(() => installDemo(Fastify(), { register: () => ({ name: '' }), assert: () => ({}) }), /only in the demo process/, 'the demo routes refuse an unarmed process');
  } finally {
    await ctx.close();
  }
});

test('only the demo entry point arms the demo, and no normal server code imports src/demo', () => {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else if (/\.(ts|js|mjs)$/.test(e.name)) files.push(join(d, e.name));
    }
  };
  walk(join(ROOT, 'src'));
  walk(join(ROOT, 'bin'));
  walk(join(ROOT, 'public'));
  for (const f of files) {
    const rel = relative(ROOT, f).split(sep).join('/');
    const src = readFileSync(f, 'utf8');
    if (rel.startsWith('src/demo/')) continue;
    assert.doesNotMatch(src, /from\s+['"][./]*(?:\.\.\/)*demo\/|import\(['"][./]*demo\//, `${rel} imports the demo`);
    assert.doesNotMatch(src, /armDemo|demoArmed/, `${rel} touches the demo gate`);
  }
  const gate = readFileSync(join(ROOT, 'src/demo/gate.ts'), 'utf8');
  assert.doesNotMatch(gate, /process\.env|argv|readFile/, 'the gate reads no environment, argument or file');
  const callers = files.filter((f) => /armDemo\(\);/.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f).split(sep).join('/'));
  assert.deepEqual(callers, ['src/demo/main.ts']);
});
