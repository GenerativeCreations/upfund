import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CoreError, howFundingWorks } from '../core';
import { engine, manageUrl, markPledgeStart, pledgeStartsLeft, pledgeTokenMatches, publicPledge } from '../pledges';
import { clientIp } from '../lib/client-ip';
import { relyingParty } from '../approvals/passkey';
import { settingsFor } from '../pledges/config';
import { db } from '../db';
import { markAgentDraft } from '../agents/board';
import { confirmCompanyEmail, startCompanyPromise } from '../pledges/company';
import { owedSentences, poolTokenMatches, publicPool, startMatchOffer } from '../pledges/pools';

/**
 * Where checkout sends the pledger back to: this deployment's configured origin (PUBLIC_URL, or
 * http://localhost:PORT in dev). Never the request's Host header (security L1).
 */
export const publicBase = (_req?: FastifyRequest) => relyingParty().origin;

export function sendServiceError(reply: FastifyReply, e: unknown) {
  if (e instanceof CoreError) return reply.code(e.status).send({ error: e.code, ...e.extra });
  throw e;
}

// Public pledge endpoints (browsers call these).
export default async function pledgeRoutes(app: FastifyInstance) {
  // Start a pledge: returns the provider page where the pledger saves a payment method.
  // Nothing is recorded as pledged until the provider confirms it.
  app.post(
    '/api/features/:id/pledge',
    { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const b = (req.body ?? {}) as { amount_cents?: number; rail?: string; origin?: unknown; agent?: unknown };
      const base = publicBase(req);
      const ip = clientIp(req);
      if (pledgeStartsLeft(ip) <= 0) return reply.code(429).send({ error: 'too_many_pledges_today' });
      // An archived project takes no new pledges (its board says so); pledges already made stay as they are.
      if (db.prepare('SELECT 1 AS x FROM features f JOIN projects p ON p.id = f.project_id WHERE f.id = ? AND p.archived_at IS NOT NULL').get(id)) {
        return reply.code(409).send({ error: 'project_archived' });
      }
      try {
        const r = await engine.startPledge({
          featureId: id,
          amountCents: Number(b.amount_cents),
          rail: b.rail ?? null,
          // PayPal sends no "saved" webhook, so its return goes through a page that asks PayPal.
          successUrl: (p) => `${base}/pledge/${p.rail === 'paypal' ? 'paypal-return' : 'done'}?pledge=${p.id}&t=${p.manageToken}`,
          cancelUrl: (p) => `${base}/pledge/cancel?pledge=${p.id}&t=${p.manageToken}`,
        });
        markPledgeStart(r.pledgeId, ip);
        // Started from a pledge link an agent drafted: only the marker and the agent's name are kept.
        if (b.origin === 'agent_draft') markAgentDraft(r.pledgeId, b.agent);
        return { pledge_id: r.pledgeId, checkout_url: r.url, manage_url: manageUrl(base, r.pledgeId) };
      } catch (e) {
        return sendServiceError(reply, e);
      }
    },
  );

  // A company promises to pay by invoice if it ships. No card, nothing saved at the provider. It is
  // recorded for the maintainer to review (passkey) and shows nowhere until they accept it.
  app.post(
    '/api/features/:id/company-pledge',
    { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      if (db.prepare('SELECT 1 AS x FROM features f JOIN projects p ON p.id = f.project_id WHERE f.id = ? AND p.archived_at IS NOT NULL').get(id)) {
        return reply.code(409).send({ error: 'project_archived' });
      }
      try {
        return startCompanyPromise(id, (req.body ?? {}) as Record<string, unknown>, clientIp(req), publicBase(req));
      } catch (e) {
        return sendServiceError(reply, e);
      }
    },
  );

  // The link in the company's inbox. Opening it (a GET, which mail scanners and link previews do on
  // their own) changes nothing: it shows a button, and only pressing it (a POST carrying the same
  // emailed secret) confirms the billing email.
  const page = (inner: string) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Confirm your promise</title><link rel="stylesheet" href="/upfund.css"></head><body><main class="wrap"><div class="card">${inner}</div></main></body></html>`;
  /** These pages' addresses carry a secret: not kept, not sent on as a referrer, not reachable by the page that opened them (L5). */
  const secret = (reply: FastifyReply) =>
    reply.headers({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'cross-origin-opener-policy': 'same-origin' }).type('text/html; charset=utf-8');
  const attr = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  app.get('/pledge/company/confirm', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const q = req.query as { pledge?: string; t?: string };
    secret(reply);
    if (!q.pledge || !q.t) return page('<p>That confirmation link is not complete.</p>');
    return page(
      `<p>Confirm that this billing email belongs to the company that promised to pay by invoice. Nothing is invoiced unless the feature ships.</p>
<form method="post" action="/pledge/company/confirm"><input type="hidden" name="pledge" value="${attr(q.pledge)}"><input type="hidden" name="t" value="${attr(q.t)}"><button type="submit">Confirm our billing email</button></form>`,
    );
  });
  app.register(async (scoped) => {
    scoped.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 4096 }, (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))));
    scoped.post('/pledge/company/confirm', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
      const b = (req.body ?? {}) as { pledge?: string; t?: string };
      const ok = Boolean(b.pledge && b.t && confirmCompanyEmail(String(b.pledge), String(b.t)));
      secret(reply);
      if (!ok) reply.code(400);
      return page(ok ? '<p>Thank you: your billing email is confirmed. The maintainer reviews your promise next. Nothing is invoiced unless the feature ships.</p>' : '<p>That confirmation link is not valid.</p>');
    });

    // The sponsor withdraws a match offer: a button on its page, posting the manage secret.
    scoped.post('/match/manage', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
      const b = (req.body ?? {}) as { pool?: string; t?: string };
      secret(reply);
      try {
        const p = await engine.withdrawPool(String(b.pool ?? ''), { token: String(b.t ?? '') });
        // P4: an item that shipped before the withdrawal is still owed its match; say so, by name.
        const owed = owedSentences(p.id).map((x) => `<p><strong>${attr(x)}</strong></p>`).join('');
        return page(`<p>Your match offer is withdrawn. Nothing that ships from now on is matched; any match already made stands.</p>${owed}`);
      } catch (e) {
        reply.code(e instanceof CoreError ? e.status : 500);
        return page(`<p>That could not be done (${attr(e instanceof CoreError ? e.code : 'error')}).</p>`);
      }
    });
  });

  // A sponsor offers to match small pledges: by card (answers the provider page that saves it) or by
  // invoice. It shows nowhere until the maintainer accepts it (passkey).
  app.post('/api/matches', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
    try {
      return await startMatchOffer((req.body ?? {}) as Record<string, unknown>, clientIp(req), publicBase(req));
    } catch (e) {
      return sendServiceError(reply, e);
    }
  });

  // The sponsor's own page: what it offered, what is used, and a withdraw button (a POST, with the secret).
  const dollars = (c: number) => '$' + (c / 100).toFixed(c % 100 ? 2 : 0);
  const POOL_WORDS: Record<string, string> = {
    pending: 'Not saved yet: the payment page was not finished.',
    offered: 'Offered. The maintainer reviews it before it shows. Nothing is charged.',
    active: 'Live: pledges are matched as items ship and their pledges are collected.',
    ended: 'Ended. Nothing more is matched.',
    withdrawn: 'Withdrawn. Nothing that ships after the withdrawal is matched.',
    declined: 'Declined by the maintainer. Nothing was ever matched.',
    canceled: 'Canceled. Nothing was ever matched.',
  };
  app.get('/match/manage', async (req, reply) => {
    const q = req.query as { pool?: string; t?: string };
    secret(reply);
    // The secret is checked before anything is shown: an unknown offer and a wrong secret answer alike.
    const pool = q.pool && poolTokenMatches(q.pool, q.t) ? publicPool(q.pool) : undefined;
    if (!pool) {
      reply.code(404);
      return page('<p>We have no match offer with that reference.</p>');
    }
    // P4: what is owed even if the offer is withdrawn, said before the button, not after it.
    const owed = owedSentences(pool.id);
    const owedHtml = owed.length
      ? `<div class="owed">${pool.withdrawable ? '<p>Withdrawing stops matching for every item that has not shipped yet. It does not cancel matches on items that already shipped:</p>' : ''}${owed.map((x) => `<p><strong>${attr(x)}</strong></p>`).join('')}</div>`
      : '';
    const withdraw = pool.withdrawable
      ? `<form method="post" action="/match/manage"><input type="hidden" name="pool" value="${attr(pool.id)}"><input type="hidden" name="t" value="${attr(String(q.t))}"><button type="submit">Withdraw my offer</button></form>`
      : '';
    return page(
      `<p class="eyebrow">Your match offer</p><h1>Up to ${dollars(pool.cap_cents)} (${dollars(pool.used_cents)} used)</h1><p>${attr(POOL_WORDS[pool.status] ?? pool.status)}</p><p class="muted">${attr(pool.consent_text)}</p>${owedHtml}${withdraw}`,
    );
  });

  // A pledge's public state (the return pages poll this). No email, no provider ids, no token.
  app.get('/api/pledges/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const p = publicPledge(id);
    if (!p) return reply.code(404).send({ error: 'pledge_not_found' });
    return { pledge: p };
  });

  // The funder cancels their own pledge (policy rule 1). Needs the secret from their manage link.
  app.post(
    '/api/pledges/:id/cancel',
    { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const token = String((req.body as { token?: string } | undefined)?.token ?? '');
      try {
        return { pledge_id: id, result: await engine.cancelPledge(id, token) };
      } catch (e) {
        return sendServiceError(reply, e);
      }
    },
  );

  // PayPal returns the pledger here; we then ask PayPal (server to server) whether the account
  // was really saved. The browser's arrival proves nothing on its own.
  app.get('/pledge/paypal-return', async (req, reply) => {
    const q = req.query as { pledge?: string; t?: string };
    // Only the pledger (who holds the pledge's secret) can make us ask PayPal; the sweep asks anyway.
    if (q.pledge && q.t && pledgeTokenMatches(q.pledge, q.t)) {
      await engine.confirmSetupWithProvider(q.pledge).catch((err) => req.log.warn({ err }, 'paypal confirm failed'));
    }
    return reply.redirect(`/pledge/done?pledge=${encodeURIComponent(q.pledge ?? '')}&t=${encodeURIComponent(q.t ?? '')}`);
  });

  // The "How pledging works" note, so every surface shows the same words.
  app.get('/api/funding-terms', async () => {
    const s = settingsFor();
    return { how_funding_works: howFundingWorks(s.merchant, s.defaultDeadlineDays) };
  });
}
