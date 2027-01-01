/**
 * The Eisenhower rule: votes mean *important*, money means *urgent*. The board sorts by money,
 * then by counted votes, then by age. Money exists only on requests the maintainer accepted and
 * priced, so paying can't lift an unvetted request, and votes never count as dollars. On an item whose
 * all-or-nothing goal counts accepted company promises, money is what covers that goal, promises too.
 *
 *              money          no money
 *   votes      first          next (by votes)
 *   no votes   funded         abandon (archived after a quiet period)
 */
import { coveredCents, type GoalRule } from '../core';

export type Band = 'first' | 'funded' | 'next' | 'abandon';

export interface RankableFeature {
  vote_count: number;
  pledged_cents: number;
  collected_cents: number;
  promised_cents?: number;
  all_or_nothing?: GoalRule;
  created_at: string;
}

/** "Has votes" means at least `votesThreshold` counted votes (the model's bandVotesThreshold, 3 by default). */
export const band = (f: RankableFeature, votesThreshold = 3): Band => {
  const voted = Number(f.vote_count) >= votesThreshold;
  return coveredCents(f) > 0 ? (voted ? 'first' : 'funded') : voted ? 'next' : 'abandon';
};

export function rank<T extends RankableFeature>(features: T[], votesThreshold = 3): (T & { band: Band })[] {
  return [...features]
    .sort((a, b) => coveredCents(b) - coveredCents(a) || Number(b.vote_count) - Number(a.vote_count) || a.created_at.localeCompare(b.created_at))
    .map((f) => ({ ...f, band: band(f, votesThreshold) }));
}
