import { createHash } from 'node:crypto';
import { CoreError } from '../core';
import { db, uid } from '../db';
import { claimById, liveClaims, LIVE_SQL, type Claim, type EndReason } from '../claims/store';
import { ask, confirmPaid, decide, projectHasShares, shareOf, type Decision } from '../claims/share';
import { claimNotePayload, isVetted, type ClaimNote } from '../registry/vetted';
import { trustFor, trustMany } from '../trust';
import { enqueue, registerRunner } from '../trackers/outbox';
import { linkOf, linkOfFeature, settingsOf, trackerRepo, type TrackerRepo } from '../trackers/store';
import { logDecision, type Actor } from '../votes/moderation';
import { asInstallation, can, installedOn } from './app';
import { isLogin } from './names';
import { boardUrl, onClaimsHook, queueStatus } from './sync';
import { isOurs, postNote, repoPath } from './tracker';

const DAY = 86_400_000;
/** One account holds one item at most this long, over all its claims, without the maintainer. */
export const MAX_HOLD_DAYS = 60;
/** A GitHub account younger than this holds one item at a time. */
export const YOUNG_DAYS = 30;

const iso = (t: number | Date) => new Date(t).toISOString();

interface Item {
  id: string;
  project_id: string;
  number: number | null;
  status: string;
  source: string;
  hidden: number;
  merged_into: string | null;
  held_reasons: string | null;
  archived_at: string | null;
  reviewed_at: string | null;
  accepted_at: string | null;
  project_archived: string | null;
}
const itemOf = (id: string) =>
  db
    .prepare(
      `SELECT f.id, f.project_id, f.number, f.status, f.source, f.hidden, f.merged_into, f.held_reasons, f.archived_at, f.reviewed_at, f.accepted_at, p.archived_at AS project_archived
         FROM features f JOIN projects p ON p.id = f.project_id WHERE f.id = ?`,
    )
    .get(id) as Item | undefined;
const public_ = (f: Item) => !f.hidden && !f.merged_into && !f.held_reasons && !f.archived_at && !f.project_archived;
export const claimable = (f: Item) => public_(f) && ['roadmap', 'accepted'].includes(f.status) && isVetted(f);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const rules = (projectId: string) => settingsOf(trackerRepo(projectId));
/** People at a time: one on an item with a builder's share, so there is never a question of splitting it. */
const places = (f: Item) => (shareOf(f.id) ? 1 : rules(f.project_id).claimsPerItem);
const reviews = (featureId: string, login: string) => same(shareOf(featureId)?.reviewer ?? '', login);

/** Days this account has already held this item, over its earlier claims. */
function heldBefore(featureId: string, login: string): number {
  const rows = db.prepare('SELECT claimed_at, ended_at, expires_at FROM claims WHERE feature_id = ? AND LOWER(login) = ?').all(featureId, login.toLowerCase()) as { claimed_at: string; ended_at: string | null; expires_at: string }[];
  return rows.reduce((n, r) => n + Math.max(0, Date.parse(r.ended_at ?? r.expires_at) - Date.parse(r.claimed_at)), 0) / DAY;
}

export type Refusal = 'not_open' | 'taken' | 'maintainer_assigns' | 'one_at_a_time' | 'yours' | 'too_new' | 'reviewer';

/** Why this account can't take this item by itself, or null. Synchronous, so check and insert are one step. */
function refusal(f: Item, login: string, o: { young: boolean; now: Date }): Refusal | null {
  if (!claimable(f)) return 'not_open';
  const live = liveClaims(f.id, o.now);
  if (live.some((c) => same(c.login, login))) return 'yours';
  if (live.length >= places(f)) return 'taken';
  if (reviews(f.id, login)) return 'reviewer';
  if (trustFor(f.project_id, login)?.denounced) return 'maintainer_assigns';
  const last = db.prepare("SELECT ended_reason FROM claims WHERE feature_id = ? AND LOWER(login) = ? AND state = 'released' ORDER BY ended_at DESC LIMIT 1").get(f.id, login.toLowerCase()) as { ended_reason: string } | undefined;
  if (last?.ended_reason === 'revoked' || heldBefore(f.id, login) >= MAX_HOLD_DAYS) return 'maintainer_assigns';
  if (o.young && shareOf(f.id)) return 'too_new';
  if (o.young && db.prepare(`SELECT 1 AS x FROM claims c WHERE ${LIVE_SQL} AND c.state = 'active' AND LOWER(c.login) = ?`).get(iso(o.now), login.toLowerCase())) return 'one_at_a_time';
  return null;
}

/** Is the account under YOUNG_DAYS old? One GitHub can't tell us about counts as young. */
async function young(login: string, now: Date) {
  const r = await asInstallation<{ created_at?: string }>(`/users/${login}`);
  const made = Date.parse(r.status === 200 ? String(r.json?.created_at ?? '') : '');
  return !(now.getTime() - made >= YOUNG_DAYS * DAY);
}

function insert(f: Item, login: string, via: Claim['via'], o: { now: Date; days?: number; pull?: { number: number; draft: boolean; work: string | null } }) {
  const t = o.now.getTime();
  const hold = t + Math.max(0, MAX_HOLD_DAYS - (via === 'maintainer' ? 0 : heldBefore(f.id, login))) * DAY;
  const until = t + (o.days ?? rules(f.project_id).claimLeaseDays) * DAY;
  const id = uid();
  const expires = via === 'maintainer' ? until : Math.min(until, hold);
  db.prepare('INSERT INTO claims (id, project_id, feature_id, login, via, pull_number, last_pull, pull_draft, work_hash, claimed_at, expires_at, hold_until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    f.project_id,
    f.id,
    login,
    via,
    o.pull?.number ?? null,
    o.pull?.number ?? null,
    o.pull?.draft ? 1 : 0,
    o.pull?.work ?? null,
    iso(t),
    iso(expires),
    iso(Math.max(hold, expires)),
  );
  return claimById(id)!;
}

const log = (c: Claim, action: string, actor: Actor, now: Date, signals: Record<string, unknown> = {}) =>
  logDecision({ projectId: c.project_id, featureId: c.feature_id, subject: 'claim', subjectId: c.id, action, actor, signals: { login: c.login, via: c.via, ...signals }, now });

/** Say it on the item's issue, once (the outbox key), and only where Upfund already writes. */
function say(featureId: string, key: string, note: ClaimNote) {
  const link = linkOfFeature(featureId);
  const tr = link && trackerRepo(link.project_id);
  if (!link || !link.labelled || !tr || !settingsOf(tr).sync || !can('issues', 'write')) return;
  enqueue('github.claimNote', `claim:${key}`, { projectId: link.project_id, linkId: link.id, number: link.number, itemId: featureId, key, note }, { projectId: link.project_id });
}

function end(c: Claim, reason: EndReason, actor: Actor, now: Date) {
  const r = db.prepare("UPDATE claims SET state = 'released', ended_at = ?, ended_reason = ? WHERE id = ? AND state <> 'released'").run(iso(reason === 'expired' ? Math.min(now.getTime(), Date.parse(c.expires_at)) : now), reason, c.id);
  if (!Number(r.changes)) return false;
  log(c, 'claim_released', actor, now, { reason });
  // The item's own end is on its status comment already; the other ends free it, so the issue says so.
  const f = itemOf(c.feature_id);
  if (f && claimable(f) && (reason === 'expired' || reason === 'by_claimant' || reason === 'revoked')) say(c.feature_id, `${c.id}:${reason}`, { kind: reason, login: c.login });
  queueStatus(c.feature_id);
  return true;
}

// ─── In from GitHub ────────────────────────────────────────────────────────────────────────────

/** A command is a line of its own: never one quoted (`>`), indented as code, or inside a sentence. */
const COMMAND = /^\/upfund[ \t]+(claim|release|dispute|paid|decide[ \t]+(?:builder|maintainer))[ \t]*$/im;
export type Command = 'claim' | 'release' | 'dispute' | 'paid' | `decide ${Decision}`;
/** The command in a comment, with fenced code left out. */
export const commandIn = (body: unknown) => {
  const text = String(body ?? '').slice(0, 20_000).replace(/\r/g, '').replace(/^(```|~~~)[\s\S]*?(^\1|$(?![\s\S]))/gm, '');
  return (COMMAND.exec(text)?.[1].toLowerCase().replace(/\s+/g, ' ') as Command | undefined) ?? null;
};

export interface GhComment {
  id: number;
  body?: string | null;
  user?: { login?: string; type?: string } | null;
  issue_url?: string;
  updated_at?: string;
  performed_via_github_app?: { id?: number } | null;
}

/** One comment on an issue, from a webhook or a poll. Applied once, whichever comes first. */
export async function onComment(tr: TrackerRepo, number: number, c: GhComment, now = new Date()): Promise<string> {
  const what = commandIn(c.body);
  const login = String(c.user?.login ?? '');
  const aboutShare = what !== null && what !== 'claim' && what !== 'release';
  if ((!settingsOf(tr).claims && !aboutShare) || !what || !Number.isInteger(c.id) || isOurs(c) || c.user?.type === 'Bot' || !isLogin(login)) return 'ignored';
  const link = linkOf('github', tr.repo, number);
  // Taking the label off doesn't take a builder's question away.
  const f = link?.feature_id && (link.labelled || aboutShare) ? itemOf(link.feature_id) : undefined;
  if (!f || (aboutShare && !shareOf(f.id))) return 'ignored';
  // The age is asked before the claim is made, so nothing can happen between checking and claiming.
  const isYoung = what === 'claim' && claimable(f) ? await young(login, now) : false;
  if (!Number(db.prepare('INSERT INTO claim_comments (repo, comment_id, seen_at) VALUES (?, ?, ?) ON CONFLICT (repo, comment_id) DO NOTHING').run(tr.repo.toLowerCase(), String(c.id), iso(now)).changes)) return 'seen';
  expire(f.project_id, now);
  if (what !== 'claim' && what !== 'release') return onShare(tr, f, login, what, now);
  if (what === 'release') {
    const mine = liveClaims(f.id, now).find((x) => x.state === 'active' && same(x.login, login));
    if (!mine) return 'not_yours';
    end(mine, 'by_claimant', 'public', now);
    return 'released';
  }
  const no = refusal(f, login, { young: isYoung, now });
  if (no) {
    // One answer a day to the same person about the same item, however often they ask.
    const holder = no === 'taken' ? liveClaims(f.id, now)[0] : undefined;
    say(f.id, `${f.id}:${login.toLowerCase()}:${iso(now).slice(0, 10)}`, { kind: 'refused', login, reason: no, holder: holder?.login ?? null });
    return `refused:${no}`;
  }
  const made = insert(f, login, 'comment', { now });
  log(made, 'claim', 'public', now);
  say(f.id, `${made.id}:claimed`, { kind: 'claimed', login, until: made.expires_at, issue: number });
  queueStatus(f.id);
  return 'claimed';
}

/** The commands about a builder's share. Who may say each is decided by their GitHub account alone. */
function onShare(tr: TrackerRepo, f: Item, login: string, what: Exclude<Command, 'claim' | 'release'>, now: Date): string {
  const note = (action: string, signals: Record<string, unknown>) => logDecision({ projectId: f.project_id, featureId: f.id, subject: 'request', subjectId: f.id, action, actor: 'public', signals: { login, ...signals }, now });
  if (what === 'paid') {
    if (!confirmPaid(f.id, login, now)) return 'not_yours';
    note('builder_paid_confirmed', {});
    queueStatus(f.id);
    return 'confirmed';
  }
  if (what === 'dispute') {
    const r = ask(f.id, login, { shipped: ['shipping', 'shipped'].includes(f.status), pullsSeen: settingsOf(tr).pulls !== 'off', now });
    if ('refused' in r) {
      say(f.id, `${f.id}:share:${login.toLowerCase()}:${iso(now).slice(0, 10)}`, { kind: 'ask_refused', login, reason: r.refused });
      return `refused:${r.refused}`;
    }
    note('builder_asked', { pull: r.asked.pull_number });
    say(f.id, `${f.id}:share:${r.asked.id}:asked`, { kind: 'asked', login: r.asked.login, reviewer: r.reviewer, pull: r.asked.pull_number });
    queueStatus(f.id);
    return 'asked';
  }
  const d = decide(f.id, login, what === 'decide builder' ? 'builder' : 'maintainer', now);
  if (!d) return 'not_yours';
  note('builder_decided', { builder: d.login, decision: d.decision });
  say(f.id, `${f.id}:share:${d.id}:decided`, { kind: 'decided', login: d.login, reviewer: login, decision: d.decision! });
  queueStatus(f.id);
  return 'decided';
}

/** New comments on the repo's issues since the last pass (no webhooks needed, and a net under them). */
async function pollComments(tr: TrackerRepo, now: Date) {
  if (!settingsOf(tr).claims && !projectHasShares(tr.project_id)) return;
  const since = (db.prepare('SELECT claims_cursor FROM tracker_repos WHERE project_id = ?').get(tr.project_id) as { claims_cursor: string | null }).claims_cursor;
  let cursor = since ?? iso(now);
  // The first pass starts here: a command typed before claims were on is not a claim.
  for (let page = 1; since && page <= 10; page++) {
    const r = await asInstallation<GhComment[]>(`${repoPath(tr.repo)}/issues/comments?sort=updated&direction=asc&since=${encodeURIComponent(since)}&per_page=100&page=${page}`);
    const list = Array.isArray(r.json) ? r.json : [];
    for (const c of list) {
      const n = /\/issues\/(\d{1,9})$/.exec(String(c.issue_url ?? ''))?.[1];
      if (n) await onComment(tr, Number(n), c, now);
      if (typeof c.updated_at === 'string' && c.updated_at > cursor) cursor = c.updated_at;
    }
    if (list.length < 100) break;
  }
  db.prepare('UPDATE tracker_repos SET claims_cursor = ? WHERE project_id = ?').run(cursor, tr.project_id);
}

export interface PullSeen {
  number: number;
  draft: boolean;
  login: string;
  bot: boolean;
  itemId: string | null;
  /** Its changed files as GitHub lists them, when the head commit is new to Upfund; else null. */
  files: { filename: string; additions: number; deletions: number; sha?: string }[] | null;
}
/** A diff's identity: changes when the work does, not when an empty commit is pushed. */
const workHash = (files: PullSeen['files']) => (files?.length ? createHash('sha256').update(JSON.stringify(files.map((f) => [f.filename, f.additions, f.deletions, f.sha ?? '']).sort())).digest('base64url').slice(0, 22) : null);

/** An open pull request, seen by triage: it carries its author's claim, renews it, or (a draft) makes one. */
export async function onPull(tr: TrackerRepo, p: PullSeen, now = new Date()): Promise<void> {
  if (!settingsOf(tr).claims || !p.itemId || p.bot || !isLogin(p.login)) return;
  const f = itemOf(p.itemId);
  if (!f) return;
  expire(tr.project_id, now);
  const work = workHash(p.files);
  const mine = liveClaims(f.id, now).find((c) => c.state === 'active' && same(c.login, p.login));
  if (mine) {
    if (mine.pull_number !== null && mine.pull_number !== p.number) return; // its first pull request carries it
    const worked = work !== null && work !== mine.work_hash;
    const attached = mine.pull_number === null;
    const waiting = !p.draft && Boolean(shareOf(f.id)); // ready, on an item with a builder's share: the wait is the maintainer's
    const until = waiting ? Math.max(Date.parse(mine.expires_at), Date.parse(mine.hold_until)) : worked ? Math.max(Date.parse(mine.expires_at), Math.min(now.getTime() + settingsOf(tr).claimLeaseDays * DAY, Date.parse(mine.hold_until))) : Date.parse(mine.expires_at);
    if (!worked && !attached && Boolean(mine.pull_draft) === p.draft) return;
    db.prepare('UPDATE claims SET pull_number = ?, last_pull = ?, pull_draft = ?, work_hash = COALESCE(?, work_hash), expires_at = ? WHERE id = ?').run(p.number, p.number, p.draft ? 1 : 0, work, iso(until), mine.id);
    queueStatus(f.id);
    return;
  }
  // Only a draft with work in it says "I'm building this"; and one whose claim ended needs new work.
  if (!p.draft || !work) return;
  const before = db.prepare('SELECT work_hash, ended_reason FROM claims WHERE feature_id = ? AND pull_number = ? ORDER BY claimed_at DESC LIMIT 1').get(f.id, p.number) as { work_hash: string | null; ended_reason: string | null } | undefined;
  if (before && (before.ended_reason !== 'expired' || before.work_hash === work)) return;
  // Cheap checks first; the account's age costs a request.
  if (refusal(f, p.login, { young: false, now })) return;
  const isYoung = await young(p.login, now);
  if (refusal(f, p.login, { young: isYoung, now })) return;
  const made = insert(f, p.login, 'pull', { now, pull: { number: p.number, draft: true, work } });
  log(made, 'claim', 'public', now, { pull: p.number });
  queueStatus(f.id);
}

/** Leases that ran out. Safe to call anywhere: it only ends what has already ended. */
export function expire(projectId: string, now = new Date()) {
  const due = db.prepare("SELECT * FROM claims WHERE project_id = ? AND state = 'active' AND expires_at <= ?").all(projectId, iso(now)) as unknown as Claim[];
  return due.filter((c) => end(c, 'expired', 'auto', now)).length;
}

/**
 * After the pull requests were read: a claimed one that is no longer open was merged (built) or
 * closed (the lease runs on without it). Then the items that closed, and the leases that ran out.
 */
export async function settle(tr: TrackerRepo, open: number[], now = new Date()) {
  const claims = db.prepare("SELECT * FROM claims WHERE project_id = ? AND state = 'active'").all(tr.project_id) as unknown as Claim[];
  for (const c of claims) {
    if (c.pull_number !== null && !open.includes(c.pull_number) && can('pull_requests', 'read')) {
      const r = await asInstallation<{ state?: string; merged?: boolean; merged_at?: string | null }>(`${repoPath(tr.repo)}/pulls/${c.pull_number}`);
      if (r.status === 200 && (r.json?.merged || r.json?.merged_at)) {
        db.prepare("UPDATE claims SET state = 'built', pull_draft = 0 WHERE id = ? AND state = 'active'").run(c.id);
        log(c, 'claim_built', 'auto', now, { pull: c.pull_number });
        queueStatus(c.feature_id);
        continue;
      }
      if (r.status === 404 || r.json?.state === 'closed') {
        db.prepare("UPDATE claims SET pull_number = NULL, pull_draft = 0 WHERE id = ? AND state = 'active'").run(c.id);
        queueStatus(c.feature_id);
      }
    }
    const f = itemOf(c.feature_id);
    if (!f || !public_(f) || ['declined', 'expired', 'staged'].includes(f.status)) end(c, 'item_closed', 'auto', now);
    // Shipped without a merged pull request of theirs: no credit from the claim alone (M10).
    else if (f.status === 'shipped') end(c, 'not_merged', 'auto', now);
  }
  expire(tr.project_id, now);
}

onClaimsHook({ comment: onComment, poll: pollComments, settle: (tr, now) => settle(tr, openPulls(tr), now) });
/** The open pull requests triage last saw (empty when triage is off: each claimed one is then asked for). */
const openPulls = (tr: TrackerRepo) => (db.prepare("SELECT number FROM pull_triage WHERE project_id = ? AND state = 'open'").all(tr.project_id) as { number: number }[]).map((r) => r.number);

// ─── The maintainer's side ─────────────────────────────────────────────────────────────────────

const cleanLogin = (raw: string) => {
  const login = raw.trim().replace(/^@/, '');
  if (!isLogin(login)) throw new CoreError(400, 'bad_handle', { hint: 'A GitHub username: letters, digits and single hyphens.' });
  return login;
};
/** Refused early, so an agent's call never parks something that can only fail. */
export function checkAssign(featureId: string, rawLogin: string, now = new Date()) {
  const login = cleanLogin(rawLogin);
  const f = itemOf(featureId);
  if (!f) throw new CoreError(404, 'feature_not_found');
  if (!claimable(f)) throw new CoreError(409, 'not_open_to_build', { status: f.status, hint: 'Claims are for items on the roadmap in your words (adopt or accept it first).' });
  const live = liveClaims(f.id, now);
  if (live.some((c) => same(c.login, login))) throw new CoreError(409, 'already_claimed', { by: login, hint: 'Use claims.extend to give them longer.' });
  if (reviews(f.id, login)) throw new CoreError(409, 'is_reviewer', { hint: 'They decide who this item\'s builder\'s share belongs to, so they can\'t also build it.' });
  if (live.length >= places(f)) throw new CoreError(409, 'already_claimed', { by: live.map((c) => c.login), hint: 'Release the claim first (claims.release), or allow more people per item (github.configure claimsPerItem).' });
  return { f, login };
}
export const hasRoom = (featureId: string, now = new Date()) => {
  const f = itemOf(featureId);
  return Boolean(f && claimable(f) && liveClaims(f.id, now).length < places(f));
};
/** The maintainer assigns someone: no age, history or hold limit, because it is their call. */
export function assign(featureId: string, rawLogin: string, o: { days?: number; now?: Date } = {}) {
  const now = o.now ?? new Date();
  const { f, login } = checkAssign(featureId, rawLogin, now);
  expire(f.project_id, now);
  const c = insert(f, login, 'maintainer', { now, days: o.days });
  log(c, 'claim', 'maintainer', now);
  say(f.id, `${c.id}:claimed`, { kind: 'claimed', login, until: c.expires_at, issue: linkOfFeature(f.id)?.number ?? null });
  queueStatus(f.id);
  return shape(c, now);
}

export function liveClaim(id: string, now = new Date()) {
  const c = claimById(id);
  if (!c) throw new CoreError(404, 'claim_not_found');
  if (c.state === 'released' || (c.state === 'active' && c.expires_at <= iso(now))) throw new CoreError(409, 'claim_over', { reason: c.ended_reason ?? 'expired' });
  return c;
}
export function extend(id: string, days: number, actor: Actor, now = new Date()) {
  const c = liveClaim(id, now);
  if (c.state === 'built') throw new CoreError(409, 'already_built', { hint: 'Their pull request is merged; there is no lease to extend.' });
  const until = Date.parse(c.expires_at) + days * DAY;
  db.prepare('UPDATE claims SET expires_at = ?, hold_until = ? WHERE id = ?').run(iso(until), iso(Math.max(until, Date.parse(c.hold_until))), id);
  log(c, 'claim_extended', actor, now, { days });
  queueStatus(c.feature_id);
  return shape(claimById(id)!, now);
}
/** A claim the maintainer may end. Merged work on an item with a builder's share stays theirs: it is who the share is owed to. */
export function releasable(id: string, now = new Date()) {
  const c = liveClaim(id, now);
  if (c.state === 'built' && shareOf(c.feature_id)) throw new CoreError(409, 'share_owed', { to: c.login, hint: 'Their pull request was merged, so the builder\'s share on this item is theirs.' });
  return c;
}
export function release(id: string, now = new Date()) {
  const c = releasable(id, now);
  end(c, 'revoked', 'maintainer', now);
  return shape(claimById(id)!, now);
}

const shape = (c: Claim, now: Date) => shapes(c.project_id, [c], now)[0];
/** One project's claims as the maintainer and their agent read them: a fixed number of queries, however many there are. */
function shapes(projectId: string, claims: Claim[], now: Date) {
  if (!claims.length) return [];
  const ids = [...new Set(claims.map((c) => c.feature_id))];
  const items = new Map(
    (db.prepare(`SELECT id, number, status FROM features WHERE id IN (${ids.map(() => '?').join(', ')})`).all(...ids) as { id: string; number: number | null; status: string }[]).map((f) => [f.id, f]),
  );
  const p = db.prepare('SELECT slug FROM projects WHERE id = ?').get(projectId) as { slug: string };
  const tr = trackerRepo(projectId);
  const people = trustMany(projectId, claims.map((c) => c.login));
  return claims.map((c) => {
    const f = items.get(c.feature_id);
    const trust = people.get(c.login.toLowerCase());
    const lapsed = c.state === 'active' && c.expires_at <= iso(now);
    // Finished work earns a suggestion, never a vouch by itself: vouch.propose writes the line, the maintainer commits it.
    const known = Boolean(trust && ((trust.ring !== null && trust.ring <= 1) || trust.denounced));
    return {
      id: c.id,
      itemId: c.feature_id,
      itemNumber: f?.number ?? null,
      itemStatus: f?.status ?? null,
      login: c.login,
      state: lapsed ? 'released' : c.state,
      via: c.via,
      pull: c.pull_number ? { number: c.pull_number, draft: Boolean(c.pull_draft), url: tr ? `https://github.com/${tr.repo}/pull/${c.pull_number}` : null } : null,
      claimedAt: c.claimed_at,
      expiresAt: c.state === 'active' ? c.expires_at : null,
      endedAt: lapsed ? c.expires_at : c.ended_at,
      endedReason: lapsed ? 'expired' : c.ended_reason,
      suggestVouch: c.state === 'built' && !known ? { project: p.slug, handle: c.login, action: 'vouch' as const, reason: `built ${p.slug} #${f?.number ?? '?'}${c.pull_number ? ` in #${c.pull_number}` : ''}` } : null,
    };
  });
}

/** Every claim on a project (or one item), newest first. */
export function listClaims(projectId: string, o: { itemId?: string; state?: 'live' | 'all'; now?: Date } = {}) {
  const now = o.now ?? new Date();
  const args: string[] = [projectId, ...(o.itemId ? [o.itemId] : []), ...(o.state === 'all' ? [] : [iso(now)])];
  const rows = db
    .prepare(`SELECT c.* FROM claims c WHERE c.project_id = ? ${o.itemId ? 'AND c.feature_id = ?' : ''} ${o.state === 'all' ? '' : `AND ${LIVE_SQL}`} ORDER BY c.claimed_at DESC, c.id LIMIT 200`)
    .all(...args) as unknown as Claim[];
  return shapes(projectId, rows, now);
}

/**
 * Is this queued answer to a contributor's own claim (made by comment or pull request), or about one
 * the maintainer made or ended? With claims off, contributors get no answers; the maintainer's
 * assignments and releases are still said.
 */
function toContributor(key: string, n: ClaimNote) {
  if (n.kind === 'refused') return true;
  if (n.kind === 'asked' || n.kind === 'decided' || n.kind === 'ask_refused') return false; // a builder's share is settled with claims off too
  return n.kind !== 'revoked' && claimById(key.split(':')[0])?.via !== 'maintainer';
}

registerRunner('github.claimNote', {
  cost: 1,
  async run(p: { projectId: string; number: number; itemId: string; key: string; note: ClaimNote }, w) {
    const tr = trackerRepo(p.projectId);
    if (!tr || !settingsOf(tr).sync || !installedOn()) return { skipped: true };
    if (!settingsOf(tr).claims && toContributor(p.key, p.note)) return { skipped: 'claims_off' }; // turned off since it was queued
    const text = claimNotePayload(p.itemId, p.note, p.key, boardUrl(), settingsOf(tr).claims);
    if (!text) return { skipped: 'not_public' };
    return postNote(tr.repo, p.number, text, p.key, w);
  },
});
