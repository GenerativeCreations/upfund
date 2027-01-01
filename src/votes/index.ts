/**
 * Votes and comments on the server: the per-project config, the per-request secrets, the history
 * the guards read, and the rows they write. The verdict itself comes from verify.ts.
 */
import { randomBytes } from 'node:crypto';
import { db, uid } from '../db';
import { CoreError, iso } from '../core';
import { DEFAULT_VOTING, votingConfig, type VotingConfig } from './config';
import { isRelayExit, setRelayRanges, type GroupLevel } from './signals';
import { cleanText } from './text';
import { powProof, verifyVote, type Checked, type VoteHistory, type VoteProof } from './verify';
import type { DeclaredAgent } from '../agents/declare';

export { votingConfig, type VotingConfig } from './config';

const get = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
const count = (sql: string, ...args: (string | number | null)[]) => Number(get<{ n: number }>(sql, ...args)?.n ?? 0);

/** Signs proof-of-work challenges: UPFUND_SECRET, or one generated on first boot and kept. */
export function serverSecret(): string {
  const fromEnv = process.env.UPFUND_SECRET?.trim();
  if (fromEnv) return fromEnv;
  db.prepare("INSERT INTO cache (key, value, fetched_at) VALUES ('server_secret', ?, ?) ON CONFLICT (key) DO NOTHING").run(randomBytes(32).toString('hex'), iso(new Date()));
  return get<{ value: string }>("SELECT value FROM cache WHERE key = 'server_secret'")!.value;
}

let plugs: Record<string, VoteProof> | null = null;
export const proofPlugs = () => (plugs ??= { pow: powProof(serverSecret()) });

export function projectVoting(projectId: string): VotingConfig {
  const raw = get<{ voting: string | null }>('SELECT voting FROM projects WHERE id = ?', projectId)?.voting;
  try {
    return votingConfig(raw ? JSON.parse(raw) : {});
  } catch {
    return DEFAULT_VOTING; // a stored config that no longer validates falls back, never breaks voting
  }
}

/** What the proveVote() handshake needs first: one challenge per proof the project asks for. */
export async function challenges(projectId: string) {
  const out: Record<string, unknown> = {};
  for (const name of projectVoting(projectId).proofs) out[name] = await proofPlugs()[name]?.challenge();
  return out;
}

interface Target {
  id: string;
  project_id: string;
  status: string;
  source: string;
}

/** A request that can take input: visible, not merged or archived, not closed. */
function openRequest(featureId: string): Target {
  const f = get<Target & { hidden: number; merged_into: string | null; archived_at: string | null }>(
    'SELECT id, project_id, status, source, hidden, merged_into, archived_at FROM features WHERE id = ?',
    featureId,
  );
  if (!f || f.hidden || f.merged_into || f.archived_at) throw new CoreError(404, 'feature_not_found');
  if (!['staged', 'roadmap', 'accepted'].includes(f.status)) throw new CoreError(409, 'closed', { status: f.status });
  if (get<{ archived_at: string | null }>('SELECT archived_at FROM projects WHERE id = ?', f.project_id)?.archived_at) throw new CoreError(409, 'project_archived');
  return f;
}

/** The request's own secret, made on first use and forgotten when it closes (tally.ts). */
function requestSecret(featureId: string): string {
  db.prepare('UPDATE features SET vote_secret = ? WHERE id = ? AND vote_secret IS NULL').run(randomBytes(32).toString('hex'), featureId);
  return get<{ vote_secret: string }>('SELECT vote_secret FROM features WHERE id = ?', featureId)!.vote_secret;
}

const COLUMN: Record<GroupLevel, string> = { address: 'network_key', site: 'network_site', block: 'network_block' };

function history(table: 'votes' | 'comments', featureId: string, record: (c: Checked) => void): VoteHistory {
  return {
    sameProfile: (key) => (table === 'votes' ? count('SELECT COUNT(*) AS n FROM votes WHERE feature_id = ? AND profile_key = ?', featureId, key) : 0),
    countedFrom: (level, key) =>
      table === 'votes' ? count(`SELECT COUNT(*) AS n FROM votes WHERE feature_id = ? AND ${COLUMN[level]} = ? AND status IN ('counted', 'released')`, featureId, key) : 0,
    sameNetworkSince: (level, key, since) => count(`SELECT COUNT(*) AS n FROM ${table} WHERE feature_id = ? AND ${COLUMN[level]} = ? AND created_at >= ?`, featureId, key, since),
    proofSpent: (id) => count('SELECT (SELECT COUNT(*) FROM votes WHERE proof_id = ?) + (SELECT COUNT(*) FROM comments WHERE proof_id = ?) AS n', id, id) > 0,
    record,
  };
}

/** What the browser sent, plus the coarse request facts the guards read. */
export interface Visitor {
  token: string | null;
  ip: string;
  userAgent: string;
  acceptLanguage: string;
  proofs: Record<string, unknown>;
  /** An agent that declared itself (src/agents/declare.ts): counted apart from people. */
  agent?: DeclaredAgent | null;
}

const guards = (projectId: string) => ({ config: projectVoting(projectId), proofs: proofPlugs(), isRelayExit });

/**
 * One vote per browser per request, kept forever. The answer is always "voted": a held vote is
 * held quietly, so whoever is gaming the board learns nothing from it.
 */
export async function castVote(featureId: string, v: Visitor, now = new Date()): Promise<{ voted: true }> {
  await checkVote(featureId, v, now);
  return { voted: true };
}

/** castVote's verdict, for callers on the server only (submitting a request casts its first vote). */
export async function checkVote(featureId: string, v: Visitor, now = new Date()): Promise<Checked | null> {
  const f = openRequest(featureId);
  const token = v.token?.slice(0, 80) || null;
  if (token && get('SELECT 1 AS x FROM votes WHERE feature_id = ? AND browser_token = ?', f.id, token)) return null;
  const insert = (c: Checked) =>
    db
      .prepare(
        `INSERT INTO votes (id, feature_id, browser_token, status, reasons, signals, profile_key, network_key, network_site, network_block, proof_id, agent_name, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (feature_id, browser_token) DO NOTHING`,
      )
      .run(
        uid(), f.id, token ?? `none:${uid()}`, c.verdict, c.reasons.join(',') || null, JSON.stringify(c.signals), c.profileKey,
        c.networkKeys.address ?? null, c.networkKeys.site ?? null, c.networkKeys.block ?? null, c.proofId, v.agent?.name ?? null, iso(now),
      );
  return verifyVote({ kind: 'vote', ...v, token, secret: requestSecret(f.id), now }, history('votes', f.id, insert), guards(f.project_id));
}

export async function postComment(featureId: string, v: Visitor & { author?: unknown; body?: unknown }, now = new Date()) {
  const f = openRequest(featureId);
  if (f.source !== 'visitor') throw new CoreError(409, 'discussed_in_tracker');
  const cleaned = cleanText(v.body, { max: 2000, multiline: true });
  const name = cleanText(v.author, { max: 40 });
  const body = cleaned.text;
  const author = Array.from(name.text).slice(0, 40).join('') || 'anon';
  if (!body) throw new CoreError(400, 'body_required');
  if (cleaned.tooLong) throw new CoreError(400, 'body_too_long', { max: 2000 });
  const suspect = [...new Set([...cleaned.suspect, ...name.suspect])];
  const id = uid();
  // Instruction-like text is held like any other quiet hold, with its own reason.
  const insert = (c: Checked) => {
    const reasons = [...c.reasons, ...(suspect.includes('injection') ? ['suspect_injection'] : [])];
    db
      .prepare(
        `INSERT INTO comments (id, feature_id, author, body, suspect, browser_token, status, reasons, signals, network_key, network_site, network_block, proof_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id, f.id, author, body, suspect.length ? JSON.stringify(suspect) : null, v.token?.slice(0, 80) || null, reasons.length ? 'held' : 'visible', reasons.join(',') || null, JSON.stringify(c.signals),
        c.networkKeys.address ?? null, c.networkKeys.site ?? null, c.networkKeys.block ?? null, c.proofId, iso(now),
      );
  };
  await verifyVote({ kind: 'comment', ...v, secret: requestSecret(f.id), now }, history('comments', f.id, insert), guards(f.project_id));
  return { comment: { id, author, body, created_at: iso(now) } };
}

/** The public thread: flat and in order, the shape a tracker issue takes when promotion carries it there. */
export const thread = (featureId: string) =>
  db.prepare("SELECT id, author, body, created_at FROM comments WHERE feature_id = ? AND status = 'visible' ORDER BY created_at, id").all(featureId);

// ─── iCloud Private Relay egress list ─────────────────────────────────────────────────────────

const RELAY_URL = 'https://mask-api.icloud.com/egress-ip-ranges.csv';
let relayLoaded = false;

/**
 * Load Apple's published list from the cache, and fetch a fresh one (a plain GET, nothing about
 * anyone in it) when it is over a week old. RELAY_RANGES_URL=off turns it off (tests do).
 */
export async function refreshRelayRanges(now = new Date()) {
  const url = process.env.RELAY_RANGES_URL?.trim() || RELAY_URL;
  if (url === 'off') return;
  const row = get<{ fetched_at: string }>("SELECT fetched_at FROM cache WHERE key = 'icloud_relay'");
  if (row && !relayLoaded) relayLoaded = setRelayRanges(get<{ value: string }>("SELECT value FROM cache WHERE key = 'icloud_relay'")!.value) > 0;
  if (row && now.getTime() - Date.parse(row.fetched_at) < 7 * 86_400_000) return;
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`relay list ${res.status}`);
  const cidrs = (await res.text()).split('\n').map((l) => l.split(',')[0].trim()).filter(Boolean).join('\n');
  if (cidrs.split('\n').length < 1000) throw new Error('relay list looks empty'); // keep the cached one
  relayLoaded = setRelayRanges(cidrs) > 0;
  db.prepare("INSERT INTO cache (key, value, fetched_at) VALUES ('icloud_relay', ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at").run(cidrs, iso(now));
}
