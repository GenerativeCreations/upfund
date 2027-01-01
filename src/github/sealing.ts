/**
 * The maintainer's GitHub credentials at rest, and the single-use `state` of the connect flow.
 *
 * Sealing: AES-256-GCM under a key derived (HKDF-SHA256) from UPFUND_SECRET. The App's private key
 * and webhook secret are sealed before they touch the database and opened only in memory to sign a
 * JWT or check a webhook. Without UPFUND_SECRET there is no key worth the name (it would sit in the
 * same database as what it locks), so connecting GitHub is refused until it is set. Changing
 * UPFUND_SECRET makes the sealed secrets unreadable: disconnect and connect again.
 *
 * State (security M8): `<id>.<mac>`, where the MAC binds the id to the purpose and to a hash of the
 * maintainer's passkey session. It is stored, expires in an hour (GitHub's own limit for the
 * manifest flow), and is spent by the first use, whether or not that use succeeds.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { CoreError } from '../core';
import { db } from '../db';

const STATE_MS = 60 * 60_000;

/** True when UPFUND_SECRET can key the seal (32+ characters, like production requires). */
export const canSeal = () => (process.env.UPFUND_SECRET?.trim() ?? '').length >= 32;

function key(info: string): Buffer {
  const secret = process.env.UPFUND_SECRET?.trim() ?? '';
  if (secret.length < 32) {
    throw new CoreError(409, 'secret_required', {
      hint: 'Set UPFUND_SECRET (32+ random characters, e.g. `openssl rand -hex 32`) in .env and restart. It encrypts the keys kept on this server.',
    });
  }
  return Buffer.from(hkdfSync('sha256', secret, 'upfund', info, 32));
}

/** What is being locked away: each kind has its own key, and its own words for when it can't be read. */
export interface Purpose {
  info: string;
  unreadable: string;
  hint: string;
}
const GITHUB: Purpose = { info: 'github-app-secrets v1', unreadable: 'github_secrets_unreadable', hint: 'UPFUND_SECRET changed since GitHub was connected. Disconnect, then connect again.' };

/** Seal a JSON value: `v1.<base64url(iv | tag | ciphertext)>`. */
export function seal(value: unknown, purpose = GITHUB): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(purpose.info), iv);
  const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
  return 'v1.' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url');
}

export function open<T>(sealed: string, purpose = GITHUB): T {
  const raw = Buffer.from(sealed.replace(/^v1\./, ''), 'base64url');
  try {
    const d = createDecipheriv('aes-256-gcm', key(purpose.info), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')) as T;
  } catch (e) {
    if (e instanceof CoreError) throw e;
    throw new CoreError(409, purpose.unreadable, { hint: purpose.hint });
  }
}

// ─── State ──────────────────────────────────────────────────────────────────────────────────────

db.exec(`CREATE TABLE IF NOT EXISTS github_states (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  session_hash TEXT NOT NULL,
  account TEXT,
  request_id TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT
)`);

const mac = (id: string, purpose: string, session: string) => createHmac('sha256', key('github-connect-state v1')).update(`${id}|${purpose}|${session}`).digest('base64url');
export const sessionHash = (sessionId: string) => createHash('sha256').update(`upfund-session|${sessionId}`).digest('base64url');

export interface StateRow {
  id: string;
  purpose: string;
  account: string | null;
  request_id: string | null;
}

export function mintState(purpose: 'manifest' | 'install', session: string, extra: { account?: string | null; requestId?: string | null } = {}) {
  const now = new Date();
  db.prepare('DELETE FROM github_states WHERE expires_at < ?').run(now.toISOString());
  const id = randomBytes(18).toString('base64url');
  const expiresAt = new Date(now.getTime() + STATE_MS).toISOString();
  db.prepare('INSERT INTO github_states (id, purpose, session_hash, account, request_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, purpose, session, extra.account ?? null, extra.requestId ?? null, expiresAt);
  return { state: `${id}.${mac(id, purpose, session)}`, expiresAt };
}

/** Spend a state: it must be ours, for this purpose and this session, unused and unexpired. */
export function spendState(state: unknown, purpose: 'manifest' | 'install', session: string | undefined): StateRow {
  const m = /^([A-Za-z0-9_-]{24})\.([A-Za-z0-9_-]{43})$/.exec(String(state ?? ''));
  if (!m || !session) throw new CoreError(400, 'bad_state', { hint: 'This link did not come from this server and this sign-in. Start again from Settings → GitHub.' });
  const want = Buffer.from(mac(m[1], purpose, session));
  if (!timingSafeEqual(want, Buffer.from(m[2]))) throw new CoreError(400, 'bad_state', { hint: 'This link did not come from this server and this sign-in. Start again from Settings → GitHub.' });
  const now = new Date().toISOString();
  const spent = db.prepare('UPDATE github_states SET used_at = ? WHERE id = ? AND purpose = ? AND session_hash = ? AND used_at IS NULL AND expires_at > ?').run(now, m[1], purpose, session, now);
  if (Number(spent.changes) !== 1) throw new CoreError(409, 'state_used_or_expired', { hint: 'That step was already finished, or took over an hour. Start again from Settings → GitHub.' });
  return db.prepare('SELECT id, purpose, account, request_id FROM github_states WHERE id = ?').get(m[1]) as unknown as StateRow;
}
