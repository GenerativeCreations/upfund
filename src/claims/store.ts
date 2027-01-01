/**
 * Claims, as rows (architecture §1f): who is building which item, until when, and in which pull
 * request. The rules and everything that touches GitHub are in src/github/claims.ts; this module
 * only stores and reads, so the board, the card and the vetted builders can show a claim without
 * importing the GitHub adapter.
 *
 *   active    a lease: it ends at `expires_at` unless work on the pull request renews it, and never
 *             runs past `hold_until` (security M10: a claim can't be held forever);
 *   built     the claimed pull request was merged: no more lease, and the builder is credited once
 *             the item ships;
 *   released  over, with the reason.
 */
import { db } from '../db';

db.exec(`
  CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    feature_id TEXT NOT NULL,
    login TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'active',
    via TEXT NOT NULL,
    pull_number INTEGER,
    pull_draft INTEGER NOT NULL DEFAULT 0,
    work_hash TEXT,
    claimed_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    hold_until TEXT NOT NULL,
    ended_at TEXT,
    ended_reason TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_claims_feature ON claims(feature_id, state);
  CREATE INDEX IF NOT EXISTS idx_claims_project ON claims(project_id, state);
  CREATE TABLE IF NOT EXISTS claim_comments (
    repo TEXT NOT NULL,
    comment_id TEXT NOT NULL,
    seen_at TEXT NOT NULL,
    PRIMARY KEY (repo, comment_id)
  );
`);

export type ClaimState = 'active' | 'built' | 'released';
export type EndReason = 'expired' | 'by_claimant' | 'revoked' | 'item_closed' | 'not_merged';
export interface Claim {
  id: string;
  project_id: string;
  feature_id: string;
  login: string;
  state: ClaimState;
  /** How it started: a comment on the issue, a draft pull request, or the maintainer. */
  via: 'comment' | 'pull' | 'maintainer';
  pull_number: number | null;
  pull_draft: number;
  /** The pull request's own diff when last seen: only a change to it renews the lease (M10). */
  work_hash: string | null;
  claimed_at: string;
  expires_at: string;
  hold_until: string;
  ended_at: string | null;
  ended_reason: EndReason | null;
}

/** A claim still counts: built, or leased and not run out (a lapsed lease counts for nothing, swept or not). */
export const LIVE_SQL = "(c.state = 'built' OR (c.state = 'active' AND c.expires_at > ?))";

export const claimById = (id: string) => db.prepare('SELECT * FROM claims WHERE id = ?').get(id) as Claim | undefined;
export const liveClaims = (featureId: string, now = new Date()) =>
  db.prepare(`SELECT c.* FROM claims c WHERE c.feature_id = ? AND ${LIVE_SQL} ORDER BY c.claimed_at, c.id`).all(featureId, now.toISOString()) as unknown as Claim[];

/** What everyone may see of a claim: the GitHub login and pull request number, both already public there. */
export interface PublicClaim {
  login: string;
  built: boolean;
  until: string | null;
  pull: { number: number; url: string; draft: boolean } | null;
}

/**
 * The live claims on these items. Nothing for a private repo: who works on it, and in which pull
 * request, isn't public on GitHub, so it isn't here either.
 */
export function publicClaims(featureIds: string[], now = new Date()): Map<string, PublicClaim[]> {
  const out = new Map<string, PublicClaim[]>();
  if (!featureIds.length) return out;
  const rows = db
    .prepare(
      `SELECT c.*, r.repo, r.private FROM claims c LEFT JOIN tracker_repos r ON r.project_id = c.project_id
        WHERE ${LIVE_SQL} AND c.feature_id IN (${featureIds.map(() => '?').join(', ')}) ORDER BY c.claimed_at, c.id`,
    )
    .all(now.toISOString(), ...featureIds) as unknown as (Claim & { repo: string | null; private: number | null })[];
  for (const c of rows) {
    if (c.private) continue;
    out.set(c.feature_id, [
      ...(out.get(c.feature_id) ?? []),
      {
        login: c.login,
        built: c.state === 'built',
        until: c.state === 'active' ? c.expires_at : null,
        pull: c.pull_number && c.repo ? { number: c.pull_number, url: `https://github.com/${c.repo}/pull/${c.pull_number}`, draft: Boolean(c.pull_draft) } : null,
      },
    ]);
  }
  return out;
}
