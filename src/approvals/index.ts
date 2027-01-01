/**
 * The approvals queue. Anything that moves money, changes what funders agreed to, or loosens the
 * anti-abuse guards is *proposed* by whoever asks (the maintainer's own admin page, or an agent's
 * triage token) and runs only when the maintainer approves it in /admin with a passkey:
 *   - the stored arguments run exactly, once (claimed by compare-and-set), after approval;
 *   - the approval is bound to their hash and to one decision, and expires after 24 hours;
 *   - the page shows the effect as it is now (recomputed), and refuses if the request changed;
 *   - nothing here is reachable with a token: deciding needs a passkey-created session plus, for
 *     the `approval` tier, a fresh passkey assertion (security C1). The `confirm` tier is a
 *     signed-in click, enforced here rather than trusted to a client (H3).
 */
import { createHash } from 'node:crypto';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { db, uid } from '../db';
import { CoreError, iso } from '../core';
import { bindingOptions, relyingParty, verifyAssertion } from './passkey';

export type Tier = 'approval' | 'confirm';

/** What an approval page shows: computed from the server's records at the moment it is shown. */
export interface Effect {
  summary: string;
  details: Record<string, unknown>;
  /** Every place money or people are sent (a ship link's domain, a support URL). Shown highlighted. */
  destinations?: string[];
}

/** An operation that waits for the maintainer. Other modules register theirs (money-ops.ts). */
export interface Approvable<A = Record<string, unknown>> {
  tier: Tier;
  /** Parse and check the input when proposed; throws a CoreError on bad input. */
  parse(input: unknown): A;
  /** Which project and request it touches (throws 404 when gone). */
  subject(args: A): { projectId: string | null; featureId?: string | null };
  /** A fingerprint of everything the approval relies on; a change after asking refuses it. */
  version(args: A): string;
  describe(args: A): Effect;
  run(args: A, now: Date): Promise<unknown> | unknown;
}

const ops = new Map<string, Approvable<never>>();
export function registerApprovable<A>(name: string, op: Approvable<A>) {
  ops.set(name, op as unknown as Approvable<never>);
}
export const approvableOps = () => [...ops.entries()].map(([name, op]) => ({ name, tier: op.tier }));
const opOf = (name: string) => {
  const op = ops.get(name) as Approvable<Record<string, unknown>> | undefined;
  if (!op) throw new CoreError(400, 'unknown_operation', { op: name });
  return op;
};

const EXPIRY_MS = 24 * 3_600_000;
const hashArgs = (op: string, args: unknown) => createHash('sha256').update(`${op}|${JSON.stringify(args)}`).digest('base64url');

interface Row {
  id: string;
  op: string;
  args: string;
  args_hash: string;
  tier: Tier;
  project_id: string | null;
  feature_id: string | null;
  subject_version: string;
  summary: string;
  requested_by: string;
  requested_kind: string | null;
  status: string;
  challenge: string | null;
  challenge_decision: string | null;
  result: string | null;
  expires_at: string;
  decided_at: string | null;
  created_at: string;
}
const row = (id: string) => db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Row | undefined;

/** The link in an approval_required answer: an id and nothing else. It signs nobody in. */
export const approvalUrl = (id: string) => `${relyingParty().origin}/admin/approve?id=${encodeURIComponent(id)}`;

/** Who is asking: the maintainer in their passkey session, or an agent's token. */
export type Requester = 'owner' | 'agent';

/**
 * Ask for an operation. It is checked now (so a bad input fails at once), stored with its
 * effect, and waits. Asking twice for the same thing returns the same pending approval; if the
 * owner asks for what an agent already asked for, it becomes the owner's (the agent can't withdraw it).
 */
export function propose(opName: string, input: unknown, requestedBy: string, now = new Date(), kind: Requester = 'owner') {
  const op = opOf(opName);
  const args = op.parse(input);
  const subject = op.subject(args);
  const hash = hashArgs(opName, args);
  const existing = db.prepare("SELECT id FROM approvals WHERE args_hash = ? AND status = 'pending' AND expires_at > ?").get(hash, iso(now)) as { id: string } | undefined;
  const id = existing?.id ?? uid();
  if (!existing) {
    db.prepare(
      `INSERT INTO approvals (id, op, args, args_hash, tier, project_id, feature_id, subject_version, summary, requested_by, requested_kind, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, opName, JSON.stringify(args), hash, op.tier, subject.projectId, subject.featureId ?? null, op.version(args), op.describe(args).summary, requestedBy.slice(0, 80), kind, iso(new Date(now.getTime() + EXPIRY_MS)), iso(now));
  } else if (kind === 'owner') db.prepare("UPDATE approvals SET requested_kind = 'owner' WHERE id = ?").run(id);
  return { status: 'approval_required' as const, approvalId: id, tier: op.tier, url: approvalUrl(id) };
}

function expire(now: Date) {
  db.prepare("UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending' AND expires_at <= ?").run(iso(now), iso(now));
}

/** An approval as the agent or the maintainer reads it. `live` is recomputed for the page. */
export function view(id: string, opts: { live?: boolean } = {}, now = new Date()) {
  expire(now);
  const r = row(id);
  if (!r) throw new CoreError(404, 'approval_not_found');
  return shape(r, opts);
}
const slugOf = (projectId: string) => (db.prepare('SELECT slug FROM projects WHERE id = ?').get(projectId) as { slug: string } | undefined)?.slug ?? null;
function shape(r: Row, opts: { live?: boolean } = {}, slug = slugOf) {
  const out = {
    id: r.id,
    op: r.op,
    tier: r.tier,
    // Which board it is about (a slug), so the maintainer's inbox can show it per project.
    project: r.project_id ? slug(r.project_id) : null,
    feature_id: r.feature_id,
    args: JSON.parse(r.args),
    status: r.status,
    summary: r.summary,
    requested_by: r.requested_by,
    requested_kind: r.requested_kind ?? 'owner',
    created_at: r.created_at,
    expires_at: r.expires_at,
    decided_at: r.decided_at,
    result: r.result ? JSON.parse(r.result) : null,
  };
  if (!opts.live || r.status !== 'pending') return out;
  const op = opOf(r.op);
  let live: (Effect & { changed_since_request: boolean }) | { error: string };
  try {
    const args = JSON.parse(r.args);
    live = { ...op.describe(args), changed_since_request: op.version(args) !== r.subject_version };
  } catch (e) {
    live = { error: e instanceof CoreError ? e.code : 'unavailable' };
  }
  return { ...out, live };
}

export function list(opts: { status?: string } = {}, now = new Date()) {
  expire(now);
  const rows = (opts.status
    ? db.prepare('SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT 200').all(opts.status)
    : db.prepare('SELECT * FROM approvals ORDER BY created_at DESC LIMIT 200').all()) as unknown as Row[];
  const slugs = new Map<string, string | null>(); // each project looked up once
  const slug = (id: string) => slugs.get(id) ?? slugs.set(id, slugOf(id)).get(id)!;
  return rows.map((r) => shape(r, {}, slug));
}

/**
 * Take a pending request back. The owner may withdraw any; an agent only one an agent asked for
 * (security N6): it can't quietly cancel what the maintainer started.
 */
export function withdraw(id: string, by: Requester, now = new Date()) {
  const current = row(id);
  if (!current) throw new CoreError(404, 'approval_not_found');
  if (by !== 'owner' && current.requested_kind !== 'agent') throw new CoreError(403, 'not_yours_to_withdraw', { hint: 'The maintainer asked for this one; only they can withdraw it.' });
  const r = db
    .prepare("UPDATE approvals SET status = 'withdrawn', decided_at = ? WHERE id = ? AND status = 'pending' AND (? = 'owner' OR requested_kind = 'agent')")
    .run(iso(now), id, by);
  if (!Number(r.changes)) throw new CoreError(409, 'not_pending');
  return view(id);
}

type Decision = 'approve' | 'reject';
const binding = (r: Row, decision: Decision) => `upfund-approval|${r.id}|${decision}|${r.op}|${r.args_hash}|${r.subject_version}`;

/**
 * WebAuthn options for deciding one approval-tier request. The challenge is stored on the row with
 * the decision it was made for, and is spent by the first attempt to use it.
 */
export async function decisionOptions(id: string, decision: Decision, now = new Date()) {
  expire(now);
  const r = row(id);
  if (!r) throw new CoreError(404, 'approval_not_found');
  if (r.status !== 'pending') throw new CoreError(409, 'not_pending', { status: r.status });
  if (r.tier !== 'approval') throw new CoreError(400, 'no_passkey_needed');
  const options = await bindingOptions(binding(r, decision));
  db.prepare("UPDATE approvals SET challenge = ?, challenge_decision = ? WHERE id = ? AND status = 'pending'").run(options.challenge, decision, id);
  return options;
}

/**
 * The maintainer's decision. The caller has already checked the passkey-created session; for the
 * approval tier this also needs the fresh assertion over this approval's challenge. On approve,
 * the stored arguments run, exactly once.
 */
export async function decide(id: string, decision: Decision, assertion: AuthenticationResponseJSON | null, now = new Date()) {
  expire(now);
  const r = row(id);
  if (!r) throw new CoreError(404, 'approval_not_found');
  if (r.status !== 'pending') throw new CoreError(409, 'not_pending', { status: r.status });
  if (r.tier === 'approval') {
    if (!assertion) throw new CoreError(401, 'passkey_required');
    // Spend the challenge first, so a replayed or raced assertion can't be used twice.
    const spent = db.prepare("UPDATE approvals SET challenge = NULL, challenge_decision = NULL WHERE id = ? AND challenge = ? AND challenge_decision = ? AND status = 'pending'").run(id, r.challenge ?? '', decision);
    if (!r.challenge || !Number(spent.changes)) throw new CoreError(400, 'challenge_unknown_or_used');
    await verifyAssertion(assertion, r.challenge);
  }
  if (decision === 'reject') {
    db.prepare("UPDATE approvals SET status = 'rejected', decided_at = ? WHERE id = ? AND status = 'pending'").run(iso(now), id);
    return view(id);
  }
  const op = opOf(r.op);
  const args = JSON.parse(r.args);
  if (op.version(args) !== r.subject_version) throw new CoreError(409, 'changed_since_request');
  if (!Number(db.prepare("UPDATE approvals SET status = 'running', decided_at = ? WHERE id = ? AND status = 'pending'").run(iso(now), id).changes)) {
    throw new CoreError(409, 'not_pending');
  }
  try {
    const result = await op.run(args, now);
    db.prepare("UPDATE approvals SET status = 'done', result = ? WHERE id = ?").run(JSON.stringify(result ?? null), id);
  } catch (e) {
    const failure = e instanceof CoreError ? { error: e.code, ...e.extra, http_status: e.status } : { error: 'internal_error', http_status: 500 };
    db.prepare("UPDATE approvals SET status = 'failed', result = ? WHERE id = ?").run(JSON.stringify(failure), id);
  }
  return view(id);
}
