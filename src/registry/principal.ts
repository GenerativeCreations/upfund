import type { FastifyRequest } from 'fastify';
import { actorOf, scopeOf } from '../auth';
import type { Principal } from './op';

/**
 * Who is calling (Lane A's scopes, security C1): the triage bearer token is an agent's
 * credential; the owner is the maintainer in a passkey-created /admin session, and nothing else.
 * No token is ever the owner, so no CLI or MCP call can be.
 */
export function principalOf(req: FastifyRequest): Principal {
  const scope = scopeOf(req);
  if (scope === 'owner') return { kind: 'owner', name: actorOf(req) };
  if (scope === 'triage') return { kind: 'agent', name: actorOf(req) };
  return { kind: 'public', name: 'public' };
}

/** Which client made the call: informational, for the activity log only. Never used for authz. */
export const clientOf = (req: FastifyRequest) => {
  const c = String(req.headers['x-upfund-client'] ?? '').toLowerCase();
  return ['cli', 'mcp', 'admin'].includes(c) ? c : 'http';
};
