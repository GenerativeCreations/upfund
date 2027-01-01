/**
 * Config: the database is the source of truth, revisioned; `.upfund/config.json` is a mirror
 * (architecture §6d, Decision 3). Every change names the revision it was based on and is refused
 * if the server has moved on, the way git refuses a push when you're behind. The changes
 * themselves are Lane A's approvables (`voting.update`, `funding.update`, `support.update`):
 * each loosens a guard or touches money, so each waits for the maintainer's passkey (H3). `display`
 * and `trust` change neither, so an agent's change to them waits for one click.
 */
import { Type as T } from '@sinclair/typebox';
import { CoreError } from '../../core';
import { db, uid } from '../../db';
import { fundingOf, supportOf } from '../../pledges/config';
import { displaySettings, projectDisplay, setProjectDisplay } from '../../render/settings';
import { projectVoting } from '../../votes';
import { trustOf } from '../../trust/settings';
import { defineOp } from '../op';
import { canonical, nowIso } from '../store';
import { Loose, projectBySlug, Slug, Strict } from './common';

/** The config sections the mirror holds. Readers only: writes go through the approvals queue. */
export const configSections: Record<string, (projectId: string) => unknown> = {
  voting: (id) => projectVoting(id),
  funding: (id) => fundingOf(id),
  support: (id) => supportOf(id),
  // Lane C: the public words, look, scope line, duplicate suggestions and embed framing.
  display: (id) => projectDisplay(id),
  // Circles of trust (triage only): changed with trust.update.
  trust: (id) => trustOf(id),
};

const effective = (projectId: string) => Object.fromEntries(Object.entries(configSections).map(([name, read]) => [name, read(projectId)]));

/**
 * The current revision. A change that landed since the last revision (an approved update, or
 * any other path) is recorded as a new revision first, so the mirror never silently disagrees.
 */
export function currentConfig(projectId: string) {
  const last = db.prepare('SELECT revision, config FROM config_revisions WHERE project_id = ? ORDER BY revision DESC LIMIT 1').get(projectId) as
    | { revision: number; config: string }
    | undefined;
  const config = effective(projectId);
  if (last && last.config === canonical(config)) return { revision: Number(last.revision), config };
  const revision = Number(last?.revision ?? 0) + 1;
  db.prepare('INSERT INTO config_revisions (id, project_id, revision, config, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    uid(),
    projectId,
    revision,
    canonical(config),
    last ? 'an approved change' : 'initial',
    nowIso(),
  );
  return { revision, config };
}

/** Refuse a write based on an old revision at once, instead of parking an approval that can mislead. */
function notBehind(project: string, revision: number) {
  const now = currentConfig(projectBySlug(project).id);
  if (revision !== now.revision) {
    throw new CoreError(409, 'config_revision_behind', { yourRevision: revision, serverRevision: now.revision, server: now.config, hint: 'Pull, merge your change, and push again.' });
  }
}

/** Lane C's merge-and-validate, without saving. */
function displayCheck(projectId: string, patch: Record<string, unknown>) {
  const cur = projectDisplay(projectId);
  const p = patch as Partial<typeof cur>;
  displaySettings({ ...cur, ...p, theme: { ...cur.theme, ...p.theme }, duplicates: { ...cur.duplicates, ...p.duplicates }, embed: { ...cur.embed, ...p.embed }, copy: { ...cur.copy, ...p.copy } });
}

const Revision = T.Integer({ minimum: 1, description: 'The config revision your change is based on (config.get, or .upfund/config.json).' });
const queueOnly = () => {
  throw new CoreError(500, 'runs_only_from_the_approvals_queue');
};

const sectionUpdate = (section: 'voting' | 'funding', summary: string) =>
  defineOp({
    name: `${section}.update`,
    summary,
    entity: 'config',
    verb: 'update',
    input: T.Object({ project: Slug, revision: Revision, changes: T.Record(T.String({ pattern: '^[a-zA-Z]+$' }), T.Unknown(), { description: `Keys of the ${section} config to change.` }) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: true,
    approval: 'passkey',
    precheck: (i) => {
      if (!Object.keys(i.changes).length) throw new CoreError(400, 'nothing_to_update');
      notBehind(i.project, i.revision);
    },
    approvable: { name: `${section}.update`, args: (i) => ({ slug: i.project, changes: i.changes }) },
    http: { method: 'POST', path: `/v1/projects/{project}/config/${section}` },
    run: queueOnly,
  });

export const configOps = [
  defineOp({
    name: 'config.get',
    summary: "A project's config (voting, funding, support, display, trust) with its revision. Change it with voting.update, funding.update, support.update, display.update or trust.update.",
    entity: 'config',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ project: T.String(), revision: T.Integer(), config: Loose }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/config' },
    run: (i) => {
      const p = projectBySlug(i.project);
      return { project: p.slug, ...currentConfig(p.id) };
    },
  }),

  defineOp({
    name: 'config.history',
    summary: 'Every config revision, newest first. To roll back, propose the old values with the section updates.',
    entity: 'config',
    verb: 'read',
    input: T.Object({ project: Slug, limit: T.Optional(T.Integer({ minimum: 1, maximum: 200, default: 50 })) }, Strict),
    output: T.Object({ revisions: T.Array(Loose) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/config/history' },
    run: (i) => {
      const p = projectBySlug(i.project);
      currentConfig(p.id);
      const rows = db.prepare('SELECT revision, config, actor, created_at FROM config_revisions WHERE project_id = ? ORDER BY revision DESC LIMIT ?').all(p.id, i.limit ?? 50) as {
        config: string;
      }[];
      return { revisions: rows.map((r) => ({ ...r, config: JSON.parse(r.config) })) };
    },
  }),

  sectionUpdate('voting', "Propose changing the voting config (what counts, what gets promoted, what's public). The guards decide what counts, so it waits for the maintainer's passkey approval."),
  sectionUpdate('funding', "Propose changing the funding config (mode, deadlines, undo window, policy rules). Money settings: it waits for the maintainer's passkey approval."),

  defineOp({
    name: 'display.update',
    summary:
      "Change the public words (message IDs), the look, the scope line, duplicate suggestions or which sites may frame the embed. Public text in the maintainer's voice, so an agent's change waits for one click.",
    entity: 'config',
    verb: 'update',
    input: T.Object({ project: Slug, revision: Revision, changes: T.Record(T.String({ pattern: '^[a-zA-Z]+$' }), T.Unknown(), { description: 'Keys of the display config to change (scope, buildNotes, copy, theme, duplicates, embed).' }) }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    precheck: (i) => {
      if (!Object.keys(i.changes).length) throw new CoreError(400, 'nothing_to_update');
      notBehind(i.project, i.revision);
      try {
        // Check it now (Lane C's validator), so a bad value fails at once, not after the click.
        displayCheck(projectBySlug(i.project).id, i.changes);
      } catch (e) {
        throw new CoreError(400, 'invalid_display_config', { field: (e as Error).message });
      }
    },
    http: { method: 'POST', path: '/v1/projects/{project}/config/display' },
    effect: (i) => `Changes what ${i.project}'s public pages say or look like: ${Object.keys(i.changes).join(', ')}.`,
    run: (i) => {
      const projectId = projectBySlug(i.project).id;
      if (currentConfig(projectId).revision !== i.revision) throw new CoreError(409, 'config_revision_behind', { hint: 'The config changed while this waited; propose it again.' });
      try {
        return { display: setProjectDisplay(projectId, i.changes) };
      } catch (e) {
        throw new CoreError(400, 'invalid_display_config', { field: (e as Error).message });
      }
    },
  }),

  defineOp({
    name: 'support.update',
    summary: "Propose changing where \"Support\" sends people (a link-out URL, or off). It routes money, so it waits for the maintainer's passkey approval.",
    entity: 'config',
    verb: 'update',
    input: T.Object({ project: Slug, revision: Revision, support: T.Record(T.String({ pattern: '^[a-zA-Z]+$' }), T.Unknown(), { description: 'The whole support config, e.g. { "provider": "url", "url": "https://…" }.' }) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: true,
    approval: 'passkey',
    precheck: (i) => notBehind(i.project, i.revision),
    approvable: { name: 'support.update', args: (i) => ({ slug: i.project, support: i.support }) },
    http: { method: 'POST', path: '/v1/projects/{project}/config/support' },
    run: queueOnly,
  }),
];
