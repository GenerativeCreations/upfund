import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { fakePasskey, type FakePasskey } from './passkey-fake';

// Credentials that would flip an adapter out of dev-mock mode if they happened to be exported
// in the shell running the tests. Cleared so every run is hermetic and offline.
const CREDENTIAL_ENV = ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'UPFUND_STRIPE_API', 'PAYPAL_CLIENT_ID', 'PAYPAL_SECRET', 'RESEND_API_KEY', 'UPFUND_SECRET', 'JEV_API_KEY'];

// Abuse-control configuration that must not leak in from the shell either: with these clear a
// test app trusts no client-IP header and `req.ip` is the injected `remoteAddress`. Tests that
// want a specific configuration pass it via `createTestApp({ env })`. NOTE: `src/lib/client-ip`
// resolves CLIENT_IP_HEADER / FLY_APP_NAME once at module load, so the FIRST createTestApp() in
// a process fixes them for that process — one test file per configuration.
const ABUSE_CONTROL_ENV = ['CLIENT_IP_HEADER', 'FLY_APP_NAME', 'TRUST_PROXY', 'RATE_LIMIT_MAX', 'RATE_LIMIT_WINDOW'];

/** Clear everything above, so nothing exported in the developer's shell reaches the app under test. */
export function scrubEnv() {
  for (const key of [...CREDENTIAL_ENV, ...ABUSE_CONTROL_ENV]) delete process.env[key];
}

export const PROJECT_SLUG = 'test-project';
/** The agent's token (triage) and the one-time secret that enrols the maintainer's passkey. */
export const TRIAGE_TOKEN = 'test-triage-token-0123456789';
export const BOOTSTRAP_TOKEN = 'test-bootstrap-token-0123456789';
/** Where the test deployment says it lives: the passkey's relying party. */
export const ORIGIN = 'http://localhost:4999';

export interface TestApp {
  app: FastifyInstance;
  projectId: string;
  projectSlug: string;
  /** A pre-existing community request on the fixture project (staged, no votes). */
  featureId: string;
  /** The agent's Bearer token (triage: tidies the board, proposes money operations). */
  apiKey: string;
  /** The maintainer's passkey, enrolled at start, and the headers of its signed-in /admin session. */
  passkey: FakePasskey;
  owner: Record<string, string>;
  /** The one-time recovery codes shown at enrolment. */
  recoveryCodes: string[];
  dbFile: string;
  close(): Promise<void>;
}

/**
 * Boot the API against a throwaway SQLite file with a two-row fixture: one project and one
 * feature, made here so tests never depend on example content.
 *
 * `src/db` opens its handle at import time, so UPFUND_DB_PATH is set before the dynamic
 * imports below; a static import would bind to the default `data/hub.sqlite`.
 */
export interface CreateTestAppOptions {
  /** Env vars to set before the app modules load (after the hermetic clearing above). */
  env?: Record<string, string>;
  /** The fixture project's funding settings. Tests charge at ship unless they ask for a window. */
  funding?: object;
}

export async function createTestApp(opts: CreateTestAppOptions = {}): Promise<TestApp> {
  scrubEnv();
  process.env.UPFUND_TRIAGE_TOKEN = TRIAGE_TOKEN;
  process.env.UPFUND_BOOTSTRAP_TOKEN = BOOTSTRAP_TOKEN;
  process.env.PUBLIC_URL = ORIGIN;
  process.env.RELAY_RANGES_URL = 'off'; // never fetch Apple's list from a test
  // Never the real GitHub from a test: a test that wants GitHub starts the fake and passes its
  // origin; every other one gets a closed local port (a lookup fails, which is an answer too).
  process.env.UPFUND_GITHUB_API = 'http://127.0.0.1:9';
  process.env.UPFUND_GITHUB_WEB = 'http://127.0.0.1:9';
  for (const [key, value] of Object.entries(opts.env ?? {})) process.env[key] = value;

  const dir = mkdtempSync(join(tmpdir(), 'upfund-test-'));
  const dbFile = join(dir, 'hub.sqlite');
  process.env.UPFUND_DB_PATH = dbFile;

  const { db, uid } = await import('../src/db');
  const { buildApp } = await import('../src/app');

  const projectId = uid();
  db.prepare(
    'INSERT INTO projects (id, slug, name, funding) VALUES (?, ?, ?, ?)',
  ).run(projectId, PROJECT_SLUG, 'Test Project', JSON.stringify(opts.funding ?? { shipUndoMinutes: 0 }));

  const featureId = uid();
  db.prepare('INSERT INTO features (id, project_id, title, body) VALUES (?, ?, ?, ?)').run(
    featureId,
    projectId,
    'Existing feature',
    'Created by the fixture.',
  );

  const app = await buildApp({ logger: false });
  await app.ready();

  // The maintainer enrols a passkey with the bootstrap secret, then signs in to /admin with it.
  // The passkey is made for the origin the server runs as (a test may set its own PUBLIC_URL).
  const origin = new URL(process.env.PUBLIC_URL || ORIGIN).origin;
  const passkey = fakePasskey(origin);
  const boot = { authorization: `Bearer ${BOOTSTRAP_TOKEN}` };
  const reg = await app.inject({ method: 'POST', url: '/api/admin/passkey/options', headers: boot });
  const enrolled = await app.inject({ method: 'POST', url: '/api/admin/passkey', headers: boot, payload: passkey.register(JSON.parse(reg.body)) });
  if (enrolled.statusCode !== 200) throw new Error(`passkey enrolment failed: ${enrolled.body}`);
  const signin = await app.inject({ method: 'POST', url: '/api/admin/session/options' });
  const session = await app.inject({ method: 'POST', url: '/api/admin/session', payload: passkey.assert(JSON.parse(signin.body)) });
  const sid = /upfund_session=([^;]+)/.exec(String(session.headers['set-cookie']))?.[1];
  if (!sid) throw new Error(`passkey sign-in failed: ${session.body}`);

  return {
    app,
    projectId,
    projectSlug: PROJECT_SLUG,
    featureId,
    apiKey: TRIAGE_TOKEN,
    passkey,
    owner: { cookie: `upfund_session=${sid}`, origin },
    recoveryCodes: JSON.parse(enrolled.body).recovery_codes,
    dbFile,
    async close() {
      await app.close();
      // The SQLite handle is module-level and still open; Windows refuses to delete an open file.
      // Each test file runs in its own process, so closing it here only ends this file's use of it.
      try { db.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

/** Typed JSON body of an inject response. */
export const body = <T>(res: { body: string }): T => JSON.parse(res.body) as T;

/**
 * Wire a real Stripe rail to the in-process fake Stripe, with webhooks delivered straight into
 * this test app (app.inject), signed exactly like Stripe signs them.
 */
export async function attachFakeStripe(ctx: TestApp, o: { live?: boolean } = {}) {
  const { startFakeStripe } = await import('../src/dev/fake-stripe');
  const { createStripeRail } = await import('../src/rails');
  const { registerRail } = await import('../src/rails');
  const webhookSecret = 'whsec_test_fixture';
  const fake = await startFakeStripe({
    webhookSecret,
    livemode: o.live,
    deliver: async (payload, signature) => {
      const res = await ctx.app.inject({
        method: 'POST',
        url: '/api/webhooks/stripe',
        headers: { 'content-type': 'application/json', 'stripe-signature': signature },
        payload,
      });
      return res.statusCode;
    },
  });
  registerRail(
    createStripeRail({
      secretKey: o.live ? 'sk_live_made_up' : 'sk_test_fixture',
      webhookSecret,
      api: { host: '127.0.0.1', port: fake.port, protocol: 'http' },
    }),
  );
  return fake;
}

/** Set the fixture project's voting config (merged over the defaults by the server). */
export async function setVoting(ctx: TestApp, voting: object) {
  const { db } = await import('../src/db');
  db.prepare('UPDATE projects SET voting = ? WHERE id = ?').run(JSON.stringify(voting), ctx.projectId);
}

/** Every vote row on a request, oldest first: what the maintainer (not the voter) can see. */
export async function voteRows(featureId: string) {
  const { db } = await import('../src/db');
  return db.prepare('SELECT status, reasons, signals, profile_key, network_key FROM votes WHERE feature_id = ? ORDER BY created_at, rowid').all(featureId) as {
    status: string;
    reasons: string | null;
    signals: string;
    profile_key: string | null;
    network_key: string | null;
  }[];
}

let tokens = 0;
/** A vote as a browser sends it: its own token, from an address, with a user agent and language. */
export const castVote = (ctx: TestApp, featureId: string, o: { token?: string | null; ip?: string; ua?: string; lang?: string; proofs?: object; headers?: Record<string, string> } = {}) =>
  ctx.app.inject({
    method: 'POST',
    url: `/api/features/${featureId}/vote`,
    remoteAddress: o.ip ?? '198.51.100.7',
    headers: { 'user-agent': o.ua ?? 'Mozilla/5.0 Firefox/130.0', 'accept-language': o.lang ?? 'en-GB,en;q=0.8', ...o.headers },
    payload: { token: o.token === undefined ? `browser-${++tokens}` : o.token, proofs: o.proofs ?? {} },
  });

/**
 * A fresh community request on the fixture project, with no votes yet. Written straight to the
 * database: submitting through the API also casts the submitter's own vote, which would skew the
 * vote-guard probes.
 */
export async function newRequest(ctx: TestApp, title = 'Probe request'): Promise<string> {
  const { db, uid } = await import('../src/db');
  const id = uid();
  db.prepare('INSERT INTO features (id, project_id, title) VALUES (?, ?, ?)').run(id, ctx.projectId, title);
  return id;
}

/**
 * Did two browsers' votes count as one network to the guards? With no proofs and a grace of 1,
 * the second vote is held as a private-tab repeat exactly when both share a network (and browser
 * family, which this probe keeps equal). Both voters are always told "voted".
 */
export async function sameNetwork(ctx: TestApp, a: { ip: string; headers?: Record<string, string> }, b: { ip: string; headers?: Record<string, string> }) {
  await setVoting(ctx, { proofs: [], graceVotesPerProfile: 1 });
  const id = await newRequest(ctx);
  for (const v of [a, b]) {
    const res = await castVote(ctx, id, v);
    if (res.statusCode !== 200 || res.body !== '{"voted":true}') throw new Error(`vote answered ${res.statusCode} ${res.body}`);
  }
  const rows = await voteRows(id);
  if (rows.length !== 2 || rows[0].status !== 'counted') throw new Error(`unexpected rows ${JSON.stringify(rows)}`);
  return rows[1].status === 'held' && rows[1].reasons === 'private_tab_repeat';
}

/** The maintainer approves (or rejects) one pending request in /admin, with the passkey. */
export async function approve(ctx: TestApp, approvalId: string, decision: 'approve' | 'reject' = 'approve') {
  const opts = await ctx.app.inject({ method: 'POST', url: `/api/admin/approvals/${approvalId}/options`, headers: ctx.owner, payload: { decision } });
  const assertion = opts.statusCode === 200 ? ctx.passkey.assert(JSON.parse(opts.body)) : undefined; // confirm tier: no passkey
  const res = await ctx.app.inject({ method: 'POST', url: `/api/admin/approvals/${approvalId}/decide`, headers: ctx.owner, payload: { decision, assertion } });
  return JSON.parse(res.body) as { status: string; result: Record<string, unknown> | null };
}

/** The agent's credential: the triage bearer token. */
export const AGENT = { authorization: `Bearer ${TRIAGE_TOKEN}` };

/** A /v1 answer: `{ status: 'done', result }`, `{ status: 'approval_required', approval }` or a refusal. */
export type V1 = { statusCode: number; status: string; result?: any; approval?: { id: string; tier: string; url: string; status: string; effect: string }; next?: string; error?: string; [k: string]: unknown };

/** One /v1 call, as the agent unless other headers are given (`ctx.owner` is the passkey session). */
export async function v1(ctx: TestApp, method: 'GET' | 'POST', url: string, payload?: object, headers: Record<string, string> = AGENT): Promise<V1> {
  const res = await ctx.app.inject({ method, url, headers, payload: method === 'POST' ? (payload ?? {}) : undefined });
  return { statusCode: res.statusCode, ...(JSON.parse(res.body || '{}') as object) } as V1;
}

/**
 * The maintainer's surface as the tests drive it, through /v1: the agent calls; whatever parks (a
 * money or confirm-tier op) the maintainer approves in /admin with the passkey. `as: 'owner'` calls
 * as the passkey session (the web-only ops: audit, notices, the sweep). Answers the op's result,
 * or the refusal (its `status` answer carries the HTTP status the old routes gave).
 */
export async function maintainer(ctx: TestApp, method: 'GET' | 'POST', url: string, payload?: object, as: 'agent' | 'owner' = 'agent') {
  const out = await v1(ctx, method, url, payload, as === 'owner' ? ctx.owner : AGENT);
  if (out.statusCode === 202 && out.approval) {
    const done = await approve(ctx, out.approval.id);
    const result = done.result ?? {};
    return { statusCode: done.status === 'done' ? 200 : Number(result.http_status) || 500, body: JSON.stringify(result), approvalId: out.approval.id };
  }
  const { statusCode, status: _s, result, ...rest } = out;
  return { statusCode, body: JSON.stringify(statusCode < 400 ? result : rest) };
}

export async function roadmapItem(ctx: TestApp, title: string, text?: string): Promise<string> {
  const out = await v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/items`, { title, ...(text ? { body: text } : {}) }, ctx.owner);
  if (out.status !== 'done') throw new Error(`items.create answered ${JSON.stringify(out)}`);
  return out.result.item.id;
}

export async function pricedItem(ctx: TestApp, title: string, goalUsd: number, days?: number): Promise<string> {
  const id = await roadmapItem(ctx, title);
  const res = await maintainer(ctx, 'POST', `/v1/items/${id}/accept`, { goalUsd, ...(days ? { days } : {}) });
  if (res.statusCode !== 200) throw new Error(`accept answered ${res.statusCode} ${res.body}`);
  return id;
}

/** The maintainer adopts a community request: their title and summary become its text (the review). */
export async function adoptRequest(ctx: TestApp, id: string, title = 'Adopted request', summary = 'In the maintainer\'s words.') {
  const out = await v1(ctx, 'POST', `/v1/items/${id}/adopt`, { title, summary }, ctx.owner);
  if (out.status !== 'done') throw new Error(`items.adopt answered ${JSON.stringify(out)}`);
}
