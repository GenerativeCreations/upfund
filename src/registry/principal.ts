import type { FastifyRequest } from 'fastify';
import { callerOf } from '../auth';
import type { Principal } from './op';

/**
 * Who is calling (Lane A's scopes, security C1): the triage bearer token and the agent keys are
 * an agent's credentials; the owner is the maintainer in a passkey-created /admin session, and nothing else.
 * No token is ever the owner, so no CLI or MCP call can be.
 */
export function principalOf(req: FastifyRequest): Principal {
  const c = callerOf(req);
  if (!c) return { kind: 'public', name: 'public' };
  return c.scope === 'owner' ? { kind: 'owner', name: c.actor } : { kind: 'agent', name: c.actor, ...(c.key ? { key: true } : {}) };
}

/** Which client made the call: informational, for the activity log only. Never used for authz. */
export const clientOf = (req: FastifyRequest) => {
  const c = String(req.headers['x-upfund-client'] ?? '').toLowerCase();
  return ['cli', 'mcp', 'admin'].includes(c) ? c : 'http';
};
