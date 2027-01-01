import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

// <repo>/data/hub.sqlite unless UPFUND_DB_PATH says otherwise (tests use a throwaway file; a
// deployment points at a volume). Read at import time, because the handle opens at import time.
const override = process.env.UPFUND_DB_PATH?.trim();
const dbFile = override ? (isAbsolute(override) ? override : resolve(process.cwd(), override)) : join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'hub.sqlite');
mkdirSync(dirname(dbFile), { recursive: true });

export const db = new DatabaseSync(dbFile);
export const uid = () => crypto.randomUUID();

/** One transaction: all of `fn`'s writes or none. `fn` must not await, and must not be inside another. */
export function inTransaction<R>(fn: () => R): R {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const NOW = "(strftime('%Y-%m-%dT%H:%M:%SZ','now'))";

/**
 * The core schema, one list of columns per table. Plain SQL, Postgres-portable; TEXT timestamps in UTC.
 * A feature with tables only it uses makes them in its own module (labels, trackers, github, trust,
 * registry/store.ts, pledges/lease.ts); every column of a table named here is listed here.
 * The same list migrates an older database: any column it lacks is added (constant defaults only).
 * Tables from before v1 (donations, api keys, alerts, webhooks) are left alone and unused.
 */
const TABLES: Record<string, string[]> = {
  projects: [
    'id TEXT PRIMARY KEY',
    'slug TEXT UNIQUE NOT NULL',
    'name TEXT NOT NULL',
    // Display fields for the embedding site's roster; upfund itself only needs slug and name.
    'tagline TEXT',
    'description TEXT',
    "status TEXT DEFAULT 'concept'",
    "category TEXT DEFAULT 'tool'",
    'repo_url TEXT',
    'site_url TEXT',
    'download_url TEXT',
    "hero_emoji TEXT DEFAULT '✨'",
    'sort_order INTEGER DEFAULT 0',
    'voting TEXT', // JSON, the developer's `voting: { … }` config; null = the defaults
    'funding TEXT', // JSON, money settings (pledges/config.ts); changed only through a passkey approval
    'support TEXT', // JSON, where "Support" links out to; same
    'display TEXT', // JSON: public words, look and duplicate settings (render/settings.ts); null = the defaults
    'trust TEXT', // JSON, circles of trust (trust/settings.ts); null = off, the defaults
    'tallied_at TEXT', // when the public numbers were last refreshed
    'archived_at TEXT', // archived by the maintainer: off the switcher and the roster; its board says so and takes nothing new
    'repo_visibility TEXT', // public | private | unknown | not_github: what GitHub said about repo_url when it was last checked (security L8)
    'repo_checked_at TEXT',
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
  ],
  features: [
    'id TEXT PRIMARY KEY',
    'project_id TEXT NOT NULL REFERENCES projects(id)',
    'title TEXT NOT NULL',
    'body TEXT',
    "status TEXT NOT NULL DEFAULT 'staged'",
    "source TEXT NOT NULL DEFAULT 'visitor'", // visitor | maintainer
    'hidden INTEGER NOT NULL DEFAULT 0',
    // who hid it: maintainer (or its label came off on GitHub: tracker_links.hidden_by_sync) | triage (an
    // agent may undo only its own hide); null = unknown, treated as the maintainer
    'hidden_by TEXT',
    'merged_into TEXT', // a duplicate, merged into this request (its votes carried over)
    'archived_at TEXT', // the quiet "abandon" band, off the public lists
    'promoted_at TEXT',
    'promoted_by TEXT', // auto | maintainer
    'goal_cents INTEGER',
    'deadline_at TEXT',
    'terms TEXT', // JSON, frozen at acceptance: the money rules and the text funders pledged for
    'accepted_at TEXT',
    'shipped_at TEXT',
    'ship_url TEXT', // the public link to the release
    'charge_after TEXT', // while shipping: when the undo window closes and charges run
    'ship_outcome TEXT', // charge | release: whether the final ship charges its pledges (core/engine.ts shipOutcome); null until decided
    'closed_at TEXT',
    'close_reason TEXT',
    'github_repo TEXT', // reserved for the tracker plug: stored, not acted on
    'github_issue INTEGER',
    'vote_count INTEGER NOT NULL DEFAULT 0', // public numbers, refreshed in batches (votes/tally.ts)
    'interest_count INTEGER NOT NULL DEFAULT 0',
    'vote_secret TEXT', // per-request key for the private-tab guard; forgotten when it closes
    'number INTEGER', // the public "#N", per project, given once and never reused
    // Once adopted: the stranger's own words, as untrusted data (title and body are then the maintainer's).
    'original_title TEXT',
    'original_body TEXT',
    'reviewed_at TEXT', // the maintainer vetted its words: only then may it reach the README card, GitHub or a brief (security H2)
    'reviewed_by TEXT', // maintainer (a promotion by an agent or the threshold never counts as review)
    'flagged_at TEXT', // reached the vote threshold with auto-promotion off: waiting for the maintainer
    'differs_from TEXT', // JSON [{ itemId, number, note }]: "how is yours different" when posted despite similar requests
    'suspect TEXT', // JSON ["injection" | "hidden_content"]: what cleaning found in a stranger's words (votes/text.ts); maintainer-only
    'held_reasons TEXT', // a community request held quietly, off every public list, until the maintainer releases it
    'agent_name TEXT', // posted by an agent that declared itself (its own name for itself, cleaned); null = not declared
    'agent_votes INTEGER NOT NULL DEFAULT 0', // public "+N from agents", refreshed with the other numbers (votes/tally.ts)
    'thanks_url TEXT', // a shipped item's "thank the builder" link (the contributor's own page); set only through a passkey approval (items.thankLink)
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
  ],
  votes: [
    'id TEXT PRIMARY KEY',
    'feature_id TEXT NOT NULL REFERENCES features(id)',
    'browser_token TEXT NOT NULL',
    "status TEXT NOT NULL DEFAULT 'counted'", // counted | held | released | rejected | expired
    'reasons TEXT', // why it is held, comma-separated
    'signals TEXT', // JSON the maintainer sees; never a raw IP
    'profile_key TEXT', // HMAC(request secret, network + browser family); null for relay exits. Language is a signal, never in the key
    'network_key TEXT', // HMAC(request secret, the address-level network: an IPv4 address or IPv6 /64)
    'network_site TEXT', // … its IPv6 /56 (null for IPv4)
    'network_block TEXT', // … its IPv4 /24 or IPv6 /48
    'proof_id TEXT', // the proof-of-work challenge it spent (never twice)
    // A declared agent's vote (the model: counted apart from people, never toward the threshold
    // unless voting.agentVotesCount): the name it gave itself, cleaned. Null = a person, as far as anyone said.
    'agent_name TEXT',
    'decided_at TEXT',
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
    'UNIQUE(feature_id, browser_token)',
  ],
  // A flat discussion thread on community requests (a tracker issue's shape, for when promotion
  // carries it into one). Same quiet holds as votes.
  comments: [
    'id TEXT PRIMARY KEY',
    'feature_id TEXT NOT NULL REFERENCES features(id)',
    "author TEXT NOT NULL DEFAULT 'anon'",
    'body TEXT NOT NULL',
    'suspect TEXT', // as on features
    'browser_token TEXT',
    // visible | held | hidden (hide; unhide undoes it) | rejected (a held one the maintainer turned
    // down: final, nothing makes it visible) | expired
    "status TEXT NOT NULL DEFAULT 'visible'",
    'hidden_by TEXT', // as on features
    'reasons TEXT',
    'signals TEXT',
    'network_key TEXT',
    'network_site TEXT',
    'network_block TEXT',
    'proof_id TEXT',
    'decided_at TEXT',
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
  ],
  // Every maintainer (and automatic) decision about a vote, comment or request, with its signals:
  // labelled training data that builds itself.
  decisions: [
    'id TEXT PRIMARY KEY',
    'project_id TEXT NOT NULL',
    'feature_id TEXT',
    'subject TEXT NOT NULL', // vote | comment | request
    'subject_id TEXT NOT NULL',
    // release | reject | hide | unhide | promote | unpromote | review | flag | merge | keep_separate
    // | not_duplicate | archive | restore
    'action TEXT NOT NULL',
    // Who labelled it: maintainer | triage (an agent's token) | auto | public (a stranger's own
    // click, e.g. "Mine's different"). Only maintainer labels are ground truth (security M3).
    "actor TEXT NOT NULL DEFAULT 'maintainer'",
    'signals TEXT',
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
  ],
  // A pledge saves a payment method now; it is charged only if the request ships in time.
  pledges: [
    'id TEXT PRIMARY KEY',
    'feature_id TEXT NOT NULL REFERENCES features(id)',
    'amount_cents INTEGER NOT NULL',
    "currency TEXT NOT NULL DEFAULT 'usd'",
    "status TEXT NOT NULL DEFAULT 'pending'", // see core/model.ts
    'rail TEXT NOT NULL', // stripe | paypal
    'livemode INTEGER NOT NULL DEFAULT 0', // 1 real money, 0 test; never mixed on the board
    "collect_by TEXT NOT NULL DEFAULT 'card'", // card (a saved method) | invoice (a company's promise)
    'accepted_at TEXT', // invoice promises: the maintainer's passkey acceptance; only accepted ones show or are invoiced
    'invoice_due_days INTEGER', // invoice promises: the timing the company agreed to when it promised
    'invoice_grace_days INTEGER',
    'invoice_attempts INTEGER', // invoice promises: failed provider attempts; at the limit it waits for the maintainer
    'invoice_claim TEXT', // invoice promises: the claim of the attempt that may write now
    'invoice_first_claim_at TEXT', // invoice promises: when first claimed (its idempotency keys date from then)
    'pool_id TEXT', // a match pledge: the pool (sponsor's match) it charges; one per (pool, item)
    "manage_token TEXT NOT NULL DEFAULT ''", // unused: manage links are derived (HMAC), never stored
    'checkout_ref TEXT', // Stripe Checkout Session / PayPal setup token
    'customer_ref TEXT',
    'setup_ref TEXT',
    'payment_method_ref TEXT', // Stripe PaymentMethod / PayPal vault token
    'payment_ref TEXT', // Stripe PaymentIntent or paid Invoice / PayPal capture
    'pay_link_ref TEXT',
    'pay_link_url TEXT',
    'pay_link_due_at TEXT',
    'email TEXT', // from the provider; private, maintainer-only
    'start_network TEXT', // HMAC of the starting network block, for the daily cap on new checkouts (M6)
    'consent_text TEXT NOT NULL', // exactly what the pledger agreed to
    // agent_draft: started from a pledge link an agent drafted (the demand test's metric). Only this
    // marker and the agent's declared name are kept, nothing about the person.
    'origin TEXT',
    'agent_name TEXT',
    'deadline_at TEXT NOT NULL',
    'last_error TEXT',
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
    'activated_at TEXT',
    'charge_attempted_at TEXT',
    'collected_at TEXT',
    'closed_at TEXT',
  ],
  // A company promise's billing details: private (the maintainer and the provider only), apart from
  // `pledges` so no pledge listing can carry them by accident. Every field is the company's own text.
  // The only public trace is `recognition_approved`, the maintainer's approved "funded by" name,
  // shown once the invoice is paid.
  billing_details: [
    'pledge_id TEXT PRIMARY KEY REFERENCES pledges(id)',
    'legal_name TEXT NOT NULL',
    'email TEXT NOT NULL',
    'email_confirmed_at TEXT',
    'po_number TEXT',
    'reference TEXT',
    'address TEXT', // JSON {line1, line2, city, postal_code, state, country}
    'tax_id_type TEXT',
    'tax_id_value TEXT',
    'recognition_requested INTEGER NOT NULL DEFAULT 0',
    'recognition_text TEXT', // as the company typed it: stranger text, never shown unapproved
    'recognition_approved TEXT', // the maintainer's approved version (promise 11); null = none
    'revision INTEGER NOT NULL DEFAULT 0', // bumped when the maintainer corrects the details (a fresh provider customer)
    'email_change_pending INTEGER NOT NULL DEFAULT 0', // the maintainer changed the email; nothing is invoiced until the new address confirms
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
  ],
  // A sponsor's offer to match small pledges ("a match" on the board). Never a balance: each match is
  // charged (or invoiced) from the sponsor to the maintainer per item, from pledges actually collected.
  match_pools: [
    'id TEXT PRIMARY KEY',
    'project_id TEXT NOT NULL REFERENCES projects(id)',
    'feature_id TEXT REFERENCES features(id)', // null: every item of the project
    "status TEXT NOT NULL DEFAULT 'pending'", // pending | offered | active | ended | withdrawn | declined | canceled
    "collect_by TEXT NOT NULL DEFAULT 'card'",
    'cap_cents INTEGER NOT NULL',
    'ratio_pct INTEGER NOT NULL',
    'per_pledge_cap_cents INTEGER NOT NULL',
    'ends_at TEXT NOT NULL',
    "currency TEXT NOT NULL DEFAULT 'usd'",
    'rail TEXT NOT NULL',
    'livemode INTEGER NOT NULL DEFAULT 0',
    'checkout_ref TEXT',
    'customer_ref TEXT',
    'setup_ref TEXT',
    'payment_method_ref TEXT',
    'email TEXT', // private
    'consent_text TEXT NOT NULL',
    'invoice_due_days INTEGER',
    'invoice_grace_days INTEGER',
    'pay_link_days INTEGER', // card-funded: days to pay if a match's charge fails (in the consent)
    'accepted_at TEXT',
    'activated_at TEXT',
    'closed_at TEXT',
    'method_released_at TEXT',
    'last_error TEXT',
    'start_network TEXT',
    // The sponsor's billing details (invoice-funded) and public name: private, like billing_details.
    'legal_name TEXT',
    'email_confirmed_at TEXT',
    'po_number TEXT',
    'reference TEXT',
    'address TEXT',
    'tax_id_type TEXT',
    'tax_id_value TEXT',
    'recognition_text TEXT', // as the sponsor typed it: stranger text
    'recognition_approved TEXT', // the maintainer's approved version; null shows "a sponsor"
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
  ],
  // Which collected pledges each match covered, and for how much (the audit).
  match_lines: [
    'pool_id TEXT NOT NULL REFERENCES match_pools(id)',
    'match_pledge_id TEXT NOT NULL REFERENCES pledges(id)',
    'pledge_id TEXT NOT NULL REFERENCES pledges(id)',
    'counted_cents INTEGER NOT NULL',
    'matched_cents INTEGER NOT NULL',
    'PRIMARY KEY (pool_id, pledge_id)',
  ],
  // Every correction the maintainer made to a company's billing details, with old and new values.
  // The owner's eyes only (the Money page); never in the decision log, which an agent can read.
  billing_changes: [
    'id TEXT PRIMARY KEY',
    'pledge_id TEXT NOT NULL REFERENCES pledges(id)',
    'field TEXT NOT NULL',
    'old_value TEXT',
    'new_value TEXT',
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
  ],
  // Messages owed to funders (a deadline extension with a cancel link): emailed when an email
  // provider is configured, otherwise listed on /admin to send by hand.
  notices: [
    'id TEXT PRIMARY KEY',
    'pledge_id TEXT NOT NULL REFERENCES pledges(id)',
    'kind TEXT NOT NULL',
    'email TEXT',
    'subject TEXT NOT NULL',
    'body TEXT NOT NULL',
    'old_deadline TEXT', // the pledge moves old → new only once this was delivered
    'new_deadline TEXT',
    'sent_at TEXT',
    'error TEXT',
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
  ],
  // The same for a match offer's sponsor (its billing email to confirm): no pledge exists yet to refer to.
  pool_notices: [
    'id TEXT PRIMARY KEY',
    'pool_id TEXT NOT NULL REFERENCES match_pools(id)',
    'kind TEXT NOT NULL',
    'email TEXT',
    'subject TEXT NOT NULL',
    'body TEXT NOT NULL',
    'sent_at TEXT',
    'error TEXT',
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
  ],
  // "Mine's different": a duplicate suggestion someone declined, so it is never shown to them again.
  // `who` is an HMAC of their browser token, or of their draft's words when they have none.
  declined_suggestions: [
    'project_id TEXT NOT NULL',
    'who TEXT NOT NULL',
    'feature_id TEXT NOT NULL',
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
    'PRIMARY KEY (project_id, who, feature_id)',
  ],
  // Webhook idempotency: a provider event id, once its handler has succeeded.
  provider_events: ['id TEXT PRIMARY KEY', 'provider TEXT NOT NULL', 'type TEXT NOT NULL', `received_at TEXT NOT NULL DEFAULT ${NOW}`],
  // The maintainer's passkeys: the only thing that can approve a money operation (src/approvals).
  // Several are fine (phone, laptop, a hardware key); any one of them approves.
  passkeys: ['id TEXT PRIMARY KEY', 'public_key TEXT NOT NULL', 'counter INTEGER NOT NULL DEFAULT 0', 'transports TEXT', "name TEXT NOT NULL DEFAULT 'passkey'", 'last_used_at TEXT', `created_at TEXT NOT NULL DEFAULT ${NOW}`],
  // One-time recovery codes, shown once at enrolment. Only hashes are kept; one re-enrols a passkey.
  recovery_codes: ['hash TEXT PRIMARY KEY', 'used_at TEXT', `created_at TEXT NOT NULL DEFAULT ${NOW}`],
  // A passkey sign-in to /admin. Only a hash of the cookie is kept.
  // `passkey_id` is the passkey that signed in: revoking it ends its sessions (security N7).
  admin_sessions: ['id_hash TEXT PRIMARY KEY', 'expires_at TEXT NOT NULL', 'passkey_id TEXT', `created_at TEXT NOT NULL DEFAULT ${NOW}`],
  // Single-use WebAuthn challenges for enrolment and sign-in (approvals keep theirs on the row).
  challenges: ['value TEXT PRIMARY KEY', 'purpose TEXT NOT NULL', 'expires_at TEXT NOT NULL'],
  // Money (and other guarded) operations waiting for the maintainer. Runs the stored arguments
  // exactly, once, after a passkey approval bound to their hash.
  approvals: [
    'id TEXT PRIMARY KEY',
    'op TEXT NOT NULL',
    'args TEXT NOT NULL',
    'args_hash TEXT NOT NULL',
    "tier TEXT NOT NULL DEFAULT 'approval'", // approval (passkey) | confirm (a signed-in click)
    'project_id TEXT',
    'feature_id TEXT',
    'subject_version TEXT', // the request as it was when asked; a change refuses the approval
    'summary TEXT NOT NULL', // the effect in plain words, as it was when asked
    'requested_by TEXT NOT NULL',
    // owner | agent: who asked. An agent may withdraw only what agents asked for (security N6);
    // the owner asking for the same thing makes it theirs. Null (older rows) counts as the owner's.
    'requested_kind TEXT',
    "status TEXT NOT NULL DEFAULT 'pending'", // pending | running | done | failed | rejected | withdrawn | expired
    'challenge TEXT', // the WebAuthn challenge bound to this approval and one decision; single use
    'challenge_decision TEXT',
    'result TEXT',
    'expires_at TEXT NOT NULL',
    'decided_at TEXT',
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
  ],
  // Counts for the agent demand test that no other row records: a pledge link an agent drafted was
  // opened in a browser (kind 'draft_opened'). No address, token or anything about the person.
  agent_events: [
    'id TEXT PRIMARY KEY',
    'project_id TEXT NOT NULL',
    'feature_id TEXT NOT NULL',
    'kind TEXT NOT NULL',
    'agent_name TEXT',
    `created_at TEXT NOT NULL DEFAULT ${NOW}`,
  ],
  // Small fetched lists (Apple's Private Relay egress ranges).
  cache: ['key TEXT PRIMARY KEY', 'value TEXT NOT NULL', 'fetched_at TEXT NOT NULL'],
};

db.exec('PRAGMA journal_mode = WAL;');
const columnsOf = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
if (columnsOf('votes').includes('voter_fingerprint')) db.exec('ALTER TABLE votes RENAME COLUMN voter_fingerprint TO browser_token');
/** Add the columns an older database lacks (the one place that asks SQLite what a table has). */
export function addColumns(table: string, cols: readonly string[]) {
  const have = columnsOf(table);
  for (const col of cols) {
    const name = col.split(' ')[0];
    if (/^[a-z_]+$/.test(name) && !have.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col.replace(` DEFAULT ${NOW}`, '')}`);
  }
}
/**
 * Give a table a `seq INTEGER` column that orders rows made in the same second. A table from before it
 * keeps the order it had (SQLite's rowid, read here once). New rows take NEXT_SEQ: one process writes a
 * database (pledges/lease.ts), so no two rows get the same one.
 */
export function addSequence(table: string) {
  const old = !columnsOf(table).includes('seq');
  addColumns(table, ['seq INTEGER']);
  if (old) db.exec(`UPDATE ${table} SET seq = rowid`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_seq ON ${table}(seq)`);
}
export const NEXT_SEQ = (table: string) => `(SELECT COALESCE(MAX(seq), 0) + 1 FROM ${table})`;
for (const [table, cols] of Object.entries(TABLES)) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (${cols.join(', ')})`);
  addColumns(table, cols);
}
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_features_project ON features(project_id);
  CREATE INDEX IF NOT EXISTS idx_votes_feature ON votes(feature_id, status);
  CREATE INDEX IF NOT EXISTS idx_votes_network ON votes(feature_id, network_key);
  CREATE INDEX IF NOT EXISTS idx_votes_block ON votes(feature_id, network_block);
  CREATE INDEX IF NOT EXISTS idx_votes_proof ON votes(proof_id);
  CREATE INDEX IF NOT EXISTS idx_comments_feature ON comments(feature_id);
  CREATE INDEX IF NOT EXISTS idx_comments_proof ON comments(proof_id);
  CREATE INDEX IF NOT EXISTS idx_decisions_project ON decisions(project_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_pledges_feature ON pledges(feature_id);
  CREATE INDEX IF NOT EXISTS idx_pledges_status ON pledges(status);
  CREATE INDEX IF NOT EXISTS idx_pledges_start ON pledges(start_network, created_at);
  CREATE INDEX IF NOT EXISTS idx_pledges_payment ON pledges(payment_ref);
  -- One match per (pool, item), ever: the root of "a match is never charged twice".
  CREATE UNIQUE INDEX IF NOT EXISTS uq_pledges_match ON pledges(pool_id, feature_id) WHERE pool_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_pools_project ON match_pools(project_id, status);
  CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_agent_events_project ON agent_events(project_id, created_at);
  -- Rows from before the two lists: a proposal is a staged community request (or, if the
  -- maintainer wrote it, a roadmap item); a comment the maintainer hid stays hidden.
  UPDATE features SET status = CASE source WHEN 'maintainer' THEN 'roadmap' ELSE 'staged' END WHERE status IN ('proposed', 'queued');
`);
if (columnsOf('comments').includes('hidden')) db.exec("UPDATE comments SET status = 'hidden', hidden = 0 WHERE hidden = 1");
