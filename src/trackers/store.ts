/**
 * What Upfund remembers about trackers (architecture §1b): which repo a project syncs with and how
 * far it got, which issue is which item (`tracker_links`), the proposals a tracker event raised for
 * the maintainer, and the outbox of writes waiting to go out. Plain SQL, Postgres-portable.
 */
import { addColumns, db } from '../db';

db.exec(`
  CREATE TABLE IF NOT EXISTS tracker_repos (
    project_id TEXT PRIMARY KEY,
    tracker TEXT NOT NULL,
    repo TEXT NOT NULL,
    private INTEGER NOT NULL DEFAULT 0,
    settings TEXT,
    cursor TEXT,
    pulls_cursor TEXT,
    roadmap_issue INTEGER,
    roadmap_hash TEXT,
    last_synced_at TEXT,
    last_error TEXT,
    last_webhook_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tracker_links (
    id TEXT PRIMARY KEY,
    tracker TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    external_id TEXT,
    project_id TEXT NOT NULL,
    feature_id TEXT,
    direction TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open',
    state_reason TEXT,
    labelled INTEGER NOT NULL DEFAULT 1,
    author TEXT,
    author_association TEXT,
    url TEXT,
    plus_ones INTEGER NOT NULL DEFAULT 0,
    comment_id TEXT,
    comment_state TEXT,
    status_hash TEXT,
    published_at TEXT,
    unpublished_at TEXT,
    hidden_by_sync INTEGER NOT NULL DEFAULT 0,
    confirmed_at TEXT,
    updated_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (tracker, repo, number)
  );
  CREATE INDEX IF NOT EXISTS idx_tracker_links_feature ON tracker_links(feature_id);
  CREATE TABLE IF NOT EXISTS tracker_proposals (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    feature_id TEXT,
    link_id TEXT,
    kind TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open',
    actor TEXT,
    actor_permission TEXT,
    reason TEXT,
    details TEXT,
    created_at TEXT NOT NULL,
    decided_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_tracker_proposals_project ON tracker_proposals(project_id, state);
  CREATE TABLE IF NOT EXISTS tracker_outbox (
    id TEXT PRIMARY KEY,
    tracker TEXT NOT NULL,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    project_id TEXT,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at TEXT NOT NULL,
    last_error TEXT,
    result TEXT,
    created_at TEXT NOT NULL,
    done_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_tracker_outbox_pending ON tracker_outbox(key) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS idx_tracker_outbox_due ON tracker_outbox(status, next_at);
  CREATE TABLE IF NOT EXISTS tracker_writes (
    id TEXT PRIMARY KEY,
    tracker TEXT NOT NULL,
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_tracker_writes_at ON tracker_writes(tracker, at);
`);

// A repo whose delivery or sync failed: a targeted re-sync after 1, 5, then 15 minutes, then it
// stops and says so (github/sync.ts). Added after part 2, so an older database gets them here.
addColumns('tracker_repos', ['retry_state TEXT', 'retry_at TEXT', 'retry_attempts INTEGER NOT NULL DEFAULT 0', 'retry_failures INTEGER NOT NULL DEFAULT 0', 'retry_error TEXT', 'retry_since TEXT', 'claims_cursor TEXT']);

/** How a project syncs with its repo. Off until the maintainer turns it on (a confirm: it writes in public). */
export interface SyncSettings {
  /** Import `label`led issues as community requests, and keep links and proposals. */
  sync: boolean;
  label: string;
  /** One status comment per synced issue, edited in place. */
  statusComment: boolean;
  roadmapIssue: boolean;
  /** Pull request triage (architecture §1e): off, suggest (the admin only) or hold (label `upfund:held`). */
  pulls: 'off' | 'suggest' | 'hold';
  /** A failed delivery or sync is retried for that repo after 1, 5 and 15 minutes (off: shown at once). */
  autoRetry: boolean;
  /** How often the repo is read anyway while webhooks work, in case one was missed (a local server polls every 5 minutes regardless). */
  safetyNet: 'off' | '15m' | '1h';
  /** Labels added (or taken off) here go onto the synced issue too, through the outbox. GitHub's own labels always come in. */
  pushLabels: boolean;
  claims: boolean;
  /** How long a claim lasts without new work. */
  claimLeaseDays: number;
  /** How many people may build the same item at once. */
  claimsPerItem: number;
}
export const DEFAULT_SYNC: SyncSettings = { sync: false, label: 'upfund', statusComment: true, roadmapIssue: true, pulls: 'suggest', autoRetry: true, safetyNet: '15m', pushLabels: false, claims: true, claimLeaseDays: 14, claimsPerItem: 1 };

export interface TrackerRepo {
  project_id: string;
  tracker: string;
  repo: string;
  private: number;
  settings: string | null;
  cursor: string | null;
  pulls_cursor: string | null;
  roadmap_issue: number | null;
  roadmap_hash: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  last_webhook_at: string | null;
  created_at: string;
  /** null when healthy; 'retrying' while a re-sync is scheduled; 'failed' once it gave up (or retries are off). */
  retry_state: 'retrying' | 'failed' | null;
  retry_at: string | null;
  /** Re-syncs scheduled in this run of failures (the backoff step). */
  retry_attempts: number;
  /** Deliveries and syncs that failed in this run of failures. */
  retry_failures: number;
  retry_error: string | null;
  retry_since: string | null;
}
export const settingsOf = (r: Pick<TrackerRepo, 'settings'> | undefined): SyncSettings => ({ ...DEFAULT_SYNC, ...(r?.settings ? (JSON.parse(r.settings) as Partial<SyncSettings>) : {}) });
export const trackerRepo = (projectId: string) => db.prepare('SELECT * FROM tracker_repos WHERE project_id = ?').get(projectId) as TrackerRepo | undefined;
export const trackerRepos = () => db.prepare('SELECT * FROM tracker_repos ORDER BY created_at').all() as unknown as TrackerRepo[];
export const repoByName = (tracker: string, repo: string) =>
  db.prepare('SELECT * FROM tracker_repos WHERE tracker = ? AND LOWER(repo) = ?').all(tracker, repo.toLowerCase()) as unknown as TrackerRepo[];

export interface TrackerLink {
  id: string;
  tracker: string;
  repo: string;
  number: number;
  external_id: string | null;
  project_id: string;
  feature_id: string | null;
  direction: 'imported' | 'published';
  state: string;
  state_reason: string | null;
  labelled: number;
  author: string | null;
  author_association: string | null;
  url: string | null;
  plus_ones: number;
  comment_id: string | null;
  comment_state: string | null;
  status_hash: string | null;
  published_at: string | null;
  unpublished_at: string | null;
  hidden_by_sync: number;
  confirmed_at: string | null;
  updated_at: string;
  created_at: string;
}
export const linkOf = (tracker: string, repo: string, number: number) =>
  db.prepare('SELECT * FROM tracker_links WHERE tracker = ? AND repo = ? AND number = ?').get(tracker, repo.toLowerCase(), number) as TrackerLink | undefined;
export const linkById = (id: string) => db.prepare('SELECT * FROM tracker_links WHERE id = ?').get(id) as TrackerLink | undefined;
export const linkOfFeature = (featureId: string) => db.prepare('SELECT * FROM tracker_links WHERE feature_id = ? ORDER BY created_at LIMIT 1').get(featureId) as TrackerLink | undefined;
export const linksOf = (projectId: string) => db.prepare('SELECT * FROM tracker_links WHERE project_id = ? ORDER BY number').all(projectId) as unknown as TrackerLink[];
