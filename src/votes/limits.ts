/**
 * Rate limits keyed on network groups, not single addresses. One IPv6 host can rotate through a
 * /64 (and a free tunnel gives anyone a /48), so a limit per address limits nothing. Every public
 * write is counted at each group size its address belongs to, with more room for wider groups,
 * the same rule for every network (security H1).
 *
 * In memory, per instance: right for one server on a volume (v1). A serverless target needs a
 * shared store (security M5), which plugs in behind `LimitStore`.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { clientIp } from '../lib/client-ip';
import { networkGroups } from './signals';
import { GROUP_SCALE } from './verify';

export interface LimitStore {
  /** Add one hit to a key's window and return the count in it. */
  hit(key: string, windowMs: number, now: number): number;
}

export function memoryStore(maxKeys = 50_000): LimitStore {
  const m = new Map<string, { n: number; until: number }>();
  return {
    hit(key, windowMs, now) {
      const cur = m.get(key);
      if (cur && cur.until > now) return ++cur.n;
      if (m.size >= maxKeys) for (const [k, v] of m) if (v.until <= now) m.delete(k);
      if (m.size >= maxKeys) m.clear(); // under a flood from everywhere at once, forget rather than grow
      m.set(key, { n: 1, until: now + windowMs });
      return 1;
    },
  };
}

const store = memoryStore();

/**
 * Whether one more public write of this kind fits: `perMinute` from one address-level group, and
 * that many times each group's scale for the wider ones. Answers the narrowest group that is full.
 */
export function allow(kind: string, ip: string, perMinute: number, now = Date.now(), s: LimitStore = store): { ok: true } | { ok: false; group: string } {
  let full: string | null = null;
  for (const g of networkGroups(ip)) {
    const n = s.hit(`${kind}|${g.size}|${g.id}`, 60_000, now);
    if (!full && n > perMinute * GROUP_SCALE[g.size].burst) full = g.size;
  }
  return full ? { ok: false, group: full } : { ok: true };
}

/** A Fastify preHandler for one kind of public write. */
export const groupLimit = (kind: string, perMinute: number) => async (req: FastifyRequest, reply: FastifyReply) => {
  const r = allow(kind, clientIp(req), perMinute);
  if (!r.ok) return reply.code(429).header('retry-after', '60').send({ error: 'rate_limited' });
};
