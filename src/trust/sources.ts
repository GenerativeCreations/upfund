import type { Entry } from './vouchfile';

export interface FileRef {
  /** owner/repo */
  repo: string;
  path: string;
  /** The file's blob sha, and GitHub's ETag for it, when it was read. */
  sha: string | null;
  etag: string | null;
}

export type Step =
  | { kind: 'maintainer'; repo: string; permission: string }
  | { kind: 'vouched'; file: FileRef; by?: string; named?: true }
  | { kind: 'pasted' }
  | { kind: 'merged_pr'; repo: string; number: number };

export type SourceName = 'collaborators' | 'own_list' | 'merged_prs' | 'maintained' | 'named';

export interface TrustResult {
  ring: number;
  handle: string;
  path: Step[];
  source: SourceName;
}
export interface Denouncement {
  reason: string | null;
  file: FileRef | null;
  /** Who keeps the list: null for the project's own. */
  by: string | null;
}

export interface TrustSource {
  name: SourceName;
  ring: number;
  /** Everyone it vouches for (lowercase logins). */
  people(): string[];
  lookup(login: string): TrustResult | null;
  denounced(login: string): Denouncement | null;
  /** Everyone it denounces (lowercase logins). */
  denouncedPeople(): string[];
}

const lc = (s: string) => s.toLowerCase();

export function collaboratorsSource(repo: string, list: { login: string; permission: string }[]): TrustSource {
  const by = new Map(list.map((c) => [lc(c.login), c]));
  return {
    name: 'collaborators',
    ring: 0,
    people: () => [...by.keys()],
    lookup: (login) => {
      const c = by.get(lc(login));
      return c ? { ring: 0, handle: c.login, path: [{ kind: 'maintainer', repo, permission: c.permission }], source: 'collaborators' } : null;
    },
    denounced: () => null,
    denouncedPeople: () => [],
  };
}

/**
 * One vouch list. `prefix` is how its keeper is trusted (their own path), `by` who keeps it; the
 * project's own list has neither.
 */
export function vouchListSource(o: { name: SourceName; ring: number; file: FileRef | null; pasted?: boolean; entries: Map<string, Entry>; prefix?: Step[]; by?: string; named?: boolean }): TrustSource {
  const step = (): Step => (o.pasted || !o.file ? { kind: 'pasted' } : { kind: 'vouched', file: o.file, ...(o.by ? { by: o.by } : {}), ...(o.named ? { named: true as const } : {}) });
  return {
    name: o.name,
    ring: o.ring,
    people: () => [...o.entries.entries()].filter(([, e]) => !e.denounced).map(([k]) => k),
    lookup: (login) => {
      const e = o.entries.get(lc(login));
      return e && !e.denounced ? { ring: o.ring, handle: e.handle, path: [...(o.prefix ?? []), step()], source: o.name } : null;
    },
    denounced: (login) => {
      const e = o.entries.get(lc(login));
      return e?.denounced ? { reason: e.details, file: o.file, by: o.by ?? (o.named ? o.file?.repo ?? null : null) } : null;
    },
    denouncedPeople: () => [...o.entries.entries()].filter(([, e]) => e.denounced).map(([k]) => k),
  };
}

export function mergedPrsSource(repo: string, merged: { login: string; number: number }[]): TrustSource {
  const by = new Map<string, { login: string; number: number }>();
  for (const m of merged) if (!by.has(lc(m.login))) by.set(lc(m.login), m);
  return {
    name: 'merged_prs',
    ring: 1,
    people: () => [...by.keys()],
    lookup: (login) => {
      const m = by.get(lc(login));
      return m ? { ring: 1, handle: m.login, path: [{ kind: 'merged_pr', repo, number: m.number }], source: 'merged_prs' } : null;
    },
    denounced: () => null,
    denouncedPeople: () => [],
  };
}

export interface ListInput {
  file: FileRef;
  entries: Map<string, Entry>;
}
export interface CircleInput {
  repo: string | null;
  collaborators: { login: string; permission: string }[];
  own: { file: FileRef | null; pasted: boolean; entries: Map<string, Entry> } | null;
  merged: { login: string; number: number }[] | null;
  named: ListInput[];
  /** The VOUCHED.td files of the repos a person maintains (already read; empty when unknown). */
  maintained: (login: string) => ListInput[];
  depth: 1 | 2 | 3;
  weights: { ring1: number; ring2: number; ring3: number };
}

export interface Person {
  login: string;
  handle: string;
  ring: number | null;
  weight: number;
  path: Step[];
  source: SourceName | null;
  /** Denounced in the project's own list: held in triage. */
  denounced: Denouncement | null;
  /** Denounced in someone else's list: shown, never a penalty. */
  warnings: Denouncement[];
}

/** The best (shortest) answer across the sources; the earlier source wins a tie. */
function best(sources: TrustSource[], login: string): TrustResult | null {
  let out: TrustResult | null = null;
  for (const s of sources) {
    const r = s.lookup(login);
    if (r && (!out || r.ring < out.ring || (r.ring === out.ring && r.path.length < out.path.length))) out = r;
  }
  return out;
}

/**
 * Everyone in the circles, from the sources, ring by ring. Extending happens only through repos a
 * ring 0/1 person maintains (and, at depth 3, a ring 2 person), and only for people not denounced in
 * the project's own list.
 */
export function buildCircle(i: CircleInput): { people: Map<string, Person>; sources: TrustSource[] } {
  const sources: TrustSource[] = [];
  if (i.repo && i.collaborators.length) sources.push(collaboratorsSource(i.repo, i.collaborators));
  const own = i.own ? vouchListSource({ name: 'own_list', ring: 1, file: i.own.file, pasted: i.own.pasted, entries: i.own.entries }) : null;
  if (own) sources.push(own);
  if (i.repo && i.merged?.length) sources.push(mergedPrsSource(i.repo, i.merged));
  const heldOwn = (login: string) => Boolean(own?.denounced(login));
  const everyone = () => [...new Set(sources.flatMap((s) => s.people()))].sort();

  const extend = (ring: number, keepers: string[]) => {
    for (const login of keepers) {
      const via = best(sources, login)!;
      for (const list of i.maintained(login)) sources.push(vouchListSource({ name: 'maintained', ring, file: list.file, entries: list.entries, prefix: via.path, by: via.handle }));
    }
  };
  if (i.depth >= 2) {
    const level = (r: number[]) => everyone().filter((l) => !heldOwn(l) && r.includes(best(sources, l)?.ring ?? -1));
    const firsts = level([0, 1]).sort((a, b) => best(sources, a)!.ring - best(sources, b)!.ring || a.localeCompare(b));
    extend(2, firsts);
    for (const n of i.named) sources.push(vouchListSource({ name: 'named', ring: 2, file: n.file, entries: n.entries, named: true }));
    if (i.depth >= 3) extend(3, level([2]));
  }

  const weightOf = (ring: number | null) => (ring === 0 ? 1 : ring === 1 ? i.weights.ring1 : ring === 2 ? i.weights.ring2 : ring === 3 ? i.weights.ring3 : 0);
  const denouncers = sources.filter((s) => s !== own);
  const logins = new Set(everyone());
  // People only denounced (by anyone) are listed too, so their warning shows.
  for (const s of sources) for (const l of s.denouncedPeople()) logins.add(l);
  const people = new Map<string, Person>();
  for (const login of [...logins].sort()) {
    const r = best(sources, login);
    const d = own?.denounced(login) ?? null;
    const warnings = denouncers.map((s) => s.denounced(login)).filter((x): x is Denouncement => x !== null);
    const handle = r?.handle ?? login;
    people.set(login, { login, handle, ring: r?.ring ?? null, weight: d ? 0 : weightOf(r?.ring ?? null), path: r?.path ?? [], source: r?.source ?? null, denounced: d, warnings });
  }
  return { people, sources };
}
