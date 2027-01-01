/**
 * Projects: a project is one public board, at `/p/<slug>`. Creating, editing and archiving one
 * changes a public page under the maintainer's name, so an agent's call waits for their one-click
 * confirm and the maintainer's own click runs at once. The slug never changes: it is the public
 * link people already share (and the key votes and pledges hang off).
 */
import { Type as T } from '@sinclair/typebox';
import { liveMoney } from '../../approvals/money-ops';
import { CoreError } from '../../core';
import { db, uid } from '../../db';
import { listProjects } from '../../routes/board';
import { cleanText } from '../../votes/text';
import { checkRepo, lastCheck, needsTick, recordVisibility, requireTick } from '../../github/visibility';
import { defineOp } from '../op';
import { nowIso } from '../store';
import { Loose, projectBySlug, Slug, Strict, WebUrl } from './common';

export const NAME_MAX = 80;
export const TAGLINE_MAX = 200;

const Name = T.String({ minLength: 1, maxLength: NAME_MAX, description: "The project's name, shown on its public board." });
const Tagline = T.String({ maxLength: TAGLINE_MAX * 2, description: 'One line under the name on the public board (up to 200 characters once cleaned).' });

/** Maintainer text still arrives from places they don't type (a GitHub description): plain text, one line. */
function clean(raw: string, max: number, field: string) {
  const c = cleanText(raw, { max });
  if (c.tooLong) throw new CoreError(400, `${field}_too_long`, { max });
  return c.text;
}
const cleanName = (raw: string) => {
  const name = clean(raw, NAME_MAX, 'name');
  if (!name) throw new CoreError(400, 'name_required');
  return name;
};

interface ProjectDetail {
  id: string;
  slug: string;
  name: string;
  tagline: string | null;
  repo_url: string | null;
  site_url: string | null;
  archived_at: string | null;
  repo_visibility: string | null;
  repo_checked_at: string | null;
}
const detail = (slug: string) =>
  db.prepare('SELECT id, slug, name, tagline, repo_url, site_url, archived_at, repo_visibility, repo_checked_at FROM projects WHERE slug = ?').get(slug) as ProjectDetail | undefined;

const archivedAt = (slug: string) => detail(slug)?.archived_at ?? null;

/** Words the dashboard uses in its own addresses (#/new, #/all/board), so no board can be one. */
export const RESERVED_SLUGS = ['all', 'new'];
const notReserved = (slug: string) => {
  if (RESERVED_SLUGS.includes(slug)) throw new CoreError(409, 'slug_reserved', { hint: `"${slug}" is reserved by the dashboard. Pick another slug.` });
};

/**
 * A repo link counts as public only when GitHub confirms it (security L8): a private repo, or one
 * GitHub doesn't show publicly (404, rate-limited, unreachable), needs the maintainer's tick, every
 * time, because its name and link go on a public board. The check runs before anything parks.
 */
const checkLink = async (url: string | null | undefined) => {
  if (url) await checkRepo(url);
};
function privateTick(url: string | null | undefined, confirmed: boolean | undefined) {
  if (url) requireTick(lastCheck(url), confirmed);
}
/** What the confirm card says about the link, so the maintainer sees it before the one click. */
function linkWarning(url: string | null | undefined) {
  const c = url ? lastCheck(url) : null;
  if (!c || !needsTick(c)) return '';
  return c.visibility === 'private' ? ` ${c.repo} is a PRIVATE repo: its name and this description become public.` : ` The repo ${c.repo} is not publicly visible on GitHub: if it's private, its name and link become public.`;
}

/** What an update would change, in words (the confirm page and the agent's answer). */
function changes(i: { project: string; name?: string; tagline?: string | null; repoUrl?: string | null; siteUrl?: string | null }) {
  const p = detail(i.project);
  const out: string[] = [];
  if (i.name !== undefined && i.name.trim() !== p?.name) out.push(`renames it to "${i.name.trim()}"`);
  const field = (label: string, next: string | null | undefined, now: string | null | undefined) => {
    if (next === undefined || (next ?? null) === (now ?? null)) return;
    out.push(next ? `sets its ${label} to ${next}` : `removes its ${label}`);
  };
  field('one-line description', i.tagline === undefined ? undefined : i.tagline?.trim() || null, p?.tagline);
  field('repository link', i.repoUrl, p?.repo_url);
  field('website link', i.siteUrl, p?.site_url);
  return out;
}

export const projectOps = [
  defineOp({
    name: 'projects.list',
    summary: 'Every board on this deployment, with its public totals. Archived boards are left out unless asked for.',
    entity: 'project',
    verb: 'read',
    input: T.Object({ includeArchived: T.Optional(T.Boolean({ description: 'Also list archived projects (each says when it was archived).' })) }, Strict),
    output: T.Object({ projects: T.Array(Loose) }),
    scope: 'public',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects' },
    run: (i) => listProjects({ includeArchived: i.includeArchived === true }),
  }),

  defineOp({
    name: 'projects.create',
    summary: "Create a new board: a new public page under the maintainer's name. The maintainer's own click runs at once; an agent's call waits for their one-click confirm.",
    entity: 'project',
    verb: 'create',
    input: T.Object(
      {
        slug: T.String({ ...Slug, description: "The board's address: /p/<slug>. Lowercase letters, digits and dashes. It can't be changed later." }),
        name: Name,
        tagline: T.Optional(Tagline),
        repoUrl: T.Optional(WebUrl('The source repository, linked from the public board.')),
        siteUrl: T.Optional(WebUrl("The project's website, linked from the public board.")),
        confirmPrivate: T.Optional(T.Boolean({ description: "Required (true) when GitHub doesn't confirm repoUrl is a public repo (private, not found, or it couldn't be checked): its name and link become public on the board." })),
      },
      Strict,
    ),
    output: T.Object({ project: Loose }),
    scope: 'triage',
    stakes: 'high',
    reversible: false,
    // A new public surface under the maintainer's name: an agent may ask, the maintainer confirms.
    approval: 'confirm',
    // A repo GitHub doesn't show publicly needs the maintainer's own yes: its name would become public.
    keyRuns: (i) => !i.confirmPrivate,
    prepare: (i) => checkLink(i.repoUrl),
    precheck: (i) => {
      notReserved(i.slug);
      if (db.prepare('SELECT 1 AS x FROM projects WHERE slug = ?').get(i.slug)) throw new CoreError(409, 'slug_taken', { hint: 'Pick another slug; projects.list shows the ones in use.' });
      cleanName(i.name);
      if (i.tagline !== undefined) clean(i.tagline, TAGLINE_MAX, 'tagline');
      privateTick(i.repoUrl, i.confirmPrivate);
    },
    effect: (i) =>
      `Creates a new public board "${i.name}" at /p/${i.slug}${i.repoUrl || i.siteUrl ? `, linking to ${[i.siteUrl, i.repoUrl].filter(Boolean).join(' and ')}` : ''}.` + linkWarning(i.repoUrl),
    http: { method: 'POST', path: '/v1/projects' },
    run: async (i) => {
      notReserved(i.slug);
      if (db.prepare('SELECT 1 AS x FROM projects WHERE slug = ?').get(i.slug)) throw new CoreError(409, 'slug_taken');
      // Checked again when it runs (a confirm can wait): a stale "public" is never trusted.
      await checkLink(i.repoUrl);
      privateTick(i.repoUrl, i.confirmPrivate);
      const order = Number((db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM projects').get() as { n: number }).n);
      const tagline = i.tagline === undefined ? null : clean(i.tagline, TAGLINE_MAX, 'tagline') || null;
      db.prepare('INSERT INTO projects (id, slug, name, tagline, repo_url, site_url, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        uid(),
        i.slug,
        cleanName(i.name),
        tagline,
        i.repoUrl ?? null,
        i.siteUrl ?? null,
        order,
      );
      const made = db.prepare('SELECT id FROM projects WHERE slug = ?').get(i.slug) as { id: string };
      recordVisibility(made.id, i.repoUrl ? lastCheck(i.repoUrl) : null);
      return { project: db.prepare('SELECT id, slug, name, tagline, repo_url, site_url, repo_visibility FROM projects WHERE slug = ?').get(i.slug) };
    },
  }),

  defineOp({
    name: 'projects.update',
    summary:
      "Rename a project or change its one-line description, repository or website link (null removes a link). The slug stays: it is the board's public address. The maintainer's own edit runs at once; an agent's waits for their one-click confirm.",
    entity: 'project',
    verb: 'update',
    input: T.Object(
      {
        project: Slug,
        name: T.Optional(Name),
        tagline: T.Optional(T.Union([Tagline, T.Null()])),
        repoUrl: T.Optional(T.Union([WebUrl('The source repository, linked from the public board.'), T.Null()])),
        siteUrl: T.Optional(T.Union([WebUrl("The project's website, linked from the public board."), T.Null()])),
        confirmPrivate: T.Optional(T.Boolean({ description: "Required (true) when GitHub doesn't confirm the new repoUrl is a public repo." })),
      },
      Strict,
    ),
    output: T.Object({ project: Loose }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    // A board's links are where its visitors and funders are sent: changing one waits.
    keyRuns: (i) => i.repoUrl === undefined && i.siteUrl === undefined,
    prepare: (i) => checkLink(i.repoUrl),
    precheck: (i) => {
      projectBySlug(i.project);
      if (i.name !== undefined) cleanName(i.name);
      if (typeof i.tagline === 'string') clean(i.tagline, TAGLINE_MAX, 'tagline');
      if (!changes(i).length) throw new CoreError(400, 'nothing_to_update');
      if (i.repoUrl) privateTick(i.repoUrl, i.confirmPrivate);
    },
    effect: (i) => `Edits the public board ${i.project}: ${changes(i).join('; ') || 'no change'}. Its address /p/${i.project} stays the same.` + linkWarning(i.repoUrl),
    http: { method: 'POST', path: '/v1/projects/{project}' },
    run: async (i) => {
      const p = projectBySlug(i.project);
      const set: string[] = [];
      const args: (string | null)[] = [];
      const put = (col: string, v: string | null) => {
        set.push(`${col} = ?`);
        args.push(v);
      };
      if (i.name !== undefined) put('name', cleanName(i.name));
      if (i.tagline !== undefined) put('tagline', i.tagline === null ? null : clean(i.tagline, TAGLINE_MAX, 'tagline') || null);
      if (i.repoUrl) {
        await checkLink(i.repoUrl);
        privateTick(i.repoUrl, i.confirmPrivate);
      }
      if (i.repoUrl !== undefined) put('repo_url', i.repoUrl);
      if (i.siteUrl !== undefined) put('site_url', i.siteUrl);
      if (set.length) db.prepare(`UPDATE projects SET ${set.join(', ')} WHERE id = ?`).run(...args, p.id);
      if (i.repoUrl !== undefined) recordVisibility(p.id, i.repoUrl ? lastCheck(i.repoUrl) : null);
      return { project: detail(i.project) };
    },
  }),

  defineOp({
    name: 'projects.archive',
    summary:
      "Archive a project: it leaves the project switcher and the public roster, and its board says it is archived and takes no new requests, votes or pledges. Refused while any pledge is live. Undo with projects.restore. An agent's call waits for the maintainer's one-click confirm.",
    entity: 'project',
    verb: 'delete',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ project: Loose }),
    scope: 'triage',
    stakes: 'high',
    reversible: true,
    approval: 'confirm',
    precheck: (i) => {
      const p = projectBySlug(i.project);
      if (archivedAt(i.project)) throw new CoreError(409, 'already_archived');
      const live = liveMoney(p.id);
      if (live) throw new CoreError(409, 'live_pledges_first', { live, hint: 'Ship, decline or let each priced request lapse first: archiving never strands a funder.' });
    },
    effect: (i) => `Archives the public board ${i.project}: it leaves your project list, and /p/${i.project} says it is archived and takes no new requests, votes or pledges. Restore brings it back as it was.`,
    http: { method: 'POST', path: '/v1/projects/{project}/archive' },
    run: (i) => {
      const p = projectBySlug(i.project);
      // Checked again when it runs: a confirm can wait, and a pledge may have arrived meanwhile.
      const live = liveMoney(p.id);
      if (live) throw new CoreError(409, 'live_pledges_first', { live });
      db.prepare('UPDATE projects SET archived_at = ? WHERE id = ? AND archived_at IS NULL').run(nowIso(), p.id);
      return { project: detail(i.project) };
    },
  }),

  defineOp({
    name: 'projects.restore',
    summary: "Bring an archived project back: into the switcher and the roster, and its board takes requests, votes and pledges again. An agent's call waits for the maintainer's one-click confirm.",
    entity: 'project',
    verb: 'update',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ project: Loose }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    keyRuns: () => true,
    precheck: (i) => {
      projectBySlug(i.project);
      if (!archivedAt(i.project)) throw new CoreError(409, 'not_archived');
    },
    effect: (i) => `Restores the archived board ${i.project}: /p/${i.project} takes requests, votes and pledges again.`,
    http: { method: 'POST', path: '/v1/projects/{project}/restore' },
    run: (i) => {
      const p = projectBySlug(i.project);
      db.prepare('UPDATE projects SET archived_at = NULL WHERE id = ?').run(p.id);
      return { project: detail(i.project) };
    },
  }),
];
