import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { db, uid } from '../db';
import { LIMITS } from '../config';
import { CoreError, createEngine, featureMoney, iso, PLEDGED_STATUSES } from '../core';
import { railSource } from '../rails';
import { COLLECTED_CENTS_SQL, PLEDGED_CENTS_SQL, sqliteStore } from './sqlite-store';
import { outboxNotifier } from './notices';
import { settingsFor } from './config';
import { networkGroups } from '../votes/signals';

export { PLEDGED_CENTS_SQL, COLLECTED_CENTS_SQL, BACKERS_SQL, PROMISED_CENTS_SQL, PROMISED_TOWARD_GOAL_SQL, INVOICED_CENTS_SQL, PROMISED_COUNT_SQL, INVOICED_COUNT_SQL } from './sqlite-store';

/**
 * The key behind every funder's manage link. A link is an HMAC of the pledge id, so none is ever
 * stored: a database leak hands out no links (security H4). UPFUND_SECRET in production; a key
 * generated once and kept in the database in dev. Rotating it invalidates every manage link.
 */
function manageKey(): string {
  const fromEnv = process.env.UPFUND_SECRET?.trim();
  if (fromEnv) return fromEnv;
  db.prepare("INSERT INTO cache (key, value, fetched_at) VALUES ('manage_secret', ?, ?) ON CONFLICT (key) DO NOTHING").run(randomBytes(32).toString('hex'), iso(new Date()));
  return (db.prepare("SELECT value FROM cache WHERE key = 'manage_secret'").get() as { value: string }).value;
}
const manageToken = (pledgeId: string) => createHmac('sha256', manageKey()).update(`manage|${pledgeId}`).digest('base64url');
/**
 * The secret in a company's email-confirmation link: a different HMAC purpose from the manage link,
 * so the manage link shown in the browser can't confirm the email (only the inbox can). It is bound
 * to the address it was sent to: after a correction, a link sent to the old address confirms nothing.
 */
export const confirmToken = (pledgeId: string, email: string) =>
  createHmac('sha256', manageKey()).update(`confirm|${pledgeId}|${email.trim().toLowerCase()}`).digest('base64url');

export const engine = createEngine({
  store: sqliteStore,
  rails: railSource,
  settings: settingsFor,
  notifier: outboxNotifier,
  newId: uid,
  manageToken,
});

/** The funder's own page for a pledge: status, and a one-click cancel while it can be canceled. */
export const manageUrl = (base: string, pledgeId: string) => `${base}/pledge/manage?pledge=${encodeURIComponent(pledgeId)}&t=${encodeURIComponent(manageToken(pledgeId))}`;

export function addRoadmapItem(
  slug: string,
  input: {
    title: string;
    body?: string | null;
    goalCents?: number | null;
    days?: number;
    githubRepo?: string | null;
    githubIssue?: number | null;
    now?: Date;
  },
) {
  const project = db.prepare('SELECT id FROM projects WHERE slug = ?').get(slug) as { id: string } | undefined;
  if (!project) throw new CoreError(404, 'project_not_found');
  const title = input.title?.trim();
  if (!title) throw new CoreError(400, 'title_required');
  if (title.length > LIMITS.title) throw new CoreError(400, 'title_too_long', { max: LIMITS.title });
  const body = input.body?.trim() || null;
  if (body && body.length > LIMITS.body) throw new CoreError(400, 'body_too_long', { max: LIMITS.body });
  // Room for a later GitHub link: stored, not acted on.
  const repo = input.githubRepo?.trim() || null;
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new CoreError(400, 'github_repo_owner_slash_name');
  const issue = input.githubIssue == null ? null : Math.round(Number(input.githubIssue));
  if (issue !== null && !(issue > 0)) throw new CoreError(400, 'github_issue_positive_integer');

  const id = uid();
  db.prepare(
    `INSERT INTO features (id, project_id, title, body, status, source, github_repo, github_issue)
     VALUES (?, ?, ?, ?, 'roadmap', 'maintainer', ?, ?)`,
  ).run(id, project.id, title, body, repo, issue);
  if (input.goalCents != null) {
    try {
      engine.acceptFeature(id, { goalCents: input.goalCents, days: input.days, now: input.now });
    } catch (e) {
      db.prepare('DELETE FROM features WHERE id = ?').run(id); // all-or-nothing for the quick-add
      throw e;
    }
  }
  return sqliteStore.getFeature(id)!;
}

/** Does this secret belong to this pledge? (Constant-time compare.) */
export function pledgeTokenMatches(pledgeId: string, token: string): boolean {
  if (typeof token !== 'string' || !sqliteStore.getPledge(pledgeId)) return false;
  const a = Buffer.from(manageToken(pledgeId));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * What anyone holding a pledge id may see: no email, no provider ids. `agreed` is the text the
 * funder pledged for, frozen at acceptance; `edited_since` says the request was edited after it.
 */
export function publicPledge(id: string) {
  const row = db
    .prepare(
      `SELECT p.id, p.feature_id, f.title AS feature_title, f.body AS feature_body, f.terms, pr.slug AS project_slug, p.amount_cents, p.currency,
              p.status, p.collect_by, p.rail, p.livemode, p.deadline_at, p.created_at, p.activated_at, p.collected_at
         FROM pledges p JOIN features f ON f.id = p.feature_id JOIN projects pr ON pr.id = f.project_id
        WHERE p.id = ?`,
    )
    .get(id) as (Record<string, unknown> & { terms: string | null; feature_title: string; feature_body: string | null }) | undefined;
  if (!row) return undefined;
  const { terms, feature_body, ...rest } = row;
  const t = terms ? (JSON.parse(terms) as { title: string; body: string | null }) : null;
  const agreed = t ? { title: t.title, body: t.body } : { title: row.feature_title, body: feature_body };
  return { ...rest, agreed, edited_since: agreed.title !== row.feature_title || agreed.body !== feature_body };
}

/** Set by src/pledges/pools.ts (which imports this module): the audit's lines about matches. */
let poolProblemsOf: () => string[] = () => [];
export const setPoolProblems = (fn: () => string[]) => void (poolProblemsOf = fn);

/**
 * Every pledge with its provider ids, and a check that the board's SQL totals equal the core's
 * money rule (S8) and that nothing is stuck. For the maintainer: no funder manage secrets.
 */
export function audit(now = new Date()) {
  const live = engine.liveNow();
  const pledges = sqliteStore.findPledges({});
  const problems: string[] = [];
  const features = db
    .prepare(
      `SELECT f.id AS feature_id, f.title, f.status, ${PLEDGED_CENTS_SQL(live)} AS pledged_cents, ${COLLECTED_CENTS_SQL(live)} AS collected_cents
         FROM features f WHERE EXISTS (SELECT 1 FROM pledges pl WHERE pl.feature_id = f.id)`,
    )
    .all() as { feature_id: string; title: string; status: string; pledged_cents: number; collected_cents: number }[];
  const shipped = new Set(features.filter((f) => f.status === 'shipped').map((f) => f.feature_id));
  const byFeature = new Map<string, typeof pledges>();
  for (const p of pledges) {
    (byFeature.get(p.feature_id) ?? byFeature.set(p.feature_id, []).get(p.feature_id)!).push(p);
    if (PLEDGED_STATUSES.includes(p.status) && !(p.payment_method_ref && p.checkout_ref)) problems.push(`pledge ${p.id} is ${p.status} without provider ids`);
    if (p.status === 'collected' && !p.payment_ref) problems.push(`pledge ${p.id} is collected without a payment id`);
    if (p.last_error?.startsWith('paid_twice')) problems.push(`pledge ${p.id} was paid twice: ${p.last_error}`);
    // Money that arrived where it wasn't expected (a company's invoice, a card charge heard of late) is never silent.
    if (/^(paid_different_invoice|paid_after_release)/.test(p.last_error ?? '')) problems.push(`${p.collect_by === 'invoice' ? 'company promise' : 'pledge'} ${p.id}: ${p.last_error}`);
    if (p.last_error?.includes('not withdrawn here')) problems.push(`company promise ${p.id}: ${p.last_error}`);
    if (p.status === 'invoicing' && p.last_error?.startsWith('invoice_stuck')) problems.push(`company promise ${p.id} is stuck (${p.last_error}): release it or try again from the Money page`);
    if (p.status === 'collected' && p.last_error?.startsWith('partially_refunded')) {
      problems.push(`pledge ${p.id}: ${p.amount_cents} collected, ${p.last_error.split(': ')[1]} refunded since; the board shows the gross`);
    }
    if (p.status === 'active' && shipped.has(p.feature_id)) problems.push(`pledge ${p.id} is still active on a shipped request (the sweep resumes it)`);
    if (p.status === 'promised' && shipped.has(p.feature_id)) problems.push(`company promise ${p.id} is still waiting on a shipped request (the sweep invoices or releases it)`);
    if (p.status === 'invoicing' && p.charge_attempted_at && now.getTime() - Date.parse(p.charge_attempted_at) > 3_600_000) {
      problems.push(`company promise ${p.id} has been invoicing for over an hour (${p.last_error ?? 'no answer from the provider'}; use Retry charges)`);
    }
    if (p.status === 'charging' && p.charge_attempted_at && now.getTime() - Date.parse(p.charge_attempted_at) > 3_600_000) {
      problems.push(`pledge ${p.id} has been charging for over an hour (use Retry charges)`);
    }
  }
  const titles = new Map(features.map((f) => [f.feature_id, f.title]));
  for (const t of features) {
    const rule = featureMoney(byFeature.get(t.feature_id) ?? [], live);
    if (Number(t.pledged_cents) !== rule.pledged_cents) problems.push(`feature ${t.feature_id}: board pledged ${t.pledged_cents} != records ${rule.pledged_cents}`);
    if (Number(t.collected_cents) !== rule.collected_cents) problems.push(`feature ${t.feature_id}: board collected ${t.collected_cents} != records ${rule.collected_cents}`);
  }
  // Match offers: a card that couldn't be let go, a match on a pledge later refunded (never silent).
  problems.push(...poolProblemsOf());
  const safe = pledges.map((p) => ({ ...p, manage_token: undefined, feature_title: titles.get(p.feature_id) ?? '' })); // never a link secret
  return { ok: problems.length === 0, problems, livemode: live, features, pledges: safe };
}

/**
 * The maintainer sent a notice by hand. For a deadline extension, that is the moment the funder
 * has been told, so their pledge now runs to the new deadline.
 */
export function markNoticeSent(id: string) {
  if (Number(db.prepare("UPDATE pool_notices SET sent_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ? AND sent_at IS NULL").run(id).changes)) return true;
  const r = db.prepare("UPDATE notices SET sent_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ? AND sent_at IS NULL").run(id);
  if (!Number(r.changes)) return false;
  const n = db.prepare('SELECT pledge_id, kind, old_deadline, new_deadline FROM notices WHERE id = ?').get(id) as {
    pledge_id: string;
    kind: string;
    old_deadline: string | null;
    new_deadline: string | null;
  };
  if (n.kind === 'deadline_extended' && n.old_deadline && n.new_deadline) engine.applyExtension(n.pledge_id, n.old_deadline, n.new_deadline);
  return true;
}

/** Charges wait out a ship's undo window; run the sweep just after it closes (the hourly one is the backstop). */
export function scheduleSettle(chargeAfter: string) {
  const ms = Math.min(Math.max(0, Date.parse(chargeAfter) - Date.now()) + 1000, 2 ** 31 - 1);
  setTimeout(() => void engine.sweep().catch(() => {}), ms).unref();
}

/**
 * A daily cap on new checkouts per network block (security M6). Starting a pledge makes a Stripe
 * Customer and a Checkout session before anyone has typed a card, which card testers use. The
 * block is an IPv4 /24 or an IPv6 /48, kept only as an HMAC.
 */
export const PLEDGE_STARTS_PER_BLOCK_PER_DAY = 20;
/**
 * The block a pledge start is counted against: the vote guards' own grouping (an IPv4 /24 or an
 * IPv6 /48, however the address is written), never a split on `::` (security N7).
 */
export const pledgeStartBlock = (ip: string) => {
  const groups = networkGroups(ip);
  return (groups.find((g) => g.level === 'block') ?? groups[0]).id;
};
const blockOf = pledgeStartBlock;
const blockKey = (ip: string) => createHmac('sha256', manageKey()).update(`block|${blockOf(ip)}`).digest('base64url').slice(0, 22);

export function pledgeStartsLeft(ip: string, now = new Date()) {
  const n = Number(
    (db.prepare('SELECT COUNT(*) AS n FROM pledges WHERE start_network = ? AND created_at >= ?').get(blockKey(ip), iso(new Date(now.getTime() - 86_400_000))) as { n: number }).n,
  );
  return PLEDGE_STARTS_PER_BLOCK_PER_DAY - n;
}
/** The same daily cap for match offers (they also start a provider checkout), counted together with pledges. */
export function offerStartsLeft(ip: string, now = new Date()) {
  const since = iso(new Date(now.getTime() - 86_400_000));
  const n = Number((db.prepare('SELECT COUNT(*) AS n FROM match_pools WHERE start_network = ? AND created_at >= ?').get(blockKey(ip), since) as { n: number }).n);
  return pledgeStartsLeft(ip, now) - n;
}
export const markOfferStart = (poolId: string, ip: string) => db.prepare('UPDATE match_pools SET start_network = ? WHERE id = ?').run(blockKey(ip), poolId);
export const markPledgeStart = (pledgeId: string, ip: string) => db.prepare('UPDATE pledges SET start_network = ? WHERE id = ?').run(blockKey(ip), pledgeId);
