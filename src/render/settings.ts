/**
 * The public-surface settings, per project: the words (message IDs), the look (CSS variables),
 * the scope line and the duplicate suggestions. Zero config needed; stored as JSON on the project
 * (`projects.display`), never as code. A stored value that no longer validates falls back to the
 * defaults rather than breaking the board.
 */
import { db } from '../db';
import { isMessageId } from './messages';

export interface DisplaySettings {
  /** One sentence above the submit form: what the project is, and what it doesn't plan to do. */
  scope: string;
  /** "How we build here": the maintainer's notes for contributors and their agents, at the end of every brief (§1f). */
  buildNotes: string;
  /** Message ID → words (render/messages.ts). */
  copy: Record<string, string>;
  /** CSS variables the pages and the README card share. */
  theme: { accent: string | null; radius: number | null };
  duplicates: { suggest: boolean; askDifference: boolean; rememberDeclinedDays: number };
  /** Which sites may frame the read-and-vote embed page (/embed/:slug): origins, or "*". Nothing else can ever be framed. */
  embed: { frameAncestors: string[] };
}

export const DEFAULT_DISPLAY: DisplaySettings = {
  scope: '',
  buildNotes: '',
  copy: {},
  theme: { accent: null, radius: null },
  duplicates: { suggest: true, askDifference: true, rememberDeclinedDays: 30 },
  embed: { frameAncestors: ['*'] },
};

/** Merge a partial setting over the defaults and check it; throws `display.<field>` on the first bad one. */
export function displaySettings(raw: unknown): DisplaySettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<DisplaySettings>;
  const c: DisplaySettings = {
    scope: r.scope ?? DEFAULT_DISPLAY.scope,
    buildNotes: r.buildNotes ?? DEFAULT_DISPLAY.buildNotes,
    copy: { ...(r.copy ?? {}) },
    theme: { ...DEFAULT_DISPLAY.theme, ...r.theme },
    duplicates: { ...DEFAULT_DISPLAY.duplicates, ...r.duplicates },
    embed: { ...DEFAULT_DISPLAY.embed, ...r.embed },
  };
  const bad = (field: string) => {
    throw new Error(`display.${field}`);
  };
  if (typeof c.scope !== 'string' || c.scope.length > 300) bad('scope');
  if (typeof c.buildNotes !== 'string' || c.buildNotes.length > 4000) bad('buildNotes');
  for (const [k, v] of Object.entries(c.copy)) if (!isMessageId(k) || typeof v !== 'string' || v.length > 300) bad(`copy.${k}`);
  // The accent goes into CSS and SVG: a strict colour, nothing else.
  if (c.theme.accent !== null && !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(c.theme.accent))) bad('theme.accent');
  if (c.theme.radius !== null && !(Number.isInteger(c.theme.radius) && c.theme.radius >= 0 && c.theme.radius <= 32)) bad('theme.radius');
  const d = c.duplicates;
  if (typeof d.suggest !== 'boolean') bad('duplicates.suggest');
  if (typeof d.askDifference !== 'boolean') bad('duplicates.askDifference');
  if (!(Number.isInteger(d.rememberDeclinedDays) && d.rememberDeclinedDays > 0)) bad('duplicates.rememberDeclinedDays');
  const fa = c.embed.frameAncestors;
  // Goes into a CSP header: exact origins only, nothing that could add a directive.
  if (!Array.isArray(fa) || !fa.length || fa.length > 20 || fa.some((o) => o !== '*' && !/^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?$/i.test(String(o)))) bad('embed.frameAncestors');
  return c;
}

export function projectDisplay(projectId: string): DisplaySettings {
  const row = db.prepare('SELECT display FROM projects WHERE id = ?').get(projectId) as { display: string | null } | undefined;
  try {
    return displaySettings(row?.display ? JSON.parse(row.display) : {});
  } catch {
    return DEFAULT_DISPLAY;
  }
}

/** Save a partial change (validated) and return the whole setting. For the maintainer's surface. */
export function setProjectDisplay(projectId: string, patch: unknown): DisplaySettings {
  const cur = projectDisplay(projectId);
  const p = (patch && typeof patch === 'object' ? patch : {}) as Partial<DisplaySettings>;
  const next = displaySettings({ ...cur, ...p, theme: { ...cur.theme, ...p.theme }, duplicates: { ...cur.duplicates, ...p.duplicates }, embed: { ...cur.embed, ...p.embed }, copy: { ...cur.copy, ...p.copy } });
  db.prepare('UPDATE projects SET display = ? WHERE id = ?').run(JSON.stringify(next), projectId);
  return next;
}
