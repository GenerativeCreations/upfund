/**
 * The bar at the top of every maintainer page, from one file (shell.html), so it is the same bar in
 * the same place on the dashboard, approvals, account, Connect GitHub and remix pages. A signed-in
 * maintainer gets it with the page itself, so it doesn't pop in or shift as they move about;
 * otherwise it starts hidden, and the page's script shows it once it knows who is there.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyRequest } from 'fastify';
import { SESSION_COOKIE, sessionValid } from '../approvals/passkey';
import { cookie } from '../auth';

const file = join(dirname(fileURLToPath(import.meta.url)), 'shell.html');

export function withShell(html: string, req: FastifyRequest) {
  const bar = readFileSync(file, 'utf8');
  return html.replace('  <!--shell-->\n', () => (sessionValid(cookie(req, SESSION_COOKIE)) ? bar.replace('id="top" hidden', 'id="top"') : bar));
}
