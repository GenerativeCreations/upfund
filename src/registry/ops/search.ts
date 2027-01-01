/**
 * `items.search`: one read for finding, sorting and triaging requests, on one project or across
 * all of them. The admin board, the CLI (`upfund items search`) and the MCP tool (`items_search`)
 * all call it, so the maintainer and their agent see the same views.
 *
 * One SQL statement per page (no N+1): the filters narrow `features` first; the sort key is
 * computed only for the rows that match; the per-row details (counts, money, last activity) only
 * for the page. Keyset pagination on (sort key, tie-break, created_at, id), all descending.
 *
 * Text search is parameterised `LOWER(col) LIKE ? ESCAPE '\'`, not FTS5: the node:sqlite build this
 * runs on (Node 23.1) has no fts5 module, and LIKE ports to Postgres as written. SQLite's LOWER knows
 * only A–Z, so a term's other letters are folded with REPLACE (foldedCol). Every search term
 * must match (AND), each in the title or body, the maintainer's words or the original words.
 * Stranger text comes back as untrusted data, exactly as items.list returns it.
 */
import { Type as T } from '@sinclair/typebox';
import { CoreError } from '../../core';
import { db } from '../../db';
import { BACKERS_SQL, COLLECTED_CENTS_SQL, engine, PLEDGED_CENTS_SQL, PROMISED_TOWARD_GOAL_SQL } from '../../pledges';
import { relatedMap } from '../../duplicates';
import { defineOp } from '../op';
import '../store'; // op_log, indexed below
import { isVetted, suspectOf, withheld } from '../vetted';
import { Loose, Strict } from './common';
import { itemLabels, nameKey } from '../../labels';
import { authorsOf, TRUST_K_SQL, trustMany } from '../../trust';

// Indexes for the sorts and the activity checks. Created here, beside the only query that needs
// them (the registry's own module, like store.ts), so no shared schema file changes.
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_features_project_created ON features(project_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_features_created ON features(created_at);
  CREATE INDEX IF NOT EXISTS idx_votes_feature_status_created ON votes(feature_id, status, created_at);
  CREATE INDEX IF NOT EXISTS idx_comments_feature_created ON comments(feature_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_decisions_subject ON decisions(subject_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_op_log_item ON op_log(item_id, created_at);
`);

const ITEM_STATUSES = ['staged', 'roadmap', 'accepted', 'shipping', 'shipped', 'declined', 'expired', 'merged'] as const;
export const SORTS = ['votes', 'interest', 'funded', 'newest', 'trending', 'trusted'] as const;
export type Sort = (typeof SORTS)[number];
export const Q_MAX = 200;
const MAX_TERMS = 8;
const HOURS_MAX = 24 * 3660; // ten years

// ─── Time windows: `any`, hours (`36`, `36h`), days or weeks (`7d`, `2w`), or ISO 8601 (`PT3H`, `P11D`) ──

const Window = (description: string) =>
  T.String({ maxLength: 40, pattern: '^(any|[0-9]+(\\.[0-9]+)?[hdwHDW]?|[Pp][0-9YMWDTHSymwdths.]+)$', description });

const ISO = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i;

/**
 * A window in hours, or null for `any`. Plain numbers are hours (a log-scaled slider can send
 * 3 or 264). An ISO month is 730 hours and a year 8,760 (365 × 24; 12 months = 1 year), as the
 * time-window slider counts them, so its windows and the server's agree exactly.
 */
export function windowHours(raw: string): number | null {
  const v = raw.trim();
  if (/^any$/i.test(v)) return null;
  let h: number | undefined;
  const short = /^(\d+(?:\.\d+)?)([hdw]?)$/i.exec(v);
  if (short) h = Number(short[1]) * ({ '': 1, h: 1, d: 24, w: 168 } as Record<string, number>)[short[2].toLowerCase()];
  const iso = !short && v.length > 1 && !/T$/i.test(v) ? ISO.exec(v) : null;
  if (iso) {
    const [y, mo, w, d, hh, mi, s] = iso.slice(1).map((x) => Number(x ?? 0));
    h = y * 8760 + mo * 730 + w * 168 + d * 24 + hh + mi / 60 + s / 3600;
  }
  if (h === undefined || !Number.isFinite(h) || h <= 0 || h > HOURS_MAX) throw new CoreError(400, 'bad_window', { value: raw, hint: 'Use any, a number of hours, 24h, 7d, 2w, or an ISO 8601 duration such as PT3H or P11D (up to ten years).' });
  return h;
}

/** Timestamps as the schema writes them (seconds, UTC, `Z`), so text comparison orders them. */
const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

// ─── Search terms ────────────────────────────────────────────────────────────────────────────

/**
 * Split a query into terms: words, or "quoted phrases"; lowercased, deduplicated, at most 8.
 * Nothing in it is syntax for the database (no FTS operators): `%`, `_`, `*`, quotes and the rest
 * are matched as the characters they are.
 */
export function termsOf(q: string | undefined): string[] {
  if (!q) return [];
  const out: string[] = [];
  for (const m of q.matchAll(/"([^"]*)"|(\S+)/g)) {
    const t = (m[1] ?? m[2]).trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 64);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= MAX_TERMS) break;
  }
  return out;
}
const likeOf = (t: string) => '%' + t.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
/**
 * A column in lowercase, as far as a (lowercase) term needs it: LOWER, then each of the term's
 * non-ASCII letters put in place of its capital. The letters are parameters (`args`).
 */
function foldedCol(col: string, term: string, n: number, args: Record<string, string | number>): string {
  let sql = `LOWER(${col})`;
  [...new Set(term)].forEach((ch, k) => {
    const upper = ch.toUpperCase();
    if (ch <= '\x7f' || upper === ch || [...upper].length !== 1) return; // no capital, or not one letter (ß → SS)
    ((args[`u${n}_${k}`] = upper), (args[`l${n}_${k}`] = ch));
    sql = `REPLACE(${sql}, $u${n}_${k}, $l${n}_${k})`;
  });
  return sql;
}
const TEXT_COLS = ['f.title', "COALESCE(f.body, '')", "COALESCE(f.original_title, '')", "COALESCE(f.original_body, '')"];

// ─── The op's input ──────────────────────────────────────────────────────────────────────────

const Bool = (description: string) => T.Optional(T.Boolean({ description }));
const Days = (max: number, description: string) => T.Optional(T.Integer({ minimum: 1, maximum: max, description }));

export const SearchInput = T.Object(
  {
    project: T.Optional(T.String({ pattern: '^[a-z0-9][a-z0-9-]{0,62}$', description: 'One project by slug. Omit it, or pass all, to search every project (the CLI and MCP default to this repo’s project: pass --all to search them all).' })),
    all: Bool('Search every project, ignoring project (archived projects only with includeArchived).'),
    includeArchived: Bool('With every project: include archived projects too.'),
    q: T.Optional(T.String({ maxLength: Q_MAX, description: 'Words to find in titles and bodies: the maintainer’s words and the original words. Every word must match; "quote a phrase"; #12 finds item 12. Case-insensitive; nothing is query syntax.' })),
    sort: T.Optional(
      T.Union(SORTS.map((s) => T.Literal(s)), {
        default: 'votes',
        description: 'votes: counted votes. interest: the public number. funded: money pledged, then percent of goal. newest: created most recently. trending: votes gained within `window`. trusted: requests from GitHub issues whose authors are in your circles of trust first (by their ring’s weight), then by votes. Ties go to the newer item.',
      }),
    ),
    since: T.Optional(Window('Only items created within this window: any (default), hours (36), 24h, 7d, 2w, or ISO 8601 (PT3H, P11D). Combines with every sort: sort funded + since 7d = most funded among this week’s.')),
    window: T.Optional(Window('The window for votes gained (the `gained` field, and the trending sort). Default 7d. Same forms as since.')),
    list: T.Optional(T.Union([T.Literal('community'), T.Literal('roadmap'), T.Literal('both')], { description: 'community = requests not yet on the roadmap (staged); roadmap = everything else. Default both.' })),
    status: T.Optional(T.Array(T.Union(ITEM_STATUSES.map((s) => T.Literal(s))), { minItems: 1, maxItems: ITEM_STATUSES.length, description: 'Any of these statuses.' })),
    visibility: T.Optional(T.Union([T.Literal('visible'), T.Literal('hidden'), T.Literal('all')], { description: 'hidden = hidden, merged or archived items. Default visible.' })),
    hasMoney: Bool('true: money pledged or collected; false: none.'),
    openForPledges: Bool('true: accepted and taking pledges; false: not.'),
    origin: T.Optional(T.Union([T.Literal('board'), T.Literal('github')], { description: 'Where it came from: the Upfund board, or a labelled GitHub issue.' })),
    needsReview: Bool("true: waiting for the maintainer's review: flagged at the vote threshold, or on the roadmap but not yet adopted in their words."),
    heldVotes: Bool('true: has votes held for review; false: none.'),
    deadlineWithin: Days(365, 'Priced items whose pledge deadline is within this many days (past-due ones included).'),
    fundedAtLeast: T.Optional(T.Number({ minimum: 0, maximum: 1000, description: 'Priced items funded to at least this percent of their goal (75 = almost funded).' })),
    possibleDuplicate: Bool('true: has a possible-duplicate link (keyword matching; suggestions only).'),
    awaitingPayment: Bool('true: a ship-time charge failed and its pay link is still open.'),
    quietFor: Days(3650, 'No votes, comments, pledges or edits in this many days (candidates to archive).'),
    label: T.Optional(T.Array(T.String({ minLength: 1, maxLength: 50 }), { minItems: 1, maxItems: 20, description: 'Items carrying these labels, by name (comma-separated on the command line: --label docs,cli). With labelMatch all, every one of them.' })),
    labelMatch: T.Optional(T.Union([T.Literal('any'), T.Literal('all')], { description: 'With label: any (default) or all of them.' })),
    limit: T.Optional(T.Integer({ minimum: 1, maximum: 200, default: 50 })),
    cursor: T.Optional(T.String({ maxLength: 600, description: 'The `next` value from the previous page.' })),
    histogram: Bool(
      'Also return `histogram`: the matching items over time, with every filter applied except the time window (so it shows what each window would hold). `created`: items by when they were created, measured by the sort (votes and trending: counted votes; funded: dollars pledged; newest and interest: a count of items). `votes`: counted votes by when they were cast, on the items this search matches. Buckets are hours for the last 48 hours and UTC days before that.',
    ),
  },
  Strict,
);
type Input = {
  project?: string;
  all?: boolean;
  includeArchived?: boolean;
  q?: string;
  sort?: Sort;
  since?: string;
  window?: string;
  list?: 'community' | 'roadmap' | 'both';
  status?: string[];
  visibility?: 'visible' | 'hidden' | 'all';
  hasMoney?: boolean;
  openForPledges?: boolean;
  origin?: 'board' | 'github';
  needsReview?: boolean;
  heldVotes?: boolean;
  deadlineWithin?: number;
  fundedAtLeast?: number;
  possibleDuplicate?: boolean;
  awaitingPayment?: boolean;
  quietFor?: number;
  label?: string[];
  labelMatch?: 'any' | 'all';
  limit?: number;
  cursor?: string;
  histogram?: boolean;
};

// ─── Cursor: the last row's sort values, bound to the sort it was made for ───────────────────

type Key = [number, number, string, string];
const encodeCursor = (sort: Sort, k: Key) => Buffer.from(JSON.stringify({ s: sort, k })).toString('base64url');
function decodeCursor(raw: string, sort: Sort): Key {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { s: string; k: unknown[] };
    const k = c.k;
    if (c.s === sort && Array.isArray(k) && k.length === 4 && typeof k[0] === 'number' && typeof k[1] === 'number' && typeof k[2] === 'string' && typeof k[3] === 'string') return k as Key;
  } catch {
    /* refused below */
  }
  throw new CoreError(400, 'bad_cursor', { hint: 'Pass the `next` value from a previous page with the same sort, or leave cursor out to start again.' });
}

// ─── The query ───────────────────────────────────────────────────────────────────────────────

const VISIBLE = 'f.hidden = 0 AND f.merged_into IS NULL AND f.archived_at IS NULL';
// People's counted votes. Declared agents are their own figure (agent_votes), as on the board.
const COUNTED = "v.status IN ('counted', 'released') AND v.agent_name IS NULL";

/** Items with a possible-duplicate link on these projects (Lane C's keyword tier, as the board shows it). */
function duplicateIds(projectIds: string[]): Set<string> {
  const out = new Set<string>();
  for (const pid of projectIds) for (const [id, links] of Object.entries(relatedMap(pid))) if (links.some((l) => l.relation === 'duplicate')) out.add(id);
  return out;
}

export interface SearchRow {
  [k: string]: unknown;
}

export function searchItems(i: Input, now = new Date()) {
  const sort: Sort = i.sort ?? 'votes';
  const limit = i.limit ?? 50;
  const live = engine.liveNow();
  const nowMs = now.getTime();
  const nowStamp = stamp(nowMs);
  const sinceH = windowHours(i.since ?? 'any');
  const windowH = windowHours(i.window ?? '7d');
  const windowFrom = windowH === null ? '0000' : stamp(nowMs - windowH * 3_600_000);
  const terms = termsOf(i.q);

  // Scope: one project, or every (non-archived) one.
  const everywhere = i.all === true || !i.project || i.project === 'all';
  let projectIds: string[];
  if (everywhere) {
    projectIds = (db.prepare(`SELECT id FROM projects ${i.includeArchived ? '' : 'WHERE archived_at IS NULL'}`).all() as { id: string }[]).map((r) => r.id);
  } else {
    const p = db.prepare('SELECT id FROM projects WHERE slug = ?').get(i.project!) as { id: string } | undefined;
    if (!p) throw new CoreError(404, 'project_not_found', { project: i.project });
    projectIds = [p.id];
  }

  // `base`: everything except the tab-like filters (list, status, visibility), so the facets can
  // count every tab under the same search. Named parameters keep the SQL readable.
  const args: Record<string, string | number> = { windowFrom, now: nowStamp };
  const where: string[] = [];
  if (everywhere) where.push(i.includeArchived ? '1 = 1' : 'p.archived_at IS NULL');
  else ((args.project = projectIds[0]), where.push('f.project_id = $project'));
  // The created-within window, kept apart so the histogram can leave it out.
  const sinceClause = sinceH !== null ? ((args.since = stamp(nowMs - sinceH * 3_600_000)), 'f.created_at >= $since') : null;
  if (sinceClause) where.push(sinceClause);
  terms.forEach((t, n) => {
    args[`t${n}`] = likeOf(t);
    const cols = TEXT_COLS.map((c) => `${foldedCol(c, t, n, args)} LIKE $t${n} ESCAPE '\\'`);
    const num = /^#?(\d{1,9})$/.exec(t);
    if (num) ((args[`n${n}`] = Number(num[1])), cols.push(`f.number = $n${n}`));
    where.push(`(${cols.join(' OR ')})`);
  });
  // What covers an item's goal, as the board shows it (core/model.ts: coveredCents).
  const money = `(${PLEDGED_CENTS_SQL(live)} + ${COLLECTED_CENTS_SQL(live)} + ${PROMISED_TOWARD_GOAL_SQL(live)})`;
  const yesNo = (flag: boolean | undefined, sql: string) => flag !== undefined && where.push(flag ? `(${sql})` : `NOT (${sql})`);
  yesNo(i.hasMoney, `${money} > 0`);
  yesNo(i.openForPledges, "f.status = 'accepted' AND f.goal_cents IS NOT NULL");
  yesNo(i.needsReview, "(f.status = 'staged' AND f.flagged_at IS NOT NULL) OR (f.source = 'visitor' AND f.status = 'roadmap' AND f.reviewed_at IS NULL AND f.accepted_at IS NULL)");
  yesNo(i.heldVotes, "EXISTS (SELECT 1 FROM votes v WHERE v.feature_id = f.id AND v.status = 'held')");
  yesNo(i.awaitingPayment, "EXISTS (SELECT 1 FROM pledges pl WHERE pl.feature_id = f.id AND pl.status = 'action_required' AND (pl.pay_link_due_at IS NULL OR pl.pay_link_due_at > $now))");
  const imported = "EXISTS (SELECT 1 FROM tracker_links l WHERE l.feature_id = f.id AND l.direction = 'imported')";
  if (i.origin) where.push(i.origin === 'github' ? imported : `NOT ${imported}`);
  if (i.deadlineWithin !== undefined) ((args.deadline = stamp(nowMs + i.deadlineWithin * 86_400_000)), where.push("f.status = 'accepted' AND f.deadline_at IS NOT NULL AND f.deadline_at <= $deadline"));
  if (i.fundedAtLeast !== undefined) ((args.pct = i.fundedAtLeast), where.push(`f.goal_cents > 0 AND ${money} * 100 >= $pct * f.goal_cents`));
  if (i.quietFor !== undefined) {
    args.quiet = stamp(nowMs - i.quietFor * 86_400_000);
    const cols = ['f.created_at', 'f.promoted_at', 'f.reviewed_at', 'f.flagged_at', 'f.accepted_at', 'f.shipped_at', 'f.closed_at'];
    where.push(
      [
        ...cols.map((c) => `COALESCE(${c}, '') < $quiet`),
        'NOT EXISTS (SELECT 1 FROM votes v WHERE v.feature_id = f.id AND v.created_at >= $quiet)',
        'NOT EXISTS (SELECT 1 FROM comments c WHERE c.feature_id = f.id AND c.created_at >= $quiet)',
        // A company promise the maintainer hasn't accepted moves nothing anyone else can see.
        "NOT EXISTS (SELECT 1 FROM pledges pl WHERE pl.feature_id = f.id AND pl.created_at >= $quiet AND NOT (pl.collect_by = 'invoice' AND pl.accepted_at IS NULL))",
        'NOT EXISTS (SELECT 1 FROM decisions d WHERE d.subject_id = f.id AND d.created_at >= $quiet)',
        'NOT EXISTS (SELECT 1 FROM op_log o WHERE o.item_id = f.id AND o.created_at >= $quiet)',
      ].join(' AND '),
    );
  }
  if (i.label?.length) {
    // By name, so one filter works across projects; a name no project has matches nothing.
    const keys = [...new Set(i.label.map((n) => nameKey(n.trim())))];
    const list = keys.map((k, n) => ((args[`lb${n}`] = k), `$lb${n}`)).join(', ');
    const on = `FROM item_labels il JOIN labels lb ON lb.id = il.label_id WHERE il.feature_id = f.id AND il.removed = 0 AND lb.deleted_at IS NULL AND lb.name_key IN (${list})`;
    where.push(i.labelMatch === 'all' ? `(SELECT COUNT(DISTINCT lb.name_key) ${on}) = ${keys.length}` : `EXISTS (SELECT 1 ${on})`);
  }
  if (i.possibleDuplicate !== undefined) {
    const ids = [...duplicateIds(projectIds)];
    const list = ids.length ? ids.map((id, n) => ((args[`d${n}`] = id), `$d${n}`)).join(', ') : 'NULL';
    where.push(i.possibleDuplicate ? `f.id IN (${list})` : `f.id NOT IN (${list})`);
  }

  // The tabs: which list, which statuses, and what's hidden.
  const tab: string[] = [];
  if (i.list === 'community') tab.push("f.status = 'staged'");
  if (i.list === 'roadmap') tab.push("f.status <> 'staged'");
  if (i.status?.length) tab.push(`f.status IN (${i.status.map((s, n) => ((args[`s${n}`] = s), `$s${n}`)).join(', ')})`);
  const vis = i.visibility ?? 'visible';
  if (vis === 'visible') tab.push(VISIBLE);
  if (vis === 'hidden') tab.push(`NOT (${VISIBLE})`);

  // The sort key (k1, then k2), computed only for rows that match.
  const k1 = {
    votes: `(SELECT COUNT(*) FROM votes v WHERE v.feature_id = f.id AND ${COUNTED})`,
    interest: 'f.interest_count',
    funded: money,
    newest: '0',
    trending: `(SELECT COUNT(*) FROM votes v WHERE v.feature_id = f.id AND ${COUNTED} AND v.created_at >= $windowFrom)`,
    trusted: TRUST_K_SQL,
  }[sort];
  const k2 = sort === 'funded' ? 'CASE WHEN f.goal_cents > 0 THEN (f.k1 * 10000) / f.goal_cents ELSE -1 END' : sort === 'trusted' ? `(SELECT COUNT(*) FROM votes v WHERE v.feature_id = f.id AND ${COUNTED})` : '0';

  let after = '';
  if (i.cursor) {
    const k = decodeCursor(i.cursor, sort);
    Object.assign(args, { c1: k[0], c2: k[1], c3: k[2], c4: k[3] });
    after = 'WHERE (f.k1, f.k2, f.created_at, f.id) < ($c1, $c2, $c3, $c4)';
  }
  args.limit = limit + 1;

  const sql = `
    WITH base AS MATERIALIZED (
      SELECT f.id, f.project_id, f.status, f.created_at, f.goal_cents, f.interest_count, f.hidden, f.merged_into, f.archived_at
        FROM features f JOIN projects p ON p.id = f.project_id
       WHERE ${where.length ? where.join(' AND ') : '1 = 1'}
    ),
    m AS (SELECT f.*, ${k1} AS k1 FROM base f WHERE ${tab.length ? tab.join(' AND ') : '1 = 1'}),
    ms AS (SELECT f.*, ${k2} AS k2 FROM m f),
    facets AS (
      SELECT COALESCE(SUM(CASE WHEN ${tab.length ? tab.join(' AND ') : '1 = 1'} THEN 1 ELSE 0 END), 0) AS total,
             COUNT(*) AS n_all,
             COALESCE(SUM(CASE WHEN ${VISIBLE} THEN 1 ELSE 0 END), 0) AS n_visible,
             COALESCE(SUM(CASE WHEN ${VISIBLE} AND f.status = 'staged' THEN 1 ELSE 0 END), 0) AS n_community,
             COALESCE(SUM(CASE WHEN ${VISIBLE} AND f.status = 'roadmap' THEN 1 ELSE 0 END), 0) AS n_roadmap,
             COALESCE(SUM(CASE WHEN ${VISIBLE} AND f.status IN ('accepted', 'shipping') THEN 1 ELSE 0 END), 0) AS n_funding,
             COALESCE(SUM(CASE WHEN ${VISIBLE} AND f.status IN ('shipped', 'declined', 'expired') THEN 1 ELSE 0 END), 0) AS n_done,
             COALESCE(SUM(CASE WHEN ${VISIBLE} THEN 0 ELSE 1 END), 0) AS n_hidden
        FROM base f
    ),
    page AS (SELECT f.id, f.k1, f.k2 FROM ms f ${after} ORDER BY f.k1 DESC, f.k2 DESC, f.created_at DESC, f.id DESC LIMIT $limit)
    SELECT fc.*, pg.k1, pg.k2, f.id, f.number, f.title, f.body, f.original_title, f.original_body, f.status, f.source,
           f.reviewed_at, f.accepted_at, f.flagged_at, f.held_reasons, f.suspect, f.hidden, f.merged_into, f.archived_at,
           f.goal_cents, f.deadline_at, f.created_at, f.promoted_at, f.shipped_at, f.closed_at, f.interest_count,
           p.slug AS project, p.name AS project_name,
           (SELECT COUNT(*) FROM votes v WHERE v.feature_id = f.id AND ${COUNTED}) AS votes,
           (SELECT COUNT(*) FROM votes v WHERE v.feature_id = f.id AND ${COUNTED} AND v.created_at >= $windowFrom) AS gained,
           (SELECT COUNT(*) FROM votes v WHERE v.feature_id = f.id AND v.status = 'held' AND v.agent_name IS NULL) AS held_votes,
           (SELECT COUNT(*) FROM votes v WHERE v.feature_id = f.id AND v.agent_name IS NOT NULL) AS agent_votes,
           (SELECT MAX(v.created_at) FROM votes v WHERE v.feature_id = f.id) AS last_vote_at,
           (SELECT COUNT(*) FROM comments c WHERE c.feature_id = f.id AND c.status = 'visible') AS comments,
           (SELECT MAX(c.created_at) FROM comments c WHERE c.feature_id = f.id) AS last_comment_at,
           (SELECT MAX(pl.created_at) FROM pledges pl WHERE pl.feature_id = f.id AND NOT (pl.collect_by = 'invoice' AND pl.accepted_at IS NULL)) AS last_pledge_at,
           (SELECT MAX(d.created_at) FROM decisions d WHERE d.subject_id = f.id) AS last_decision_at,
           (SELECT MAX(o.created_at) FROM op_log o WHERE o.item_id = f.id) AS last_edit_at,
           ${PLEDGED_CENTS_SQL(live)} AS pledged_cents, ${COLLECTED_CENTS_SQL(live)} AS collected_cents, ${money} AS covered_cents, ${BACKERS_SQL(live)} AS backers,
           (SELECT COUNT(*) FROM pledges pl WHERE pl.feature_id = f.id AND pl.status = 'action_required' AND (pl.pay_link_due_at IS NULL OR pl.pay_link_due_at > $now)) AS awaiting_payment,
           CASE WHEN ${imported} THEN 'github' ELSE 'board' END AS origin
      FROM facets fc
      LEFT JOIN page pg ON 1 = 1
      LEFT JOIN features f ON f.id = pg.id
      LEFT JOIN projects p ON p.id = f.project_id
     ORDER BY pg.k1 DESC, pg.k2 DESC, f.created_at DESC, f.id DESC`;

  const rows = db.prepare(sql).all(args as never) as Record<string, unknown>[];
  const head = rows[0] ?? {};
  const hits = rows.filter((r) => r.id != null);
  const more = hits.length > limit;
  const pageRows = hits.slice(0, limit);
  const dupes = i.possibleDuplicate === true ? null : undefined;
  const last = pageRows[pageRows.length - 1];

  const histogram = i.histogram ? histogramOf(sort, where, sinceClause, tab, args, money, nowMs) : undefined;

  const labels = itemLabels(pageRows.map((r) => String(r.id)));
  const trusted = trustOfRows(pageRows.map((r) => String(r.id)));
  return {
    ...(histogram ? { histogram } : {}),
    items: pageRows.map((r) => ({ ...shape(r, terms, dupes), labels: labels.get(String(r.id)) ?? [], ...(trusted.get(String(r.id)) ?? {}) })),
    total: Number(head.total ?? 0),
    facets: {
      all: Number(head.n_visible ?? 0),
      community: Number(head.n_community ?? 0),
      roadmap: Number(head.n_roadmap ?? 0),
      funding: Number(head.n_funding ?? 0),
      done: Number(head.n_done ?? 0),
      hidden: Number(head.n_hidden ?? 0),
    },
    next: more && last ? encodeCursor(sort, [Number(last.k1), Number(last.k2), String(last.created_at), String(last.id)]) : null,
    terms,
    view: {
      scope: everywhere ? 'all' : i.project,
      sort,
      since: i.since ?? 'any',
      window: i.window ?? '7d',
      windowFrom: windowH === null ? null : windowFrom,
      createdFrom: sinceH === null ? null : String(args.since),
      ...(i.label?.length ? { label: i.label, labelMatch: i.labelMatch ?? 'any' } : {}),
    },
  };
}

// ─── The histogram: what each time window would hold ─────────────────────────────────────────

export interface Bucket {
  /** The bucket's start (UTC). */
  at: string;
  /** 1 (an hour, within the last 48) or 24 (a UTC day). */
  hours: number;
  value: number;
}
export type HistogramUnit = 'count' | 'votes' | 'currency';

/** Hours for the last 48 hours, UTC days before that, summed; oldest first. */
function bucketed(rows: { at: string; value: number }[], nowMs: number): Bucket[] {
  const sums = new Map<number, { hours: number; value: number }>();
  for (const r of rows) {
    const t = Date.parse(r.at);
    if (!Number.isFinite(t)) continue;
    const hourly = nowMs - t <= 48 * 3_600_000;
    const size = hourly ? 3_600_000 : 86_400_000;
    const start = Math.floor(t / size) * size;
    const b = sums.get(start) ?? { hours: hourly ? 1 : 24, value: 0 };
    b.value += Number(r.value) || 0;
    sums.set(start, b);
  }
  return [...sums.entries()].sort((a, b) => a[0] - b[0]).map(([start, b]) => ({ at: stamp(start), hours: b.hours, value: Math.round(b.value * 100) / 100 }));
}

function histogramOf(sort: Sort, where: string[], sinceClause: string | null, tab: string[], args: Record<string, string | number>, money: string, nowMs: number) {
  const all = [...where, ...tab];
  const noWindow = all.filter((w) => w !== sinceClause);
  const unit: HistogramUnit = sort === 'votes' || sort === 'trending' ? 'votes' : sort === 'funded' ? 'currency' : 'count';
  const measure = unit === 'votes' ? `(SELECT COUNT(*) FROM votes v WHERE v.feature_id = f.id AND ${COUNTED})` : unit === 'currency' ? `(${money}) / 100.0` : '1';
  const used = (sql: string) => Object.fromEntries(Object.entries(args).filter(([k]) => new RegExp(`\\$${k}\\b`).test(sql)));
  const createdSql = `SELECT f.created_at AS at, ${measure} AS value FROM features f JOIN projects p ON p.id = f.project_id WHERE ${noWindow.length ? noWindow.join(' AND ') : '1 = 1'}`;
  const votesSql = `SELECT v.created_at AS at, 1 AS value FROM votes v JOIN features f ON f.id = v.feature_id JOIN projects p ON p.id = f.project_id WHERE ${COUNTED} AND ${all.length ? all.join(' AND ') : '1 = 1'}`;
  const created = db.prepare(createdSql).all(used(createdSql) as never) as { at: string; value: number }[];
  const votes = db.prepare(votesSql).all(used(votesSql) as never) as { at: string; value: number }[];
  return {
    unit,
    ...(unit === 'currency' ? { currency: 'USD' } : {}),
    noun: ['request', 'requests'] as const,
    created: bucketed(created, nowMs),
    votes: bucketed(votes, nowMs),
  };
}

/** For items from GitHub issues: the author (a stranger's handle) and, when trust is on, their standing. */
function trustOfRows(ids: string[]) {
  const out = new Map<string, { author: string; trust: { ring: number | null; weight: number; badge: string | null; why: string; denounced: boolean } | null }>();
  const authors = authorsOf(ids);
  const byProject = new Map<string, string[]>();
  for (const a of authors.values()) (byProject.get(a.projectId) ?? byProject.set(a.projectId, []).get(a.projectId)!).push(a.login);
  const views = new Map([...byProject.entries()].map(([pid, logins]) => [pid, trustMany(pid, logins)]));
  for (const [id, a] of authors) {
    const v = views.get(a.projectId)?.get(a.login.toLowerCase());
    out.set(id, { author: a.login, trust: v ? { ring: v.ring, weight: v.weight, badge: v.badge, why: v.why, denounced: Boolean(v.denounced) } : null });
  }
  return out;
}

const latest = (...xs: unknown[]) => xs.filter((x): x is string => typeof x === 'string' && x.length > 0).sort().pop() ?? null;

/** Where the terms matched, and for a body match, a short excerpt around the first one. */
function matchOf(r: Record<string, unknown>, terms: string[], hide: boolean) {
  if (!terms.length) return undefined;
  const fields: [string, unknown][] = [
    ['title', r.title],
    ['body', r.body],
    ['original_title', r.original_title],
    ['original_body', r.original_body],
  ];
  const where = fields.filter(([, v]) => typeof v === 'string' && terms.some((t) => v.toLowerCase().includes(t))).map(([k]) => k);
  if (r.number != null && terms.some((t) => /^#?\d+$/.test(t) && Number(t.replace('#', '')) === Number(r.number))) where.push('number');
  // An excerpt says why it matched when the title doesn't: the body, the original body, or the original title.
  const why = ['body', 'original_body', 'original_title'].filter((k) => where.includes(k));
  const bodyish = !hide ? fields.find(([k]) => k === why[0]) : undefined;
  let snippet: string | undefined;
  if (bodyish) {
    const text = String(bodyish[1]).replace(/\s+/g, ' ');
    const lower = text.toLowerCase();
    const at = Math.min(...terms.map((t) => lower.indexOf(t)).filter((n) => n >= 0));
    const from = Math.max(0, at - 50);
    snippet = (from > 0 ? '…' : '') + text.slice(from, from + 160) + (from + 160 < text.length ? '…' : '');
  }
  return { in: where, ...(snippet !== undefined ? { snippet } : {}) };
}

function shape(r: Record<string, unknown>, terms: string[], dupes: null | undefined) {
  const vetted = isVetted(r as { source: string; reviewed_at: string | null; accepted_at: string | null });
  const suspect = suspectOf(r.suspect);
  const hide = !vetted && suspect.length > 0;
  const status = String(r.status);
  const pledged = Number(r.pledged_cents);
  const covered = Number(r.covered_cents);
  const goal = r.goal_cents == null ? null : Number(r.goal_cents);
  const held = typeof r.held_reasons === 'string' && r.held_reasons ? r.held_reasons.split(',') : [];
  const flagged = status === 'staged' && Boolean(r.flagged_at);
  const unadopted = r.source === 'visitor' && status === 'roadmap' && !vetted;
  const match = matchOf(r, terms, hide);
  return {
    id: String(r.id),
    number: r.number == null ? null : Number(r.number),
    project: r.project,
    project_name: r.project_name,
    // A flagged request's own words are never inlined, not even as untrusted data (H3).
    title: hide ? withheld(suspect) : r.title,
    list: status === 'staged' ? 'community' : 'roadmap',
    status,
    source: r.source,
    origin: r.origin,
    vetted,
    reviewed_at: r.reviewed_at ?? null,
    accepted_at: r.accepted_at ?? null,
    votes: Number(r.votes),
    interest: Number(r.interest_count),
    gained: Number(r.gained),
    held_votes: Number(r.held_votes),
    agent_votes: Number(r.agent_votes),
    comments: Number(r.comments),
    pledged_cents: pledged,
    collected_cents: Number(r.collected_cents),
    covered_cents: covered,
    goal_cents: goal,
    percent: goal ? Math.floor((covered * 100) / goal) : null,
    backers: Number(r.backers),
    awaiting_payment: Number(r.awaiting_payment),
    deadline_at: r.deadline_at ?? null,
    created_at: r.created_at,
    updated_at: latest(r.created_at, r.promoted_at, r.reviewed_at, r.flagged_at, r.accepted_at, r.shipped_at, r.closed_at, r.last_vote_at, r.last_comment_at, r.last_pledge_at, r.last_decision_at, r.last_edit_at),
    hidden: Boolean(r.hidden),
    merged_into: r.merged_into ?? null,
    archived_at: r.archived_at ?? null,
    flags: {
      needsReview: flagged || unadopted,
      flagged,
      unadopted,
      suspect,
      held,
      heldVotes: Number(r.held_votes) > 0,
      awaitingPayment: Number(r.awaiting_payment) > 0,
      ...(dupes === null ? { possibleDuplicate: true } : {}),
    },
    ...(match ? { match } : {}),
  };
}

/**
 * The named views: the admin board's preset chips, the briefing's pointers and the prompts all use
 * these. Each is one items.search input; the CLI line is generated from it.
 */
export const VIEWS: { name: string; input: Partial<Input> }[] = [
  { name: 'Needs review', input: { needsReview: true } },
  { name: 'Most wanted this week', input: { sort: 'trending', window: '7d' } },
  { name: 'Most funded', input: { sort: 'funded', hasMoney: true } },
  { name: 'New today', input: { sort: 'newest', since: '24h' } },
  { name: 'Deadline soon', input: { deadlineWithin: 14, sort: 'funded' } },
  { name: 'Almost funded', input: { fundedAtLeast: 75, openForPledges: true, sort: 'funded' } },
];
const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
/** `upfund items search --sort trending --window 7d` for a view's input. */
export const cliOf = (input: Partial<Input>) =>
  ['upfund items search', ...Object.entries(input).map(([k, v]) => (v === true ? `--${kebab(k)}` : `--${kebab(k)} ${Array.isArray(v) ? v.join(',') : v}`))].join(' ');

export const searchOps = [
  defineOp({
    name: 'items.search',
    summary:
      'Search, sort and filter requests and roadmap items on one project or across every project: by votes, interest, money, newest or trending, within any time window, with triage filters. Text written by the public comes back as untrusted data.',
    entity: 'item',
    verb: 'read',
    input: SearchInput,
    output: T.Object({ items: T.Array(Loose), total: T.Integer(), facets: Loose, next: T.Union([T.String(), T.Null()]), terms: T.Array(T.String()), view: Loose, histogram: T.Optional(Loose) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    typeahead: true,
    http: { method: 'GET', path: '/v1/items' },
    untrusted: ['items[].title', 'items[].match.snippet', 'items[].labels[].name', 'items[].author'],
    run: (i) => searchItems(i as Input),
  }),
];
