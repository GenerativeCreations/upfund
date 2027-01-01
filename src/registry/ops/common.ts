import { Type as T } from '@sinclair/typebox';
import { CoreError } from '../../core';
import { db } from '../../db';

export const Slug = T.String({ pattern: '^[a-z0-9][a-z0-9-]{0,62}$', description: 'The project slug (defaults to the one in .upfund/config.json).' });
export const Id = T.String({ minLength: 1, maxLength: 64, description: 'An id from a list or get call.' });
export const Loose = T.Object({}, { additionalProperties: true });
export const Strict = { additionalProperties: false } as const;
/** A public web address: http(s) only, since it becomes a link on a public page. */
export const WebUrl = (description: string) => T.String({ maxLength: 300, pattern: '^https?://[^\\s<>"]+$', description });

export interface ProjectRow {
  id: string;
  slug: string;
  name: string;
}

export function projectBySlug(slug: string): ProjectRow {
  const p = db.prepare('SELECT id, slug, name FROM projects WHERE slug = ?').get(slug) as ProjectRow | undefined;
  if (!p) throw new CoreError(404, 'project_not_found');
  return p;
}

export interface ItemRow {
  id: string;
  project_id: string;
  title: string;
  body: string | null;
  status: string;
  source: string;
  hidden: number;
  merged_into: string | null;
  archived_at: string | null;
  goal_cents: number | null;
  deadline_at: string | null;
  ship_url: string | null;
}

export function itemById(id: string): ItemRow {
  const f = db.prepare('SELECT id, project_id, title, body, status, source, hidden, merged_into, archived_at, goal_cents, deadline_at, ship_url FROM features WHERE id = ?').get(id) as
    | ItemRow
    | undefined;
  if (!f) throw new CoreError(404, 'feature_not_found');
  return f;
}

/** A caller's date-time as the schema stores them (seconds, UTC, `Z`): stored times are compared as text. */
export const utcStamp = (at: string) => new Date(at).toISOString().replace(/\.\d{3}Z$/, 'Z');

export const centsOf = (dollars: number) => Math.round(dollars * 100);
