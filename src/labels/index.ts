/**
 * Labels: the areas a project's items belong to (docs, cli, performance). Per project, each has a
 * name, a colour from a small fixed palette and an optional description. Items carry any number.
 *
 *   source     `maintainer` for a label made here (or edited here: that vets it), `github` for one
 *              first seen on a synced issue. A GitHub label was named by someone with triage access
 *              to the repo, not by the maintainer, so agents get its name as untrusted data until
 *              the maintainer edits it.
 *   deleted    a deleted label is kept as a tombstone: sync never brings it back from GitHub, and
 *              creating it again revives it. Its item assignments go.
 *   removed    an item label taken off here while GitHub may still have it (it came from the issue,
 *              or was pushed there): sync leaves it off until GitHub drops it too.
 *
 * Labelling moves nothing and closes nothing: it is triage tidying, logged in the activity.
 * Plain SQL, Postgres-portable.
 */
import { CoreError } from '../core';
import { db, uid } from '../db';
import { cleanText } from '../votes/text';

db.exec(`
  CREATE TABLE IF NOT EXISTS labels (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    color TEXT NOT NULL,
    description TEXT,
    source TEXT NOT NULL,
    deleted_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (project_id, name_key)
  );
  CREATE TABLE IF NOT EXISTS item_labels (
    feature_id TEXT NOT NULL,
    label_id TEXT NOT NULL,
    source TEXT NOT NULL,
    removed INTEGER NOT NULL DEFAULT 0,
    pushed_at TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (feature_id, label_id)
  );
  CREATE INDEX IF NOT EXISTS idx_item_labels_label ON item_labels(label_id);
`);

/** The palette: a colour's name is what the API takes; the hex is for the dashboard and GitHub. */
export const PALETTE = {
  gray: '8b949e',
  red: 'f85149',
  orange: 'f0883e',
  yellow: 'd29922',
  green: '3fb950',
  teal: '39c5bb',
  blue: '58a6ff',
  purple: 'bc8cff',
  pink: 'f778ba',
} as const;
export type Colour = keyof typeof PALETTE;
export const COLOURS = Object.keys(PALETTE) as Colour[];

export const NAME_MAX = 50;
export const DESCRIPTION_MAX = 200;
/** A comma separates names in a list (`--label docs,cli`, the address); the rest could be read as markup. */
const FORBIDDEN = /[,<>"'`\\]/;

/** A label name, cleaned (no hidden characters, one line), or null when it can't be one. */
export function labelName(raw: unknown): string | null {
  const c = cleanText(raw, { max: NAME_MAX });
  if (!c.text || c.tooLong || FORBIDDEN.test(c.text)) return null;
  return c.text;
}
/** Names compare without case, and full-width letters as plain ones. */
export const nameKey = (name: string) => name.normalize('NFKC').toLowerCase();
/** `upfund` and `upfund:*` are Upfund's own GitHub labels: never a project label, never mirrored. */
export const reserved = (name: string) => /^upfund(:|$)/i.test(name.trim());

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
/** A colour for a label that came without one (from GitHub): stable per name, never gray. */
export function colourFor(name: string): Colour {
  let h = 7;
  for (const c of nameKey(name)) h = (h * 31 + c.codePointAt(0)!) | 0;
  const pool = COLOURS.filter((c) => c !== 'gray');
  return pool[Math.abs(h) % pool.length];
}

export interface LabelRow {
  id: string;
  project_id: string;
  name: string;
  name_key: string;
  color: Colour;
  description: string | null;
  source: 'maintainer' | 'github';
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}
/** A label as the API returns it. `source: 'github'` names are wrapped as untrusted by the ops. */
export interface LabelOut {
  name: string;
  color: Colour;
  hex: string;
  description: string | null;
  source: 'maintainer' | 'github';
}
export const labelOut = (l: Pick<LabelRow, 'name' | 'color' | 'description' | 'source'>): LabelOut => ({
  name: l.name,
  color: l.color,
  hex: '#' + PALETTE[l.color],
  description: l.description,
  source: l.source,
});

export const labelByKey = (projectId: string, key: string) =>
  db.prepare('SELECT * FROM labels WHERE project_id = ? AND name_key = ?').get(projectId, key) as LabelRow | undefined;

/** A live label by name, or a 404 that says how to make one. */
export function labelNamed(projectId: string, name: string): LabelRow {
  const l = labelByKey(projectId, nameKey(String(name).trim()));
  if (!l || l.deleted_at) throw new CoreError(404, 'label_not_found', { label: String(name).slice(0, NAME_MAX), hint: 'List them with labels.list; create one with labels.create.' });
  return l;
}

/** Every live label on a project, by name, with how many items carry it. */
export function labelsOf(projectId: string) {
  const rows = db
    .prepare(
      `SELECT l.*, (SELECT COUNT(*) FROM item_labels il WHERE il.label_id = l.id AND il.removed = 0) AS items
         FROM labels l WHERE l.project_id = ? AND l.deleted_at IS NULL ORDER BY l.name_key`,
    )
    .all(projectId) as unknown as (LabelRow & { items: number })[];
  return rows.map((r) => ({ ...labelOut(r), items: Number(r.items) }));
}

function checkedColour(c: unknown): Colour {
  if (typeof c !== 'string' || !COLOURS.includes(c as Colour)) throw new CoreError(400, 'bad_colour', { colours: COLOURS });
  return c as Colour;
}
function checkedDescription(d: unknown): string | null {
  if (d === null || d === undefined) return null;
  const c = cleanText(d, { max: DESCRIPTION_MAX });
  if (c.tooLong) throw new CoreError(400, 'description_too_long', { max: DESCRIPTION_MAX });
  return c.text || null;
}
/** The name a caller asked for, checked; refused with the rule in words. */
export function checkedName(raw: unknown): string {
  const name = labelName(raw);
  if (!name) throw new CoreError(400, 'bad_label_name', { hint: `1 to ${NAME_MAX} characters, one line, and no commas, quotes, backslashes or angle brackets.` });
  if (reserved(name)) throw new CoreError(400, 'reserved_label', { hint: 'upfund and upfund:… are Upfund’s own labels on GitHub.' });
  return name;
}

/** Everything createLabel would refuse, refused now (an agent's call parks only what can run). */
export function checkCreate(projectId: string, i: { name: string; color?: string; description?: string | null }) {
  const name = checkedName(i.name);
  if (i.color !== undefined) checkedColour(i.color);
  checkedDescription(i.description);
  const old = labelByKey(projectId, nameKey(name));
  if (old && !old.deleted_at) throw new CoreError(409, 'label_exists', { label: old.name });
  return name;
}

/**
 * Make a label. A deleted one with the same name comes back (its assignments don't). `github` is
 * sync's own call on first sight of a GitHub label; it never revives a deleted one.
 */
export function createLabel(projectId: string, i: { name: string; color?: string; description?: string | null }, source: 'maintainer' | 'github' = 'maintainer') {
  const name = source === 'github' ? labelName(i.name) : checkCreate(projectId, i);
  if (!name || reserved(name)) throw new CoreError(400, 'bad_label_name');
  const color = i.color === undefined ? colourFor(name) : checkedColour(i.color);
  const description = checkedDescription(i.description);
  const key = nameKey(name);
  const old = labelByKey(projectId, key);
  const t = now();
  if (old) {
    if (!old.deleted_at || source === 'github') throw new CoreError(409, 'label_exists', { label: old.name });
    db.prepare('UPDATE labels SET name = ?, color = ?, description = ?, source = ?, deleted_at = NULL, updated_at = ? WHERE id = ?').run(name, color, description, source, t, old.id);
    return { ...labelOut({ name, color, description, source }), revived: true };
  }
  db.prepare('INSERT INTO labels (id, project_id, name, name_key, color, description, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(uid(), projectId, name, key, color, description, source, t, t);
  return { ...labelOut({ name, color, description, source }), revived: false };
}

/** Check an update without making it. */
export function checkUpdate(projectId: string, i: { label: string; rename?: string; color?: string; description?: string | null }) {
  const l = labelNamed(projectId, i.label);
  if (i.rename === undefined && i.color === undefined && i.description === undefined) throw new CoreError(400, 'nothing_to_update');
  const rename = i.rename === undefined ? undefined : checkedName(i.rename);
  if (rename !== undefined && nameKey(rename) !== l.name_key) {
    const other = labelByKey(projectId, nameKey(rename));
    if (other && !other.deleted_at) throw new CoreError(409, 'label_exists', { label: other.name });
  }
  if (i.color !== undefined) checkedColour(i.color);
  checkedDescription(i.description);
  return { l, rename };
}

/** Rename, recolour or describe a label. The maintainer's edit vets a label that came from GitHub. */
export function updateLabel(projectId: string, i: { label: string; rename?: string; color?: string; description?: string | null }) {
  const { l, rename } = checkUpdate(projectId, i);
  const name = rename ?? l.name;
  const color = i.color === undefined ? l.color : checkedColour(i.color);
  const description = i.description === undefined ? l.description : checkedDescription(i.description);
  // A renamed label takes the place of a deleted one with the new name: the tombstone goes.
  if (nameKey(name) !== l.name_key) db.prepare('DELETE FROM labels WHERE project_id = ? AND name_key = ? AND deleted_at IS NOT NULL').run(projectId, nameKey(name));
  db.prepare("UPDATE labels SET name = ?, name_key = ?, color = ?, description = ?, source = 'maintainer', updated_at = ? WHERE id = ?").run(name, nameKey(name), color, description, now(), l.id);
  return { ...labelOut({ name, color, description, source: 'maintainer' }), was: l.name };
}

/** Delete a label: off every item here. GitHub keeps its own label; sync won't bring this one back. */
export function deleteLabel(projectId: string, label: string) {
  const l = labelNamed(projectId, label);
  const off = Number(db.prepare('DELETE FROM item_labels WHERE label_id = ?').run(l.id).changes);
  db.prepare('UPDATE labels SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now(), now(), l.id);
  return { label: l.name, deleted: true, items: off };
}

interface ItemLabelRow {
  feature_id: string;
  label_id: string;
  source: 'upfund' | 'github';
  removed: number;
  pushed_at: string | null;
}
const itemLabelRow = (featureId: string, labelId: string) => db.prepare('SELECT * FROM item_labels WHERE feature_id = ? AND label_id = ?').get(featureId, labelId) as ItemLabelRow | undefined;

/** The labels on each item (live ones only), by item id. One query for any number of items. */
export function itemLabels(featureIds: string[]): Map<string, LabelOut[]> {
  const out = new Map<string, LabelOut[]>();
  if (!featureIds.length) return out;
  for (let at = 0; at < featureIds.length; at += 500) {
    const ids = featureIds.slice(at, at + 500);
    const rows = db
      .prepare(
        `SELECT il.feature_id, l.name, l.color, l.description, l.source FROM item_labels il JOIN labels l ON l.id = il.label_id
          WHERE il.feature_id IN (${ids.map(() => '?').join(',')}) AND il.removed = 0 AND l.deleted_at IS NULL ORDER BY l.name_key`,
      )
      .all(...ids) as unknown as (LabelRow & { feature_id: string })[];
    for (const r of rows) (out.get(r.feature_id) ?? out.set(r.feature_id, []).get(r.feature_id)!).push(labelOut(r));
  }
  return out;
}

const projectOfItem = (featureId: string) => {
  const f = db.prepare('SELECT project_id FROM features WHERE id = ?').get(featureId) as { project_id: string } | undefined;
  if (!f) throw new CoreError(404, 'feature_not_found');
  return f.project_id;
};

/** The labels a call names, each a live label on the item's project (all or nothing). */
export function labelsNamed(projectId: string, names: string[]): LabelRow[] {
  const missing: string[] = [];
  const found: LabelRow[] = [];
  for (const n of names) {
    const l = labelByKey(projectId, nameKey(String(n).trim()));
    if (!l || l.deleted_at) missing.push(String(n).slice(0, NAME_MAX));
    else if (!found.some((x) => x.id === l.id)) found.push(l);
  }
  if (missing.length) throw new CoreError(404, 'label_not_found', { labels: missing, hint: 'List them with labels.list; create one with labels.create.' });
  return found;
}

/** Put labels on an item. Answers which were new, for the GitHub push. */
export function labelItem(featureId: string, names: string[]) {
  const projectId = projectOfItem(featureId);
  const want = labelsNamed(projectId, names);
  const added: LabelRow[] = [];
  for (const l of want) {
    const row = itemLabelRow(featureId, l.id);
    if (!row) db.prepare("INSERT INTO item_labels (feature_id, label_id, source, created_at) VALUES (?, ?, 'upfund', ?)").run(featureId, l.id, now());
    else if (row.removed) db.prepare('UPDATE item_labels SET removed = 0 WHERE feature_id = ? AND label_id = ?').run(featureId, l.id);
    else continue;
    added.push(l);
  }
  return { projectId, added, labels: itemLabels([featureId]).get(featureId) ?? [] };
}

/**
 * Take labels off an item. One GitHub may still have (it came from the issue, or was pushed there)
 * stays as a tombstone, so the next sync doesn't put it back; the rest simply go.
 */
export function unlabelItem(featureId: string, names: string[]) {
  const projectId = projectOfItem(featureId);
  const drop = labelsNamed(projectId, names);
  const removed: LabelRow[] = [];
  for (const l of drop) {
    const row = itemLabelRow(featureId, l.id);
    if (!row || row.removed) continue;
    if (row.source === 'github' || row.pushed_at) db.prepare('UPDATE item_labels SET removed = 1 WHERE feature_id = ? AND label_id = ?').run(featureId, l.id);
    else db.prepare('DELETE FROM item_labels WHERE feature_id = ? AND label_id = ?').run(featureId, l.id);
    removed.push(l);
  }
  return { projectId, removed, labels: itemLabels([featureId]).get(featureId) ?? [] };
}

/**
 * An issue's labels as GitHub has them now, onto its item (sync calls this; `names` has Upfund's own
 * and the sync label already left out). A label seen for the first time is created (`github`); a
 * deleted one is left alone. What GitHub dropped goes, unless it was added here and never pushed.
 */
export function mirrorLabels(projectId: string, featureId: string, names: string[]) {
  const seen = new Map<string, LabelRow>();
  const created: string[] = [];
  for (const raw of names) {
    const name = labelName(raw);
    if (!name || reserved(name) || cleanText(raw, { max: NAME_MAX }).suspect.includes('injection')) continue;
    const key = nameKey(name);
    if (seen.has(key)) continue;
    let l = labelByKey(projectId, key);
    if (!l) {
      createLabel(projectId, { name }, 'github');
      created.push(name);
      l = labelByKey(projectId, key)!;
    }
    if (l.deleted_at) continue;
    seen.set(key, l);
  }
  let added = 0;
  let dropped = 0;
  const onGitHub = new Set([...seen.values()].map((l) => l.id));
  for (const l of seen.values()) {
    if (itemLabelRow(featureId, l.id)) continue; // there already (or taken off here: the tombstone holds)
    db.prepare("INSERT INTO item_labels (feature_id, label_id, source, created_at) VALUES (?, ?, 'github', ?)").run(featureId, l.id, now());
    added++;
  }
  const rows = db.prepare('SELECT * FROM item_labels WHERE feature_id = ?').all(featureId) as unknown as ItemLabelRow[];
  for (const r of rows) {
    if (onGitHub.has(r.label_id)) continue;
    // Gone from the issue: what came from GitHub goes, and so does what was pushed there (someone
    // took it off on GitHub after), and a tombstone waiting for exactly this.
    if (r.source === 'github' || r.pushed_at || r.removed) {
      db.prepare('DELETE FROM item_labels WHERE feature_id = ? AND label_id = ?').run(featureId, r.label_id);
      if (!r.removed) dropped++;
    }
  }
  return { created, added, dropped };
}

/** The outbox pushed a label onto the issue, or took it off. */
export function markPushed(featureId: string, labelId: string, on: boolean) {
  if (on) db.prepare('UPDATE item_labels SET pushed_at = ? WHERE feature_id = ? AND label_id = ? AND removed = 0').run(now(), featureId, labelId);
  else db.prepare('DELETE FROM item_labels WHERE feature_id = ? AND label_id = ? AND removed = 1').run(featureId, labelId);
}
export const labelById = (id: string) => db.prepare('SELECT * FROM labels WHERE id = ?').get(id) as LabelRow | undefined;
export const itemLabelState = itemLabelRow;
