export interface VotingConfig {
  identity: string[];
  requireIdentity: boolean;
  proofs: string[];
  /**
   * Counted votes at which a staged request reaches the maintainer; null = off. With autoPromote
   * off (the v1 default) it is *flagged for review*; with it on, it is promoted, unreviewed.
   */
  promoteAtVotes: number | null;
  /** Promote at the threshold instead of flagging. Off in v1: votes aren't identity-backed yet (security H2). */
  autoPromote: boolean;
  maxAutoPromotionsPerWeek: number;
  /** Votes per network + browser family that count before the rest are held. Any positive integer. */
  graceVotesPerProfile: number;
  /**
   * Counted votes one address-level network (an IPv4 address or IPv6 /64) can give one request over
   * its whole life; null = graceVotesPerProfile + 1. Wider groups scale from it (verify.ts).
   */
  networkCap: number | null;
  /** Counted votes at which an item "has votes" for the bands (the model's bandVotesThreshold). */
  bandVotesThreshold: number;
  /** The "abandon" band (no money, no votes) is archived after this many quiet days. */
  archiveAfterDays: number;
  publicCount: { show: ('interest' | 'votes')[]; refresh: string; labels: { interest: string; votes: string }; round: number };
  /**
   * 👍 reactions on a synced GitHub issue (architecture §9): `separate` shows them as their own
   * "👍 on GitHub" number; `counted` adds them to votes and interest (and so to the ranking and the
   * promotion threshold), though GitHub 👍 can't be de-duplicated against Upfund votes; `hidden`.
   */
  githubReactions: 'separate' | 'counted' | 'hidden';
  /**
   * Votes from agents that declare themselves are always counted apart and shown as "+N from
   * agents". On (off by default), their counted votes also add to votes: the ranking and the
   * promotion threshold.
   */
  agentVotesCount: boolean;
}

export const DEFAULT_VOTING: VotingConfig = {
  identity: ['browser'],
  requireIdentity: false,
  proofs: ['pow'],
  promoteAtVotes: 10,
  autoPromote: false,
  maxAutoPromotionsPerWeek: 5,
  graceVotesPerProfile: 2,
  networkCap: null,
  bandVotesThreshold: 3,
  archiveAfterDays: 90,
  // Interest only: showing counted votes beside it tells an attacker how many of theirs were held
  // (security H1). Counted votes still rank and gate, silently; a developer can show them too.
  publicCount: { show: ['interest'], refresh: '1h', labels: { interest: 'interest', votes: 'votes' }, round: 0 },
  githubReactions: 'separate',
  agentVotesCount: false,
};

/** The address-level cap in effect: the setting, or one more than the grace allowance. */
export const networkCapOf = (c: Pick<VotingConfig, 'networkCap' | 'graceVotesPerProfile'>) => c.networkCap ?? c.graceVotesPerProfile + 1;

export const AVAILABLE = { identity: ['browser'], proofs: ['pow'] };

/** '90s' | '15m' | '1h' | '1d' → milliseconds, or NaN. */
export const durationMs = (s: string) => {
  const m = /^(\d+)\s*(s|m|h|d)$/.exec(String(s).trim());
  return m ? Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] as 's']! : NaN;
};

const posInt = (v: unknown) => Number.isInteger(v) && (v as number) > 0;

/**
 * Merge a (partial) config over the defaults and check it. Throws a message naming the first bad
 * field, so the maintainer's API can answer 400 with it.
 */
export function votingConfig(raw: unknown): VotingConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<VotingConfig>;
  const c: VotingConfig = { ...DEFAULT_VOTING, ...r, publicCount: { ...DEFAULT_VOTING.publicCount, ...r.publicCount, labels: { ...DEFAULT_VOTING.publicCount.labels, ...r.publicCount?.labels } } };
  const bad = (field: string) => {
    throw new Error(`voting.${field}`);
  };
  if (!Array.isArray(c.identity) || !c.identity.length || c.identity.some((x) => !AVAILABLE.identity.includes(x))) bad('identity');
  if (!Array.isArray(c.proofs) || c.proofs.some((x) => !AVAILABLE.proofs.includes(x))) bad('proofs');
  if (typeof c.requireIdentity !== 'boolean') bad('requireIdentity');
  if (typeof c.autoPromote !== 'boolean') bad('autoPromote');
  if (c.networkCap !== null && !posInt(c.networkCap)) bad('networkCap');
  if (!posInt(c.bandVotesThreshold)) bad('bandVotesThreshold');
  if (c.promoteAtVotes !== null && !posInt(c.promoteAtVotes)) bad('promoteAtVotes');
  if (!Number.isInteger(c.maxAutoPromotionsPerWeek) || c.maxAutoPromotionsPerWeek < 0) bad('maxAutoPromotionsPerWeek');
  if (!posInt(c.graceVotesPerProfile)) bad('graceVotesPerProfile');
  if (!posInt(c.archiveAfterDays)) bad('archiveAfterDays');
  const pc = c.publicCount;
  if (!Array.isArray(pc.show) || pc.show.some((x) => x !== 'interest' && x !== 'votes')) bad('publicCount.show');
  if (!(durationMs(pc.refresh) >= 60_000)) bad('publicCount.refresh');
  if (!Number.isInteger(pc.round) || pc.round < 0) bad('publicCount.round');
  if (typeof pc.labels.interest !== 'string' || typeof pc.labels.votes !== 'string') bad('publicCount.labels');
  if (!['separate', 'counted', 'hidden'].includes(c.githubReactions)) bad('githubReactions');
  if (typeof c.agentVotesCount !== 'boolean') bad('agentVotesCount');
  return c;
}
