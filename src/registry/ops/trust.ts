/**
 * Circles of trust, for agents (src/trust): check a person, list the sources, refresh them, change
 * the settings, and propose a vouch or a denouncement as a ready-made commit. Trust only ranks and
 * holds in triage: none of these ops can change votes, money, merges or who approves anything.
 */
import { Type as T } from '@sinclair/typebox';
import { CoreError } from '../../core';
import { trustFor } from '../../trust';
import { proposeVouch, REASON_MAX } from '../../trust/propose';
import { recompute, refreshTrust, trustSources } from '../../trust/refresh';
import { REFRESH_HOURS, setTrust, trustOf, trustSettings } from '../../trust/settings';
import { defineOp } from '../op';
import { currentConfig } from './config';
import { Loose, projectBySlug, Slug, Strict } from './common';

const Handle = T.String({ minLength: 1, maxLength: 40, pattern: '^@?[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$', description: 'A GitHub username (with or without @).' });
const Revision = T.Integer({ minimum: 1, description: 'The config revision your change is based on (config.get).' });

/** What changing trust does, in words (the confirm's effect). */
function effectOf(project: string, c: Record<string, unknown>) {
  const parts: string[] = [];
  if (c.enabled !== undefined) parts.push(c.enabled ? 'turns circles of trust on (Upfund reads public VOUCHED.td files, without signing in)' : 'turns circles of trust off');
  if (c.depth !== undefined) parts.push(`sets the depth to ${String(c.depth)}`);
  if (c.weights !== undefined) parts.push(`sets the ring weights to ${JSON.stringify(c.weights)}`);
  if (c.sources !== undefined) parts.push(`trusts these sources by name: ${Array.isArray(c.sources) && c.sources.length ? c.sources.join(', ') : 'none'}`);
  if (c.mergedPrs !== undefined) parts.push(c.mergedPrs ? 'counts people with merged pull requests as ring 1' : 'stops counting merged pull requests');
  if (c.refreshHours !== undefined) parts.push(`re-reads the lists every ${String(c.refreshHours)} hours`);
  if (c.pasted !== undefined) parts.push(c.pasted ? 'replaces the pasted list' : 'removes the pasted list');
  return `For ${project}'s triage: ${parts.join('; ')}. Trust never changes votes, money, merges or approvals.`;
}

export const trustOps = [
  defineOp({
    name: 'trust.check',
    summary:
      "Where a GitHub user stands in the project's circles of trust: their ring (0 collaborators, 1 your VOUCHED.td, 2 a list kept by a maintainer you trust or a source you named, 3 one more hop), their triage weight, the shortest path and why in words, the file and version each step came from, and any denouncement (in your list: held in triage; in someone else's: a warning only). Trust only affects triage.",
    entity: 'trust',
    verb: 'read',
    input: T.Object({ project: Slug, handle: Handle }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/trust/people/{handle}' },
    untrusted: ['warnings[].reason'],
    run: (i) => {
      const p = projectBySlug(i.project);
      const handle = i.handle.replace(/^@/, '');
      const s = trustOf(p.id);
      if (!s.enabled) return { handle, enabled: false, ring: null, weight: 0, path: [], why: 'Circles of trust are off for this project (trust.update to turn them on).', denounced: null, warnings: [] };
      const v = trustFor(p.id, handle);
      return v
        ? { enabled: true, ...v }
        : { handle, enabled: true, ring: null, weight: 0, path: [], badge: null, why: `@${handle} isn't in your circles: no write access to the repo, not in your VOUCHED.td, and not vouched for by a maintainer you trust.`, denounced: null, warnings: [] };
    },
  }),

  defineOp({
    name: 'trust.sources',
    summary:
      "The circles' sources and what each read: collaborators (ring 0), the repo's own VOUCHED.td (or the pasted list, for a private repo), merged pull requests (if on), the lists of repos your ring 0/1 people maintain and the sources you named (ring 2), with each file's version, when it was read, and GitHub's remaining budget.",
    entity: 'trust',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/trust' },
    run: (i) => trustSources(projectBySlug(i.project).id),
  }),

  defineOp({
    name: 'trust.refresh',
    summary:
      "Read the lists again now (public files, no sign-in; unchanged ones cost nothing thanks to their ETags). Otherwise they are re-read on the project's interval, daily by default. A pass stops early to leave GitHub budget for imports, and the next pass finishes it.",
    entity: 'trust',
    verb: 'update',
    input: T.Object({ project: Slug }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/projects/{project}/trust/refresh' },
    run: async (i) => {
      const p = projectBySlug(i.project);
      if (!trustOf(p.id).enabled) throw new CoreError(409, 'trust_off', { hint: 'Turn circles of trust on first (trust.update with enabled: true).' });
      const r = await refreshTrust(p.id, { force: true });
      return { ...r, sources: trustSources(p.id) };
    },
  }),

  defineOp({
    name: 'trust.update',
    summary: `Change the circles of trust: enabled, depth (1–3; default 2), weights ({ ring1, ring2, ring3 } from 0 to 1; default 1, 0.5, 0.25), sources (repos you trust by name, owner/repo), mergedPrs (merged pull requests count as ring 1; default off), refreshHours (${REFRESH_HOURS.join(', ')}; default 24) and pasted (your list, when the repo is private). Based on a config revision, like every setting; an agent's change waits for one click.`,
    entity: 'config',
    verb: 'update',
    input: T.Object({ project: Slug, revision: Revision, changes: T.Record(T.String({ pattern: '^[a-zA-Z]+$' }), T.Unknown(), { description: 'Keys of the trust config to change.' }) }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    precheck: (i) => {
      if (!Object.keys(i.changes).length) throw new CoreError(400, 'nothing_to_update');
      const p = projectBySlug(i.project);
      const now = currentConfig(p.id);
      if (i.revision !== now.revision) throw new CoreError(409, 'config_revision_behind', { yourRevision: i.revision, serverRevision: now.revision, hint: 'Pull, merge your change, and push again.' });
      const cur = trustOf(p.id);
      trustSettings({ ...cur, ...i.changes, weights: { ...cur.weights, ...((i.changes.weights as object) ?? {}) } });
    },
    effect: (i) => effectOf(i.project, i.changes),
    http: { method: 'POST', path: '/v1/projects/{project}/config/trust' },
    run: async (i) => {
      const p = projectBySlug(i.project);
      if (currentConfig(p.id).revision !== i.revision) throw new CoreError(409, 'config_revision_behind', { hint: 'The config changed while this waited; propose it again.' });
      const trust = setTrust(p.id, i.changes);
      // New sources or a new depth need reading; the rest only needs the circle rebuilt.
      const read = trust.enabled ? await refreshTrust(p.id).catch(() => null) : (recompute(p.id), null);
      return { trust, refreshed: read };
    },
  }),

  defineOp({
    name: 'vouch.propose',
    summary:
      "Vouch for or denounce a GitHub user: the exact line for the project's VOUCHED.td, the whole new file, a unified diff and a commit message, for the maintainer's agent to commit in the repo. Upfund never writes to the repo. Repos using Vouch's manage-by-issue Action can comment \"vouch @user\" on an issue instead.",
    entity: 'trust',
    verb: 'create',
    input: T.Object(
      {
        project: Slug,
        handle: Handle,
        action: T.Union([T.Literal('vouch'), T.Literal('denounce')], { description: 'vouch (ring 1) or denounce (held in triage).' }),
        reason: T.Optional(T.String({ maxLength: REASON_MAX, description: 'Optional details for the line (one line).' })),
      },
      Strict,
    ),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/projects/{project}/vouch' },
    run: (i) => proposeVouch(projectBySlug(i.project).id, i),
  }),
];
