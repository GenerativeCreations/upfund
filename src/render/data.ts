/**
 * What the public surfaces show, read once and shared by the JSON API, the server-rendered pages,
 * the README card and the badge, so they can't disagree. Numbers come from the last batch
 * (votes/tally.ts), and only the ones the developer chose to show leave this module: by default
 * interest alone, because interest beside counted votes tells an attacker which votes were held.
 */
import { db } from '../db';
import { coveredCents, goalRule, type GoalRule, type Terms } from '../core';
import { rank, type Band, type RankableFeature } from '../lib/ranking';
import { offerBounds, publicMatches, type PublicMatch } from '../pledges/pools';
import { BACKERS_SQL, COLLECTED_CENTS_SQL, engine, INVOICED_CENTS_SQL, INVOICED_COUNT_SQL, PLEDGED_CENTS_SQL, PROMISED_CENTS_SQL, PROMISED_COUNT_SQL } from '../pledges';
import { fundingOf, pledgeChoices, publicFunding, type PledgeChoices } from '../pledges/config';
import { trackRecord, type TrackRecord } from '../pledges/track-record';
import { projectVoting, type VotingConfig } from '../votes';
import { projectDisplay, type DisplaySettings } from './settings';
import { linkOfFeature, settingsOf, trackerRepo } from '../trackers/store';
import { publicClaims, type PublicClaim } from '../claims/store';
import { publicShares, type PublicShare } from '../claims/share';

export interface Project {
  id: string;
  slug: string;
  name: string;
  tagline: string | null;
  description: string | null;
  repo_url: string | null;
  site_url: string | null;
  /** Archived by the maintainer: the board stays readable and takes nothing new. */
  archived_at: string | null;
}

export interface Difference {
  itemId: string;
  number: number | null;
  note: string;
}

export interface PublicItem {
  id: string;
  number: number | null;
  title: string;
  body: string | null;
  status: string;
  source: string;
  list: 'community' | 'roadmap';
  band: Band;
  /** Present only when the developer shows it (publicCount.show). */
  interest?: number | string;
  votes?: number | string;
  goal_cents: number | null;
  pledged_cents: number;
  collected_cents: number;
  backers: number;
  /**
   * Shipped below its goal, does everyone go uncharged, and what covers the goal: card pledges alone
   * (an item priced before promises counted) or accepted company promises too. Null: the goal is only
   * a price signal. From the item's frozen terms.
   */
  all_or_nothing: GoalRule;
  /** How much of the goal is covered: pledged and collected, plus promised where `all_or_nothing` counts promises. */
  covered_cents: number;
  /**
   * Company promises the maintainer accepted: waiting for the ship (promised) or sent and unpaid
   * (invoiced). Never money: kept out of pledged, and out of the bar, the goal and the ranking unless
   * `all_or_nothing` says promises count there (then they are in `covered_cents`). No names here.
   */
  promised_cents: number;
  promised_count: number;
  invoiced_cents: number;
  invoiced_count: number;
  funded_by: string[];
  deadline_at: string | null;
  accepted_at: string | null;
  shipped_at: string | null;
  ship_url: string | null;
  /** A shipped item's "thank the builder" link, set only through the maintainer's passkey approval. */
  thanks_url: string | null;
  closed_at: string | null;
  close_reason: string | null;
  created_at: string;
  comments_count: number;
  pledges_open: boolean;
  differs_from: Difference[];
  archived: boolean;
  /** 👍 on the synced GitHub issue, shown on their own (voting.githubReactions: separate). */
  github_plus_ones?: number;
  /** Votes from agents that declared themselves: always their own figure ("+N from agents"). */
  agent_votes?: number;
  /** Who is building it, or built it (src/claims): GitHub logins and pull requests, public there already. */
  claims: PublicClaim[];
  /** What its builder is promised, owed and paid (src/claims/share.ts), or null. */
  builder_share: PublicShare | null;
  /** Posted by an agent that declared itself. */
  asked_by_agent?: boolean;
}

export interface Counts {
  show: ('interest' | 'votes')[];
  labels: { interest: string; votes: string };
  round: number;
  refresh: string;
  refreshed_at: string | null;
}

export const VETTED_SQL = "(f.source = 'maintainer' OR f.reviewed_at IS NOT NULL OR f.accepted_at IS NOT NULL)";

const VISIBLE = 'f.hidden = 0 AND f.merged_into IS NULL AND f.held_reasons IS NULL';

export const projectBySlug = (slug: string) =>
  db.prepare('SELECT id, slug, name, tagline, description, repo_url, site_url, archived_at FROM projects WHERE slug = ?').get(slug) as Project | undefined;

/** Give every item on a project its public "#N", in the order they arrived. Numbers are never reused. */
export function ensureNumbers(projectId: string) {
  const missing = db.prepare('SELECT id FROM features WHERE project_id = ? AND number IS NULL ORDER BY created_at, id').all(projectId) as { id: string }[];
  const next = db.prepare('UPDATE features SET number = (SELECT COALESCE(MAX(number), 0) + 1 FROM features WHERE project_id = ?) WHERE id = ? AND number IS NULL');
  for (const r of missing) next.run(projectId, r.id);
}

/** A public number as the developer wants it shown: exact, or "50+" once it passes the rounding. */
export const shown = (n: number, round: number): number | string => (round > 0 && n >= round ? `${round}+` : n);

export function countsOf(cfg: VotingConfig, refreshedAt: string | null): Counts {
  const { show, labels, round, refresh } = cfg.publicCount;
  return { show, labels, round, refresh, refreshed_at: refreshedAt };
}

type Row = RankableFeature &
  Omit<PublicItem, 'list' | 'band' | 'all_or_nothing' | 'covered_cents' | 'interest' | 'votes' | 'differs_from' | 'pledges_open' | 'archived' | 'github_plus_ones' | 'agent_votes' | 'asked_by_agent' | 'funded_by' | 'claims' | 'builder_share'> & {
    interest_count: number;
    plus_ones: number;
    differs_from: string | null;
    archived_at: string | null;
    agent_votes: number;
    agent_name: string | null;
    terms: string | null;
  };

/**
 * The approved "funded by" names on these items: only companies whose invoice was paid (collected),
 * in the board's mode, and only the maintainer's approved version of the name.
 */
function fundedBy(ids: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!ids.length) return out;
  const live = engine.liveNow();
  const rows = db
    .prepare(
      `SELECT p.feature_id, b.recognition_approved AS name FROM pledges p JOIN billing_details b ON b.pledge_id = p.id
        WHERE p.collect_by = 'invoice' AND p.pool_id IS NULL AND p.status = 'collected' AND p.payment_ref IS NOT NULL AND p.livemode = ? AND b.recognition_approved IS NOT NULL
          AND p.feature_id IN (${ids.map(() => '?').join(', ')})
        ORDER BY p.collected_at, p.id`,
    )
    .all(live, ...ids) as { feature_id: string; name: string }[];
  for (const r of rows) out.set(r.feature_id, [...(out.get(r.feature_id) ?? []), r.name]);
  return out;
}

function rows(where: string, ...args: string[]): Row[] {
  const live = engine.liveNow();
  return db
    .prepare(
      `SELECT f.id, f.number, f.title, f.body, f.status, f.source, f.vote_count, f.interest_count, f.goal_cents, f.deadline_at, f.accepted_at,
              f.shipped_at, f.ship_url, f.thanks_url, f.closed_at, f.close_reason, f.created_at, f.differs_from, f.archived_at, f.agent_votes, f.agent_name, f.terms,
              ${PLEDGED_CENTS_SQL(live)} AS pledged_cents, ${COLLECTED_CENTS_SQL(live)} AS collected_cents, ${BACKERS_SQL(live)} AS backers,
              ${PROMISED_CENTS_SQL(live)} AS promised_cents, ${PROMISED_COUNT_SQL(live)} AS promised_count,
              ${INVOICED_CENTS_SQL(live)} AS invoiced_cents, ${INVOICED_COUNT_SQL(live)} AS invoiced_count,
              (SELECT COUNT(*) FROM comments c WHERE c.feature_id = f.id AND c.status = 'visible') AS comments_count,
              (SELECT COALESCE(SUM(l.plus_ones), 0) FROM tracker_links l WHERE l.feature_id = f.id AND l.labelled = 1) AS plus_ones
         FROM features f WHERE ${where}`,
    )
    .all(...args) as unknown as Row[];
}

function differences(raw: string | null): Difference[] {
  try {
    const d = raw ? JSON.parse(raw) : [];
    return Array.isArray(d) ? d.filter((x) => x && typeof x.note === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * `pledgesOn`: the project's funding mode takes pledges (Lane A: `none` and `support` never open them).
 * `projectArchived`: an archived project's items are all closed to votes, comments and pledges.
 */
function publicItems(list: Row[], cfg: VotingConfig, now: number, pledgesOn: boolean, projectArchived = false): PublicItem[] {
  const { show, round } = cfg.publicCount;
  const funded = fundedBy(list.filter((f) => Number(f.collected_cents) > 0).map((f) => f.id));
  const claims = publicClaims(list.map((f) => f.id), new Date(now));
  const shares = publicShares(list, engine.liveNow());
  const ruled = list.map((f) => ({ ...f, all_or_nothing: goalRule(f.terms ? (JSON.parse(f.terms) as Partial<Terms>) : null) }));
  return rank(ruled, cfg.bandVotesThreshold).map(({ vote_count, interest_count, differs_from, archived_at, plus_ones, agent_votes, agent_name, terms: _terms, ...f }) => ({
    ...f,
    covered_cents: coveredCents(f),
    promised_cents: Number(f.promised_cents),
    promised_count: Number(f.promised_count),
    invoiced_cents: Number(f.invoiced_cents),
    invoiced_count: Number(f.invoiced_count),
    funded_by: funded.get(f.id) ?? [],
    claims: claims.get(f.id) ?? [],
    builder_share: shares.get(f.id) ?? null,
    list: f.status === 'staged' ? ('community' as const) : ('roadmap' as const),
    ...(show.includes('interest') ? { interest: shown(interest_count, round) } : {}),
    ...(show.includes('votes') ? { votes: shown(vote_count, round) } : {}),
    pledges_open: pledgesOn && !projectArchived && f.status === 'accepted' && Boolean(f.deadline_at) && Date.parse(f.deadline_at!) > now,
    differs_from: differences(differs_from),
    // Only a shipped item thanks its builder (a ship taken back inside its window keeps it stored, unshown).
    thanks_url: f.status === 'shipped' ? f.thanks_url : null,
    archived: Boolean(archived_at) || projectArchived,
    ...(cfg.githubReactions === 'separate' && Number(plus_ones) > 0 ? { github_plus_ones: Number(plus_ones) } : {}),
    ...(Number(agent_votes) > 0 ? { agent_votes: Number(agent_votes) } : {}),
    ...(agent_name ? { asked_by_agent: true } : {}),
  }));
}

export interface BoardData {
  project: Project;
  voting: VotingConfig;
  display: DisplaySettings;
  counts: Counts;
  /** Every public item, ranked: money, then counted votes, then age. */
  features: PublicItem[];
  /** The amounts the pledge forms offer: the board's bounds and its one-click presets. */
  pledge: PledgeChoices;
  /** The delivery track record, or null when no funded item has an outcome yet. */
  record: TrackRecord | null;
  /** Live matches (accepted offers): the terms, what is left, the approved name or "a sponsor". */
  matches: PublicMatch[];
}

export function boardData(slug: string, now = Date.now()): BoardData | null {
  const project = projectBySlug(slug);
  if (!project) return null;
  ensureNumbers(project.id);
  const voting = projectVoting(project.id);
  const refreshed = (db.prepare('SELECT tallied_at FROM projects WHERE id = ?').get(project.id) as { tallied_at: string | null }).tallied_at;
  return {
    project,
    voting,
    display: projectDisplay(project.id),
    counts: countsOf(voting, refreshed),
    features: publicItems(rows(`f.project_id = ? AND ${VISIBLE} AND f.archived_at IS NULL`, project.id), voting, now, publicFunding(project.id).pledges, Boolean(project.archived_at)),
    pledge: pledgeChoices(fundingOf(project.id)),
    record: trackRecord(project.id),
    matches: publicMatches(project.id),
  };
}

export interface ItemData extends Omit<BoardData, 'features' | 'record'> {
  /** The bounds of the sponsor's match form, or null when matching is off. */
  offer: ReturnType<typeof offerBounds>;
  item: PublicItem;
  vetted: boolean;
  /** Held for suspect text: shown only at its own address, never indexed. */
  held: boolean;
  /** The synced issue to claim it on, when it is open to build and nobody holds it (or there is room). */
  claimOn: { number: number; url: string } | null;
  comments: { id: string; author: string; body: string; created_at: string }[];
  /** The company promise bounds when the project takes company promises, else null. */
  company: { minCents: number; maxCents: number } | null;
}

/** The public items a project's synced issues point at, read together (what itemData says of each, less its page). */
export function linkedItems(projectId: string, now = Date.now()): Map<string, Pick<ItemData, 'item' | 'counts'>> {
  ensureNumbers(projectId);
  const { archived_at, tallied_at } = db.prepare('SELECT archived_at, tallied_at FROM projects WHERE id = ?').get(projectId) as { archived_at: string | null; tallied_at: string | null };
  const voting = projectVoting(projectId);
  const list = rows(`${VISIBLE} AND f.project_id = ? AND f.id IN (SELECT feature_id FROM tracker_links WHERE project_id = ? AND labelled = 1)`, projectId, projectId);
  const counts = countsOf(voting, tallied_at);
  return new Map(publicItems(list, voting, now, publicFunding(projectId).pledges, Boolean(archived_at)).map((item) => [item.id, { item, counts }]));
}

/**
 * One item for its page. A merged one answers with where it went; a hidden one doesn't exist.
 * `o.held`: also answer for a request held for suspect text. Only its own page does, at its
 * unguessable address, so the poster lands on it as usual (the hold stays quiet) while it stays off
 * every list, card, suggestion and the JSON API.
 */
export function itemData(id: string, now = Date.now(), o: { held?: boolean } = {}): ItemData | { mergedInto: string } | null {
  const f = db.prepare('SELECT project_id, hidden, merged_into, held_reasons FROM features WHERE id = ?').get(id) as
    | { project_id: string; hidden: number; merged_into: string | null; held_reasons: string | null }
    | undefined;
  if (!f || f.hidden || (f.held_reasons && !o.held)) return null;
  if (f.merged_into) return { mergedInto: f.merged_into };
  ensureNumbers(f.project_id);
  const project = db.prepare('SELECT id, slug, name, tagline, description, repo_url, site_url, archived_at FROM projects WHERE id = ?').get(f.project_id) as unknown as Project;
  const voting = projectVoting(project.id);
  const [item] = publicItems(rows('f.id = ?', id), voting, now, publicFunding(project.id).pledges, Boolean(project.archived_at));
  const vetted = Boolean(db.prepare(`SELECT 1 AS x FROM features f WHERE f.id = ? AND ${VETTED_SQL}`).get(id));
  const refreshed = (db.prepare('SELECT tallied_at FROM projects WHERE id = ?').get(project.id) as { tallied_at: string | null }).tallied_at;
  const comments = db
    .prepare("SELECT id, author, body, created_at FROM comments WHERE feature_id = ? AND status = 'visible' ORDER BY created_at, id")
    .all(id) as ItemData['comments'];
  const funding = fundingOf(project.id);
  const company = funding.companyPledges ? { minCents: funding.companyMinimumCents, maxCents: funding.companyMaximumCents } : null;
  const link = linkOfFeature(id);
  const tr = trackerRepo(project.id);
  const s = settingsOf(tr);
  const open = vetted && ['roadmap', 'accepted'].includes(item.status) && !item.archived && s.sync && s.claims && !tr?.private && link?.labelled && link.state === 'open' && link.url && item.claims.length < (item.builder_share ? 1 : s.claimsPerItem);
  return { project, voting, display: projectDisplay(project.id), counts: countsOf(voting, refreshed), item, vetted, claimOn: open ? { number: link.number, url: link.url! } : null, held: Boolean(f.held_reasons), comments, pledge: pledgeChoices(funding), company, matches: publicMatches(project.id), offer: offerBounds(project.id) };
}

export interface CardData {
  project: Project;
  counts: Counts;
  display: DisplaySettings;
  rows: PublicItem[];
  planned: number;
  /** Community requests waiting: a count, never their titles. */
  requests: number;
}

export function cardData(slug: string, limit = 3, now = Date.now()): CardData | null {
  const project = projectBySlug(slug);
  if (!project) return null;
  ensureNumbers(project.id);
  const voting = projectVoting(project.id);
  const refreshed = (db.prepare('SELECT tallied_at FROM projects WHERE id = ?').get(project.id) as { tallied_at: string | null }).tallied_at;
  const all = publicItems(
    rows(`f.project_id = ? AND ${VISIBLE} AND f.archived_at IS NULL AND f.status IN ('roadmap', 'accepted') AND ${VETTED_SQL}`, project.id),
    voting,
    now,
    publicFunding(project.id).pledges,
  );
  const requests = Number(
    (db.prepare(`SELECT COUNT(*) AS n FROM features f WHERE f.project_id = ? AND ${VISIBLE} AND f.archived_at IS NULL AND f.status = 'staged'`).get(project.id) as { n: number }).n,
  );
  return { project, counts: countsOf(voting, refreshed), display: projectDisplay(project.id), rows: all.slice(0, limit), planned: all.length, requests };
}
