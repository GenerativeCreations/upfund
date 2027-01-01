/**
 * Duplicate and related requests, one interface for every tier. Two consumers:
 *   - the submitter, while typing: "Similar requests exist", a suggestion and never a block;
 *   - the maintainer (and their agent), on every request: "possible duplicate" and "possibly
 *     related" links with the tier and score, for Lane B's admin and tools to show.
 * Every judgement a person makes on a link ("Mine's different", keep separate, merge) is logged.
 */
import { createHash, createHmac } from 'node:crypto';
import { db } from '../db';
import { iso, addDays } from '../core';
import { logDecision } from '../votes/moderation';
import { serverSecret } from '../votes';
import { keywordMatches, keywordMatchesEach } from './keyword';
import type { DuplicateJudge } from './judge';

export { judgeFromEnv } from './env';
export { jevJudge, type DuplicateJudge, type Judgement, type Relation } from './judge';

/** Score at or above which the submitter is shown a match. */
export const SUGGEST_AT = 0.3;
/** Maintainer side: "possibly related" from here, "possible duplicate" from DUPLICATE_AT. */
export const RELATED_AT = 0.25;
export const DUPLICATE_AT = 0.5;

export type Tier = 'keyword' | 'jev';

export interface Candidate {
  id: string;
  number: number | null;
  title: string;
  body: string | null;
  status: string;
  shipped_at: string | null;
  close_reason: string | null;
  interest_count: number;
}

export interface Match {
  itemId: string;
  number: number | null;
  title: string;
  status: string;
  score: number;
  tier: Tier;
  /** Short and factual: the shared words, or the judge's verdict. */
  why: string;
}

export interface Link extends Match {
  relation: 'duplicate' | 'related';
}

/**
 * Everything a new request could duplicate: the project's public items, open or decided (a
 * shipped or declined match is the most useful thing to show), never hidden, merged or archived.
 */
export function candidates(projectId: string): Candidate[] {
  return db
    .prepare(
      `SELECT id, number, title, body, status, shipped_at, close_reason, interest_count FROM features
        WHERE project_id = ? AND hidden = 0 AND merged_into IS NULL AND archived_at IS NULL AND held_reasons IS NULL ORDER BY created_at`,
    )
    .all(projectId) as unknown as Candidate[];
}

const why = (shared: string[]) => (shared.length ? `shares “${shared.join('”, “')}”` : 'similar spelling');

/** Tier 1 over the project, best first. */
export function similar(projectId: string, text: { title: string; body?: string | null }, o: { exclude?: Set<string>; min?: number; limit?: number; from?: Candidate[] } = {}): Match[] {
  const pool = (o.from ?? candidates(projectId)).filter((c) => !o.exclude?.has(c.id));
  const byId = new Map(pool.map((c) => [c.id, c]));
  return keywordMatches(text, pool)
    .filter((m) => m.score >= (o.min ?? SUGGEST_AT))
    .sort((a, b) => b.score - a.score)
    .slice(0, o.limit ?? 5)
    .map((m) => {
      const c = byId.get(m.id)!;
      return { itemId: c.id, number: c.number, title: c.title, status: c.status, score: m.score, tier: 'keyword' as const, why: why(m.shared) };
    });
}

// ─── The submitter's side ─────────────────────────────────────────────────────────────────────

/**
 * Anyone may ask for suggestions, on every keystroke, so what one answer reads is bounded however
 * many requests a board has collected: the most wanted ones (then the newest), and the start of each
 * one's text, as much as is read of the draft's.
 */
export const SUGGEST_FROM = 1000;
const SUGGEST_TEXT = 500;
const suggestible = (projectId: string): Candidate[] =>
  candidates(projectId)
    .reverse()
    .sort((a, b) => b.interest_count - a.interest_count)
    .slice(0, SUGGEST_FROM)
    .map((c) => ({ ...c, body: c.body && c.body.slice(0, SUGGEST_TEXT) }));

const keyed = (s: string) => createHmac('sha256', serverSecret()).update(s).digest('base64url').slice(0, 22);
const normalText = (t: string) => t.toLowerCase().replace(/\s+/g, ' ').trim();

/** Who declined: their browser token, and the words of their draft (for people without a token). */
function whoKeys(token: string | null | undefined, draft: string): string[] {
  const keys = [`t:${keyed(`token|${token ?? ''}`)}`];
  if (!token) keys.pop();
  keys.push(`d:${keyed(`draft|${normalText(draft)}`)}`);
  return keys;
}

/**
 * The suggestions for a draft, leaving out any this person already declined (by token, or by the
 * same words) within the remembered window. The same person is never shown the same one twice.
 */
export function suggestions(projectId: string, draft: { title: string; body?: string | null }, token: string | null, rememberDays: number, now = new Date()): Match[] {
  const keys = whoKeys(token, `${draft.title} ${draft.body ?? ''}`);
  const since = iso(addDays(now, -rememberDays));
  const declined = new Set(
    (
      db
        .prepare(`SELECT feature_id FROM declined_suggestions WHERE project_id = ? AND created_at >= ? AND who IN (${keys.map(() => '?').join(', ')})`)
        .all(projectId, since, ...keys) as { feature_id: string }[]
    ).map((r) => r.feature_id),
  );
  return similar(projectId, draft, { exclude: declined, limit: 3, from: suggestible(projectId) });
}

/**
 * "Mine's different → post anyway": remember each declined suggestion for this person, and log
 * each as a public "not a duplicate" label on the new request, with the score that was shown and
 * the difference note if they gave one.
 */
export function recordDeclines(
  projectId: string,
  newRequestId: string,
  draft: { title: string; body?: string | null },
  token: string | null,
  declined: { itemId: string; score?: number; note?: string | null }[],
  now = new Date(),
) {
  const valid = new Set(candidates(projectId).map((c) => c.id));
  const keys = whoKeys(token, `${draft.title} ${draft.body ?? ''}`);
  const ins = db.prepare('INSERT INTO declined_suggestions (project_id, who, feature_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (project_id, who, feature_id) DO UPDATE SET created_at = excluded.created_at');
  let n = 0;
  for (const d of declined.slice(0, 10)) {
    if (!valid.has(d.itemId) || d.itemId === newRequestId) continue;
    for (const k of keys) ins.run(projectId, k, d.itemId, iso(now));
    logDecision({
      projectId,
      featureId: newRequestId,
      subject: 'request',
      subjectId: newRequestId,
      action: 'not_duplicate',
      actor: 'public',
      signals: { other: d.itemId, shown: { score: d.score ?? null, tier: 'keyword' }, note: Boolean(d.note) },
      now,
    });
    n++;
  }
  return n;
}

// ─── The maintainer's side ────────────────────────────────────────────────────────────────────

// One cache per judge, so a different key (or a fake in a test) never reads another's answers.
const caches = new WeakMap<DuplicateJudge, Map<string, { at: number; links: Link[] }>>();
const CACHE_MS = 60 * 60_000;

/**
 * "Possible duplicate" and "possibly related" links for one request, each with its tier and score.
 * Keywords always; with a judge (the developer's Jev key), keywords narrow the field to a shortlist
 * and the judge decides. A judge that fails falls back to keywords, never to nothing.
 */
export async function relatedFor(featureId: string, o: { judge?: DuplicateJudge | null } = {}): Promise<Link[]> {
  const f = db.prepare('SELECT id, project_id, title, body FROM features WHERE id = ?').get(featureId) as { id: string; project_id: string; title: string; body: string | null } | undefined;
  if (!f) return [];
  const pool = candidates(f.project_id).filter((c) => c.id !== f.id);
  const scored = keywordMatches(f, pool).sort((a, b) => b.score - a.score);
  const byId = new Map(pool.map((c) => [c.id, c]));
  const keywordLinks: Link[] = scored
    .filter((m) => m.score >= RELATED_AT)
    .slice(0, 10)
    .map((m) => {
      const c = byId.get(m.id)!;
      return { itemId: c.id, number: c.number, title: c.title, status: c.status, score: m.score, tier: 'keyword', why: why(m.shared), relation: m.score >= DUPLICATE_AT ? 'duplicate' : 'related' };
    });
  if (!o.judge) return keywordLinks;

  // Keyword retrieval narrows the field; anything with a shared word or trigram is a candidate.
  const shortlist = scored.filter((m) => m.score > 0).slice(0, o.judge.maxCandidates).map((m) => byId.get(m.id)!);
  if (!shortlist.length) return keywordLinks;
  const key = JSON.stringify([f.title, f.body, shortlist.map((c) => [c.id, c.title])]);
  const cache = caches.get(o.judge) ?? new Map<string, { at: number; links: Link[] }>();
  caches.set(o.judge, cache);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.links;
  try {
    const verdicts = await o.judge.judge({ title: f.title, body: f.body }, shortlist.map((c) => ({ id: c.id, number: c.number, title: c.title, body: c.body })));
    const links: Link[] = verdicts
      .filter((v) => v.relation !== 'unrelated' && byId.has(v.id))
      .sort((a, b) => (a.relation === b.relation ? b.confidence - a.confidence : a.relation === 'duplicate' ? -1 : 1))
      .slice(0, 10)
      .map((v) => {
        const c = byId.get(v.id)!;
        return { itemId: c.id, number: c.number, title: c.title, status: c.status, score: Math.round(v.confidence * 1000) / 1000, tier: o.judge!.name as Tier, why: `${o.judge!.name}: ${v.relation}`, relation: v.relation as 'duplicate' | 'related' };
      });
    if (cache.size > 500) cache.clear();
    cache.set(key, { at: Date.now(), links });
    return links;
  } catch {
    return keywordLinks;
  }
}

/** Links for every open request on a project (the admin's list view), keyword tier only: cheap. */
const relatedMemo = new Map<string, { sig: string; map: Record<string, Link[]> }>();

export function relatedMap(projectId: string): Record<string, Link[]> {
  return remembered(projectId).map;
}

/** One request's links: from the remembered map, else worked out for it alone (never the whole project). */
export function relatedOf(projectId: string, featureId: string): Link[] {
  return remembered(projectId, featureId).map[featureId] ?? [];
}

function remembered(projectId: string, only?: string) {
  const pool = candidates(projectId);
  // The same words give the same links: remembered per project until any candidate's text,
  // status or membership changes (the board and search ask on every load and keystroke).
  const sig = createHash('sha1')
    .update(pool.map((c) => `${c.id}\u0001${c.number}\u0001${c.status}\u0001${c.title}\u0001${c.body ?? ''}`).join('\u0002'))
    .digest('base64');
  const hit = relatedMemo.get(projectId);
  if (hit && hit.sig === sig) return hit;
  const out: Record<string, Link[]> = {};
  const open = pool.flatMap((f, i) => (['staged', 'roadmap', 'accepted'].includes(f.status) && (!only || f.id === only) ? [i] : []));
  // Each document tokenised once, not once per request (same scores as keywordMatches per item).
  const scored = keywordMatchesEach(pool, open, RELATED_AT);
  const byId = new Map(pool.map((c) => [c.id, c]));
  for (const i of open) {
    const f = pool[i];
    const links = scored
      .get(i)!
      .sort((a, b) => b.score - a.score)
      .slice(0, 5)
      .map((m) => {
        const c = byId.get(m.id)!;
        return { itemId: c.id, number: c.number, title: c.title, status: c.status, score: m.score, tier: 'keyword' as const, why: why(m.shared), relation: m.score >= DUPLICATE_AT ? ('duplicate' as const) : ('related' as const) };
      });
    if (links.length) out[f.id] = links;
  }
  const made = { sig, map: out };
  if (!only) relatedMemo.set(projectId, made);
  return made;
}
