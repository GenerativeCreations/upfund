/**
 * Who gets what of one sale. The work that is sold earns all of it, and passes the share it agreed
 * to on to the works it was made from. Each of those has now earned something too, and does the
 * same. So a creator keeps being paid through any number of remixes, and nobody has to add it up.
 *
 *   A film sells for $100, passes 20% to the comic it was made from, and the comic passes 20% of
 *   that to the character it was made from: the film keeps $80, the comic $16, the character $4.
 */
export interface SoldWork {
  work: string;
  title: string;
  creator: string;
  /** The part of what this work earns that goes to its sources, all of them together, in percent. */
  share: number;
  /** Its sources, and how that part is divided between them, in percent. Together 100. */
  from: { work: string; percent: number }[];
}
export interface Sheet {
  title: string;
  /** The work that is sold. */
  sold: string;
  works: SoldWork[];
}
export const MAX_WORKS = 100;

/** Whole cents by weight, adding up exactly. What is left over goes to the largest remainders. */
export function divide(cents: number, weights: number[]): number[] {
  const all = weights.reduce((a, b) => a + b, 0);
  if (!all) return weights.map(() => 0);
  const exact = weights.map((w) => (cents * w) / all);
  const out = exact.map(Math.floor);
  const order = exact.map((x, i) => ({ i, rest: x - Math.floor(x) })).sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (const { i } of order.slice(0, cents - out.reduce((a, b) => a + b, 0))) out[i]++;
  return out;
}

/** What is wrong with a sheet, or null. */
export function sheetProblem(s: Sheet): string | null {
  const works = new Map(s.works.map((w) => [w.work, w]));
  if (!s.works.length || s.works.length > MAX_WORKS || works.size !== s.works.length) return 'works_count';
  if (!works.has(s.sold)) return 'sold_work_missing';
  for (const w of s.works) {
    if (!(w.share >= 0 && w.share <= 90)) return 'share_out_of_range';
    if (new Set(w.from.map((f) => f.work)).size !== w.from.length || w.from.some((f) => !works.has(f.work) || f.work === w.work)) return 'source_missing';
    if (w.from.some((f) => !(f.percent >= 0)) || (w.from.length && Math.abs(w.from.reduce((a, f) => a + f.percent, 0) - 100) > 0.01)) return 'split_is_not_100';
  }
  return steps(s) > 10_000 ? 'too_many_paths' : null;
}
/** How many times money is passed on: two works made from each other in turn, many times over, could be endless work. */
function steps(s: Sheet): number {
  const works = new Map(s.works.map((w) => [w.work, w]));
  let n = 0;
  const go = (work: string, path: string[]) => {
    if (++n > 10_000) return;
    for (const f of works.get(work)!.from) if (!path.includes(f.work)) go(f.work, [...path, f.work]);
  };
  go(s.sold, [s.sold]);
  return n;
}

/**
 * Every work's part of `cents`, in the sheet's order. It always adds up to `cents`. When two works
 * were made from each other in turn, money is never passed back to a work it already came through:
 * that part stays with whoever would have passed it.
 */
export function splitSale(cents: number, s: Sheet): { work: string; cents: number }[] {
  const works = new Map(s.works.map((w) => [w.work, w]));
  const got = new Map(s.works.map((w) => [w.work, 0]));
  const earn = (work: string, amount: number, path: string[]) => {
    const w = works.get(work)!;
    let keeps = amount;
    const parts = divide(Math.floor((amount * w.share) / 100), w.from.map((f) => f.percent));
    w.from.forEach((f, i) => {
      if (!parts[i] || path.includes(f.work)) return;
      keeps -= parts[i];
      earn(f.work, parts[i], [...path, f.work]);
    });
    got.set(work, got.get(work)! + keeps);
  };
  earn(s.sold, cents, [s.sold]);
  return s.works.map((w) => ({ work: w.work, cents: got.get(w.work)! }));
}
