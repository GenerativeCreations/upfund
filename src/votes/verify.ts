/**
 * The one server-side boundary for anonymous input: verifyVote() takes what the browser's
 * proveVote() sent, plus coarse signals, and returns one verdict, **counted** or **held (reasons)**.
 * A hold only ever costs promotion weight: the voter always sees "✓ voted", and only the
 * maintainer sees holds and their reasons.
 *
 * Inside, pluggable proofs. v1 ships proof-of-work (ALTCHA, self-hosted). The Apple device check,
 * Turnstile and identity plugs implement the same VoteProof and drop into `proofs`.
 * Pure apart from the proofs themselves: storage is behind VoteHistory, so it runs in a test.
 */
import { createHmac } from 'node:crypto';
import { createChallenge, verifySolution } from 'altcha-lib/v1';
import { iso } from '../core';
import { networkCapOf, type VotingConfig } from './config';
import { browserFamily, networkGroups, primaryLanguage, type GroupLevel, type GroupSize } from './signals';

export interface VoteProof {
  name: string;
  /** What the browser needs before it can prove anything (a challenge). */
  challenge(): Promise<unknown>;
  /** Check what the browser sent. `id` names a single-use proof, so it can't be spent twice. */
  verify(payload: unknown): Promise<{ ok: true; id?: string } | { ok: false; reason: string }>;
}

export const POW_MAX_NUMBER = Number(process.env.UPFUND_POW_MAX) > 0 ? Number(process.env.UPFUND_POW_MAX) : 300_000;

/** ALTCHA proof-of-work (SHA-256, the v1 protocol), self-hosted: the browser solves it with altcha-lib's own solver. */
export function powProof(hmacKey: string, maxNumber = POW_MAX_NUMBER, ttlMs = 15 * 60_000): VoteProof {
  return {
    name: 'pow',
    challenge: () => createChallenge({ hmacKey, maxNumber, algorithm: 'SHA-256', expires: new Date(Date.now() + ttlMs) }),
    async verify(payload) {
      if (typeof payload !== 'string' || !payload || payload.length > 2000) return { ok: false, reason: 'pow_missing' };
      const ok = await verifySolution(payload, hmacKey, true).catch(() => false);
      if (!ok) return { ok: false, reason: 'pow_invalid' };
      return { ok: true, id: `pow:${JSON.parse(atob(payload)).signature}` };
    },
  };
}

export interface VoteInput {
  kind: 'vote' | 'comment';
  /** The browser token (a random id the board keeps in localStorage). */
  token: string | null;
  ip: string;
  userAgent: string;
  /** Read only for the maintainer's coarse view (a primary language from a fixed list); never a key. */
  acceptLanguage: string;
  /** Proof payloads by proof name, as proveVote() sent them. */
  proofs: Record<string, unknown>;
  /** The request's own secret: its keys can't be linked to any other request's. */
  secret: string;
  now: Date;
}

/** The HMAC of each network group the input came from, by level (IPv4 has no "site" level). */
export type NetworkKeys = Partial<Record<GroupLevel, string>>;

/** What the guards need to know about earlier input on the same request. */
export interface VoteHistory {
  /** Votes (any status) with this private-tab key. */
  sameProfile(profileKey: string): number;
  /** Votes from this group that count (counted or released), over the request's whole life. */
  countedFrom(level: GroupLevel, key: string): number;
  /** Input (any status) from this group since a time. */
  sameNetworkSince(level: GroupLevel, key: string, sinceIso: string): number;
  proofSpent(id: string): boolean;
  /** Store the verdict. Called synchronously right after the reads, so two at once can't both slip under the allowance. */
  record(checked: Checked): void;
}

export interface VoteGuards {
  config: Pick<VotingConfig, 'proofs' | 'graceVotesPerProfile' | 'networkCap'>;
  proofs: Record<string, VoteProof>;
  isRelayExit(ip: string): boolean;
  /** A burst is this many from one address-level network within the window; wider groups scale up. */
  burst?: { limit: number; windowMs: number };
}

export const DEFAULT_BURST = { limit: 5, windowMs: 10 * 60_000 };

/**
 * How each group size scales the address-level limits. The cap is counted votes per request, ever
 * (beyond it votes are held however many "profiles" they claim); the burst is input per window.
 * Wider groups get more room: an IPv4 /24 most, because carrier-grade NAT puts many real people
 * there. The same rule for every network: no list of "bad" ranges.
 */
export const GROUP_SCALE: Record<GroupSize, { cap: number; burst: number }> = {
  'v4/32': { cap: 1, burst: 1 },
  'v6/64': { cap: 1, burst: 1 },
  'v6/56': { cap: 2, burst: 2 },
  'v6/48': { cap: 4, burst: 4 },
  'v4/24': { cap: 8, burst: 8 },
};

export type Verdict = 'counted' | 'held';

export interface Checked {
  verdict: Verdict;
  reasons: string[];
  /** The reasons that are about a proof: missing, wrong, spent, or of a kind this server can't check. */
  failedProofs: string[];
  profileKey: string | null;
  networkKeys: NetworkKeys;
  proofId: string | null;
  /** For the maintainer and the decision log: coarse, and never a raw address or key. */
  signals: Record<string, unknown>;
}

const keyed = (secret: string, s: string) => createHmac('sha256', secret).update(s).digest('base64url').slice(0, 22);

export async function verifyVote(input: VoteInput, history: VoteHistory, guards: VoteGuards): Promise<Checked> {
  const reasons: string[] = [];
  const proofs: Record<string, string> = {};
  let proofId: string | null = null;
  const results = await Promise.all(
    guards.config.proofs.map(async (name) => {
      const plug = guards.proofs[name];
      return [name, plug ? await plug.verify(input.proofs[name]) : { ok: false as const, reason: `${name}_unavailable` }] as const;
    }),
  );
  // No awaits from here on: the reads and the record happen together.
  for (const [name, r] of results) {
    proofs[name] = !r.ok ? r.reason : r.id && history.proofSpent(r.id) ? `${name}_reused` : 'ok';
    if (proofs[name] !== 'ok') reasons.push(proofs[name]);
    else if (r.ok && r.id) proofId = r.id;
  }
  const failedProofs = [...reasons];
  if (!input.token) reasons.push('no_browser_token');

  // Relay users share exits with strangers: their network is no signal, so no key exists.
  const relay = guards.isRelayExit(input.ip);
  const groups = relay ? [] : networkGroups(input.ip);
  const family = browserFamily(input.userAgent);
  const networkKeys: NetworkKeys = Object.fromEntries(groups.map((g) => [g.level, keyed(input.secret, `net|${g.size}|${g.id}`)]));
  // The private-tab key: the address-level network and the browser family, both outside a
  // script's free choice of text. A private window shares both with the normal one.
  const profileKey = relay ? null : keyed(input.secret, `profile|${groups[0].size}|${groups[0].id}|${family}`);

  // The grace allowance: the first N from one network + browser family count (a household, a
  // small office); beyond that it looks like a private-tab repeat.
  const before = profileKey && input.kind === 'vote' ? history.sameProfile(profileKey) : 0;
  if (before >= guards.config.graceVotesPerProfile) reasons.push('private_tab_repeat');

  // The life-of-request cap: however many browser families or tokens a network claims, it gives
  // one request only so many counted votes, at every group size.
  const cap = networkCapOf(guards.config);
  const counted: Record<string, number> = {};
  let cappedAt: GroupSize | null = null;
  if (input.kind === 'vote') {
    for (const g of groups) {
      counted[g.size] = history.countedFrom(g.level, networkKeys[g.level]!);
      if (!cappedAt && counted[g.size] >= cap * GROUP_SCALE[g.size].cap) cappedAt = g.size;
    }
    if (cappedAt) reasons.push('network_cap');
  }

  // A burst only counts as one if it is concentrated on one network. A diverse burst (a link on a
  // busy site) arrives from many networks and is organic.
  const burst = guards.burst ?? DEFAULT_BURST;
  const since = iso(new Date(input.now.getTime() - burst.windowMs));
  const recent: Record<string, number> = {};
  let burstAt: GroupSize | null = null;
  for (const g of groups) {
    recent[g.size] = history.sameNetworkSince(g.level, networkKeys[g.level]!, since);
    if (!burstAt && recent[g.size] >= burst.limit * GROUP_SCALE[g.size].burst) burstAt = g.size;
  }
  if (burstAt) reasons.push('burst_one_network');

  const signals = {
    browser: family,
    language: primaryLanguage(input.acceptLanguage),
    relay,
    proofs,
    same_profile_before: before,
    counted_from_network: counted,
    recent_from_network: recent,
    ...(cappedAt ? { capped_at: cappedAt } : {}),
    ...(burstAt ? { burst_at: burstAt } : {}),
  };
  const checked: Checked = { verdict: reasons.length ? 'held' : 'counted', reasons, failedProofs, profileKey, networkKeys, proofId, signals };
  history.record(checked);
  return checked;
}
