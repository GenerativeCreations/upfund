/**
 * Agent keys: what the maintainer hands an agent so it can look after the boards without them.
 *
 * A key does what UPFUND_TRIAGE_TOKEN does (tidy, and propose everything else), plus the few
 * operations marked `keyRuns` in the registry, which it runs without the one-click confirm. It is
 * never the owner: anything about money still waits for a passkey, and a key can't make, list or
 * revoke keys. Making one takes a signed-in session and a fresh passkey touch; taking one back takes
 * only the session, so it is quick when it matters. The key is shown once and stored as a hash.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { CoreError } from '../core';
import { db, uid } from '../db';
import { assertedFor } from './passkey';

db.exec(`
  CREATE TABLE IF NOT EXISTS agent_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    hint TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    revoked_at TEXT
  );
`);

const iso = (d = new Date()) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const KEY_PREFIX = 'upf_agent_';
/** Keys in use at once. A person has a handful of agents; more than this is a mistake or an attack. */
const MAX_KEYS = 20;

interface Row {
  id: string;
  name: string;
  hint: string;
  created_at: string;
  last_used_at: string | null;
}

/** The keys that work now, newest first. Never the key itself. */
export const listKeys = () => db.prepare('SELECT id, name, hint, created_at, last_used_at FROM agent_keys WHERE revoked_at IS NULL ORDER BY created_at DESC').all() as unknown as Row[];

/** A new key, shown in this answer and never again. */
export async function createKey(name: unknown, stepUp: AuthenticationResponseJSON) {
  await assertedFor('step-up:agent-key', stepUp);
  // Control characters and quotes are dropped: the name is shown in the activity log as who did it.
  const clean = String(name ?? '').replace(/[\p{C}"]/gu, '').trim().slice(0, 60) || 'agent';
  if (listKeys().length >= MAX_KEYS) throw new CoreError(409, 'too_many_keys', { max: MAX_KEYS });
  const key = KEY_PREFIX + randomBytes(32).toString('base64url');
  const id = uid();
  db.prepare('INSERT INTO agent_keys (id, name, hint, key_hash, created_at) VALUES (?, ?, ?, ?, ?)').run(id, clean, key.slice(-4), sha(key), iso());
  return { key, id, keys: listKeys() };
}

export function revokeKey(id: string) {
  if (!Number(db.prepare('UPDATE agent_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(iso(), id).changes)) throw new CoreError(404, 'key_not_found');
  return { revoked: true, keys: listKeys() };
}

/** The live key a bearer token is, or null. Looked up by hash, so nothing about the key leaks through timing. */
export function keyFor(token: string): { id: string; actor: string } | null {
  if (!token.startsWith(KEY_PREFIX)) return null;
  const k = db.prepare('SELECT id, name, hint, last_used_at FROM agent_keys WHERE key_hash = ? AND revoked_at IS NULL').get(sha(token)) as Row | undefined;
  if (!k) return null;
  // Good to the minute, so a busy agent doesn't write on every call.
  if (!k.last_used_at || Date.now() - Date.parse(k.last_used_at) > 60_000) db.prepare('UPDATE agent_keys SET last_used_at = ? WHERE id = ?').run(iso(), k.id);
  return { id: k.id, actor: `agent key "${k.name}" (…${k.hint})` };
}
