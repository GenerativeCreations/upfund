import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { cookie, requireScope } from '../auth';
import { decide, decisionOptions, list, view } from '../approvals';
import {
  add,
  addOptions,
  assertionFor,
  enrol,
  enrolOptions,
  hasPasskey,
  listPasskeys,
  recover,
  recoverOptions,
  recoveryCodesLeft,
  regenerateCodes,
  relyingParty,
  revoke,
  SESSION_COOKIE,
  signIn,
  signInOptions,
  signOut,
} from '../approvals/passkey';
import { createKey, listKeys, revokeKey } from '../approvals/agent-keys';
import '../approvals/money-ops';
import { withShell } from '../admin/shell';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pub = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public');
/** The approvals page runs no inline script and can't be framed: XSS or clickjacking here is the worst case. */
const STRICT = {
  'content-security-policy': "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
  'cache-control': 'no-store',
};
import { sendServiceError } from './pledges';

const bearer = (req: FastifyRequest) => /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1]?.trim();
const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;
async function run<T>(reply: FastifyReply, fn: () => T | Promise<T>) {
  try {
    return await fn();
  } catch (e) {
    return sendServiceError(reply, e);
  }
}

/**
 * The passkey and the approvals queue. Deciding an approval is only here, only for a passkey
 * session, and (for money) only with a fresh passkey assertion: never a token, never the CLI or MCP.
 */
export default async function approvalRoutes(app: FastifyInstance) {
  const owner = { preHandler: requireScope('owner'), config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };
  /** The approval page's own reads. An agent reads, waits on and withdraws approvals through /v1. */
  const page = { preHandler: requireScope('owner') };

  const page_ = async (req: FastifyRequest, reply: FastifyReply) => reply.headers({ ...STRICT, 'content-type': 'text/html; charset=utf-8' }).send(withShell(readFileSync(join(pub, 'approve.html'), 'utf8'), req));
  const script = (file: string) => async (_req: FastifyRequest, reply: FastifyReply) => reply.headers({ ...STRICT, 'content-type': 'text/javascript; charset=utf-8' }).send(readFileSync(join(pub, file), 'utf8'));
  // One strict page: the approvals, and the account (passkeys, recovery codes, sign out).
  app.get('/admin/approve', page_);
  app.get('/admin/account', page_);
  app.get('/admin/approve.js', script('approve.js'));
  app.get('/admin/return-path.js', script('return-path.js'));

  app.get('/api/admin/passkey', async () => ({ enrolled: hasPasskey(), rp_id: relyingParty().rpID }));
  app.post('/api/admin/passkey/options', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => run(reply, () => enrolOptions(bearer(req))));
  app.post('/api/admin/passkey', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) =>
    run(reply, () => enrol(bearer(req), req.body as RegistrationResponseJSON)),
  );

  /** The fresh assertion in the body; a request with none is refused as one, never a server error. */
  const stepUpOf = (req: FastifyRequest) => (req.body as { stepUp?: AuthenticationResponseJSON } | null | undefined)?.stepUp as AuthenticationResponseJSON;
  // Several passkeys (phone, laptop, a hardware key). Adding or revoking one, or new recovery
  // codes, needs the signed-in session plus a fresh assertion from an enrolled passkey.
  const slow = { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } };
  app.get('/api/admin/passkeys', owner, async () => ({ passkeys: listPasskeys(), recovery_codes_left: recoveryCodesLeft() }));
  app.post('/api/admin/passkeys/step-up', owner, async (req, reply) => {
    const purpose = String((req.body as { for?: string } | undefined)?.for ?? '');
    if (!/^(add|codes|agent-key|revoke:[\w-]{1,200})$/.test(purpose)) return reply.code(400).send({ error: 'purpose_required' });
    return run(reply, () => assertionFor(`step-up:${purpose}`));
  });
  app.post('/api/admin/passkeys/options', owner, async (req, reply) => run(reply, () => addOptions(stepUpOf(req))));
  app.post('/api/admin/passkeys', owner, async (req, reply) => run(reply, () => add(req.body as RegistrationResponseJSON & { name?: string })));
  app.post('/api/admin/passkeys/:id/revoke', owner, async (req, reply) => run(reply, () => revoke(idOf(req), stepUpOf(req))));
  app.post('/api/admin/recovery-codes', owner, async (req, reply) => run(reply, () => regenerateCodes(stepUpOf(req))));

  // Agent keys: made with a fresh passkey touch, taken back with one click. Never through /v1.
  app.get('/api/admin/agent-keys', owner, async () => ({ keys: listKeys() }));
  app.post('/api/admin/agent-keys', owner, async (req, reply) => run(reply, () => createKey((req.body as { name?: unknown } | null | undefined)?.name, stepUpOf(req))));
  app.post('/api/admin/agent-keys/:id/revoke', owner, async (req, reply) => run(reply, () => revokeKey(idOf(req))));

  // Recovery: a one-time code enrols a new passkey and retires all the others. Browser only; the
  // codes were shown once and are stored only as hashes.
  app.post('/api/admin/recover/options', slow, async (req, reply) => run(reply, () => recoverOptions(String((req.body as { code?: string } | undefined)?.code ?? ''))));
  app.post('/api/admin/recover', slow, async (req, reply) => {
    const b = (req.body ?? {}) as { code?: string; credential?: RegistrationResponseJSON & { name?: string } };
    return run(reply, async () => {
      const r = await recover(String(b.code ?? ''), b.credential as RegistrationResponseJSON);
      req.log.warn('passkey recovery: every other passkey and session was retired');
      return r;
    });
  });

  app.post('/api/admin/session/options', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (_req, reply) => run(reply, () => signInOptions()));
  app.post('/api/admin/session', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) =>
    run(reply, async () => {
      const s = await signIn(req.body as AuthenticationResponseJSON);
      const secure = relyingParty().origin.startsWith('https:') ? '; Secure' : '';
      reply.header('set-cookie', `${SESSION_COOKIE}=${s.id}; HttpOnly; SameSite=Strict; Path=/${secure}; Max-Age=${s.maxAgeSeconds}`);
      return { signed_in: true };
    }),
  );
  app.delete('/api/admin/session', async (req, reply) => {
    signOut(cookie(req, SESSION_COOKIE));
    reply.header('set-cookie', `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
    return { signed_in: false };
  });

  // Reading, for this page. The agent that asked reads and withdraws through /v1 (approvals.*).
  app.get('/api/admin/approvals', page, async (req) => ({ approvals: list({ status: (req.query as { status?: string }).status }) }));
  app.get('/api/admin/approvals/:id', page, async (req, reply) => run(reply, () => view(idOf(req), { live: true })));

  // Deciding: the maintainer, in a browser, with the passkey.
  app.post('/api/admin/approvals/:id/options', owner, async (req, reply) => {
    const decision = (req.body as { decision?: string } | undefined)?.decision === 'reject' ? 'reject' : 'approve';
    return run(reply, () => decisionOptions(idOf(req), decision));
  });
  app.post('/api/admin/approvals/:id/decide', owner, async (req, reply) => {
    const b = (req.body ?? {}) as { decision?: string; assertion?: AuthenticationResponseJSON };
    if (b.decision !== 'approve' && b.decision !== 'reject') return reply.code(400).send({ error: 'decision_required' });
    return run(reply, () => decide(idOf(req), b.decision as 'approve', b.assertion ?? null));
  });
}
