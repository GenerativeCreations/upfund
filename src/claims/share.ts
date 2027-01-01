/**
 * The builder's share: part of what an item's pledges collect, promised by the maintainer to whoever
 * builds it, person or agent. Upfund never holds or sends this money. It works out what is owed,
 * records what the maintainer says they paid and what the builder says they got, and shows both.
 *
 *   set       by the maintainer's passkey, with an outside reviewer named, before anyone claims the
 *             item. Nothing about it changes while someone holds the claim, or once a builder's pull
 *             request has been seen (locked()).
 *   owed      the share of what was COLLECTED, before card fees, once the item has shipped. Nothing
 *             ships or nobody pays: nothing is owed.
 *   owed to   the builder whose claimed pull request was merged, or whoever the reviewer decided for.
 *   skipped   it shipped without the builder's pull request: they ask the reviewer on the issue, and
 *             the reviewer answers there. Both are recognised by their GitHub accounts, so the
 *             maintainer can't answer for either. No answer decides nothing.
 *   paid      by hand, outside Upfund. The maintainer records it; the builder can confirm it.
 *
 * Each maintainer runs their own Upfund, so none of this can be forced. It can only be seen.
 * This module stores and reads; the commands on GitHub are in src/github/claims.ts.
 */
import { CoreError } from '../core';
import { addColumns, db, uid } from '../db';
import { liveClaims, type Claim } from './store';

db.exec(`
  CREATE TABLE IF NOT EXISTS builder_shares (
    feature_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    percent INTEGER NOT NULL,
    reviewer TEXT NOT NULL,
    set_at TEXT NOT NULL,
    paid_to TEXT,
    paid_cents INTEGER,
    paid_live INTEGER,
    paid_at TEXT,
    confirmed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_builder_shares_project ON builder_shares(project_id);
  CREATE TABLE IF NOT EXISTS builder_disputes (
    id TEXT PRIMARY KEY,
    feature_id TEXT NOT NULL,
    login TEXT NOT NULL,
    pull_number INTEGER,
    asked_at TEXT NOT NULL,
    decision TEXT,
    decided_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_builder_disputes_feature ON builder_disputes(feature_id);
`);
// The last pull request seen on a claim. `pull_number` empties when one is closed; this one doesn't,
// so closing a builder's pull request can't erase that they had one.
addColumns('claims', ['last_pull INTEGER']);

export const SHARE_MIN = 1;
export const SHARE_MAX = 100;

export interface Share {
  feature_id: string;
  project_id: string;
  percent: number;
  reviewer: string;
  set_at: string;
  paid_to: string | null;
  paid_cents: number | null;
  paid_live: number | null;
  paid_at: string | null;
  confirmed_at: string | null;
}
export type Decision = 'builder' | 'maintainer';
export interface Dispute {
  id: string;
  feature_id: string;
  login: string;
  pull_number: number | null;
  asked_at: string;
  decision: Decision | null;
  decided_at: string | null;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const marks = (xs: unknown[]) => xs.map(() => '?').join(', ');

export const shareOf = (featureId: string) => db.prepare('SELECT * FROM builder_shares WHERE feature_id = ?').get(featureId) as Share | undefined;
export const projectHasShares = (projectId: string) => Boolean(db.prepare('SELECT 1 AS x FROM builder_shares WHERE project_id = ? LIMIT 1').get(projectId));
const disputesOf = (featureId: string) => db.prepare('SELECT * FROM builder_disputes WHERE feature_id = ? ORDER BY asked_at, id').all(featureId) as unknown as Dispute[];

/** Claims made under this share by someone who didn't walk away: who it may be owed to. */
const claimsUnder = (s: Share) =>
  db.prepare("SELECT * FROM claims WHERE feature_id = ? AND claimed_at >= ? AND COALESCE(ended_reason, '') <> 'by_claimant' ORDER BY claimed_at, id").all(s.feature_id, s.set_at) as unknown as (Claim & { last_pull: number | null })[];

/** Why the share can't change now, or null: a builder is relying on it. */
export function locked(featureId: string, now = new Date()): 'claimed' | 'has_pull_request' | null {
  if (liveClaims(featureId, now).length) return 'claimed';
  const s = shareOf(featureId);
  return s && claimsUnder(s).some((c) => c.last_pull !== null) ? 'has_pull_request' : null;
}
const unlocked = (featureId: string, now: Date) => {
  const why = locked(featureId, now);
  if (why) throw new CoreError(409, 'share_locked', { reason: why, hint: 'Someone is building it, or has opened a pull request for it, on these terms. They stay as they are.' });
};
export const checkUnlocked = unlocked;

export function setShare(featureId: string, projectId: string, percent: number, reviewer: string, now: Date) {
  unlocked(featureId, now);
  db.prepare(
    `INSERT INTO builder_shares (feature_id, project_id, percent, reviewer, set_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (feature_id) DO UPDATE SET percent = excluded.percent, reviewer = excluded.reviewer, set_at = excluded.set_at`,
  ).run(featureId, projectId, percent, reviewer, now.toISOString());
}
export function removeShare(featureId: string, now: Date) {
  unlocked(featureId, now);
  db.prepare('DELETE FROM builder_shares WHERE feature_id = ?').run(featureId);
}

/** Who the share belongs to: the last builder the reviewer decided for, else whose pull request was merged. */
const payeeOf = (disputes: Dispute[], built: string | null) => [...disputes].reverse().find((d) => d.decision === 'builder')?.login ?? built;
export function payee(featureId: string): string | null {
  const s = shareOf(featureId);
  return s ? payeeOf(disputesOf(featureId), claimsUnder(s).find((c) => c.state === 'built')?.login ?? null) : null;
}
/** Whole cents, rounded down: what is left stays with the maintainer. */
export const shareCents = (collected: number, percent: number) => Math.floor((collected * percent) / 100);

export type AskRefusal = 'not_shipped' | 'not_a_builder' | 'already_theirs' | 'already_asked' | 'one_open';
/** A builder whose item shipped without their pull request asks the reviewer to decide. Once each. */
export function ask(featureId: string, login: string, o: { shipped: boolean; pullsSeen: boolean; now: Date }): { refused: AskRefusal } | { asked: Dispute; reviewer: string } {
  const s = shareOf(featureId)!;
  const mine = claimsUnder(s).filter((c) => same(c.login, login));
  const withPull = mine.find((c) => c.last_pull !== null);
  const all = disputesOf(featureId);
  if (!mine.length || (!withPull && o.pullsSeen)) return { refused: 'not_a_builder' };
  if (!o.shipped) return { refused: 'not_shipped' };
  if (same(payee(featureId) ?? '', login)) return { refused: 'already_theirs' };
  if (all.some((d) => same(d.login, login))) return { refused: 'already_asked' };
  if (all.some((d) => !d.decision)) return { refused: 'one_open' };
  const id = uid();
  db.prepare('INSERT INTO builder_disputes (id, feature_id, login, pull_number, asked_at) VALUES (?, ?, ?, ?, ?)').run(id, featureId, mine[0].login, withPull?.last_pull ?? null, o.now.toISOString());
  return { asked: disputesOf(featureId).find((d) => d.id === id)!, reviewer: s.reviewer };
}

/** The reviewer's answer to the open question. Null when it isn't theirs to answer, or none is open. */
export function decide(featureId: string, login: string, decision: Decision, now: Date): Dispute | null {
  const s = shareOf(featureId);
  const open = disputesOf(featureId).find((d) => !d.decision);
  if (!s || !open || !same(s.reviewer, login)) return null;
  db.prepare('UPDATE builder_disputes SET decision = ?, decided_at = ? WHERE id = ? AND decision IS NULL').run(decision, now.toISOString(), open.id);
  return { ...open, decision, decided_at: now.toISOString() };
}

/** What the maintainer says they have paid in all. A new amount or person needs confirming again. */
export function recordPaid(featureId: string, to: string, cents: number, live: number, now: Date) {
  const s = shareOf(featureId)!;
  const unchanged = s.paid_cents === cents && s.paid_live === live && s.paid_to !== null && same(s.paid_to, to);
  db.prepare('UPDATE builder_shares SET paid_to = ?, paid_cents = ?, paid_live = ?, paid_at = ?, confirmed_at = ? WHERE feature_id = ?').run(to, cents, live, now.toISOString(), unchanged ? s.confirmed_at : null, featureId);
}
/** The builder says the money arrived. */
export const confirmPaid = (featureId: string, login: string, now: Date) =>
  Number(db.prepare('UPDATE builder_shares SET confirmed_at = ? WHERE feature_id = ? AND LOWER(paid_to) = ? AND paid_cents > 0 AND confirmed_at IS NULL').run(now.toISOString(), featureId, login.toLowerCase()).changes) > 0;

// ─── What everyone sees ───────────────────────────────────────────────────────────────────────

export interface PublicShare {
  percent: number;
  /** The GitHub account that decides if a builder says they were skipped. */
  reviewer: string;
  /** Whose it is: their claimed pull request was merged, or the reviewer decided for them. */
  owed_to: string | null;
  /** The share of what was collected, before card fees. Null until it has shipped. */
  owed_cents: number | null;
  /** What the maintainer says they paid, by hand, and whether the builder confirmed it. */
  paid: { cents: number; at: string; confirmed: boolean } | null;
  questions: { by: string; pull: number | null; asked_at: string; decision: Decision | null }[];
}

/** The shares on these items, in two or three queries however many there are. */
export function publicShares(items: { id: string; status: string; collected_cents: number }[], live: number): Map<string, PublicShare> {
  const out = new Map<string, PublicShare>();
  if (!items.length) return out;
  const ids = items.map((i) => i.id);
  const shares = db.prepare(`SELECT * FROM builder_shares WHERE feature_id IN (${marks(ids)})`).all(...ids) as unknown as Share[];
  if (!shares.length) return out;
  const some = shares.map((s) => s.feature_id);
  const disputes = db.prepare(`SELECT * FROM builder_disputes WHERE feature_id IN (${marks(some)}) ORDER BY asked_at, id`).all(...some) as unknown as Dispute[];
  const built = db.prepare(`SELECT feature_id, login, claimed_at FROM claims WHERE state = 'built' AND feature_id IN (${marks(some)}) ORDER BY claimed_at, id`).all(...some) as { feature_id: string; login: string; claimed_at: string }[];
  for (const s of shares) {
    const it = items.find((i) => i.id === s.feature_id)!;
    const asked = disputes.filter((d) => d.feature_id === s.feature_id);
    const to = payeeOf(asked, built.find((b) => b.feature_id === s.feature_id && b.claimed_at >= s.set_at)?.login ?? null);
    const paid = s.paid_cents && s.paid_live === live && to && same(s.paid_to ?? '', to);
    out.set(s.feature_id, {
      percent: s.percent,
      reviewer: s.reviewer,
      owed_to: to,
      owed_cents: it.status === 'shipped' ? shareCents(Number(it.collected_cents), s.percent) : null,
      paid: paid ? { cents: s.paid_cents!, at: s.paid_at!, confirmed: Boolean(s.confirmed_at) } : null,
      questions: asked.map((d) => ({ by: d.login, pull: d.pull_number, asked_at: d.asked_at, decision: d.decision })),
    });
  }
  return out;
}

const usd = (c: number) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`;
/**
 * The share as plain sentences, the same on the page, the issue and the brief. Fixed words, not copy
 * the maintainer can rename: they say who is owed what. Logins, numbers and amounts only.
 */
export function shareLines(s: PublicShare, status: string): string[] {
  const lines: string[] = [];
  const open = ['roadmap', 'accepted'].includes(status);
  if (open && !s.owed_to) lines.push(`Builder’s share: whoever claims this and gets their pull request merged is owed ${s.percent}% of what the pledges collect, after card fees and refunds. The maintainer pays it by hand. If it never ships, nobody is charged and the builder isn’t paid.`, `If it ships without the builder’s pull request, @${s.reviewer} decides who the share belongs to.`);
  else if (s.owed_cents === null && s.owed_to) lines.push(`@${s.owed_to} is owed ${s.percent}% of what the pledges collect when this ships, after card fees and refunds.`);
  else if (s.owed_cents !== null && s.owed_to) {
    lines.push(
      s.owed_cents
        ? `Builder’s share: @${s.owed_to} is owed ${usd(s.owed_cents)} (${s.percent}% of what was collected), before card fees and refunds come off.`
        : `Builder’s share: @${s.owed_to} gets ${s.percent}% of what is collected. Nothing has been collected so far.`,
    );
    if (s.paid) lines.push(`The maintainer says they have paid ${usd(s.paid.cents)}. ${s.paid.confirmed ? `@${s.owed_to} confirmed it.` : `@${s.owed_to} hasn’t confirmed it yet.`}`);
    else if (s.owed_cents) lines.push('No payment recorded yet.');
  } else if (status === 'shipped' || status === 'shipping') lines.push(`Builder’s share: ${s.percent}%, owed to nobody. It shipped without a claimed pull request.`);
  for (const q of s.questions) {
    const pull = q.pull ? ` for pull request #${q.pull}` : '';
    lines.push(
      q.decision === null
        ? `@${q.by} asked @${s.reviewer} to decide whether the share is theirs${pull}. No decision yet.`
        : `@${q.by} asked for the share${pull}. @${s.reviewer} decided ${q.decision === 'builder' ? `it is theirs` : `it isn’t`}.`,
    );
  }
  return lines;
}

/** A project's shares in all, for its track record: money owed and paid, and questions asked. Null before the first. */
export function shareRecord(projectId: string, live: number, collectedSql: string) {
  const items = db.prepare(`SELECT f.id, f.status, ${collectedSql} AS collected_cents FROM features f JOIN builder_shares b ON b.feature_id = f.id WHERE f.project_id = ? AND f.status = 'shipped'`).all(projectId) as { id: string; status: string; collected_cents: number }[];
  const all = [...publicShares(items, live).values()];
  const owed = all.filter((s) => s.owed_to && s.owed_cents);
  const questions = all.flatMap((s) => s.questions);
  if (!owed.length && !questions.length) return null;
  return {
    builders_owed_cents: owed.reduce((n, s) => n + s.owed_cents!, 0),
    builders_paid_cents: owed.reduce((n, s) => n + (s.paid?.cents ?? 0), 0),
    builder_questions: questions.length,
    builder_questions_open: questions.filter((q) => !q.decision).length,
  };
}
