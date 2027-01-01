/**
 * The maintainer's passkeys (WebAuthn). A passkey is the only way to approve a money operation and
 * the only way to sign in to /admin. It is tied to this site's origin, so a lookalike page that an
 * injected agent relays can't use it (security C1). No token approves anything.
 *
 * Standard WebAuthn, with no platform assumptions: Touch ID / Face ID, Android, Windows Hello,
 * password-manager passkeys, hardware keys, and a phone scanning a QR code for a desktop with no
 * biometrics all work. User verification (a PIN or biometric) is required.
 *
 *   enrol     the first passkey, with the setup code the server prints to its log at start-up
 *             while none exists (or UPFUND_BOOTSTRAP_TOKEN, if set). It returns one-time recovery
 *             codes, once. After that neither opens anything.
 *   more      further passkeys (a phone, a laptop, a backup key) from a signed-in session plus a
 *             fresh assertion from one already enrolled; listed and revocable the same way.
 *   recover   a recovery code enrols a new passkey and retires every other one, every session and
 *             the old codes. There is no CLI, MCP or token path that resets passkeys.
 *   approve   a fresh assertion whose challenge is bound to one approval and one decision.
 *
 * WebAuthn needs HTTPS, or http://localhost in development (not 127.0.0.1: a relying party is a
 * name, never an IP address).
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { db } from '../db';
import { CoreError, iso } from '../core';

/** The relying party: from PUBLIC_URL, never from the request (a Host header is attacker-set). */
export function relyingParty() {
  const base = process.env.PUBLIC_URL?.trim().replace(/\/+$/, '') || `http://localhost:${Number(process.env.PORT) || 4000}`;
  const u = new URL(base);
  // The site a passkey belongs to (rpID) is the hostname: the browser enforces it and it can't be
  // renamed. What we choose is the account name a password manager lists under that site, so it
  // says which Upfund this is: "Upfund maintainer · localhost:4000", "… · fund.example.com".
  return { rpID: u.hostname, origin: u.origin, name: 'Upfund', account: `Upfund maintainer · ${u.host}` };
}

const sha = (s: string) => createHash('sha256').update(s).digest('base64url');
const later = (ms: number) => iso(new Date(Date.now() + ms));

interface Passkey {
  id: string;
  public_key: string;
  counter: number;
  transports: string | null;
}
const passkeys = () => db.prepare('SELECT id, public_key, counter, transports FROM passkeys').all() as unknown as Passkey[];
export const hasPasskey = () => passkeys().length > 0;

function saveChallenge(value: string, purpose: string) {
  db.prepare('DELETE FROM challenges WHERE expires_at < ?').run(iso(new Date()));
  db.prepare('INSERT INTO challenges (value, purpose, expires_at) VALUES (?, ?, ?)').run(value, purpose, later(5 * 60_000));
}
/** Spend a challenge: true once, if it exists for this purpose and hasn't expired. */
function spendChallenge(value: string, purpose: string) {
  return Number(db.prepare('DELETE FROM challenges WHERE value = ? AND purpose = ? AND expires_at >= ?').run(value, purpose, iso(new Date())).changes) === 1;
}
const clientChallenge = (response: { response?: { clientDataJSON?: string } }) => {
  try {
    return String(JSON.parse(Buffer.from(String(response?.response?.clientDataJSON), 'base64url').toString('utf8')).challenge ?? '');
  } catch {
    return '';
  }
};

// ─── Registering a passkey (first, further, or on recovery) ──────────────────────────────────

async function registrationOptions(purpose: string) {
  const rp = relyingParty();
  const options = await generateRegistrationOptions({
    rpName: rp.name,
    rpID: rp.rpID,
    userName: rp.account,
    userDisplayName: rp.account,
    attestationType: 'none',
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    excludeCredentials: passkeys().map((k) => ({ id: k.id, transports: JSON.parse(k.transports ?? '[]') })),
  });
  saveChallenge(options.challenge, purpose);
  return options;
}

async function verifyRegistration(response: RegistrationResponseJSON, purpose: string) {
  const challenge = clientChallenge(response);
  if (!spendChallenge(challenge, purpose)) throw new CoreError(400, 'challenge_unknown_or_expired');
  const rp = relyingParty();
  const v = await verifyRegistrationResponse({ response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.rpID, requireUserVerification: true }).catch(
    () => ({ verified: false }) as const,
  );
  if (!v.verified || !('registrationInfo' in v) || !v.registrationInfo) throw new CoreError(400, 'passkey_not_verified');
  return v.registrationInfo.credential;
}

/** Store a passkey. With `onlyIfNone`, only while no passkey exists (compare-and-set): true if stored. */
const insertPasskey = (c: Awaited<ReturnType<typeof verifyRegistration>>, name: unknown, onlyIfNone = false) =>
  Number(
    db
      .prepare(`INSERT INTO passkeys (id, public_key, counter, transports, name) SELECT ?, ?, ?, ?, ?${onlyIfNone ? ' WHERE NOT EXISTS (SELECT 1 FROM passkeys)' : ''}`)
      .run(c.id, Buffer.from(c.publicKey).toString('base64url'), c.counter, JSON.stringify(c.transports ?? []), String(name ?? '').trim().slice(0, 60) || 'passkey').changes,
  ) === 1;

/** One transaction: all of it or none of it. */
function atomically<R>(fn: () => R): R {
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

/** Ten fresh one-time codes; the old ones stop working. Only their hashes are kept. */
function newRecoveryCodes() {
  const codes = Array.from({ length: 10 }, () => (randomBytes(10).toString('hex').toUpperCase().match(/.{4}/g) ?? []).join('-')); // 80 bits each
  db.prepare('DELETE FROM recovery_codes').run();
  for (const c of codes) db.prepare('INSERT INTO recovery_codes (hash) VALUES (?)').run(sha(normalise(c)));
  return codes;
}
const normalise = (code: string) => String(code ?? '').toUpperCase().replace(/[^0-9A-F]/g, '');

/**
 * The setup code: made up by the server itself while no passkey exists, printed once to its log
 * (the Jenkins / Jupyter pattern), kept only as a hash in memory, and forgotten the moment the
 * first passkey lands. Only someone who can read the server's log can claim a fresh deployment,
 * and nobody has to create or store a secret. A restart before enrolment prints a new one.
 * UPFUND_BOOTSTRAP_TOKEN, if set, is accepted instead (tests and scripted set-ups).
 */
let setupCodeHash: Buffer | null = null;
const digest = (s: string) => createHash('sha256').update(s.trim()).digest();
// Typed or pasted: case, dashes and spaces don't matter (the 120 bits are in the hex digits).
const setupDigest = (s: string) => digest(s.toUpperCase().replace(/[^0-9A-F]/g, ''));

/** While no passkey exists (and none is configured), make a setup code and return it to print. */
export function issueSetupCode(): string | null {
  if (hasPasskey() || (process.env.UPFUND_BOOTSTRAP_TOKEN?.trim() ?? '').length >= 20) return null;
  const code = (randomBytes(15).toString('hex').toUpperCase().match(/.{5}/g) ?? []).join('-'); // 120 bits
  setupCodeHash = setupDigest(code);
  return code;
}

/** The setup code (or the configured bootstrap secret) enrols the first passkey, and nothing else, ever. */
function bootstrapMatches(got: string | undefined) {
  if (!got) return false;
  const configured = process.env.UPFUND_BOOTSTRAP_TOKEN?.trim() ?? '';
  if (configured.length >= 20 && timingSafeEqual(digest(got), digest(configured))) return true;
  return setupCodeHash !== null && timingSafeEqual(setupDigest(got), setupCodeHash);
}
function firstEnrolment(bootstrap: string | undefined) {
  if (hasPasskey()) throw new CoreError(403, 'bootstrap_spent');
  if (!bootstrapMatches(bootstrap)) throw new CoreError(401, 'setup_code_wrong');
}

export async function enrolOptions(bootstrap: string | undefined) {
  firstEnrolment(bootstrap);
  return registrationOptions('enrol');
}

/**
 * The first passkey, and the recovery codes, shown this once. The check that none exists is
 * repeated as a compare-and-set on the insert itself (security N7): two enrolments racing past
 * the first check can't both land.
 */
export async function enrol(bootstrap: string | undefined, response: RegistrationResponseJSON & { name?: string }) {
  firstEnrolment(bootstrap);
  const credential = await verifyRegistration(response, 'enrol');
  const codes = atomically(() => {
    if (!insertPasskey(credential, response.name ?? 'first passkey', true)) throw new CoreError(403, 'bootstrap_spent');
    return newRecoveryCodes();
  });
  setupCodeHash = null;
  return { enrolled: true, recovery_codes: codes };
}

// ─── Assertions: sign-in, step-up and approvals ───────────────────────────────────────────────

async function assertionOptions(challenge: Buffer) {
  const keys = passkeys();
  if (!keys.length) throw new CoreError(409, 'no_passkey_enrolled');
  return generateAuthenticationOptions({
    rpID: relyingParty().rpID,
    challenge: new Uint8Array(challenge),
    userVerification: 'required',
    allowCredentials: keys.map((k) => ({ id: k.id, transports: JSON.parse(k.transports ?? '[]') })),
  });
}

/** Check an assertion against an exact expected challenge; bumps the signature counter. Returns the passkey's id. */
export async function verifyAssertion(response: AuthenticationResponseJSON, expectedChallenge: string): Promise<string> {
  const key = passkeys().find((k) => k.id === response?.id);
  if (!key) throw new CoreError(401, 'unknown_passkey');
  const rp = relyingParty();
  const v = await verifyAuthenticationResponse({
    response,
    expectedChallenge,
    expectedOrigin: rp.origin,
    expectedRPID: rp.rpID,
    requireUserVerification: true,
    credential: { id: key.id, publicKey: new Uint8Array(Buffer.from(key.public_key, 'base64url')), counter: key.counter, transports: JSON.parse(key.transports ?? '[]') },
  }).catch(() => ({ verified: false }) as const);
  if (!v.verified || !('authenticationInfo' in v)) throw new CoreError(401, 'passkey_not_verified');
  db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').run(v.authenticationInfo.newCounter, iso(new Date()), key.id);
  return key.id;
}

/** Options for a fresh assertion used for one purpose (sign-in, or a step-up for one action). */
export async function assertionFor(purpose: string) {
  const options = await assertionOptions(randomBytes(32));
  saveChallenge(options.challenge, purpose);
  return options;
}
/** Spend a purpose's challenge and verify the assertion over it. */
export async function assertedFor(purpose: string, response: AuthenticationResponseJSON) {
  const challenge = clientChallenge(response);
  if (!spendChallenge(challenge, purpose)) throw new CoreError(400, 'challenge_unknown_or_expired');
  return verifyAssertion(response, challenge);
}

export const signInOptions = () => assertionFor('session');

export const SESSION_COOKIE = 'upfund_session';
const SESSION_MS = 8 * 3_600_000;

/** A verified sign-in: a new session id (the caller sets it as the cookie; only its hash is kept). */
export async function signIn(response: AuthenticationResponseJSON) {
  const passkeyId = await assertedFor('session', response);
  const id = randomBytes(32).toString('base64url');
  db.prepare('DELETE FROM admin_sessions WHERE expires_at < ?').run(iso(new Date()));
  db.prepare('INSERT INTO admin_sessions (id_hash, expires_at, passkey_id) VALUES (?, ?, ?)').run(sha(id), later(SESSION_MS), passkeyId);
  return { id, maxAgeSeconds: SESSION_MS / 1000 };
}

/** A live session whose passkey is still enrolled (a revoked passkey's sessions are gone, and wouldn't count). */
export const sessionValid = (id: string | undefined) =>
  Boolean(
    id &&
      db
        .prepare('SELECT 1 AS x FROM admin_sessions WHERE id_hash = ? AND expires_at > ? AND (passkey_id IS NULL OR passkey_id IN (SELECT id FROM passkeys))')
        .get(sha(id), iso(new Date())),
  );
export const signOut = (id: string | undefined) => id && db.prepare('DELETE FROM admin_sessions WHERE id_hash = ?').run(sha(id));

/** The options for approving (or rejecting) one approval: the challenge commits to both. */
export async function bindingOptions(binding: string) {
  return assertionOptions(createHash('sha256').update(binding).update(randomBytes(16)).digest());
}

// ─── Managing passkeys (signed in, plus a fresh assertion each time) ──────────────────────────

export const listPasskeys = () =>
  (db.prepare('SELECT id, name, created_at, last_used_at FROM passkeys ORDER BY created_at').all() as { id: string; name: string; created_at: string; last_used_at: string | null }[]).map(
    (k) => ({ ...k, id_hint: `${k.id.slice(0, 6)}…` }),
  );

/** Step 1 of adding a passkey: prove an enrolled one is present, then get registration options. */
export async function addOptions(stepUp: AuthenticationResponseJSON) {
  await assertedFor('step-up:add', stepUp);
  return registrationOptions('add');
}
export async function add(response: RegistrationResponseJSON & { name?: string }) {
  insertPasskey(await verifyRegistration(response, 'add'), response.name);
  return { added: true, passkeys: listPasskeys() };
}

export async function revoke(id: string, stepUp: AuthenticationResponseJSON) {
  await assertedFor(`step-up:revoke:${id}`, stepUp);
  if (passkeys().length <= 1) throw new CoreError(409, 'last_passkey');
  const ended = atomically(() => {
    if (!Number(db.prepare('DELETE FROM passkeys WHERE id = ?').run(id).changes)) throw new CoreError(404, 'passkey_not_found');
    // Its sessions end with it (security N7); so do sessions from before they recorded their passkey.
    return Number(db.prepare('DELETE FROM admin_sessions WHERE passkey_id = ? OR passkey_id IS NULL').run(id).changes);
  });
  return { revoked: true, sessions_ended: ended, passkeys: listPasskeys() };
}

/** New recovery codes (the old ones stop working), shown once. */
export async function regenerateCodes(stepUp: AuthenticationResponseJSON) {
  await assertedFor('step-up:codes', stepUp);
  return { recovery_codes: newRecoveryCodes() };
}

export const recoveryCodesLeft = () => Number((db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NULL').get() as { n: number }).n);

// ─── Recovery: a one-time code re-enrols a passkey ────────────────────────────────────────────

const unusedCode = (code: string) => {
  const hash = sha(normalise(code));
  if (!normalise(code) || !db.prepare('SELECT 1 AS x FROM recovery_codes WHERE hash = ? AND used_at IS NULL').get(hash)) throw new CoreError(401, 'recovery_code_invalid');
  return hash;
};

export async function recoverOptions(code: string) {
  return registrationOptions(`recover:${unusedCode(code)}`);
}

/**
 * The new passkey replaces every other one (a lost phone may be in someone else's hands), every
 * session ends, every agent key stops working, and a fresh set of codes is shown once.
 */
export async function recover(code: string, response: RegistrationResponseJSON & { name?: string }) {
  const hash = unusedCode(code);
  const credential = await verifyRegistration(response, `recover:${hash}`);
  const codes = atomically(() => {
    if (!Number(db.prepare('UPDATE recovery_codes SET used_at = ? WHERE hash = ? AND used_at IS NULL').run(iso(new Date()), hash).changes)) {
      throw new CoreError(401, 'recovery_code_invalid');
    }
    db.prepare('DELETE FROM passkeys').run();
    db.prepare('DELETE FROM admin_sessions').run();
    // Whoever has the lost device may have made agent keys with it.
    db.prepare("UPDATE agent_keys SET revoked_at = ? WHERE revoked_at IS NULL").run(iso(new Date()));
    insertPasskey(credential, response.name ?? 'recovered passkey');
    return newRecoveryCodes();
  });
  return { recovered: true, recovery_codes: codes };
}
