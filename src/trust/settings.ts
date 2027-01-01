/**
 * A project's trust settings (circles of trust, built on Vouch). Stored as JSON on the project and
 * revisioned with the rest of its config (config.get / config.history); changed with trust.update,
 * which an agent only proposes (one click). Trust changes triage only, so no setting here is a
 * passkey matter: none of them can move money, votes, merges or approvals.
 */
import { CoreError } from '../core';
import { db } from '../db';
import { parseGitHub } from '../github/names';

export interface TrustSettings {
  /** Off by default: on, Upfund reads public VOUCHED.td files (no sign-in) and ranks triage by them. */
  enabled: boolean;
  /** How far the circles reach: 1 (your collaborators and your own list), 2 (default), 3. */
  depth: 1 | 2 | 3;
  /** Triage weight per ring (ring 0, your collaborators, is always 1). */
  weights: { ring1: number; ring2: number; ring3: number };
  /** Repos whose VOUCHED.td you trust by name (ring 2), as owner/repo. */
  sources: string[];
  /** People whose pull requests were merged into the repo count as ring 1 (needs the App; off by default). */
  mergedPrs: boolean;
  /** How often the lists are read again, in hours (a "refresh now" is always there). */
  refreshHours: 6 | 12 | 24 | 72 | 168;
  /**
   * Your own list, pasted: used when the repo's file can't be read (a private repo: Upfund's App has
   * no Contents permission). The maintainer's own words.
   */
  pasted: string | null;
}

export const DEFAULT_TRUST: TrustSettings = { enabled: false, depth: 2, weights: { ring1: 1, ring2: 0.5, ring3: 0.25 }, sources: [], mergedPrs: false, refreshHours: 24, pasted: null };
export const REFRESH_HOURS = [6, 12, 24, 72, 168] as const;
export const MAX_SOURCES = 20;
export const PASTED_MAX = 50_000;

/** Merge a change over the current settings and check every value; refused in words. */
export function trustSettings(v: Record<string, unknown>): TrustSettings {
  const bad = (field: string, hint: string): never => {
    throw new CoreError(400, 'invalid_trust_setting', { field, hint });
  };
  const known = Object.keys(DEFAULT_TRUST);
  for (const k of Object.keys(v)) if (!known.includes(k)) bad(k, `Unknown setting. Settings: ${known.join(', ')}.`);
  const out = { ...DEFAULT_TRUST, ...v } as TrustSettings;
  if (typeof out.enabled !== 'boolean') bad('enabled', 'true or false.');
  if (![1, 2, 3].includes(out.depth)) bad('depth', '1, 2 or 3.');
  const w = { ...DEFAULT_TRUST.weights, ...(typeof v.weights === 'object' && v.weights ? v.weights : {}) } as Record<string, unknown>;
  for (const k of Object.keys(w)) {
    if (!['ring1', 'ring2', 'ring3'].includes(k)) bad(`weights.${k}`, 'ring1, ring2 and ring3 only.');
    if (typeof w[k] !== 'number' || !((w[k] as number) >= 0 && (w[k] as number) <= 1)) bad(`weights.${k}`, 'A number from 0 to 1.');
  }
  out.weights = w as TrustSettings['weights'];
  if (!Array.isArray(out.sources) || out.sources.length > MAX_SOURCES) bad('sources', `A list of up to ${MAX_SOURCES} repos as owner/repo.`);
  out.sources = [...new Set(out.sources.map((s) => {
    const r = typeof s === 'string' ? parseGitHub(s) : null;
    if (!r?.repo) bad('sources', `"${String(s).slice(0, 60)}" isn't owner/repo (or a github.com link to a repo).`);
    return `${r!.owner}/${r!.repo}`;
  }))];
  if (typeof out.mergedPrs !== 'boolean') bad('mergedPrs', 'true or false.');
  if (!REFRESH_HOURS.includes(out.refreshHours)) bad('refreshHours', REFRESH_HOURS.join(', ') + '.');
  if (out.pasted !== null && (typeof out.pasted !== 'string' || out.pasted.length > PASTED_MAX)) bad('pasted', `The list as text, up to ${PASTED_MAX} characters, or null.`);
  if (typeof out.pasted === 'string' && !out.pasted.trim()) out.pasted = null;
  return out;
}

export function trustOf(projectId: string): TrustSettings {
  const raw = (db.prepare('SELECT trust FROM projects WHERE id = ?').get(projectId) as { trust: string | null } | undefined)?.trust;
  if (!raw) return { ...DEFAULT_TRUST, weights: { ...DEFAULT_TRUST.weights } };
  try {
    return trustSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_TRUST, weights: { ...DEFAULT_TRUST.weights } };
  }
}

export function setTrust(projectId: string, changes: Record<string, unknown>): TrustSettings {
  const cur = trustOf(projectId);
  const next = trustSettings({ ...cur, ...changes, weights: { ...cur.weights, ...((changes.weights as object) ?? {}) } });
  db.prepare('UPDATE projects SET trust = ? WHERE id = ?').run(JSON.stringify(next), projectId);
  return next;
}
