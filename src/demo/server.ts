/**
 * The demo's own server: the real app (buildApp) on a throwaway database in the OS temp folder,
 * loopback only, with the dev fake Stripe, the demo's routes and banner, and Driftwood loaded.
 * Started only by main.ts, after it armed the demo and pointed UPFUND_DB_PATH at the temp folder.
 */
import { portFree } from '../port';
import { demoArmed } from './gate';

const HOST = '127.0.0.1';

/** The first free port from `from` (up to 20 on), as the dev server does. */
async function freePort(from: number, skip: number[] = []) {
  for (let p = from; p <= from + 20; p++) if (!skip.includes(p) && (await portFree(p, HOST))) return p;
  throw new Error(`ports ${from}–${from + 20} are all in use. Try: upfund demo --port <another>`);
}

export interface RunningDemo {
  base: string;
  adminUrl: string;
  publicUrl: string;
  board: Record<string, any>;
  close(): Promise<void>;
}

export async function startDemo(opts: { port: number; dbFile: string; onServer: (close: () => Promise<void>) => void }): Promise<RunningDemo> {
  if (!demoArmed()) throw new Error('The demo server starts only from the demo entry point (pnpm demo / upfund demo).');
  const port = await freePort(opts.port);
  const stripePort = await freePort(port + 1, [port]);
  const base = `http://localhost:${port}`;
  Object.assign(process.env, {
    UPFUND_DB_PATH: opts.dbFile,
    PORT: String(port),
    PUBLIC_URL: base,
    FAKE_STRIPE_PORT: String(stripePort),
    RELAY_RANGES_URL: 'off',
    // Never a real GitHub from the demo: a closed local port (a lookup fails, which is an answer).
    UPFUND_GITHUB_API: 'http://127.0.0.1:9',
    UPFUND_GITHUB_WEB: 'http://127.0.0.1:9',
    RATE_LIMIT_MAX: '2000',
    // The seed's own votes solve this too: easy ones, so the demo opens in seconds.
    UPFUND_POW_MAX: '2000',
  });

  // Loaded only now, so the database opens in the temp folder (src/db opens at import time).
  const { db } = await import('../db');
  const { buildApp } = await import('../app');
  const { startDevStripe } = await import('../rails');
  const { demoPasskey } = await import('./passkey');
  const { SESSION_COOKIE } = await import('../approvals/passkey');
  const { installDemo, enrolDemoPasskey, demoSession } = await import('./routes');
  const { seedDemo, SLUG } = await import('./seed');

  const passkey = demoPasskey(base);
  const app = await buildApp({ logger: false });
  const { entryPath } = installDemo(app, passkey);
  let fake: { close(): Promise<void>; idle(): Promise<void> } | null = null;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close().catch(() => {});
    await fake?.close().catch(() => {});
    try {
      db.close();
    } catch {
      /* already closed */
    }
  };
  opts.onServer(close);
  await app.listen({ port, host: HOST });
  fake = await startDevStripe(`http://${HOST}:${port}`, app.log);
  if (!fake) throw new Error('the dev fake Stripe did not start');

  await enrolDemoPasskey(passkey);
  const session = await demoSession(passkey);
  const board = await seedDemo({ base, cookie: `${SESSION_COOKIE}=${session.id}`, passkey, stripeIdle: () => fake!.idle() });
  return { base, adminUrl: base + entryPath, publicUrl: `${base}/p/${SLUG}`, board, close };
}
