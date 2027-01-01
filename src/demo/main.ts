/**
 * `pnpm demo` / `upfund demo [--port <n>]`: try Upfund in one command, with nothing real in it.
 *
 * Its own server, on its own port (4100, or the next free one), loopback only, on a fresh
 * database in the OS temp folder that is deleted when it stops (Ctrl+C included). It loads a
 * made-up project, Driftwood, and prints a one-time link that signs you in as its maintainer.
 * Refused where it could touch anything real: NODE_ENV=production, an https PUBLIC_URL, or a
 * configured UPFUND_DB_PATH. It never reads .env, and clears provider keys from its environment.
 *
 * This is the only place the demo gate is armed (gate.ts). A normal server (`pnpm dev`,
 * `pnpm start`, src/server.ts) never imports anything under src/demo.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demoArgs, demoRefusal } from './checks';
import { armDemo } from './gate';

const refusal = demoRefusal(process.env);
if (refusal) {
  console.error(`upfund demo: not starting. ${refusal}`);
  process.exit(2);
}
const args = demoArgs(process.argv.slice(2));
if ('usage' in args) {
  console.error(args.usage);
  process.exit(2);
}

// A demo killed outright (kill -9, a crash) can't clean up after itself: its folder is removed
// by the next demo, once the process that made it is gone.
const PREFIX = 'upfund-demo-';
for (const name of readdirSync(tmpdir()).filter((n) => n.startsWith(PREFIX))) {
  const dir = join(tmpdir(), name);
  try {
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
    if (pid > 0 && pid !== process.pid) {
      try {
        process.kill(pid, 0);
        continue; // still running
      } catch {
        /* gone */
      }
    }
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* not ours, or already gone */
  }
}

const dir = mkdtempSync(join(tmpdir(), PREFIX));
writeFileSync(join(dir, 'pid'), String(process.pid));
const dbFile = join(dir, 'demo.sqlite');
process.on('exit', () => {
  rmSync(dir, { recursive: true, force: true });
  if (!existsSync(dir)) console.log(`  Demo stopped. Deleted its database (${dir}).`);
});

// Nothing from the shell may point the demo at something real: provider keys, tokens, a GitHub,
// a host to listen on. The demo sets what it needs itself.
const CLEAR = /^(UPFUND_|STRIPE_|PAYPAL_|RESEND_|JEV_|FAKE_STRIPE_|RATE_LIMIT_)|^(HOST|PORT|PUBLIC_URL|CORS_ORIGINS|TRUST_PROXY|CLIENT_IP_HEADER|FLY_APP_NAME|RELAY_RANGES_URL)$/;
for (const k of Object.keys(process.env)) if (CLEAR.test(k)) delete process.env[k];

armDemo();

let closeServer: (() => Promise<void>) | null = null;
let stopping = false;
async function stop(code: number) {
  if (stopping) return;
  stopping = true;
  await closeServer?.().catch(() => {});
  process.exit(code);
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => void stop(0));
process.on('uncaughtException', (e) => {
  console.error('upfund demo:', e);
  void stop(1);
});
process.on('unhandledRejection', (e) => {
  console.error('upfund demo:', e);
  void stop(1);
});

try {
  console.log('  Starting the Upfund demo (sample data only)…');
  const { startDemo } = await import('./server');
  const demo = await startDemo({ port: args.port, dbFile, onServer: (c) => (closeServer = c) });
  const items = (demo.board.features ?? []) as { title: string }[];
  console.log(`
  ┌──────────────────────────────────────────────────────────────────────────┐
  │  DEMO — sample data, nothing is real, deleted when you stop it.           │
  └──────────────────────────────────────────────────────────────────────────┘

  Driftwood, a made-up project, is loaded (${items.length} items, pledges through a fake Stripe).

  Admin, signed in as its maintainer (the link works once):
      ${demo.adminUrl}

  Public board:
      ${demo.publicUrl}

  Temporary database: ${dbFile}
  Press Ctrl+C to stop. The database is deleted.
`);
} catch (e) {
  console.error('upfund demo: could not start:', (e as Error).message);
  await stop(1);
}
