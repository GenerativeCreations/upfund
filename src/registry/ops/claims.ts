/**
 * Claims: who is building which item (architecture §1f). Contributors claim on GitHub (a comment or
 * a draft pull request); these are the maintainer's side of it. Assigning and releasing are said in
 * public on the issue, so an agent's call waits for the maintainer's confirm; giving someone more
 * time says nothing new and is undone by releasing, so it runs.
 */
import { Type as T } from '@sinclair/typebox';
import { assign, checkAssign, extend, hasRoom, listClaims, liveClaim, releasable, release } from '../../github/claims';
import { drain } from '../../trackers/outbox';
import { db } from '../../db';
import { defineOp } from '../op';
import { Id, itemById, Loose, projectBySlug, Slug, Strict } from './common';

const Login = T.String({ minLength: 1, maxLength: 40, pattern: '^@?[A-Za-z0-9-]{1,39}$', description: 'A GitHub username.' });
const numberOf = (id: string) => (db.prepare('SELECT number FROM features WHERE id = ?').get(id) as { number: number | null } | undefined)?.number ?? null;
const sent = async <A>(x: A) => (await drain().catch(() => null), x);

export const claimOps = [
  defineOp({
    name: 'claims.list',
    summary:
      "Who is building what: each claim's GitHub login, item, pull request, how it started and when it ends. `built` means their pull request was merged, which is the only thing that earns credit in release notes. One whose builder you don't trust yet comes with a suggested vouch.propose input.",
    entity: 'claim',
    verb: 'read',
    input: T.Object({ project: Slug, item: T.Optional(Id), state: T.Optional(T.Union([T.Literal('live'), T.Literal('all')], { description: 'live (default): active and built. all: ended ones too, with the reason.' })) }, Strict),
    output: T.Object({ claims: T.Array(Loose), room: T.Optional(T.Boolean({ description: 'With item: someone (else) can be assigned to it now.' })) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/claims' },
    run: (i) => ({ claims: listClaims(projectBySlug(i.project).id, { itemId: i.item, state: i.state }), ...(i.item ? { room: hasRoom(i.item) } : {}) }),
  }),

  defineOp({
    name: 'claims.create',
    summary:
      "Assign someone to build a roadmap item, by GitHub username. The board shows them, and Upfund says so on the item's synced issue. Contributors claim for themselves on GitHub; this is the maintainer's call, so the limits on claiming don't apply. An agent's call waits for the maintainer's confirm.",
    entity: 'claim',
    verb: 'create',
    input: T.Object({ id: Id, login: Login, days: T.Optional(T.Integer({ minimum: 1, maximum: 180, description: "How long it lasts (default: the project's claimLeaseDays)." })) }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    precheck: (i) => void checkAssign(i.id, i.login),
    effect: (i) => `Assigns @${i.login.replace(/^@/, '')} to build #${numberOf(i.id) ?? '?'}${i.days ? ` for ${i.days} days` : ''}. The public board shows it, and so does its GitHub issue if it has one.`,
    subjectItem: (i) => i.id,
    http: { method: 'POST', path: '/v1/items/{id}/claims' },
    run: (i) => (itemById(i.id), sent(assign(i.id, i.login, { days: i.days }))),
  }),

  defineOp({
    name: 'claims.extend',
    summary: 'Give a claim more days. The builder keeps the item longer; release it to undo.',
    entity: 'claim',
    verb: 'update',
    input: T.Object({ id: Id, days: T.Optional(T.Integer({ minimum: 1, maximum: 60, default: 7 })) }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/claims/{id}/extend' },
    run: (i, ctx) => sent(extend(i.id, i.days ?? 7, ctx.principal.kind === 'owner' ? 'maintainer' : 'triage')),
  }),

  defineOp({
    name: 'claims.release',
    summary:
      "End a claim: the item is open to build again, and its issue says so. That person can't claim it back by themselves; assign them to undo. On a built claim, it takes their credit off the item. An agent's call waits for the maintainer's confirm.",
    entity: 'claim',
    verb: 'delete',
    input: T.Object({ id: Id }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'high',
    reversible: true,
    approval: 'confirm',
    precheck: (i) => void releasable(i.id),
    effect: (i) => {
      const c = liveClaim(i.id);
      return c.state === 'built' ? `Takes @${c.login}'s credit off #${numberOf(c.feature_id) ?? '?'}.` : `Ends @${c.login}'s claim on #${numberOf(c.feature_id) ?? '?'}. The item is open to build again, and its GitHub issue says so. They can't claim it back without you.`;
    },
    http: { method: 'POST', path: '/v1/claims/{id}/release' },
    run: (i) => sent(release(i.id)),
  }),
];
