import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const pub = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'public');

// The hosted pages. Read per-request so edits show up without a build.
export default async function widgetRoutes(app: FastifyInstance) {
  const html = (file: string) => async (_req: unknown, reply: FastifyReply) => {
    reply.header('content-type', 'text/html; charset=utf-8');
    reply.header('cache-control', 'no-store');
    return readFileSync(join(pub, file), 'utf8');
  };

  // The pages checkout returns to. The board and item pages are server-rendered in
  // routes/board.ts; /admin is the registry's admin page (src/admin).
  // Money pages: never framed (clickjacking), never controllable by an opener page (a host page
  // can't redirect the pledge window to a lookalike; security L5), and their URLs carry the
  // funder's cancel secret, so no referrer and no indexing.
  const money = (file: string) => async (req: FastifyRequest, reply: FastifyReply) => {
    reply.headers({
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex',
      'content-security-policy': "frame-ancestors 'none'",
      'x-frame-options': 'DENY',
      'cross-origin-opener-policy': 'same-origin',
    });
    return html(file)(req, reply);
  };
  app.get('/pledge/done', money('pledge-done.html'));
  app.get('/pledge/cancel', money('pledge-cancel.html'));
  app.get('/pledge/manage', money('pledge-manage.html'));
  app.get('/upfund.css', async (_req, reply) => {
    reply.header('content-type', 'text/css; charset=utf-8');
    reply.header('cache-control', 'no-store');
    return readFileSync(join(pub, 'upfund.css'), 'utf8');
  });

}
