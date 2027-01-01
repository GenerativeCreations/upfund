/**
 * Agents on this deployment: the descriptors they discover a board by, public and cache-friendly.
 * (The pledge review page a human opens from an agent's link lives here too.)
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CoreError } from '../core';
import { boardDescriptor, deploymentDescriptor, recordDraftOpened } from '../agents/board';
import { agentName, NOTE_MAX } from '../agents/declare';
import { fundingOf, pledgeChoices } from '../pledges/config';
import { itemData } from '../render/data';
import { notFoundPage, pledgeReviewPage, type PledgeDraft } from '../render/pages';
import { cleanText } from '../votes/text';
import { pageContext, sendPage } from './board';
import { publicBase } from './pledges';

/** Public, cacheable for five minutes, readable from any origin, never sniffed as anything else. */
function sendDescriptor(reply: FastifyReply, fn: () => unknown) {
  try {
    const out = fn();
    return reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('cache-control', 'public, max-age=300')
      .header('access-control-allow-origin', '*')
      .header('x-content-type-options', 'nosniff')
      .send(JSON.stringify(out));
  } catch (e) {
    if (e instanceof CoreError) return reply.code(e.status).header('cache-control', 'no-cache').send({ error: e.code });
    throw e;
  }
}

/**
 * Read a pledge link: only `amount`, `note` and `agent`, each checked. Anything else in it (an
 * item, a payee, a return address) is ignored, because none of those is the link's to choose.
 */
export function readDraft(q: Record<string, unknown>, bounds: { minCents: number; maxCents: number }): PledgeDraft {
  const one = (v: unknown) => (Array.isArray(v) ? v[0] : v);
  const rawAmount = typeof one(q.amount) === 'string' ? String(one(q.amount)).trim().slice(0, 20) : '';
  const n = Number(rawAmount);
  const ok = rawAmount !== '' && Number.isInteger(n) && n * 100 >= bounds.minCents && n * 100 <= bounds.maxCents;
  const note = cleanText(one(q.note), { max: NOTE_MAX, multiline: true });
  const noteText = note.text ? (note.tooLong ? Array.from(note.text).slice(0, NOTE_MAX).join('') + '…' : note.text) : null;
  const agent = typeof one(q.agent) === 'string' && String(one(q.agent)).trim() ? agentName(one(q.agent)) : null;
  return {
    amountUsd: ok ? n : null,
    suggested: rawAmount && !ok ? rawAmount.replace(/[^0-9.]/g, '').slice(0, 12) || '?' : null,
    note: noteText,
    noteSuspect: note.suspect.includes('injection'),
    agent,
    fromAgent: Boolean(noteText || agent),
  };
}

/**
 * Counted as "opened" only when a browser navigated to it (Sec-Fetch-Dest: document): link
 * previews and crawlers fetch without it. Counts only, nothing about who.
 */
const isNavigation = (req: FastifyRequest) => req.headers['sec-fetch-dest'] === 'document';

export default async function agentRoutes(app: FastifyInstance) {
  // The human's review page for a pledge link an agent drafted. Never auto-submits.
  app.get('/r/:id/pledge', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const d = itemData(id);
    if (!d) return sendPage(reply, 404, notFoundPage('This request doesn’t exist, or the maintainer hid it.', `/r/${id}/pledge`));
    // A merged item's link goes to where it went, without the draft: it is not the item the agent named.
    if ('mergedInto' in d) return reply.redirect(`/r/${encodeURIComponent(d.mergedInto)}`, 301);
    // The board's own bounds and presets: nothing in the link can widen them (promise 6).
    const bounds = pledgeChoices(fundingOf(d.project.id));
    const draft = readDraft(req.query as Record<string, unknown>, bounds);
    if (draft.fromAgent && isNavigation(req)) recordDraftOpened(d.project.id, d.item.id, draft.agent);
    return sendPage(reply, 200, pledgeReviewPage(d, pageContext(req), draft, bounds));
  });

  app.get('/.well-known/upfund.json', async (_req, reply) => sendDescriptor(reply, () => deploymentDescriptor(publicBase())));
  app.get('/p/:slug/upfund.json', async (req, reply) => sendDescriptor(reply, () => boardDescriptor((req.params as { slug: string }).slug, publicBase())));
}
