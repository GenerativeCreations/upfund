/**
 * Match offers ("a match" on the board; "pools" in the code) on this server: the public offer form's
 * checks, the sponsor's private details, the public match lines and the maintainer's private list.
 * The money rules live in the engine (core/engine.ts: startPool, acceptPool, settleMatches).
 *
 * Privacy: a sponsor's email and billing details are the maintainer's alone (pools.ownerList, web
 * only). A sponsor's own words (its display name) are stranger text: shown publicly only as the
 * maintainer's approved version, and to agents only as untrusted data.
 */
import { timingSafeEqual } from 'node:crypto';
import { db } from '../db';
import { CoreError, longDate, POOL_FINAL, type MatchPool, type Pledge } from '../core';
import { relyingParty } from '../approvals/passkey';
import { confirmToken, engine, manageUrl, markOfferStart, offerStartsLeft, setPoolProblems } from './index';
import { field, taxId } from './company';
import { emailConfigured, noticeCompanyConfirm } from './notices';
import { railSource } from '../rails';
import { sqliteStore } from './sqlite-store';
import { settingsFor } from './config';

// Funders told a match was withdrawn get their own pledge page in the notice.
engine.setManageUrl((p) => manageUrl(relyingParty().origin, p.id));

/** The ratios the offer form allows: cents matched for every dollar counted. */
export const MATCH_RATIOS = [25, 50, 100, 200, 300] as const;

export interface OfferForm {
  feature_id?: unknown;
  project?: unknown;
  cap_cents?: unknown;
  ratio_pct?: unknown;
  per_pledge_cap_cents?: unknown;
  days?: unknown;
  collect_by?: unknown;
  recognize?: unknown;
  recognition?: unknown;
  name?: unknown;
  email?: unknown;
  po_number?: unknown;
  reference?: unknown;
  country?: unknown;
  tax_type?: unknown;
  tax_value?: unknown;
}

/** One whole number of cents (or days): not a string, an array or a fraction (promise 6). */
const whole = (v: unknown, name: string) => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw new CoreError(400, `${name}_integer`);
  return v;
};

/**
 * A sponsor offers a match on one item, or on every item of a project. Card: answers the provider
 * page where the card is saved (nothing is charged). Invoice: the offer is recorded, and the billing
 * email is asked to confirm when an email provider is set up. Shows nowhere until the maintainer
 * accepts it (passkey).
 */
export async function startMatchOffer(form: OfferForm, ip: string, base: string) {
  if (offerStartsLeft(ip) <= 0) throw new CoreError(429, 'too_many_pledges_today');
  let projectId: string;
  let featureId: string | null = null;
  let scopeLabel: string;
  if (typeof form.feature_id === 'string' && form.feature_id) {
    const f = db.prepare('SELECT f.id, f.project_id, f.number, f.title, p.archived_at FROM features f JOIN projects p ON p.id = f.project_id WHERE f.id = ?').get(form.feature_id) as
      | { id: string; project_id: string; number: number | null; title: string; archived_at: string | null }
      | undefined;
    if (!f || f.archived_at) throw new CoreError(404, 'feature_not_found');
    projectId = f.project_id;
    featureId = f.id;
    const terms = sqliteStore.getFeature(f.id)?.terms;
    scopeLabel = `${f.number ? `#${f.number} ` : ''}"${(terms?.title ?? f.title).slice(0, 100)}"`;
  } else {
    const p = db.prepare('SELECT id, name, archived_at FROM projects WHERE slug = ?').get(String(form.project ?? '')) as { id: string; name: string; archived_at: string | null } | undefined;
    if (!p || p.archived_at) throw new CoreError(404, 'project_not_found');
    projectId = p.id;
    scopeLabel = `every item of ${p.name} open for pledges`;
  }
  const collectBy = form.collect_by === 'invoice' ? 'invoice' : form.collect_by === 'card' || form.collect_by === undefined ? 'card' : null;
  if (!collectBy) throw new CoreError(400, 'collect_by_card_or_invoice');
  const ratio = whole(form.ratio_pct, 'ratio_pct');
  if (!(MATCH_RATIOS as readonly number[]).includes(ratio)) throw new CoreError(400, 'ratio_out_of_range', { ratios: MATCH_RATIOS });
  const recognize = form.recognize === true || form.recognize === 'on' || form.recognize === 'true';
  const recognition = recognize ? field(form.recognition, 'recognition', 60) : null;
  // Invoice-funded: the sponsor's billing details (stranger text, private).
  const bill =
    collectBy === 'invoice'
      ? (() => {
          const country = field(form.country, 'country', 2);
          if (country && !/^[A-Za-z]{2}$/.test(country)) throw new CoreError(400, 'country_two_letters');
          const type = field(form.tax_type, 'tax_type', 20);
          const value = field(form.tax_value, 'tax_value', 64);
          if ((type && !value) || (!type && value)) throw new CoreError(400, 'tax_id_type_and_number');
          return {
            name: field(form.name, 'name', 256, true)!,
            email: field(form.email, 'email', 320, true)!,
            po: field(form.po_number, 'po_number', 140),
            reference: field(form.reference, 'reference', 140),
            address: country ? JSON.stringify({ country: country.toUpperCase() }) : null,
            taxType: type,
            taxValue: type && value ? taxId(type, value) : null,
          };
        })()
      : null;
  const r = await engine.startPool({
    projectId,
    featureId,
    capCents: whole(form.cap_cents, 'cap_cents'),
    ratioPct: ratio,
    perPledgeCapCents: whole(form.per_pledge_cap_cents, 'per_pledge_cap_cents'),
    days: whole(form.days, 'days'),
    collectBy,
    email: bill?.email ?? null,
    scopeLabel,
    successUrl: (p) => `${base}/match/manage?pool=${encodeURIComponent(p.id)}&t=${encodeURIComponent(p.manageToken)}&saved=1`,
    cancelUrl: (p) => `${base}/match/manage?pool=${encodeURIComponent(p.id)}&t=${encodeURIComponent(p.manageToken)}`,
  });
  markOfferStart(r.poolId, ip);
  db.prepare(
    `UPDATE match_pools SET recognition_text = ?, legal_name = ?, po_number = ?, reference = ?, address = ?, tax_id_type = ?, tax_id_value = ? WHERE id = ?`,
  ).run(recognition, bill?.name ?? null, bill?.po ?? null, bill?.reference ?? null, bill?.address ?? null, bill?.taxType ?? null, bill?.taxValue ?? null, r.poolId);
  const manage = `${base}/match/manage?pool=${encodeURIComponent(r.poolId)}&t=${encodeURIComponent(r.manageToken)}`;
  if (bill && emailConfigured()) {
    const key = `pool:${r.poolId}`;
    void noticeCompanyConfirm({
      pledgeId: key,
      email: bill.email,
      amountCents: whole(form.cap_cents, 'cap_cents'),
      featureTitle: `a match (${scopeLabel})`,
      confirmUrl: `${base}/pledge/company/confirm?pledge=${encodeURIComponent(key)}&t=${encodeURIComponent(confirmToken(key, bill.email))}`,
      manageUrl: manage,
    }).catch(() => {});
  }
  return { pool_id: r.poolId, checkout_url: r.url, manage_url: manage, email_confirmation: bill ? (emailConfigured() ? 'sent' : 'not_configured') : null };
}

/**
 * A live match as anyone may see it: its terms, how much is left, the maintainer's approved name. No pool id: nothing public needs one (the board shows terms,
 * and the sponsor's own page is reached only with its secret link), so none is handed out.
 */
export interface PublicMatch {
  feature_id: string | null;
  ratio_pct: number;
  per_pledge_cap_cents: number;
  cap_cents: number;
  left_cents: number;
  ends_at: string;
  /** The maintainer's approved name, or null: "a sponsor". */
  name: string | null;
}

const usedBy = (matches: Pick<Pledge, 'status' | 'amount_cents'>[]) => matches.filter((p) => p.status !== 'released' && p.status !== 'canceled').reduce((a, p) => a + p.amount_cents, 0);
const used = (poolId: string) => usedBy(sqliteStore.findPledges({ poolId }));

/**
 * Live matches on a project, in the board's mode: accepted, not closed, and still counting new
 * pledges (before its end date). An offer not accepted, or past its end date, moves nothing public.
 */
export function publicMatches(projectId: string, now = new Date()): PublicMatch[] {
  const live = engine.liveNow();
  const rows = db
    .prepare("SELECT id, feature_id, ratio_pct, per_pledge_cap_cents, cap_cents, ends_at, livemode, recognition_approved FROM match_pools WHERE project_id = ? AND status = 'active' ORDER BY accepted_at, id")
    .all(projectId) as { id: string; feature_id: string | null; ratio_pct: number; per_pledge_cap_cents: number; cap_cents: number; ends_at: string; livemode: number; recognition_approved: string | null }[];
  return rows
    .filter((r) => r.livemode === live && Date.parse(r.ends_at) > now.getTime())
    .map((r) => ({ feature_id: r.feature_id, ratio_pct: r.ratio_pct, per_pledge_cap_cents: r.per_pledge_cap_cents, cap_cents: r.cap_cents, left_cents: Math.max(0, r.cap_cents - used(r.id)), ends_at: r.ends_at, name: r.recognition_approved }));
}

/** Every match offer on a project, with the sponsor's private details and its matches (owner only). */
export function ownerPools(projectId: string) {
  const rows = db.prepare('SELECT * FROM match_pools WHERE project_id = ? ORDER BY created_at DESC, id LIMIT 200').all(projectId) as unknown as (MatchPool & Record<string, unknown>)[];
  // Shipped items with a card pledge still active: only there can a switched-off rail hold a match up.
  const waiting = (
    db
      .prepare("SELECT DISTINCT p.feature_id FROM pledges p JOIN features f ON f.id = p.feature_id WHERE f.project_id = ? AND f.status = 'shipped' AND p.status = 'active' AND p.collect_by = 'card' AND p.pool_id IS NULL")
      .all(projectId) as { feature_id: string }[]
  ).map((w) => w.feature_id);
  // … and one whose charge was under way when its payment method was switched off. It may already have been
  // collected, so its match is never settled without it: said on the Money page, with what to do.
  const midCharge = (
    db
      .prepare("SELECT p.feature_id, p.rail FROM pledges p JOIN features f ON f.id = p.feature_id WHERE f.project_id = ? AND f.status = 'shipped' AND p.status = 'charging' AND p.collect_by = 'card' AND p.pool_id IS NULL")
      .all(projectId) as { feature_id: string; rail: string }[]
  ).filter((p) => !railSource.byName(p.rail)?.configured());
  return rows.map((r) => {
    const unsure = new Map<string, number>();
    if (midCharge.length) {
      const owed = new Set(engine.poolOwed(r.id).flatMap((o) => (o.state === 'pending' ? [o.featureId] : [])));
      for (const p of midCharge) if (owed.has(p.feature_id)) unsure.set(p.feature_id, (unsure.get(p.feature_id) ?? 0) + 1);
    }
    // An invoiced match can get stuck at the provider like a company invoice: the same recovery (resolveStuck).
    const pledges = sqliteStore.findPledges({ poolId: r.id });
    const matches = pledges.map((m) => ({ id: m.id, feature_id: m.feature_id, amount_cents: m.amount_cents, status: m.status, last_error: m.last_error, created_at: m.created_at, stuck: m.status === 'invoicing' && engine.settled(m, new Date()) }));
    // A match that covered a pledge later refunded or disputed: the sponsor paid for money that went back.
    const reversed = db
      .prepare("SELECT l.pledge_id, l.matched_cents FROM match_lines l JOIN pledges p ON p.id = l.pledge_id WHERE l.pool_id = ? AND p.status IN ('refunded', 'disputed') ORDER BY p.created_at, p.id")
      .all(r.id) as { pledge_id: string; matched_cents: number }[];
    return {
      id: r.id,
      feature_id: r.feature_id,
      status: r.status,
      collect_by: r.collect_by,
      cap_cents: r.cap_cents,
      ratio_pct: r.ratio_pct,
      per_pledge_cap_cents: r.per_pledge_cap_cents,
      ends_at: r.ends_at,
      used_cents: usedBy(pledges),
      email: r.email,
      email_confirmed_at: r.email_confirmed_at ?? null,
      legal_name: r.legal_name ?? null,
      po_number: r.po_number ?? null,
      recognition_text: r.recognition_text ?? null,
      recognition_approved: r.recognition_approved ?? null,
      accepted_at: r.accepted_at,
      closed_at: r.closed_at,
      method_released_at: r.method_released_at,
      last_error: r.last_error,
      created_at: r.created_at,
      matches,
      reversed,
      held_up: waiting.flatMap((featureId) => {
        const h = engine.heldUpMatch(r.id, featureId);
        return h ? [{ feature_id: featureId, pledges: h.leftOut.length, match_cents: h.matchCents }] : [];
      }),
      waiting_on_charge: [...unsure].map(([feature_id, pledges]) => ({ feature_id, pledges })),
      email_check: r.collect_by !== 'invoice' ? null : r.email_confirmed_at ? 'confirmed' : emailConfigured() ? 'not_confirmed' : 'no_email_provider',
    };
  });
}

/** One offer's row for the approvals (no billing details). */
export const poolRow = (id: string) =>
  db.prepare('SELECT id, project_id, feature_id, status, collect_by, cap_cents, ratio_pct, per_pledge_cap_cents, ends_at, email_confirmed_at, recognition_text, recognition_approved, accepted_at FROM match_pools WHERE id = ?').get(id) as unknown as
    | (Pick<MatchPool, 'id' | 'project_id' | 'feature_id' | 'status' | 'collect_by' | 'cap_cents' | 'ratio_pct' | 'per_pledge_cap_cents' | 'ends_at' | 'accepted_at'> & { email_confirmed_at: string | null; recognition_text: string | null; recognition_approved: string | null })
    | undefined;

/** Audit lines about matches, for the owner's audit (never silent). */
export function poolProblems(): string[] {
  const out: string[] = [];
  for (const pool of db.prepare("SELECT id, status, last_error FROM match_pools WHERE last_error LIKE 'release_error%'").all() as { id: string; status: string; last_error: string }[]) {
    out.push(`match offer ${pool.id} (${pool.status}): its card could not be let go at the provider (${pool.last_error}); it is retried each sweep`);
  }
  for (const l of db.prepare(
    `SELECT l.pool_id, l.pledge_id, l.matched_cents, p.status FROM match_lines l JOIN pledges p ON p.id = l.pledge_id WHERE p.status IN ('refunded', 'disputed')`,
  ).all() as { pool_id: string; pledge_id: string; matched_cents: number; status: string }[]) {
    out.push(`match offer ${l.pool_id} matched pledge ${l.pledge_id}, since ${l.status}: the sponsor paid ${l.matched_cents} cents for it (refund them if you choose)`);
  }
  return out;
}

setPoolProblems(poolProblems);

/** Does this secret belong to this match offer? (Constant-time; an unknown offer answers the same as a wrong secret.) */
export function poolTokenMatches(id: string, token: unknown) {
  if (typeof token !== 'string' || !token || !db.prepare('SELECT 1 AS x FROM match_pools WHERE id = ?').get(id)) return false;
  const a = Buffer.from(engine.poolManageToken(id));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The sponsor's own page: what they offered, and whether it can still be withdrawn. Only with its secret (the consent can carry the sponsor's billing email). */
export function publicPool(id: string) {
  const r = db.prepare('SELECT id, status, collect_by, cap_cents, ratio_pct, per_pledge_cap_cents, ends_at, consent_text FROM match_pools WHERE id = ?').get(id) as
    | { id: string; status: string; collect_by: string; cap_cents: number; ratio_pct: number; per_pledge_cap_cents: number; ends_at: string; consent_text: string }
    | undefined;
  return r ? { ...r, used_cents: used(id), withdrawable: !(POOL_FINAL as readonly string[]).includes(r.status) } : undefined;
}

/**
 * What a match offer still owes, in plain words for the sponsor and the maintainer (P4): one sentence
 * per item that shipped (after the offer was accepted, and before any withdrawal) whose match isn't
 * settled yet. Withdrawing never cancels these. Plain text: escape it where it is shown.
 */
export function owedSentences(poolId: string, now?: Date) {
  const r = db.prepare('SELECT collect_by FROM match_pools WHERE id = ?').get(poolId) as { collect_by: string } | undefined;
  if (!r) return [];
  return engine.poolOwed(poolId, now).map((o) => owedSentence(o, r.collect_by, `"${o.title.length > 120 ? `${o.title.slice(0, 117)}...` : o.title}"`, 'you'));
}

/**
 * One owed item in plain words. "May": a match not yet worked out can come to nothing (no pledge
 * collected) or to less than the 50 cents that can be charged. An invoice already sent stays listed, as
 * sent and not yet paid. `who` is "you" (the sponsor's page) or "the sponsor" (the maintainer's stop).
 */
export function owedSentence(o: ReturnType<typeof engine.poolOwed>[number], collectBy: string, item: string, who: 'you' | 'the sponsor') {
  const usd = (c: number) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`;
  const Who = who === 'you' ? 'You' : 'The sponsor';
  const shipped = `which shipped on ${longDate(o.shippedAt)}`;
  if (o.state === 'invoiced') return `A match of ${usd(o.matchCents!)} for ${item}, ${shipped}, was invoiced to ${who} and is not paid yet.`;
  const verb = collectBy === 'invoice' ? 'invoiced' : 'charged';
  if (o.matchCents !== null) return `${Who} may still be ${verb} a match of ${usd(o.matchCents)} for ${item}, ${shipped}${o.state === 'awaiting_payment' ? ' (a request to pay it is open)' : ''}.`;
  const undo = o.undoable ? ` (unless ${who === 'you' ? 'the maintainer takes' : 'you take'} that ship back within its undo window)` : '';
  return `${Who} may still be ${verb} a match for ${item}, ${shipped}${undo}. It is worked out on its pledges actually collected, within ${who === 'you' ? 'your' : 'its'} cap, and may come to nothing.`;
}

/** The settings a sponsor's form offers (bounds), or null when matching is off. */
export function offerBounds(projectId: string) {
  const s = settingsFor(projectId);
  if (!s.matching) return null;
  return { minCents: s.poolMinCents, maxCents: s.poolMaxCents, perMinCents: Math.max(50, s.pledgeMinCents), perMaxCents: s.pledgeMaxCents, maxDays: s.maxDeadlineDays, ratios: MATCH_RATIOS };
}
