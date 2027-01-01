/**
 * The operations that wait for the maintainer, as plain handlers with typed inputs. The operation
 * registry (Lane B) wraps each as a *propose* call; nothing outside this queue can run them.
 *
 *   approval (passkey)  items.accept · items.ship · items.decline · items.extend ·
 *                       items.editAccepted · funding.update · support.update · voting.update ·
 *                       holds.release
 *                       items.thankLink (a link out, but it sends people with money in mind)
 *                       items.builderShare · items.builderPaid (what a builder is promised, and was paid)
 *                       pledges.acceptCompany · pledges.recognition (company promises)
 *                       pledges.resolveStuck · pools.accept (a sponsor's match)
 *                       pools.settleWithout (a match held up by a switched-off payment method)
 *   confirm  (click)    items.retryCharges · pledges.resendPayLink · pledges.declineCompany
 *                       pools.decline · pools.end
 *
 * Undoing a ship inside its window only stops money moving, so it is not queued (see undoShip).
 */
import { createHash } from 'node:crypto';
import { db } from '../db';
import { CoreError, featureMoney, longDate, PLEDGED_STATUSES, publicUrl, towardGoal, type FundingState } from '../core';
import { LIMITS } from '../config';
import { engine, manageUrl, scheduleSettle } from '../pledges';
import { DEFAULT_FUNDING, fundingConfig, fundingOf, settingsFor, supportConfig, supportOf, thanksUrl, type FundingConfig, type SupportConfig } from '../pledges/config';
import { noticeItemEdited } from '../pledges/notices';
import { sqliteStore } from '../pledges/sqlite-store';
import { projectVoting, votingConfig } from '../votes';
import { DEFAULT_VOTING } from '../votes/config';
import { decideHolds, logDecision, type Actor } from '../votes/moderation';
import { vettedText } from '../registry/vetted';
import { registerApprovable, type Approvable, type Effect } from './index';
import { relyingParty } from './passkey';
import { companyRow } from '../pledges/company';
import { owedSentence, poolRow } from '../pledges/pools';
import { emailConfigured } from '../pledges/notices';
import { cleanText } from '../votes/text';
import { checkUnlocked, locked, payee, publicShares, recordPaid, removeShare, setShare, SHARE_MAX, SHARE_MIN, shareOf } from '../claims/share';
import { liveClaims } from '../claims/store';
import { isLogin } from '../github/names';
import { linkOfFeature, settingsOf, trackerRepo } from '../trackers/store';
import { COLLECTED_CENTS_SQL } from '../pledges/sqlite-store';

const usd = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
const str = (v: unknown, field: string, max = 200) => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw new CoreError(400, `${field}_required`);
  return v.trim();
};
const optInt = (v: unknown, field: string) => {
  if (v === undefined || v === null || v === '') return undefined;
  if (!Number.isInteger(Number(v))) throw new CoreError(400, `${field}_integer`);
  return Number(v);
};
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

function feature(id: string): FundingState & { project_id: string } {
  const f = sqliteStore.getFeature(id);
  if (!f?.project_id) throw new CoreError(404, 'feature_not_found');
  return f as FundingState & { project_id: string };
}
const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('base64url');
/** What an approval about a request relies on: its state, price, deadline, terms and text. */
const featureVersion = (id: string) => {
  const f = feature(id);
  return hash([f.status, f.goal_cents, f.deadline_at, f.terms, f.title, f.body, f.ship_url, f.hidden]);
};
const money = (featureId: string) => {
  const live = engine.liveNow();
  const pledges = sqliteStore.findPledges({ featureId });
  const m = featureMoney(pledges, live);
  const promises = pledges.filter((p) => p.livemode === live && p.collect_by === 'invoice' && p.status === 'promised');
  const accepted = promises.filter((p) => p.accepted_at);
  const f = feature(featureId);
  const terms = f.terms ?? settingsFor(f.project_id);
  return {
    ...m,
    /** On an all-or-nothing item, what a ship now would weigh against its goal (the engine's own sum), else null. */
    goal: terms.goalAllOrNothing && f.goal_cents != null ? { ...towardGoal(pledges, terms, new Date().toISOString()), cents: f.goal_cents, countsPromises: Boolean(f.terms?.goalCountsPromises) } : null,
    active: pledges.filter((p) => p.livemode === live && PLEDGED_STATUSES.includes(p.status) && p.payment_method_ref).length,
    /** Company promises this ship would invoice (accepted), and those it would release (never accepted). */
    invoices: accepted.length,
    invoices_cents: accepted.reduce((a, p) => a + p.amount_cents, 0),
    unaccepted: promises.length - accepted.length,
  };
};
/** The accepted company promises on an item (ids): part of what a ship approval relies on. */
const acceptedPromises = (featureId: string) =>
  sqliteStore
    .findPledges({ featureId, status: ['promised'] })
    .filter((p) => p.collect_by === 'invoice' && p.accepted_at)
    .map((p) => p.id)
    .sort();
/**
 * Would shipping now release everyone: the item's frozen terms are all or nothing, and it is below
 * its goal? The same sum and rule as the engine's settleShip.
 */
const belowAllOrNothing = (m: ReturnType<typeof money>) => Boolean(m.goal && m.goal.total < m.goal.cents);
/** The ship's company clause: counts and totals only, never a company's name (an agent reads it: N4). */
const invoiceClause = (m: ReturnType<typeof money>, dueDays: number) =>
  (m.invoices ? ` It also emails ${m.invoices} company invoice${m.invoices === 1 ? '' : 's'}, ${usd(m.invoices_cents)} in total, due in ${dueDays} days.` : '') +
  (m.unaccepted ? ` ${m.unaccepted} company promise${m.unaccepted === 1 ? '' : 's'} you haven't accepted ${m.unaccepted === 1 ? 'is' : 'are'} released.` : '');
const project = (slug: unknown) => {
  const p = db.prepare('SELECT id, slug FROM projects WHERE slug = ?').get(str(slug, 'project')) as { id: string; slug: string } | undefined;
  if (!p) throw new CoreError(404, 'project_not_found');
  return p;
};
const domain = (url: string) => new URL(url).hostname;
const diff = (before: Record<string, unknown>, after: Record<string, unknown>) =>
  Object.fromEntries(Object.keys(after).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])).map((k) => [k, { from: before[k], to: after[k] }]));
const onFeature = (id: string) => ({ projectId: feature(id).project_id, featureId: id });
/** Refuse at once (not after approval) when the request can't take this step in its state now. */
const inStatus = (id: string, statuses: string[], code: string) => {
  const f = feature(id);
  if (!statuses.includes(f.status)) throw new CoreError(409, code, { status: f.status });
  return id;
};

/**
 * How an approval names an item (security N4). Its summary is read by the agent that asked, so it
 * names the item by its public number, with the title only when the words are the maintainer's
 * (vetted). The item's words go in `details`, marked with their `source`: the registry returns a
 * `public` one to an agent only as `{ untrusted: … }` (approvals.get declares those paths), and the
 * passkey page labels it as written by the public.
 */
function named(id: string) {
  const f = db.prepare('SELECT number, title, body FROM features WHERE id = ?').get(id) as { number: number | null; title: string; body: string | null } | undefined;
  if (!f) throw new CoreError(404, 'feature_not_found');
  const v = vettedText(id);
  const ref = f.number ? `#${f.number}` : `item ${id}`;
  return {
    label: v ? `${ref} "${v.title}"` : ref,
    /** Spread into `details`: the words, and whose they are. */
    words: v && (v.summary !== null || !f.body) ? { source: 'maintainer' as const, title: v.title, spec: v.summary } : { source: 'public' as const, title: f.title, spec: f.body ?? null },
  };
}

// ─── Requests ─────────────────────────────────────────────────────────────────────────────────

/**
 * A stranger's request is never priced in its own words (decided: promote = adopt; security H2).
 * The maintainer's own item, one whose words they reviewed (adopted), or one already accepted may
 * be; anything else is refused here, in the queue, so no surface that proposes can skip it.
 */
function wordsVetted(id: string) {
  const f = db.prepare('SELECT source, reviewed_at, accepted_at FROM features WHERE id = ?').get(id) as
    | { source: string; reviewed_at: string | null; accepted_at: string | null }
    | undefined;
  if (!f) throw new CoreError(404, 'feature_not_found');
  if (f.source !== 'maintainer' && !f.reviewed_at && !f.accepted_at) {
    throw new CoreError(409, 'adopt_first', { hint: "Promote or adopt it with a title and summary in the maintainer's words first (items.promote / items.adopt)." });
  }
}

export interface AcceptInput {
  id: string;
  goalCents: number;
  deadlineDays?: number;
}
export const accept: Approvable<AcceptInput> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const goalCents = Math.round(Number(o.goalCents ?? Number(o.goalUsd) * 100));
    if (!Number.isFinite(goalCents) || goalCents < 100) throw new CoreError(400, 'goal_min_100_cents');
    const input = { id: inStatus(str(o.id, 'id'), ['staged', 'roadmap', 'accepted'], 'not_open'), goalCents, deadlineDays: optInt(o.deadlineDays ?? o.days, 'deadlineDays') };
    wordsVetted(input.id);
    const f = feature(input.id);
    const s = settingsFor(f.project_id);
    const days = input.deadlineDays ?? s.defaultDeadlineDays;
    if (days < s.minDeadlineDays || days > s.maxDeadlineDays) throw new CoreError(400, 'days_out_of_range', { min: s.minDeadlineDays, max: s.maxDeadlineDays });
    return input;
  },
  subject: (a) => onFeature(a.id),
  version: (a) => featureVersion(a.id),
  describe(a) {
    const f = feature(a.id);
    const s = settingsFor(f.project_id);
    const days = a.deadlineDays ?? s.defaultDeadlineDays;
    const deadline = new Date(Date.now() + days * 86_400_000).toISOString();
    const n = named(a.id);
    return {
      summary: `Accept ${n.label} at ${usd(a.goalCents)} and open it for pledges until ${longDate(deadline)} (${days} days).`,
      details: {
        ...n.words,
        status_now: f.status,
        price: usd(a.goalCents),
        deadline: longDate(deadline),
        frozen_terms: { funderCancel: s.funderCancel, deadlineExtension: s.deadlineExtension, goalAllOrNothing: s.goalAllOrNothing, goalCountsPromises: true, payLinkDays: s.payLinkDays },
        funding_mode: s.fundingMode,
      },
    };
  },
  run(a, now) {
    wordsVetted(a.id);
    const before = feature(a.id);
    const f = engine.acceptFeature(a.id, { goalCents: a.goalCents, days: a.deadlineDays, now });
    // The passkey page showed this title and spec and the maintainer approved them: that is a
    // review of these words (Lane C's marker), whoever wrote them. An earlier review is kept.
    db.prepare("UPDATE features SET reviewed_at = COALESCE(reviewed_at, ?), reviewed_by = COALESCE(reviewed_by, 'maintainer') WHERE id = ?").run(f.accepted_at!, a.id);
    if (before.status === 'staged') {
      db.prepare("UPDATE features SET promoted_at = ?, promoted_by = 'maintainer' WHERE id = ?").run(f.accepted_at!, a.id);
      logDecision({ projectId: before.project_id, featureId: a.id, subject: 'request', subjectId: a.id, action: 'promote', actor: 'maintainer', signals: { with: 'accept' }, now });
    }
    logDecision({ projectId: before.project_id, featureId: a.id, subject: 'request', subjectId: a.id, action: 'accept', actor: 'maintainer', signals: { goal_cents: a.goalCents, deadline_at: f.deadline_at }, now });
    return { feature: f };
  },
};

export interface ShipInput {
  id: string;
  url: string;
}
export const ship: Approvable<ShipInput> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const url = publicUrl(String(o.url ?? ''), LIMITS.shipUrl);
    return { id: inStatus(str(o.id, 'id'), ['accepted'], 'not_shippable'), url };
  },
  subject: (a) => onFeature(a.id),
  // The invoice count in its effect relies on which promises are accepted, and whether anyone is charged
  // at all on an all-or-nothing goal being met: a change in either makes it stale.
  version: (a) => hash([featureVersion(a.id), acceptedPromises(a.id), ...(belowAllOrNothing(money(a.id)) ? ['below_goal'] : []), skips(a.id)]),
  describe(a) {
    const f = feature(a.id);
    const m = money(a.id);
    const minutes = fundingOf(f.project_id).shipUndoMinutes;
    const late = f.deadline_at && Date.parse(f.deadline_at) < Date.now();
    const n = named(a.id);
    const dueDays = fundingOf(f.project_id).invoiceDueDays;
    const released = `nobody is charged or invoiced, and ${m.active} pledges and ${m.invoices + m.unaccepted} company promises are released`;
    return {
      summary: late
        ? `Mark ${n.label} shipped after its deadline: ${released}.`
        : belowAllOrNothing(m)
        ? `Mark ${n.label} shipped below its goal (${m.goal!.promises ? `${usd(m.goal!.cards)} pledged and ${usd(m.goal!.promises)} promised, of` : `${usd(m.goal!.cards)} of`} ${usd(m.goal!.cents)}; all or nothing): ${released}${minutes ? ` after a ${minutes}-minute undo window` : ''}.`
        : `Mark ${n.label} shipped and charge ${m.active} pledges, ${usd(m.pledged_cents)} in total, ${minutes ? `after a ${minutes}-minute undo window` : 'at once'}.${invoiceClause(m, dueDays)}${m.goal && m.goal.promises && m.goal.cards < m.goal.cents ? ` Its all-or-nothing goal of ${usd(m.goal.cents)} is reached with ${usd(m.goal.promises)} of company promises, which are not paid yet.` : ''}${skips(a.id)}`,
      details: {
        ...n.words,
        release_link: a.url,
        link_domain: domain(a.url),
        pledges: m.active,
        pledged: usd(m.pledged_cents),
        company_invoices: m.invoices,
        company_invoices_total: usd(m.invoices_cents),
        company_promises_released: m.unaccepted,
        goal: f.goal_cents ? usd(f.goal_cents) : null,
        deadline: f.deadline_at,
        undo_window_minutes: minutes,
      },
      destinations: [a.url],
    };
  },
  async run(a, now) {
    const r = await engine.shipFeature(a.id, a.url, now);
    if (r.charge_after) scheduleSettle(r.charge_after);
    logDecision({ projectId: feature(a.id).project_id, featureId: a.id, subject: 'request', subjectId: a.id, action: 'ship', actor: 'maintainer', signals: { url: a.url, charge_after: r.charge_after }, now });
    return r;
  },
};

export interface DeclineInput {
  id: string;
  reason: string | null;
}
export const decline: Approvable<DeclineInput> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const reason = typeof o.reason === 'string' && o.reason.trim() ? o.reason.trim() : null;
    if (reason && reason.length > LIMITS.declineReason) throw new CoreError(400, 'reason_too_long');
    return { id: inStatus(str(o.id, 'id'), ['roadmap', 'accepted'], 'cannot_close'), reason };
  },
  subject: (a) => onFeature(a.id),
  version: (a) => featureVersion(a.id),
  describe(a) {
    const f = feature(a.id);
    const m = money(a.id);
    const n = named(a.id);
    return { summary: `Decline ${n.label}: ${m.active} pledges (${usd(m.pledged_cents)}) are released and nobody is charged.`, details: { ...n.words, status_now: f.status, reason: a.reason, pledges: m.active } };
  },
  async run(a, now) {
    const r = await engine.closeFeature(a.id, 'declined', a.reason, now);
    logDecision({ projectId: feature(a.id).project_id, featureId: a.id, subject: 'request', subjectId: a.id, action: 'decline', actor: 'maintainer', signals: { reason: a.reason, released: r.released }, now });
    return r;
  },
};

/** What extending does to the pledges on an item: its frozen terms, as the engine reads them. */
const extensionRule = (f: FundingState & { project_id: string }) => (f.terms ?? settingsFor(f.project_id)).deadlineExtension;
export interface ExtendInput {
  id: string;
  days: number;
}
export const extend: Approvable<ExtendInput> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const days = optInt(o.days, 'days');
    if (!days || days < 1) throw new CoreError(400, 'days_required');
    const id = inStatus(str(o.id, 'id'), ['accepted'], 'not_accepted');
    if (extensionRule(feature(id)) === 'forbid') throw new CoreError(403, 'extension_not_allowed');
    return { id, days };
  },
  subject: (a) => onFeature(a.id),
  version: (a) => featureVersion(a.id),
  describe(a) {
    const f = feature(a.id);
    const m = money(a.id);
    const to = f.deadline_at ? new Date(Date.parse(f.deadline_at) + a.days * 86_400_000).toISOString() : null;
    const n = named(a.id);
    const rule = extensionRule(f);
    const effect = rule === 'release_all' ? `Its ${m.active} pledges and ${m.invoices + m.unaccepted} company promises are released: nobody who pledged so far is charged.` : `${m.active} funders are told and may cancel.`;
    return {
      summary: `Extend ${n.label} by ${a.days} days${to ? `, to ${longDate(to)}` : ''}. ${effect}`,
      details: { ...n.words, from: f.deadline_at, to, funders: m.active, rule },
    };
  },
  run: (a, now) => engine.extendDeadline(a.id, { days: a.days, manageUrl: (p) => manageUrl(relyingParty().origin, p.id), now }),
};

/**
 * Editing the text of a request funders have pledged for (security H3). The version they agreed
 * to stays frozen in its terms and on their pledge pages; the change is marked, and each is told.
 */
export interface EditAcceptedInput {
  id: string;
  title?: string;
  body?: string | null;
}
export const editAccepted: Approvable<EditAcceptedInput> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const out: EditAcceptedInput = { id: str(o.id, 'id') };
    if (o.title !== undefined) out.title = str(o.title, 'title', LIMITS.title);
    if (o.body !== undefined) {
      if (o.body !== null && (typeof o.body !== 'string' || o.body.length > LIMITS.body)) throw new CoreError(400, 'body_too_long', { max: LIMITS.body });
      out.body = typeof o.body === 'string' ? o.body.trim() || null : null;
    }
    return out;
  },
  subject: (a) => onFeature(a.id),
  version: (a) => featureVersion(a.id),
  describe(a) {
    const f = feature(a.id);
    const n = named(a.id);
    // Accepting reviewed the words, so an accepted item's text is the maintainer's; `proposed` is the proposer's.
    return {
      summary: `Edit ${n.label} after it was accepted; its ${toldOfEdit(a.id).length} funders are told, and keep the version they pledged for.`,
      details: { source: n.words.source, agreed: { title: f.terms?.title ?? f.title, spec: f.terms?.body ?? f.body ?? null }, now: { title: f.title, spec: f.body ?? null }, proposed: { title: a.title ?? f.title, spec: a.body === undefined ? (f.body ?? null) : a.body } },
    };
  },
  async run(a, now) {
    const f = feature(a.id);
    if (!['accepted', 'shipping', 'shipped'].includes(f.status)) throw new CoreError(409, 'not_accepted', { status: f.status });
    const title = a.title ?? f.title;
    db.prepare('UPDATE features SET title = ?, body = ? WHERE id = ?').run(title, a.body === undefined ? (f.body ?? null) : a.body, a.id);
    let told = 0;
    for (const p of toldOfEdit(a.id)) {
      await noticeItemEdited({ pledgeId: p.id, email: p.email, company: p.collect_by === 'invoice', amountCents: p.amount_cents, agreedTitle: f.terms?.title ?? f.title, newTitle: title, manageUrl: manageUrl(relyingParty().origin, p.id) });
      told++;
    }
    logDecision({ projectId: f.project_id, featureId: a.id, subject: 'request', subjectId: a.id, action: 'edit_after_acceptance', actor: 'maintainer', signals: { funders_told: told }, now });
    return { id: a.id, funders_told: told };
  },
};

/**
 * Who is told when an accepted item's text changes: card funders (saved or mid-checkout) and the
 * companies whose promises the maintainer accepted (each with its withdraw link). A promise not yet
 * accepted is never emailed.
 */
const toldOfEdit = (featureId: string) =>
  sqliteStore.findPledges({ featureId, status: ['pending', 'promised', ...PLEDGED_STATUSES] }).filter((p) => !p.pool_id && (p.collect_by !== 'invoice' || p.accepted_at));

/** Only a shipped item has charges to retry (refused when asked, not after the click: N4). */
export const retryCharges: Approvable<{ id: string }> = {
  tier: 'confirm',
  parse: (i) => ({ id: inStatus(str(obj(i).id, 'id'), ['shipped'], 'not_shipped') }),
  subject: (a) => onFeature(a.id),
  version: (a) => featureVersion(a.id),
  describe: (a) => {
    const n = named(a.id);
    return { summary: `Retry the charges on ${n.label} that never reached the provider (never a second charge).`, details: { ...n.words } };
  },
  run: (a, now) => engine.chargeActive(a.id, now),
};

export const resendPayLink: Approvable<{ pledgeId: string }> = {
  tier: 'confirm',
  parse(i) {
    const pledgeId = str(obj(i).pledgeId, 'pledgeId');
    if (!sqliteStore.getPledge(pledgeId)) throw new CoreError(404, 'pledge_not_found');
    return { pledgeId };
  },
  subject: (a) => onFeature(sqliteStore.getPledge(a.pledgeId)!.feature_id),
  version: (a) => hash([sqliteStore.getPledge(a.pledgeId)?.status]),
  describe: (a) => ({ summary: `Make or re-send the pay link for a pledge whose charge failed (${usd(sqliteStore.getPledge(a.pledgeId)!.amount_cents)}).`, details: {} }),
  async run(a, now) {
    const p = await engine.ensurePayLink(a.pledgeId, now);
    return p && { id: p.id, status: p.status, pay_link_url: p.pay_link_url, last_error: p.last_error };
  },
};

// ─── Settings that are money, or guard what counts ────────────────────────────────────────────

/** Pledges on a project that are still in play (saved, charging, or waiting on a pay link). */
export const liveMoney = (projectId: string) =>
  Number(
    (
      db
        .prepare(`SELECT COUNT(*) AS n FROM pledges p JOIN features f ON f.id = p.feature_id WHERE f.project_id = ? AND p.status IN ('pending', 'active', 'charging', 'action_required', 'promised', 'invoicing') AND NOT (p.collect_by = 'invoice' AND p.accepted_at IS NULL)`)
        .get(projectId) as { n: number }
    ).n,
  );

/** A misspelt setting would be approved, stored and do nothing: refused in the change (what is stored already stays readable). */
const onlyKnown = (section: string, defaults: object, changes: object) => {
  const unknown = Object.keys(changes).find((k) => !Object.hasOwn(defaults, k));
  if (unknown) throw new Error(`${section}.${unknown} (unknown setting)`);
};

export const fundingUpdate: Approvable<{ slug: string; changes: Partial<FundingConfig> }> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const p = project(o.slug);
    const changes = obj(o.changes) as Partial<FundingConfig>;
    try {
      onlyKnown('funding', DEFAULT_FUNDING, changes);
      fundingConfig({ ...fundingOf(p.id), ...changes });
    } catch (e) {
      throw new CoreError(400, 'invalid_funding_config', { field: (e as Error).message });
    }
    return { slug: p.slug, changes };
  },
  subject: (a) => ({ projectId: project(a.slug).id }),
  version: (a) => hash(fundingOf(project(a.slug).id)),
  describe(a) {
    const p = project(a.slug);
    const before = fundingOf(p.id);
    return { summary: `Change the funding settings of ${a.slug}. Requests already accepted keep the terms their funders agreed to.`, details: { changes: diff(before as never, { ...before, ...a.changes } as never) } };
  },
  run(a, now) {
    const p = project(a.slug);
    const before = fundingOf(p.id);
    const next = fundingConfig({ ...before, ...a.changes });
    const leavingPledges = (before.mode === 'pledges' || before.mode === 'both') && (next.mode === 'support' || next.mode === 'none');
    if (leavingPledges && liveMoney(p.id)) throw new CoreError(409, 'live_pledges_first', { hint: 'extend or decline each priced request first' });
    db.prepare('UPDATE projects SET funding = ? WHERE id = ?').run(JSON.stringify(next), p.id);
    logDecision({ projectId: p.id, featureId: null, subject: 'request', subjectId: p.id, action: 'funding_update', actor: 'maintainer', signals: diff(before as never, next as never), now });
    return { funding: next };
  },
};

export const supportUpdate: Approvable<{ slug: string; support: SupportConfig }> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const p = project(o.slug);
    try {
      return { slug: p.slug, support: supportConfig(o.support) };
    } catch (e) {
      throw new CoreError(400, 'invalid_support_config', { field: (e as Error).message });
    }
  },
  subject: (a) => ({ projectId: project(a.slug).id }),
  version: (a) => hash(supportOf(project(a.slug).id)),
  describe: (a): Effect => ({
    summary: a.support.url ? `Send "Support" on ${a.slug} to ${domain(a.support.url)}.` : `Turn off the Support link on ${a.slug}.`,
    details: { from: supportOf(project(a.slug).id), to: a.support },
    destinations: a.support.url ? [a.support.url] : [],
  }),
  run(a, now) {
    const p = project(a.slug);
    db.prepare('UPDATE projects SET support = ? WHERE id = ?').run(JSON.stringify(a.support), p.id);
    logDecision({ projectId: p.id, featureId: null, subject: 'request', subjectId: p.id, action: 'support_update', actor: 'maintainer', signals: a.support, now });
    return { support: a.support };
  },
};

/** The voting guards decide what counts toward promotion: loosening them is not a triage call (H3). */
export const votingUpdate: Approvable<{ slug: string; changes: Record<string, unknown> }> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const p = project(o.slug);
    const changes = obj(o.changes);
    try {
      onlyKnown('voting', DEFAULT_VOTING, changes);
      votingConfig({ ...projectVoting(p.id), ...changes });
    } catch (e) {
      throw new CoreError(400, 'invalid_voting_config', { field: (e as Error).message });
    }
    return { slug: p.slug, changes };
  },
  subject: (a) => ({ projectId: project(a.slug).id }),
  version: (a) => hash(projectVoting(project(a.slug).id)),
  describe(a) {
    const before = projectVoting(project(a.slug).id);
    return { summary: `Change the voting settings of ${a.slug} (what counts, and what gets promoted).`, details: { changes: diff(before as never, votingConfig({ ...before, ...a.changes }) as never) } };
  },
  run(a, now) {
    const p = project(a.slug);
    const next = votingConfig({ ...projectVoting(p.id), ...a.changes });
    db.prepare('UPDATE projects SET voting = ? WHERE id = ?').run(JSON.stringify(next), p.id);
    logDecision({ projectId: p.id, featureId: null, subject: 'request', subjectId: p.id, action: 'voting_update', actor: 'maintainer', signals: a.changes, now });
    return { voting: next };
  },
};

/** Releasing held votes changes what counts, and a stranger's text may be asking for it (H3). */
/** Held requests (Lane C: held for instruction-like text) release onto the public board the same way. */
type HoldKind = 'vote' | 'comment' | 'request';
/** The holds on a project now, oldest first (the same 500 the maintainer's list shows). */
const heldNow = (projectId: string, kind: HoldKind) =>
  (kind === 'request'
    ? db.prepare('SELECT id, held_reasons AS reasons FROM features WHERE project_id = ? AND held_reasons IS NOT NULL AND hidden = 0 ORDER BY created_at, id LIMIT 500').all(projectId)
    : db
        .prepare(`SELECT x.id, x.reasons FROM ${kind === 'vote' ? 'votes' : 'comments'} x JOIN features f ON f.id = x.feature_id WHERE f.project_id = ? AND x.status = 'held' ORDER BY x.created_at, x.id LIMIT 500`)
        .all(projectId)) as { id: string; reasons: string | null }[];
/** One hold's state now: what the approval relies on staying the same. */
const holdState = (kind: HoldKind, id: string) => {
  const r = (kind === 'request'
    ? db.prepare('SELECT held_reasons AS reasons, hidden AS status FROM features WHERE id = ?').get(id)
    : db.prepare(`SELECT reasons, status FROM ${kind === 'vote' ? 'votes' : 'comments'} WHERE id = ?`).get(id)) as { reasons: string | null; status: string | number } | undefined;
  return r ? [r.status, r.reasons] : null;
};

/**
 * "Release by reason" is resolved into the exact holds when it is asked for (security N5): the
 * approval names those ids, releases only them, and is refused if any of them changed since. A
 * hold that arrives after the request is never swept in by an old approval.
 */
export const holdsRelease: Approvable<{ slug: string; kind: HoldKind; ids: string[]; reason?: string }> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const p = project(o.slug);
    if (o.kind !== 'vote' && o.kind !== 'comment' && o.kind !== 'request') throw new CoreError(400, 'kind_required');
    const kind = o.kind;
    const asked = Array.isArray(o.ids) ? o.ids.map(String).slice(0, 500) : undefined;
    const reason = typeof o.reason === 'string' && o.reason ? o.reason : undefined;
    if (!asked && !reason) throw new CoreError(400, 'ids_or_reason_required');
    const ids = heldNow(p.id, kind)
      .filter((h) => (asked ? asked.includes(h.id) : (h.reasons ?? '').split(',').includes(reason!)))
      .map((h) => h.id)
      .sort();
    if (!ids.length) throw new CoreError(409, 'nothing_held', { kind, ...(reason ? { reason } : {}) });
    return { slug: p.slug, kind, ids, ...(reason && !asked ? { reason } : {}) };
  },
  subject: (a) => ({ projectId: project(a.slug).id }),
  version: (a) => hash(a.ids.map((id) => [id, holdState(a.kind, id)])),
  describe(a) {
    const still = new Set(heldNow(project(a.slug).id, a.kind).map((h) => h.id));
    const n = a.ids.filter((id) => still.has(id)).length;
    const effect = a.kind === 'vote' ? 'they will count' : a.kind === 'comment' ? 'they become public' : 'they go on the public board';
    return {
      summary: `Release ${a.ids.length} held ${a.kind}s${a.reason ? ` held for "${a.reason}"` : ''}: ${effect}. Only these ${a.ids.length}; any held later wait for another request.`,
      details: { kind: a.kind, count: a.ids.length, still_held: n, reason: a.reason ?? null, ids: a.ids },
    };
  },
  run: (a, now) => decideHolds(project(a.slug).id, a.kind, 'release', { ids: a.ids }, now),
};

/**
 * A shipped item's "thank the builder" link: the contributor's own Sponsors, Ko-fi or similar page.
 * Upfund only links out and never touches that money (promise 4), but the link sends people with
 * money in mind, like the Support link, so it waits for the passkey and the page shows where it
 * goes. An agent can propose one (say, from a pull request's author); only the maintainer's
 * approval puts it on the board, so a stranger's text never sets it (promise 11).
 */
export interface ThankLinkInput {
  id: string;
  url: string | null;
}
const THANKABLE = ['shipping', 'shipped'];
export const thankLink: Approvable<ThankLinkInput> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const id = str(o.id, 'id');
    // Taking a link off is allowed in any state (the item exists: feature() throws 404 otherwise).
    if (o.url === null || o.url === undefined || o.url === '') return { id: feature(id).id, url: null };
    let url: string;
    try {
      url = thanksUrl(o.url);
    } catch (e) {
      throw new CoreError(400, (e as Error).message, { hint: 'An https address of the builder’s own page, like https://github.com/sponsors/<name> or https://ko-fi.com/<name>.' });
    }
    return { id: inStatus(id, THANKABLE, 'not_shipped'), url };
  },
  subject: (a) => onFeature(a.id),
  version: (a) => {
    const f = db.prepare('SELECT status, thanks_url FROM features WHERE id = ?').get(a.id) as { status: string; thanks_url: string | null } | undefined;
    return hash([f?.status, f?.thanks_url]);
  },
  describe(a) {
    const n = named(a.id);
    const now = (db.prepare('SELECT thanks_url FROM features WHERE id = ?').get(a.id) as { thanks_url: string | null } | undefined)?.thanks_url ?? null;
    return a.url
      ? {
          summary: `Put a "thank the builder" link on ${n.label}: it sends people to ${domain(a.url)}. Upfund only links out; it never handles that money.`,
          details: { ...n.words, link: a.url, link_domain: domain(a.url), replaces: now },
          destinations: [a.url],
        }
      : { summary: `Take the "thank the builder" link off ${n.label}.`, details: { ...n.words, removes: now } };
  },
  run(a, now) {
    const f = feature(a.id);
    if (a.url && !THANKABLE.includes(f.status)) throw new CoreError(409, 'not_shipped', { status: f.status });
    db.prepare('UPDATE features SET thanks_url = ? WHERE id = ?').run(a.url, a.id);
    logDecision({ projectId: f.project_id, featureId: a.id, subject: 'request', subjectId: a.id, action: a.url ? 'thanks_link' : 'thanks_link_removed', actor: 'maintainer', signals: { url: a.url }, now });
    return { id: a.id, thanks_url: a.url };
  },
};

// ─── The builder's share (src/claims/share.ts) ───────────────────────────────────────────────

export interface BuilderShareInput {
  id: string;
  percent: number;
  reviewer: string | null;
}
/** A builder claims, asks and is answered on the item's public issue, so a share needs one that works. */
function needIssue(id: string) {
  const f = feature(id);
  const tr = trackerRepo(f.project_id);
  const link = linkOfFeature(id);
  const s = settingsOf(tr);
  if (!tr || tr.private || !s.sync || !s.claims || s.pulls === 'off' || !link?.labelled) {
    throw new CoreError(409, 'needs_public_issue', { hint: 'Builders claim it, and ask the reviewer, on its GitHub issue. It needs a synced issue on a public repo, with claims and pull request triage on (items.publishIssue, github.configure).' });
  }
  return tr;
}
export const builderShare: Approvable<BuilderShareInput> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const id = inStatus(str(o.id, 'id'), ['roadmap', 'accepted'], 'not_open_to_build');
    const percent = optInt(o.percent, 'percent') ?? 0;
    checkUnlocked(id, new Date());
    if (percent === 0) return { id, percent: 0, reviewer: null };
    if (percent < SHARE_MIN || percent > SHARE_MAX) throw new CoreError(400, 'percent_out_of_range', { min: SHARE_MIN, max: SHARE_MAX });
    wordsVetted(id);
    const tr = needIssue(id);
    const reviewer = (typeof o.reviewer === 'string' ? o.reviewer : '').trim().replace(/^@/, '');
    if (!reviewer) throw new CoreError(400, 'reviewer_required', { hint: 'Name someone outside the project, by GitHub username, who decides if a builder says they were skipped. Ask them first.' });
    if (!isLogin(reviewer)) throw new CoreError(400, 'bad_handle', { hint: 'A GitHub username: letters, digits and single hyphens.' });
    if (reviewer.toLowerCase() === tr.repo.split('/')[0].toLowerCase()) throw new CoreError(400, 'reviewer_is_owner', { hint: 'The repo’s owner would be deciding about themselves. Name someone outside the project.' });
    return { id, percent, reviewer };
  },
  subject: (a) => onFeature(a.id),
  version: (a) => {
    const s = shareOf(a.id);
    return hash([feature(a.id).status, s?.percent, s?.reviewer, s?.set_at, locked(a.id)]);
  },
  describe(a) {
    const n = named(a.id);
    const s = shareOf(a.id);
    const was = s ? { percent: s.percent, reviewer: s.reviewer } : null;
    if (!a.percent) return { summary: `Take the builder's share off ${n.label}: whoever builds it is promised nothing.`, details: { ...n.words, removes: was } };
    return {
      summary: `Promise ${a.percent}% of what ${n.label} collects, after card fees and refunds, to whoever claims it and gets their pull request merged. You pay them yourself: Upfund never sends it. If it ships without their pull request, @${a.reviewer} decides who the share belongs to, in public. Once someone claims it, this can't change.`,
      details: { ...n.words, percent: a.percent, reviewer: a.reviewer, replaces: was },
      destinations: [`https://github.com/${a.reviewer}`],
    };
  },
  run(a, now) {
    const f = feature(inStatus(a.id, ['roadmap', 'accepted'], 'not_open_to_build'));
    if (a.percent) setShare(a.id, f.project_id, a.percent, a.reviewer!, now);
    else removeShare(a.id, now);
    logDecision({ projectId: f.project_id, featureId: a.id, subject: 'request', subjectId: a.id, action: a.percent ? 'builder_share' : 'builder_share_removed', actor: 'maintainer', signals: { percent: a.percent, reviewer: a.reviewer }, now });
    return { id: a.id, percent: a.percent, reviewer: a.reviewer };
  },
};

export interface BuilderPaidInput {
  id: string;
  cents: number;
}
const owedOn = (id: string) => {
  const live = engine.liveNow();
  const row = db.prepare(`SELECT f.id, f.status, ${COLLECTED_CENTS_SQL(live)} AS collected_cents FROM features f WHERE f.id = ?`).get(id) as { id: string; status: string; collected_cents: number };
  return { live, share: publicShares([row], live).get(id) };
};
/** What the maintainer has paid the builder in all, outside Upfund. A record everyone sees, not a payment. */
export const builderPaid: Approvable<BuilderPaidInput> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const id = inStatus(str(o.id, 'id'), ['shipped'], 'not_shipped');
    const { share } = owedOn(id);
    if (!share) throw new CoreError(409, 'no_builder_share');
    if (!share.owed_to) throw new CoreError(409, 'owed_to_nobody', { hint: 'No claimed pull request was merged, and the reviewer hasn’t decided for a builder.' });
    const cents = optInt(o.cents, 'cents') ?? 0;
    if (cents < 1 || cents > 100_000_00) throw new CoreError(400, 'amount_out_of_range', { hint: 'The total you have sent them for this item, in dollars.' });
    return { id, cents };
  },
  subject: (a) => onFeature(a.id),
  version: (a) => {
    const s = shareOf(a.id);
    return hash([payee(a.id), s?.paid_to, s?.paid_cents, owedOn(a.id).share?.owed_cents]);
  },
  describe(a) {
    const n = named(a.id);
    const { share } = owedOn(a.id);
    return {
      summary: `Say in public that you have paid @${share?.owed_to} ${usd(a.cents)} in all for ${n.label}. Their share is ${usd(share?.owed_cents ?? 0)} before card fees. Upfund sends nothing: only approve this if you have already sent the money. They can confirm it on the issue.`,
      details: { ...n.words, builder: share?.owed_to ?? null, paid: usd(a.cents), share_before_fees: usd(share?.owed_cents ?? 0), replaces: share?.paid ? usd(share.paid.cents) : null },
    };
  },
  run(a, now) {
    const f = feature(inStatus(a.id, ['shipped'], 'not_shipped'));
    const { live, share } = owedOn(a.id);
    if (!share?.owed_to) throw new CoreError(409, 'owed_to_nobody');
    recordPaid(a.id, share.owed_to, a.cents, live, now);
    logDecision({ projectId: f.project_id, featureId: a.id, subject: 'request', subjectId: a.id, action: 'builder_paid', actor: 'maintainer', signals: { to: share.owed_to, cents: a.cents }, now });
    return { id: a.id, paid_to: share.owed_to, paid_cents: a.cents };
  },
};
/** A ship's warning: someone has a claim on a share and their pull request isn't merged. */
function skips(id: string): string {
  const s = shareOf(id);
  const c = s && liveClaims(id).find((x) => x.state === 'active');
  return c ? ` @${c.login} is building it for ${s.percent}% and their pull request isn't merged. Ship it without them and they can ask @${s.reviewer} to decide whether the share is theirs.` : '';
}

/** The leading code of a stored error ("invoice_stuck: <provider message>" → "invoice_stuck"), never the message. */
const errorCode = (e: string | null) => (e ? (/^[a-z_]+/.exec(e)?.[0] ?? 'error') : null);

// ─── Company promises (pay by invoice if it ships) ──────────────────────────────────────────

/** A company promise, or 404. Its billing details stay out of every summary and detail (N4). */
function promise(pledgeId: string) {
  const row = companyRow(pledgeId);
  if (!row) throw new CoreError(404, 'pledge_not_found');
  return row;
}
/** A company's own promise: never a sponsor's invoiced match (which only resolveStuck may touch). */
function companyPromise(pledgeId: string) {
  const row = promise(pledgeId);
  if (row.pool_id) throw new CoreError(404, 'pledge_not_found');
  return row;
}
const promiseVersion = (pledgeId: string) => {
  const r = companyRow(pledgeId);
  return hash([r?.status, r?.accepted_at, r?.amount_cents, r?.recognition_text, r?.recognition_approved, r?.email_confirmed_at]);
};
/**
 * The "funded by" name the maintainer approves: their own version (promise 11), cleaned, at most
 * 60 characters, and only for a company that asked to be named. Null shows no name.
 */
function recognitionName(raw: unknown, requested: number): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (!requested) throw new CoreError(400, 'recognition_not_requested', { hint: 'The company did not ask to be named.' });
  const c = cleanText(raw, { max: 60 });
  if (c.tooLong) throw new CoreError(400, 'recognition_too_long', { max: 60 });
  if (c.suspect.length) throw new CoreError(400, 'recognition_suspect', { suspect: c.suspect });
  return c.text || null;
}

export interface AcceptCompanyInput {
  pledgeId: string;
  /** The "funded by" name, in the maintainer's words; null shows none. Shown only once the invoice is paid. */
  recognition: string | null;
}
export const acceptCompany: Approvable<AcceptCompanyInput> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const r = companyPromise(str(o.pledgeId, 'pledgeId'));
    if (r.status !== 'promised' || r.accepted_at) throw new CoreError(409, 'not_waiting', { status: r.status, accepted: Boolean(r.accepted_at) });
    inStatus(r.feature_id, ['accepted'], 'not_accepting_pledges');
    if (emailConfigured() && !r.email_confirmed_at) throw new CoreError(409, 'email_not_confirmed', { hint: 'The company has not clicked the confirmation link sent to its billing email yet.' });
    return { pledgeId: r.id, recognition: recognitionName(o.recognition, r.recognition_requested) };
  },
  subject: (a) => onFeature(promise(a.pledgeId).feature_id),
  version: (a) => promiseVersion(a.pledgeId),
  describe(a) {
    const r = promise(a.pledgeId);
    const n = named(r.feature_id);
    // Accepting can decide who is charged: on an all-or-nothing item an accepted promise counts.
    const g = money(r.feature_id).goal;
    const counts = !g?.countsPromises ? '' : ` It counts toward the item's all-or-nothing goal: ${usd(g.total)} of ${usd(g.cents)} now, ${usd(g.total + r.amount_cents)} with it${g.total < g.cents && g.total + r.amount_cents >= g.cents ? ', so shipping would then charge the card pledges' : ''}.`;
    return {
      summary: `Accept a company's promise of ${usd(r.amount_cents)} toward ${n.label}: it shows on the board as promised, not yet paid, and is invoiced only if ${n.label} ships.${counts}${a.recognition ? ' Once the invoice is paid, the board names them as a funder, with the name you approve here.' : ''}`,
      // Counts, states and the name the maintainer approves; never the company's billing details.
      // The name sits in `company`, apart from the item's words: agents get it as untrusted data (12).
      details: { ...n.words, amount: usd(r.amount_cents), billing_email: r.email_confirmed_at ? 'confirmed by the company' : emailConfigured() ? 'not confirmed yet' : 'not checked (no email provider is set up)', company: { funded_by_name: a.recognition, shown: a.recognition ? 'after the invoice is paid' : null } },
    };
  },
  run(a, now) {
    const r = promise(a.pledgeId);
    if (a.recognition && !r.recognition_requested) throw new CoreError(400, 'recognition_not_requested');
    const p = engine.acceptCompanyPledge(a.pledgeId, now);
    db.prepare('UPDATE billing_details SET recognition_approved = ? WHERE pledge_id = ?').run(a.recognition, a.pledgeId);
    const f = feature(p.feature_id);
    logDecision({ projectId: f.project_id, featureId: f.id, subject: 'request', subjectId: f.id, action: 'company_accept', actor: 'maintainer', signals: { amount_cents: p.amount_cents, named: Boolean(a.recognition) }, now });
    return { pledge_id: p.id, status: p.status, accepted_at: p.accepted_at };
  },
};

/** Decline a company's promise: released, never invoiced. It only stops money, so a click is enough. */
export const declineCompany: Approvable<{ pledgeId: string }> = {
  tier: 'confirm',
  parse(i) {
    const r = companyPromise(str(obj(i).pledgeId, 'pledgeId'));
    if (r.status !== 'promised') throw new CoreError(409, 'not_waiting', { status: r.status });
    return { pledgeId: r.id };
  },
  subject: (a) => onFeature(promise(a.pledgeId).feature_id),
  version: (a) => promiseVersion(a.pledgeId),
  describe(a) {
    const r = promise(a.pledgeId);
    return { summary: `Decline a company's promise of ${usd(r.amount_cents)} toward ${named(r.feature_id).label}: it is released and never invoiced.`, details: { amount: usd(r.amount_cents), accepted: Boolean(r.accepted_at) } };
  },
  async run(a, now) {
    const p = await engine.declineCompanyPledge(a.pledgeId, now);
    const f = feature(p.feature_id);
    logDecision({ projectId: f.project_id, featureId: f.id, subject: 'request', subjectId: f.id, action: 'company_decline', actor: 'maintainer', signals: { amount_cents: p.amount_cents }, now });
    return { pledge_id: p.id, status: p.status };
  },
};

/** Set, change or remove a company's "funded by" name (public words: the passkey). */
export const recognition: Approvable<{ pledgeId: string; recognition: string | null }> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const r = companyPromise(str(o.pledgeId, 'pledgeId'));
    return { pledgeId: r.id, recognition: recognitionName(o.recognition, r.recognition_requested) };
  },
  subject: (a) => onFeature(promise(a.pledgeId).feature_id),
  version: (a) => promiseVersion(a.pledgeId),
  describe(a) {
    const r = promise(a.pledgeId);
    const n = named(r.feature_id);
    return a.recognition
      ? { summary: `Name a company as a funder of ${n.label} (shown once its ${usd(r.amount_cents)} invoice is paid).`, details: { ...n.words, company: { funded_by_name: a.recognition, replaces: r.recognition_approved } } }
      : { summary: `Take a company's "funded by" name off ${n.label}.`, details: { ...n.words, company: { removes: r.recognition_approved } } };
  },
  run(a, now) {
    const r = promise(a.pledgeId);
    if (a.recognition && !r.recognition_requested) throw new CoreError(400, 'recognition_not_requested');
    db.prepare('UPDATE billing_details SET recognition_approved = ? WHERE pledge_id = ?').run(a.recognition, a.pledgeId);
    const f = feature(r.feature_id);
    logDecision({ projectId: f.project_id, featureId: f.id, subject: 'request', subjectId: f.id, action: a.recognition ? 'company_named' : 'company_unnamed', actor: 'maintainer', now });
    return { pledge_id: a.pledgeId, recognition: a.recognition };
  },
};

/**
 * A promise stuck at the provider (refused too often, or stranded by a test ↔ live key switch):
 * release it (any invoice it made is withdrawn) or try again now. Money: the passkey. The billing
 * details themselves are corrected beforehand on the owner's own screen (pledges.correctBilling),
 * never carried in an approval an agent can read.
 */
export const resolveStuck: Approvable<{ pledgeId: string; action: 'release' | 'retry' }> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const r = promise(str(o.pledgeId, 'pledgeId'));
    if (o.action !== 'release' && o.action !== 'retry') throw new CoreError(400, 'action_release_or_retry');
    const shipped = feature(r.feature_id).status === 'shipped';
    if (!(r.status === 'invoicing' || (r.status === 'promised' && shipped && o.action === 'release'))) throw new CoreError(409, 'not_stuck', { status: r.status });
    // Only when no attempt can still be running (its lease has passed): refused when asked, not after.
    if (r.status === 'invoicing' && !engine.settled(sqliteStore.getPledge(r.id)!, new Date())) throw new CoreError(409, 'attempt_in_flight', { hint: 'An invoice attempt may still be running; try again in a few minutes.' });
    return { pledgeId: r.id, action: o.action };
  },
  subject: (a) => onFeature(promise(a.pledgeId).feature_id),
  version: (a) => promiseVersion(a.pledgeId),
  describe(a) {
    const r = promise(a.pledgeId);
    const n = named(r.feature_id);
    return a.action === 'release'
      ? { summary: `Release a stuck company promise of ${usd(r.amount_cents)} on ${n.label}: it stops showing as promised, and any invoice it made is withdrawn.`, details: { amount: usd(r.amount_cents), status_now: r.status, attempts: r.invoice_attempts ?? 0, invoice_made: Boolean(r.pay_link_ref) } }
      : { summary: `Try again now to invoice a stuck company promise of ${usd(r.amount_cents)} on ${n.label} (never a second invoice).`, details: { amount: usd(r.amount_cents), status_now: r.status, attempts: r.invoice_attempts ?? 0, invoice_made: Boolean(r.pay_link_ref) } };
  },
  async run(a, now) {
    const p = a.action === 'release' ? await engine.releaseStuckPromise(a.pledgeId, now) : await engine.retryStuckPromise(a.pledgeId, { now });
    const f = feature(p.feature_id);
    logDecision({ projectId: f.project_id, featureId: f.id, subject: 'request', subjectId: f.id, action: `company_${a.action}_stuck`, actor: 'maintainer', signals: { status: p.status }, now });
    // A status and a short code only: a provider's message can echo the company's own details, and
    // an agent can read this result (approvals.get).
    return { pledge_id: p.id, status: p.status, code: errorCode(p.last_error) };
  },
};

// ─── Match offers ("a match"; pools in the code) ────────────────────────────────────────────

function pool(id: string) {
  const r = poolRow(id);
  if (!r) throw new CoreError(404, 'pool_not_found');
  return r;
}
const poolVersion = (id: string) => {
  const r = poolRow(id);
  return hash([r?.status, r?.accepted_at, r?.recognition_text, r?.recognition_approved, r?.email_confirmed_at]);
};
/** "$1 for every $1, counting up to $25 of each pledge, up to $500 in all, on #3 "X" until 2 March": the terms, no names. */
function poolTerms(r: NonNullable<ReturnType<typeof poolRow>>) {
  const scope = r.feature_id ? named(r.feature_id).label : 'every item of the project open for pledges';
  return `${usd(r.ratio_pct)} for every $1, counting up to ${usd(r.per_pledge_cap_cents)} of each pledge, up to ${usd(r.cap_cents)} in all, on ${scope}, for pledges started by the end of ${longDate(r.ends_at)} (UTC) whose card is saved within an hour after that, paid by ${r.collect_by}`;
}

export const poolsAccept: Approvable<{ poolId: string; recognition: string | null }> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const r = pool(str(o.poolId, 'poolId'));
    if (r.status !== 'offered') throw new CoreError(409, 'not_waiting', { status: r.status });
    if (r.collect_by === 'invoice' && emailConfigured() && !r.email_confirmed_at) throw new CoreError(409, 'email_not_confirmed', { hint: "The sponsor has not confirmed its billing email yet." });
    return { poolId: r.id, recognition: recognitionName(o.recognition, r.recognition_text ? 1 : 0) };
  },
  subject: (a) => ({ projectId: pool(a.poolId).project_id, featureId: pool(a.poolId).feature_id }),
  version: (a) => poolVersion(a.poolId),
  describe(a) {
    const r = pool(a.poolId);
    return {
      summary: `Accept a match offer: ${poolTerms(r)}. It shows on the board, and is charged per item only on pledges actually collected after it ships.${a.recognition ? ' It names the sponsor, with the name you approve here.' : ' It says "a sponsor".'}`,
      // The name sits in `company`, apart from the item's words: agents get it as untrusted data (12).
      details: { cap: usd(r.cap_cents), ratio: `${usd(r.ratio_pct)} per $1`, per_pledge: usd(r.per_pledge_cap_cents), ends: longDate(r.ends_at), paid_by: r.collect_by, company: { funded_by_name: a.recognition } },
    };
  },
  run(a, now) {
    const r = pool(a.poolId);
    if (a.recognition && !r.recognition_text) throw new CoreError(400, 'recognition_not_requested');
    const p = engine.acceptPool(a.poolId, now);
    db.prepare('UPDATE match_pools SET recognition_approved = ? WHERE id = ?').run(a.recognition, a.poolId);
    logDecision({ projectId: r.project_id, featureId: r.feature_id, subject: 'request', subjectId: r.feature_id ?? r.project_id, action: 'match_accept', actor: 'maintainer', signals: { cap_cents: r.cap_cents, ratio_pct: r.ratio_pct, named: Boolean(a.recognition) }, now });
    return { pool_id: p.id, status: p.status };
  },
};

/** Decline an offer before it is accepted: nothing ever matched; its card is let go. A click. */
export const poolsDecline: Approvable<{ poolId: string }> = {
  tier: 'confirm',
  parse(i) {
    const r = pool(str(obj(i).poolId, 'poolId'));
    if (!['pending', 'offered'].includes(r.status)) throw new CoreError(409, 'not_waiting', { status: r.status });
    return { poolId: r.id };
  },
  subject: (a) => ({ projectId: pool(a.poolId).project_id, featureId: pool(a.poolId).feature_id }),
  version: (a) => poolVersion(a.poolId),
  describe: (a) => ({ summary: `Decline a match offer (${poolTerms(pool(a.poolId))}): it never shows and nothing is matched.`, details: {} }),
  async run(a, now) {
    const p = await engine.declinePool(a.poolId, now);
    logDecision({ projectId: p.project_id, featureId: p.feature_id, subject: 'request', subjectId: p.feature_id ?? p.project_id, action: 'match_decline', actor: 'maintainer', now });
    return { pool_id: p.id, status: p.status };
  },
};

/**
 * Stop a live match: nothing that ships from now on is matched (matches made stand, and an item that
 * already shipped is still owed its match: P4, said in the summary); funders on its open items are
 * told. A click: it only stops money.
 */
export const poolsEnd: Approvable<{ poolId: string }> = {
  tier: 'confirm',
  parse(i) {
    const r = pool(str(obj(i).poolId, 'poolId'));
    if (r.status !== 'active') throw new CoreError(409, 'not_live', { status: r.status });
    return { poolId: r.id };
  },
  subject: (a) => ({ projectId: pool(a.poolId).project_id, featureId: pool(a.poolId).feature_id }),
  version: (a) => poolVersion(a.poolId),
  describe: (a) => {
    // Items named by number (or vetted title) only: this summary is read by the agent that asked (N4).
    const r = pool(a.poolId);
    const owed = engine.poolOwed(a.poolId).map((o) => owedSentence(o, r.collect_by, named(o.featureId).label, 'the sponsor'));
    return {
      summary: `Stop a live match (${poolTerms(pool(a.poolId))}): nothing that ships from now on is matched; matches already made stand, and funders on its open items are told.${owed.length ? ` ${owed.join(' ')}` : ''}`,
      details: {},
    };
  },
  async run(a, now) {
    const p = await engine.withdrawPool(a.poolId, { maintainer: true }, now);
    logDecision({ projectId: p.project_id, featureId: p.feature_id, subject: 'request', subjectId: p.feature_id ?? p.project_id, action: 'match_stopped', actor: 'maintainer', now });
    return { pool_id: p.id, status: p.status };
  },
};

const RAIL_NAMES: Record<string, string> = { stripe: 'Stripe', paypal: 'PayPal' };
/** Pledges listed one by one in the summary itself; the details always list every one. */
const LEFT_OUT_SHOWN = 10;
const heldUp = (a: { poolId: string; id: string }) => {
  const h = engine.heldUpMatch(a.poolId, a.id);
  if (!h) throw new CoreError(409, 'match_not_held_up', { hint: 'Only a match that nothing but switched-off payment methods holds up can be settled without those pledges.' });
  return { ...h, leftOut: [...h.leftOut].sort((x, y) => x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id)) };
};
export const poolsSettleWithout: Approvable<{ poolId: string; id: string; pledgeIds: string[] }> = {
  tier: 'approval',
  parse(i) {
    const o = obj(i);
    const a = { poolId: pool(str(o.poolId, 'poolId')).id, id: feature(str(o.id, 'id')).id };
    const h = heldUp(a);
    if (!h.payable) throw new CoreError(409, 'match_rail_unavailable', { hint: "The sponsor's own payment method is switched off on this server too: nothing could be charged." });
    return { ...a, pledgeIds: h.leftOut.map((p) => p.id) };
  },
  subject: (a) => onFeature(a.id),
  version: (a) => {
    const h = engine.heldUpMatch(a.poolId, a.id);
    return hash([a.pledgeIds, h && [h.leftOut.map((p) => p.id).sort(), h.matchCents, h.withThemCents]]);
  },
  describe(a) {
    const r = pool(a.poolId);
    const n = named(a.id);
    const h = heldUp(a);
    const count = h.leftOut.length;
    const rails = [...new Set(h.leftOut.map((p) => RAIL_NAMES[p.rail] ?? p.rail))].join(' and ');
    // Named by amount, provider and pledge id: never a funder's email (an agent can read this summary).
    const words = h.leftOut.map((p) => `${usd(p.amount_cents)} by ${RAIL_NAMES[p.rail] ?? p.rail} (pledge ${p.id})`);
    const listed = words.slice(0, LEFT_OUT_SHOWN).join(', ') + (count > LEFT_OUT_SHOWN ? `, and ${count - LEFT_OUT_SHOWN} more, listed below` : '');
    const less = h.withThemCents - h.matchCents;
    const them = count === 1 ? 'it' : 'them';
    return {
      summary:
        `Settle the match on ${n.label} without ${count} pledge${count === 1 ? '' : 's'} that can't be charged because ${rails} is switched off on this server: ${listed}. ` +
        (h.matchCents ? `The sponsor is ${r.collect_by === 'invoice' ? 'invoiced' : 'charged'} ${usd(h.matchCents)} now, for the pledges already collected` : 'The sponsor is charged nothing: no collected pledge is left to match') +
        `${less > 0 ? `; with ${them} collected it would have been ${usd(h.withThemCents)}, so the match is ${usd(less)} less` : `; leaving ${them} out doesn't change the amount`}. ` +
        `This is final for this item. ${count === 1 ? 'The pledge stays' : 'The pledges stay'} as ${count === 1 ? 'it is' : 'they are'}, not charged; if ${rails} is switched on again and ${count === 1 ? 'it is' : 'they are'} collected, nothing is matched for ${them}.`,
      details: { ...n.words, match: usd(h.matchCents), match_with_them: usd(h.withThemCents), less: usd(less), paid_by: r.collect_by, left_out: words.join('; ') },
    };
  },
  async run(a, now) {
    const r = pool(a.poolId);
    const m = await engine.settleMatchWithout(a.poolId, a.id, a.pledgeIds, now);
    logDecision({ projectId: r.project_id, featureId: a.id, subject: 'request', subjectId: a.id, action: 'match_settled_without', actor: 'maintainer', signals: { match_cents: m.amount_cents, left_out: a.pledgeIds }, now });
    return { match_id: m.id, status: m.status, amount_cents: m.amount_cents, left_out: a.pledgeIds.length };
  },
};

export const MONEY_OPS = {
  'items.accept': accept,
  'items.ship': ship,
  'items.decline': decline,
  'items.extend': extend,
  'items.editAccepted': editAccepted,
  'items.retryCharges': retryCharges,
  'pledges.resendPayLink': resendPayLink,
  'funding.update': fundingUpdate,
  'support.update': supportUpdate,
  'voting.update': votingUpdate,
  'holds.release': holdsRelease,
  'items.thankLink': thankLink,
  'items.builderShare': builderShare,
  'items.builderPaid': builderPaid,
  'pledges.acceptCompany': acceptCompany,
  'pledges.declineCompany': declineCompany,
  'pledges.recognition': recognition,
  'pledges.resolveStuck': resolveStuck,
  'pools.accept': poolsAccept,
  'pools.decline': poolsDecline,
  'pools.end': poolsEnd,
  'pools.settleWithout': poolsSettleWithout,
} as const;
for (const [name, op] of Object.entries(MONEY_OPS)) registerApprovable(name, op as Approvable<never>);

/** Undo a ship inside its window. It only stops money moving, so any triage caller may. */
export function undoShip(id: string, actor: Actor, now = new Date()) {
  const f = engine.undoShip(id, now);
  logDecision({ projectId: feature(id).project_id, featureId: id, subject: 'request', subjectId: id, action: 'undo_ship', actor, now });
  return { feature: f };
}
