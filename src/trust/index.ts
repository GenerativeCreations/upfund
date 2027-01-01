/**
 * Circles of trust, as triage reads them: a person's ring, weight and path, kept per project by
 * refresh.ts (no GitHub call here). Trust only ranks and holds in triage; it never touches votes,
 * money, merges or approvals (this module reads trust_people, and tracker_links for who opened an imported issue).
 */
import { db } from '../db';
import type { Denouncement, Step } from './sources';
import { trustOf } from './settings';

export interface TrustView {
  handle: string;
  ring: number | null;
  weight: number;
  path: Step[];
  source: string | null;
  /** Denounced in the project's own list (the maintainer's words): held in triage. */
  denounced: (Denouncement & { source: 'maintainer' }) | null;
  /** Denounced in someone else's list: a warning only. Their reasons are a stranger's words. */
  warnings: Denouncement[];
  badge: string | null;
  why: string;
}

interface Row {
  login: string;
  handle: string;
  ring: number | null;
  weight: number;
  path: string;
  source: string | null;
  denounced: string | null;
  warnings: string | null;
}

const fileName = (f: { repo: string; path: string } | null | undefined) => (f ? `${f.repo}/${f.path}` : 'a list');

/** Each step in words, for the person it is about. */
function stepWords(s: Step): string {
  switch (s.kind) {
    case 'maintainer':
      return s.permission === 'owner' ? `owns ${s.repo}` : `has ${s.permission} access to ${s.repo}`;
    case 'pasted':
      return 'is vouched for in the list you pasted';
    case 'merged_pr':
      return `had pull request #${s.number} merged into ${s.repo}`;
    case 'vouched':
      if (s.by) return `is vouched for by @${s.by} in ${fileName(s.file)}, a repo @${s.by} maintains`;
      if (s.named) return `is vouched for in ${fileName(s.file)}, a source you trust`;
      return `is vouched for in your ${fileName(s.file)}`;
  }
}

/** The path in plain words: "@dan is vouched for by @alice in …; @alice is vouched for in your …". */
export function whyOf(handle: string, path: Step[], ring: number | null): string {
  if (ring === null || !path.length) return `@${handle} isn't in your circles of trust.`;
  const parts: string[] = [];
  let who = handle;
  for (let k = path.length - 1; k >= 0; k--) {
    const s = path[k];
    parts.push(`@${who} ${stepWords(s)}`);
    if (s.kind === 'vouched' && s.by) who = s.by;
  }
  return `Ring ${ring}: ${parts.join('; ')}.`;
}

export function badgeOf(v: { ring: number | null; source: string | null; denounced: unknown }) {
  if (v.denounced) return 'denounced · held';
  if (v.ring === null) return null;
  const what = v.source === 'collaborators' ? 'collaborator' : v.source === 'merged_prs' ? 'merged PR' : 'vouched';
  return `${what} · ring ${v.ring}`;
}

const view = (r: Row): TrustView => {
  const path = JSON.parse(r.path) as Step[];
  const denounced = r.denounced ? { ...(JSON.parse(r.denounced) as Denouncement), source: 'maintainer' as const } : null;
  const warnings = r.warnings ? (JSON.parse(r.warnings) as Denouncement[]) : [];
  return { handle: r.handle, ring: r.ring, weight: Number(r.weight), path, source: r.source, denounced, warnings, badge: badgeOf({ ring: r.ring, source: r.source, denounced }), why: whyOf(r.handle, path, r.ring) };
};

/** One person's trust on a project, or null (trust off, or not in any circle and denounced nowhere). */
export function trustFor(projectId: string, login: string | null | undefined): TrustView | null {
  if (!login || !trustOf(projectId).enabled) return null;
  const r = db.prepare('SELECT * FROM trust_people WHERE project_id = ? AND login = ?').get(projectId, login.toLowerCase()) as Row | undefined;
  return r ? view(r) : null;
}

/** Many at once, by lowercase login. */
export function trustMany(projectId: string, logins: string[]): Map<string, TrustView> {
  const out = new Map<string, TrustView>();
  const ls = [...new Set(logins.filter(Boolean).map((l) => l.toLowerCase()))];
  if (!ls.length || !trustOf(projectId).enabled) return out;
  for (let at = 0; at < ls.length; at += 500) {
    const part = ls.slice(at, at + 500);
    const rows = db.prepare(`SELECT * FROM trust_people WHERE project_id = ? AND login IN (${part.map(() => '?').join(',')})`).all(projectId, ...part) as unknown as Row[];
    for (const r of rows) out.set(r.login, view(r));
  }
  return out;
}

/** Held reasons Upfund never writes on GitHub (a check run is public). */
export const DENOUNCED = 'denounced in your VOUCHED.td';
/**
 * The triage hold for a pull request's signals, with its author's trust: ring 0/1 skip the
 * first-time contributor reason; denounced in the project's own list is always held. Otherwise the
 * rule is triage's own (unlinked, and three reasons).
 */
export function holdOf(reasons: string[], who: TrustView | null): string[] {
  const trusted = Boolean(who && who.ring !== null && who.ring <= 1 && !who.denounced);
  const r = trusted ? reasons.filter((x) => x !== 'first-time contributor') : reasons;
  if (who?.denounced) return [DENOUNCED, ...r.filter((x) => x !== DENOUNCED)];
  return r.includes('no linked issue') && r.length >= 3 ? r : [];
}

/** The SQL for an item's author's triage weight (a GitHub issue's author in trust_people), 0..1000. */
export const TRUST_K_SQL = `COALESCE((SELECT CAST(ROUND(tp.weight * 1000) AS INTEGER) FROM tracker_links tl JOIN trust_people tp ON tp.project_id = f.project_id AND tp.login = LOWER(tl.author)
  WHERE tl.feature_id = f.id AND tl.direction = 'imported' AND tp.ring IS NOT NULL AND tp.denounced IS NULL LIMIT 1), 0)`;

/** The GitHub author of each imported item (by item id), for badges. */
export function authorsOf(featureIds: string[]): Map<string, { projectId: string; login: string }> {
  const out = new Map<string, { projectId: string; login: string }>();
  if (!featureIds.length) return out;
  const rows = db.prepare(`SELECT feature_id, project_id, author FROM tracker_links WHERE direction = 'imported' AND author IS NOT NULL AND feature_id IN (${featureIds.map(() => '?').join(',')})`).all(...featureIds) as {
    feature_id: string;
    project_id: string;
    author: string;
  }[];
  for (const r of rows) out.set(r.feature_id, { projectId: r.project_id, login: r.author });
  return out;
}
