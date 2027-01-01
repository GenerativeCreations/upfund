/**
 * Framing, decided once for every page: an HTML response can't be put in a frame unless its route
 * says so (`config: { frameable: true }`, only the read-and-vote embed). Money, approval and admin
 * pages therefore can't be framed or clickjacked, including pages other modules add later,
 * without each one remembering to say so.
 */
import type { FastifyInstance } from 'fastify';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** This route's HTML may be framed by other sites (it carries its own frame-ancestors). */
    frameable?: boolean;
  }
}

export function frameGuard(app: FastifyInstance) {
  app.addHook('onSend', async (req, reply, payload) => {
    const type = String(reply.getHeader('content-type') ?? '');
    if (!type.startsWith('text/html') || req.routeOptions.config?.frameable) return payload;
    reply.header('x-frame-options', 'DENY');
    const csp = reply.getHeader('content-security-policy');
    if (!csp) reply.header('content-security-policy', "frame-ancestors 'none'");
    else if (!/frame-ancestors/.test(String(csp))) reply.header('content-security-policy', `${csp}; frame-ancestors 'none'`);
    return payload;
  });
}
