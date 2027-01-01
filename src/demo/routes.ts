/**
 * What only the demo process adds to its own server (never registered by server.ts or app.ts):
 *
 *   GET  /demo/enter?key=…   the one-time sign-in link the demo prints: a real passkey sign-in,
 *                            signed by the demo's in-memory passkey, then the dashboard.
 *   POST /api/demo/assert    the demo's stand-in for the browser's passkey prompt: signs a live,
 *                            server-issued challenge, for the signed-in demo maintainer only.
 *                            The approval page then decides through the real, verified path.
 *   GET  /demo/demo.js|.css  the banner's style, and the script that routes the approval page's
 *                            passkey prompt to /api/demo/assert.
 *   and a "DEMO" banner on every HTML page it serves.
 *
 * Each is refused unless the demo gate was armed by the demo entry point in this process.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { requireScope } from '../auth';
import { db } from '../db';
import { iso } from '../core';
import { enrol, enrolOptions, issueSetupCode, relyingParty, SESSION_COOKIE, signIn, signInOptions } from '../approvals/passkey';
import { demoArmed } from './gate';
import type { DemoPasskey } from './passkey';

const here = dirname(fileURLToPath(import.meta.url));
const BANNER = `<div class="upfund-demo-banner" id="upfund-demo-banner" role="note"><strong>DEMO</strong> — sample data, nothing is real, deleted when you stop it.</div>`;
const HEAD = '<link rel="stylesheet" href="/demo/demo.css"><script type="module" src="/demo/demo.js"></script>';

function mustBeArmed() {
  if (!demoArmed()) throw new Error('The demo routes exist only in the demo process (pnpm demo / upfund demo).');
}

/** Enrol the demo's passkey through the real first-passkey path, with the setup code this server just made. */
export async function enrolDemoPasskey(passkey: DemoPasskey) {
  mustBeArmed();
  const code = issueSetupCode();
  if (!code) throw new Error('the demo database already has a passkey');
  await enrol(code, passkey.register(await enrolOptions(code)) as never);
}

/** A real sign-in (options, assertion, verification): the id of a new maintainer session. */
export async function demoSession(passkey: DemoPasskey) {
  mustBeArmed();
  return signIn(passkey.assert(await signInOptions()) as never);
}

/** A challenge this server issued and hasn't spent: a pending approval's, or a live sign-in or step-up one. */
const liveChallenge = (c: string) =>
  Boolean(
    c &&
      (db.prepare("SELECT 1 AS x FROM approvals WHERE challenge = ? AND status = 'pending'").get(c) ||
        db.prepare('SELECT 1 AS x FROM challenges WHERE value = ? AND expires_at >= ?').get(c, iso(new Date()))),
  );

/** Register the demo's routes and banner on its own app. Returns the one-time sign-in link's path. */
export function installDemo(app: FastifyInstance, passkey: DemoPasskey): { entryPath: string } {
  mustBeArmed();
  const key = randomBytes(24).toString('base64url');
  let spent = false;

  app.get('/demo/enter', async (req, reply) => {
    mustBeArmed();
    const got = Buffer.from(String((req.query as { key?: string }).key ?? ''));
    const want = Buffer.from(key);
    if (spent || got.length !== want.length || !timingSafeEqual(got, want)) {
      return reply
        .code(403)
        .header('content-type', 'text/html; charset=utf-8')
        .send(
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Demo sign-in link used</title><link rel="stylesheet" href="/admin/admin.css"></head><body class="term"><main class="solo"><h1>This sign-in link was already used</h1><p>The demo’s sign-in link works once. If you are signed in in another tab, carry on there. Otherwise stop the demo (Ctrl+C) and start it again for a new link.</p></main></body></html>',
        );
    }
    spent = true;
    const s = await demoSession(passkey);
    const secure = relyingParty().origin.startsWith('https:') ? '; Secure' : '';
    reply.header('set-cookie', `${SESSION_COOKIE}=${s.id}; HttpOnly; SameSite=Strict; Path=/${secure}; Max-Age=${s.maxAgeSeconds}`);
    return reply.redirect('/admin#/driftwood/board', 303);
  });

  app.post('/api/demo/assert', { preHandler: requireScope('owner') }, async (req, reply) => {
    mustBeArmed();
    const challenge = String((req.body as { challenge?: unknown } | undefined)?.challenge ?? '');
    if (!liveChallenge(challenge)) return reply.code(400).send({ error: 'challenge_unknown_or_expired' });
    return { assertion: passkey.assert({ challenge }) };
  });

  const file = (name: string, type: string) => async (_req: unknown, reply: { header: (k: string, v: string) => unknown; send: (b: string) => unknown }) => {
    mustBeArmed();
    reply.header('content-type', `${type}; charset=utf-8`);
    reply.header('cache-control', 'no-store');
    return reply.send(readFileSync(join(here, name), 'utf8'));
  };
  app.get('/demo/demo.js', file('demo.js', 'text/javascript'));
  app.get('/demo/demo.css', file('demo.css', 'text/css'));

  // The banner, on every HTML page this server sends (admin, approval, public board, embed, pledge pages).
  app.addHook('onSend', async (_req, reply, payload) => {
    if (!demoArmed() || !String(reply.getHeader('content-type') ?? '').startsWith('text/html')) return payload;
    const html = typeof payload === 'string' ? payload : Buffer.isBuffer(payload) ? payload.toString('utf8') : null;
    if (html === null) return payload;
    const withHead = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, HEAD + '</head>') : HEAD + html;
    return /<body[^>]*>/i.test(withHead) ? withHead.replace(/<body[^>]*>/i, (m) => m + BANNER) : BANNER + withHead;
  });

  return { entryPath: `/demo/enter?key=${key}` };
}
