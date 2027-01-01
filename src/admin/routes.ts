/**
 * The maintainer's dashboard (/admin). Static files: the shell page, its stylesheet (shared with
 * the approval page and Upfund's 404 page) and its ES modules. Every action on it is a registry
 * operation over /v1 (see lib.js). Served under a strict CSP: no inline script or style, same
 * origin only. Signing in and deciding approvals live on /admin/approve.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { withShell } from './shell';
import { webOrigin } from '../github/client';

const here = dirname(fileURLToPath(import.meta.url));
const STRICT = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
  'cache-control': 'no-store',
};

/** Exactly these files, nothing else from this directory (routes.ts itself is never served). */
export const ADMIN_MODULES = ['admin.js', 'lib.js', 'inbox.js', 'board.js', 'money.js', 'settings.js', 'activity.js', 'start.js', 'connect.js', 'remixes.js', 'window.js', 'time-window-slider.js', 'verdicts.js', 'trust.js', 'shell.js', 'payments.js'];

export default async function adminRoutes(app: FastifyInstance) {
  const file = (name: string, type: string) => async (_req: unknown, reply: FastifyReply) =>
    reply.headers({ ...STRICT, 'content-type': `${type}; charset=utf-8` }).send(readFileSync(join(here, name), 'utf8'));
  const page = (name: string) => async (req: FastifyRequest, reply: FastifyReply) =>
    reply.headers({ ...STRICT, 'content-type': 'text/html; charset=utf-8' }).send(withShell(readFileSync(join(here, name), 'utf8'), req));
  app.get('/admin', page('index.html'));
  app.get('/admin/remixes', page('remixes.html'));
  app.get('/admin/payments', page('payments.html'));
  app.get('/admin/admin.css', file('admin.css', 'text/css'));
  for (const m of ADMIN_MODULES) app.get(`/admin/${m}`, file(m, 'text/javascript'));

  // Connect GitHub: the one page whose form may post somewhere else, and only to GitHub's own
  // "Create GitHub App" screen (the manifest flow). GitHub sends the browser back to the same page,
  // which finishes each step through the registry with the passkey session.
  const connect = async (req: FastifyRequest, reply: FastifyReply) => {
    let github = 'https://github.com';
    try {
      github = webOrigin();
    } catch {
      /* a bad override: fall back to GitHub itself */
    }
    const csp = STRICT['content-security-policy'].replace("form-action 'self'", `form-action 'self' ${github}`);
    return reply.headers({ ...STRICT, 'content-security-policy': csp, 'content-type': 'text/html; charset=utf-8' }).send(withShell(readFileSync(join(here, 'connect.html'), 'utf8'), req));
  };
  for (const path of ['/admin/connect/github', '/admin/connect/github/callback', '/admin/connect/github/installed']) app.get(path, connect);
}
