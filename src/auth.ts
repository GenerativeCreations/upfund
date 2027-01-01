import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { keyFor } from './approvals/agent-keys';
import { relyingParty, SESSION_COOKIE, sessionValid } from './approvals/passkey';

/**
 * Who is calling the maintainer's surface:
 *   triage  UPFUND_TRIAGE_TOKEN as a Bearer token: an agent or script. It can tidy the board and
 *           *propose* anything else; it can never approve (src/approvals).
 *           An agent key the maintainer made (approvals/agent-keys.ts) is triage too, and also runs
 *           the registry's `keyRuns` operations without a confirm.
 *   owner   a session cookie created only by the maintainer's passkey (/admin). It can do what
 *           triage can, read funders' details, and decide approvals.
 * No token is an owner, and there is no money token: a secret shorter than 20 characters counts as
 * unset. UPFUND_BOOTSTRAP_TOKEN only enrols the first passkey (approvals/passkey.ts).
 */
export type Scope = 'triage' | 'owner';

const digest = (s: string) => createHash('sha256').update(s).digest();
const triageToken = () => {
  const v = process.env.UPFUND_TRIAGE_TOKEN?.trim() ?? '';
  return v.length >= 20 ? v : '';
};

export const cookie = (req: FastifyRequest, name: string) =>
  String(req.headers.cookie ?? '')
    .split(';')
    .map((c) => c.trim().split('='))
    .find(([k]) => k === name)?.[1];

/**
 * A session counts only on requests from our own origin: the cookie is SameSite=Strict already,
 * and a state-changing request must also carry our Origin (or none, as same-origin GETs may).
 */
function ownerSession(req: FastifyRequest) {
  if (!sessionValid(cookie(req, SESSION_COOKIE))) return false;
  const origin = req.headers.origin;
  return req.method === 'GET' || !origin || origin === relyingParty().origin;
}

/** Who a request is: their scope, the actor recorded on proposals and in the log, and whether it came with an agent key. */
export function callerOf(req: FastifyRequest): { scope: Scope; actor: string; key?: true } | null {
  if (ownerSession(req)) return { scope: 'owner', actor: 'maintainer (passkey session)' };
  const got = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1]?.trim() ?? '';
  const want = triageToken();
  if (got && want && timingSafeEqual(digest(got), digest(want))) return { scope: 'triage', actor: 'triage token' };
  const key = got ? keyFor(got) : null;
  return key ? { scope: 'triage', actor: key.actor, key: true } : null;
}
export const scopeOf = (req: FastifyRequest): Scope | null => callerOf(req)?.scope ?? null;

export const requireScope = (scope: Scope) => async (req: FastifyRequest, reply: FastifyReply) => {
  const has = scopeOf(req);
  if (!has) return reply.code(401).send({ error: 'unauthorized' });
  if (scope === 'owner' && has !== 'owner') return reply.code(403).send({ error: 'passkey_session_required' });
};
