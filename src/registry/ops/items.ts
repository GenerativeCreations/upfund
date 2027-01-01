import { Type as T } from '@sinclair/typebox';
import { undoShip } from '../../approvals/money-ops';
import { CoreError } from '../../core';
import { LIMITS } from '../../config';
import { db } from '../../db';
import { addRoadmapItem, BACKERS_SQL, COLLECTED_CENTS_SQL, engine, PLEDGED_CENTS_SQL, PROMISED_TOWARD_GOAL_SQL } from '../../pledges';
import { THANKS_URL_MAX } from '../../pledges/config';
import { judgeFromEnv, relatedFor as lanecRelatedFor } from '../../duplicates';
import { flag, hideComment, hideRequest, keepSeparate, merge, promote, restore, unhideTier, unpromote, type Actor } from '../../votes/moderation';
import { defineOp, type OpContext } from '../op';
import { relatedFor, relatedLink } from '../ports';
import { adopt, isVetted, originalText, SUMMARY_MAX, suspectOf, withheld } from '../vetted';
import { untrusted } from '../untrusted';
import { centsOf, Id, itemById, Loose, projectBySlug, Slug, Strict } from './common';
import { linkOfFeature, settingsOf, trackerRepo } from '../../trackers/store';
import { itemLabels } from '../../labels';
import { publicShares } from '../../claims/share';
import { trustFor } from '../../trust';

const trustView = (projectId: string, login: string | null) => {
  const v = trustFor(projectId, login);
  return v ? { ring: v.ring, weight: v.weight, badge: v.badge, why: v.why, path: v.path, denounced: v.denounced, warnings: v.warnings } : null;
};

/** Where an item stands on GitHub: the synced issue (numbers and links only), and whether its project syncs. */
function githubOf(itemId: string, projectId: string) {
  const tr = trackerRepo(projectId);
  const l = linkOfFeature(itemId);
  return {
    sync: Boolean(tr && settingsOf(tr).sync),
    repo: tr?.repo ?? null,
    issue: l ? { number: l.number, url: l.url, direction: l.direction, state: l.state, stateReason: l.state_reason, labelled: Boolean(l.labelled), plusOnes: l.plus_ones, statusComment: l.comment_state, author: l.direction === 'imported' ? l.author : null } : null,
    // The issue author's standing in the circles of trust (triage only; null when trust is off).
    trust: l && l.direction === 'imported' ? trustView(projectId, l.author) : null,
  };
}

const ITEM_STATUSES = ['staged', 'roadmap', 'accepted', 'shipping', 'shipped', 'declined', 'expired', 'merged'] as const;

/** Decision-log label (security M3): only the maintainer's own calls are ground truth. */
const actorOf = (ctx: OpContext): Actor => (ctx.principal.kind === 'owner' ? 'maintainer' : 'triage');
const jsonList = (raw: unknown) => {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

/** Every item on a project, with live counts, related links, and Lane C's review and hold state. */
function listItems(projectId: string, f: { status?: string; list?: string; includeHidden?: boolean; since?: string; limit?: number; id?: string }) {
  const live = engine.liveNow();
  const where = ['f.project_id = ?'];
  const args: (string | number)[] = [projectId];
  if (f.id) (where.push('f.id = ?'), args.push(f.id));
  if (f.status) (where.push('f.status = ?'), args.push(f.status));
  if (f.list === 'community') where.push("f.status = 'staged'");
  if (f.list === 'roadmap') where.push("f.status <> 'staged'");
  if (!f.includeHidden && !f.id) where.push('f.hidden = 0 AND f.merged_into IS NULL');
  if (f.since) (where.push('f.created_at >= ?'), args.push(f.since));
  args.push(f.limit ?? 200);
  const rows = db
    .prepare(
      `SELECT f.id, f.number, f.title, f.status, f.source, f.reviewed_at, f.accepted_at, f.flagged_at, f.held_reasons, f.suspect, f.differs_from,
              f.hidden, f.merged_into, f.archived_at, f.promoted_by,
              f.goal_cents, f.deadline_at, f.shipped_at, f.ship_url, f.thanks_url, f.closed_at, f.close_reason, f.created_at, f.vote_count, f.interest_count,
              (SELECT COUNT(*) FROM votes v WHERE v.feature_id = f.id AND v.status IN ('counted', 'released') AND v.agent_name IS NULL) AS votes_now,
              (SELECT COUNT(*) FROM votes v WHERE v.feature_id = f.id AND v.status = 'held' AND v.agent_name IS NULL) AS held_now,
              (SELECT COUNT(*) FROM votes v WHERE v.feature_id = f.id AND v.agent_name IS NOT NULL) AS agent_votes, f.agent_name,
              (SELECT COUNT(*) FROM comments c WHERE c.feature_id = f.id AND c.status = 'visible') AS comments,
              ${PLEDGED_CENTS_SQL(live)} AS pledged_cents, ${COLLECTED_CENTS_SQL(live)} AS collected_cents,
              ${PLEDGED_CENTS_SQL(live)} + ${COLLECTED_CENTS_SQL(live)} + ${PROMISED_TOWARD_GOAL_SQL(live)} AS covered_cents, ${BACKERS_SQL(live)} AS backers,
              (SELECT COUNT(*) FROM pledges pl WHERE pl.feature_id = f.id AND pl.status = 'action_required') AS awaiting_payment
         FROM features f WHERE ${where.join(' AND ')} ORDER BY f.created_at DESC LIMIT ?`,
    )
    .all(...args) as Record<string, unknown>[];
  const ids = rows.map((r) => String(r.id));
  const related = relatedFor(projectId, ids);
  const shares = publicShares(rows as unknown as Parameters<typeof publicShares>[0], live);
  return rows.map((r) => {
    const id = String(r.id);
    const vetted = isVetted(r as { source: string; reviewed_at: string | null; accepted_at: string | null });
    const suspect = suspectOf(r.suspect);
    return {
      ...r,
      id,
      suspect,
      held_reasons: typeof r.held_reasons === 'string' ? r.held_reasons.split(',') : [],
      differs_from: jsonList(r.differs_from),
      // A flagged request's own words are never inlined, not even as untrusted data (H3).
      title: !vetted && suspect.length ? withheld(suspect) : r.title,
      hidden: Boolean(r.hidden),
      list: r.status === 'staged' ? 'community' : 'roadmap',
      vetted,
      // The name a declaring agent gave itself is a stranger's words, even once the item is adopted.
      agent_name: r.agent_name ? untrusted(String(r.agent_name)) : null,
      agent_votes: Number(r.agent_votes ?? 0),
      related: related.get(id) ?? [],
      builder_share: shares.get(id) ?? null,
    };
  });
}

/** Refuse at once when the item isn't the maintainer's text yet (decided: promote = adopt). */
const needVetted = (id: string) => {
  const f = db.prepare('SELECT source, reviewed_at, accepted_at, status FROM features WHERE id = ?').get(id) as
    | { source: string; reviewed_at: string | null; accepted_at: string | null; status: string }
    | undefined;
  if (!f) throw new CoreError(404, 'feature_not_found');
  if (!isVetted(f)) throw new CoreError(409, 'adopt_first', { hint: "Promote or adopt it with a title and summary in the maintainer's words first (items.promote / items.adopt)." });
};

/** One transaction: all of it or none of it. */
function atomically<R>(fn: () => R): R {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

const idOnly = T.Object({ id: Id }, Strict);
const itemOut = T.Object({ id: T.String(), status: T.String() }, { additionalProperties: true });
const Adoption = {
  title: T.String({ minLength: 1, maxLength: LIMITS.title, description: "The title in the maintainer's words. This, not the request's own text, is what the README card, GitHub and contributor briefs show." }),
  summary: T.String({ minLength: 1, maxLength: SUMMARY_MAX, description: "A short summary in the maintainer's words." }),
};
/** The related link a decision was made from (Lane C logs how often the matcher is wrong). */
const Shown = T.Object({ score: T.Number({ minimum: 0, maximum: 1 }), tier: T.String({ maxLength: 20 }) }, { ...Strict, description: 'The related link this decision was made from.' });

const queueOnly = () => {
  throw new CoreError(500, 'runs_only_from_the_approvals_queue');
};

export const itemOps = [
  defineOp({
    name: 'items.list',
    summary: 'List requests and roadmap items on a project, with counts, suspect flags and possibly-related / possible-duplicate links. Text written by the public comes back as untrusted data.',
    entity: 'item',
    verb: 'read',
    input: T.Object(
      {
        project: Slug,
        status: T.Optional(T.Union(ITEM_STATUSES.map((s) => T.Literal(s)))),
        list: T.Optional(T.Union([T.Literal('community'), T.Literal('roadmap')])),
        includeHidden: T.Optional(T.Boolean({ default: false, description: 'Include hidden and merged items.' })),
        since: T.Optional(T.String({ format: 'date-time', description: 'Only items created at or after this time (ISO 8601).' })),
        limit: T.Optional(T.Integer({ minimum: 1, maximum: 500, default: 200 })),
      },
      Strict,
    ),
    output: T.Object({ items: T.Array(Loose) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/items' },
    untrusted: ['items[].title', 'items[].related[].title', 'items[].related[].why', 'items[].differs_from[].note'],
    run: (i) => ({ items: listItems(projectBySlug(i.project).id, i) }),
  }),

  defineOp({
    name: 'items.get',
    summary:
      "One item in full: its text, the requester's original words (untrusted data, withheld when flagged suspect unless reveal is set), comments, related links and decision history.",
    entity: 'item',
    verb: 'read',
    input: T.Object({ id: Id, reveal: T.Optional(T.Boolean({ default: false, description: "Show a flagged request's original words (still as untrusted data)." })) }, Strict),
    output: T.Object({ item: Loose }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/items/{id}' },
    untrusted: ['item.title', 'item.body', 'item.comments[].author', 'item.comments[].body', 'item.related[].title', 'item.related[].why', 'item.differs_from[].note', 'item.labels[].name', 'item.github.issue.author', 'item.github.trust.warnings[].reason'],
    run: (i) => {
      const f = itemById(i.id);
      const row = listItems(f.project_id, { id: f.id, limit: 1 })[0];
      const hide = row.suspect.length > 0 && !i.reveal;
      const comments = db.prepare('SELECT id, author, body, status, reasons, created_at FROM comments WHERE feature_id = ? ORDER BY created_at').all(f.id);
      const decisions = db.prepare('SELECT action, actor, created_at FROM decisions WHERE subject_id = ? ORDER BY created_at').all(f.id);
      const title = row.vetted || !hide ? f.title : withheld(row.suspect);
      const body = row.vetted || !hide ? f.body : withheld(row.suspect);
      const original = originalText(f.id);
      const project = (db.prepare('SELECT slug FROM projects WHERE id = ?').get(f.project_id) as { slug: string }).slug;
      return { item: { ...row, project, title, body, original: original && hide ? withheld(row.suspect) : original, comments, decisions, github: githubOf(f.id, f.project_id), labels: itemLabels([f.id]).get(f.id) ?? [] } };
    },
  }),

  defineOp({
    name: 'items.create',
    summary: 'Add a roadmap item written by the maintainer (unpriced; price it with items.accept).',
    entity: 'item',
    verb: 'create',
    input: T.Object(
      {
        project: Slug,
        title: T.String({ minLength: 1, maxLength: LIMITS.title }),
        body: T.Optional(T.String({ maxLength: LIMITS.body })),
        githubRepo: T.Optional(T.String({ maxLength: 200, description: 'The tracker repo as owner/name (stored for the GitHub adapter; not acted on yet).' })),
        githubIssue: T.Optional(T.Integer({ minimum: 1, description: 'The tracker issue number (stored; not acted on yet).' })),
      },
      Strict,
    ),
    output: T.Object({ item: itemOut }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    // Public text in the maintainer's voice: an agent's draft waits for one click (H3).
    approval: 'confirm',
    keyRuns: () => true,
    http: { method: 'POST', path: '/v1/projects/{project}/items' },
    effect: (i) => `Adds a roadmap item to ${i.project}, shown publicly in the maintainer's voice: "${i.title}"`,
    run: (i) => ({ item: addRoadmapItem(i.project, { title: i.title, body: i.body, githubRepo: i.githubRepo, githubIssue: i.githubIssue }) }),
  }),

  defineOp({
    name: 'items.update',
    summary:
      "Edit the maintainer's text of an open item (their own, or one they adopted). A stranger's request is adopted instead (items.adopt); an accepted item's text is items.editAccepted.",
    entity: 'item',
    verb: 'update',
    input: T.Object({ id: Id, title: T.Optional(T.String({ minLength: 1, maxLength: LIMITS.title })), body: T.Optional(T.String({ maxLength: LIMITS.body })) }, Strict),
    output: T.Object({ item: itemOut }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    keyRuns: () => true,
    precheck: (i) => {
      if (i.title === undefined && i.body === undefined) throw new CoreError(400, 'nothing_to_update');
      needVetted(i.id);
      // Refuse at once rather than park a confirm that can only fail at run time.
      const f = itemById(i.id);
      if (!['staged', 'roadmap'].includes(f.status)) throw new CoreError(409, 'terms_frozen_after_acceptance', { status: f.status, hint: 'Propose items.editAccepted.' });
    },
    http: { method: 'POST', path: '/v1/items/{id}/update' },
    effect: (i) => `Changes the public text of item ${i.id}${i.title ? ` to the title "${i.title}"` : ''}${i.body !== undefined ? ' and a new body' : ''}.`,
    run: (i) => {
      const f = itemById(i.id);
      const r = db
        .prepare("UPDATE features SET title = ?, body = ? WHERE id = ? AND status IN ('staged', 'roadmap')")
        .run(i.title?.trim() || f.title, i.body === undefined ? f.body : i.body.trim() || null, f.id);
      if (!Number(r.changes)) throw new CoreError(409, 'terms_frozen_after_acceptance', { status: f.status, hint: 'Propose items.editAccepted.' });
      return { item: { id: f.id, status: f.status } };
    },
  }),

  defineOp({
    name: 'items.promote',
    summary:
      "Adopt a community request onto the roadmap: the maintainer's own title and summary become its text (what the README card, GitHub and contributor briefs show), and the requester's words stay attached as untrusted data.",
    entity: 'item',
    verb: 'transition',
    input: T.Object({ id: Id, ...Adoption }, Strict),
    output: itemOut,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    http: { method: 'POST', path: '/v1/items/{id}/promote' },
    effect: (i) => `Promotes request ${i.id} to the roadmap as "${i.title}", with the summary: ${i.summary}`,
    run: (i) =>
      atomically(() => {
        const r = promote(i.id, 'maintainer');
        adopt(i.id, { title: i.title, summary: i.summary });
        return { ...r, reviewed: true, adopted: true };
      }),
  }),

  defineOp({
    name: 'items.adopt',
    summary:
      "Give an open request a title and summary in the maintainer's words (for example one promoted automatically). Until it is adopted, none of its text reaches a trusted surface.",
    entity: 'item',
    verb: 'update',
    input: T.Object({ id: Id, ...Adoption }, Strict),
    output: itemOut,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    http: { method: 'POST', path: '/v1/items/{id}/adopt' },
    effect: (i) => `Adopts request ${i.id} as "${i.title}", with the summary: ${i.summary}`,
    run: (i) => adopt(i.id, { title: i.title, summary: i.summary }),
  }),

  defineOp({
    name: 'items.unpromote',
    summary: 'Send a promoted community request back to the community list (while it is unpriced).',
    entity: 'item',
    verb: 'transition',
    input: idOnly,
    output: itemOut,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/items/{id}/unpromote' },
    run: (i, ctx) => unpromote(i.id, actorOf(ctx)),
  }),

  defineOp({
    name: 'items.hide',
    summary: 'Hide a request from every public list (it stays in the admin view; unhide undoes it).',
    entity: 'item',
    verb: 'delete',
    input: idOnly,
    output: T.Object({ id: T.String(), hidden: T.Boolean() }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/items/{id}/hide' },
    run: (i, ctx) => hideRequest(i.id, true, actorOf(ctx)),
  }),

  defineOp({
    name: 'items.unhide',
    summary: "Show a hidden request again. Undoing your own hide runs at once; one the maintainer hid waits for their click.",
    entity: 'item',
    verb: 'update',
    input: idOnly,
    output: T.Object({ id: T.String(), hidden: T.Boolean() }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    // The agent can't reverse the maintainer's decision (security N2).
    approval: 'confirm',
    tier: (i) => unhideTier('request', i.id),
    effect: (i) => `Shows request ${i.id} again on the public board; the maintainer hid it.`,
    http: { method: 'POST', path: '/v1/items/{id}/unhide' },
    run: (i, ctx) => hideRequest(i.id, false, actorOf(ctx)),
  }),

  defineOp({
    name: 'items.merge',
    summary: 'Merge a duplicate into another request: its votes and comments move over. Items that are priced or hold pledges are never merged (decline instead).',
    entity: 'item',
    verb: 'transition',
    input: T.Object({ id: Id, into: Id, shown: T.Optional(Shown) }, Strict),
    output: T.Object({ id: T.String(), merged_into: T.String(), votes_moved: T.Integer() }),
    scope: 'triage',
    stakes: 'low',
    reversible: false,
    approval: 'confirm',
    precheck: (i) => {
      const f = itemById(i.id);
      if (f.status === 'merged') throw new CoreError(409, 'already_merged', { merged_into: f.merged_into });
      if (!['staged', 'roadmap'].includes(f.status)) throw new CoreError(409, 'priced_decline_instead', { status: f.status });
    },
    http: { method: 'POST', path: '/v1/items/{id}/merge' },
    effect: (i) => `Merges item ${i.id} into ${i.into}; its votes and comments move over.`,
    run: (i, ctx) => merge(i.id, i.into, new Date(), actorOf(ctx), i.shown),
  }),

  defineOp({
    name: 'items.restore',
    summary: 'Bring an archived request back onto its list.',
    entity: 'item',
    verb: 'transition',
    input: idOnly,
    output: T.Object({ id: T.String(), archived: T.Boolean() }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/items/{id}/restore' },
    run: (i, ctx) => restore(i.id, actorOf(ctx)),
  }),

  defineOp({
    name: 'items.related',
    summary:
      "An item's possible duplicates and related requests, each with its tier and score. With judge, the maintainer's own Jev key (if set) judges a keyword shortlist; otherwise keywords only. Suggestions: nothing is merged.",
    entity: 'item',
    verb: 'read',
    input: T.Object({ id: Id, judge: T.Optional(T.Boolean({ default: false, description: "Use the configured judge (the maintainer's Jev key)." })) }, Strict),
    output: T.Object({ related: T.Array(Loose) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/items/{id}/related' },
    untrusted: ['related[].title', 'related[].why'],
    run: async (i) => {
      itemById(i.id);
      return { related: (await lanecRelatedFor(i.id, { judge: i.judge ? judgeFromEnv() : null })).map(relatedLink) };
    },
  }),

  defineOp({
    name: 'items.keepSeparate',
    summary: 'Record that two requests the matcher linked are different, so they stay apart. A label only: nothing moves.',
    entity: 'item',
    verb: 'update',
    input: T.Object({ id: Id, other: Id, shown: T.Optional(Shown) }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/items/{id}/keep-separate' },
    run: (i, ctx) => keepSeparate(i.id, i.other, actorOf(ctx), i.shown),
  }),

  defineOp({
    name: 'items.flag',
    summary: "Flag a community request for the maintainer's review (what the vote threshold does when auto-promotion is off).",
    entity: 'item',
    verb: 'update',
    input: idOnly,
    output: T.Object({ id: T.String(), flagged: T.Boolean() }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/items/{id}/flag' },
    run: (i, ctx) => ({ id: i.id, flagged: (itemById(i.id), flag(i.id, new Date(), actorOf(ctx))) }),
  }),

  // ─── Money: proposed into Lane A's queue by anyone; run only after a passkey approval ───────

  defineOp({
    name: 'items.accept',
    summary: "Propose pricing an item: it opens for pledges at goalUsd until the deadline. A money operation: it waits for the maintainer's passkey approval.",
    entity: 'item',
    verb: 'transition',
    input: T.Object(
      {
        id: Id,
        goalUsd: T.Number({ minimum: 1, maximum: 1_000_000, description: 'The price in dollars.' }),
        days: T.Optional(T.Integer({ minimum: 1, maximum: 365, description: 'Days until the pledge deadline (default: the project setting).' })),
      },
      Strict,
    ),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'passkey',
    // Adopt-first is enforced by Lane A's queue itself (money-ops `accept`), for every proposer.
    approvable: { name: 'items.accept', args: (i) => ({ id: i.id, goalCents: centsOf(i.goalUsd), deadlineDays: i.days }) },
    http: { method: 'POST', path: '/v1/items/{id}/accept' },
    run: queueOnly,
  }),

  defineOp({
    name: 'items.ship',
    summary: "Propose marking an accepted item shipped with a public link. Shipping charges every live pledge (after the undo window), so it waits for the maintainer's passkey approval.",
    entity: 'item',
    verb: 'transition',
    input: T.Object({ id: Id, url: T.String({ minLength: 8, maxLength: LIMITS.shipUrl, description: 'The public https link to the release.' }) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'passkey',
    approvable: { name: 'items.ship' },
    http: { method: 'POST', path: '/v1/items/{id}/ship' },
    run: queueOnly,
  }),

  defineOp({
    name: 'items.undoShip',
    summary: 'Take back a ship inside its undo window, before anyone is charged. It only stops money moving, so it runs at once.',
    entity: 'item',
    verb: 'transition',
    input: idOnly,
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: false,
    approval: 'none',
    http: { method: 'POST', path: '/v1/items/{id}/undo-ship' },
    run: (i, ctx) => undoShip(i.id, actorOf(ctx)),
  }),

  defineOp({
    name: 'items.decline',
    summary: "Propose declining an item: every pledge is released and nobody is charged. Waits for the maintainer's passkey approval.",
    entity: 'item',
    verb: 'transition',
    input: T.Object({ id: Id, reason: T.Optional(T.String({ maxLength: LIMITS.declineReason })) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'passkey',
    approvable: { name: 'items.decline' },
    http: { method: 'POST', path: '/v1/items/{id}/decline' },
    run: queueOnly,
  }),

  defineOp({
    name: 'items.extend',
    summary: "Propose extending an accepted item's deadline. Funders are told and may cancel. Waits for the maintainer's passkey approval.",
    entity: 'item',
    verb: 'transition',
    input: T.Object({ id: Id, days: T.Integer({ minimum: 1, maximum: 365 }) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'passkey',
    approvable: { name: 'items.extend' },
    http: { method: 'POST', path: '/v1/items/{id}/extend' },
    run: queueOnly,
  }),

  defineOp({
    name: 'items.editAccepted',
    summary: "Propose editing the text of an accepted item. Funders keep the version they pledged for and are told. Waits for the maintainer's passkey approval.",
    entity: 'item',
    verb: 'update',
    input: T.Object({ id: Id, title: T.Optional(T.String({ minLength: 1, maxLength: LIMITS.title })), body: T.Optional(T.String({ maxLength: LIMITS.body })) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'passkey',
    approvable: { name: 'items.editAccepted' },
    http: { method: 'POST', path: '/v1/items/{id}/edit-accepted' },
    run: queueOnly,
  }),

  defineOp({
    name: 'items.retryCharges',
    summary: "Propose retrying charges on a shipped item that never reached the payment provider (never a second charge). Waits for the maintainer's click.",
    entity: 'item',
    verb: 'transition',
    input: idOnly,
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'confirm',
    approvable: { name: 'items.retryCharges' },
    http: { method: 'POST', path: '/v1/items/{id}/retry-charges' },
    run: queueOnly,
  }),

  defineOp({
    name: 'items.thankLink',
    summary:
      "Propose a \"thank the builder\" link on a shipped item: the contributor's own page (GitHub Sponsors, Ko-fi, Open Collective or another https page). Upfund only links out. It sends people with money in mind, so it waits for the maintainer's passkey approval; an empty url takes the link off.",
    entity: 'item',
    verb: 'update',
    input: T.Object({ id: Id, url: T.String({ maxLength: THANKS_URL_MAX, description: "The builder's own https page, e.g. https://github.com/sponsors/<name>. Empty takes the link off." }) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: true,
    approval: 'passkey',
    approvable: { name: 'items.thankLink', args: (i) => ({ id: i.id, url: i.url.trim() || null }) },
    http: { method: 'POST', path: '/v1/items/{id}/thank-link' },
    run: queueOnly,
  }),

  defineOp({
    name: 'items.builderShare',
    summary:
      "Propose a builder's share on a roadmap item: a percent of what its pledges collect, after card fees and refunds, owed to whoever claims it on GitHub and gets their pull request merged, person or agent. Names an outside reviewer, by GitHub username, who decides in public if it ships without that builder's pull request. The maintainer pays by hand; Upfund never sends it. Fixed once someone claims the item. 0 takes it off. Waits for the maintainer's passkey approval.",
    entity: 'item',
    verb: 'update',
    input: T.Object(
      {
        id: Id,
        percent: T.Integer({ minimum: 0, maximum: 100, description: 'Percent of what is collected. 0 takes the share off.' }),
        reviewer: T.Optional(T.String({ maxLength: 40, description: "The outside reviewer's GitHub username. Needed unless percent is 0. Not the repo's owner, and not someone who will build it." })),
      },
      Strict,
    ),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: true,
    approval: 'passkey',
    approvable: { name: 'items.builderShare', args: (i) => ({ id: i.id, percent: i.percent, reviewer: i.reviewer ?? null }) },
    http: { method: 'POST', path: '/v1/items/{id}/builder-share' },
    run: queueOnly,
  }),

  defineOp({
    name: 'items.builderPaid',
    summary:
      "Propose recording what the maintainer has paid a shipped item's builder, in all, outside Upfund. It sends no money: it is a public statement beside what is owed, which the builder can confirm with `/upfund paid` on the issue. Waits for the maintainer's passkey approval.",
    entity: 'item',
    verb: 'update',
    input: T.Object({ id: Id, paidUsd: T.Number({ exclusiveMinimum: 0, maximum: 100_000, description: 'The total sent to them for this item so far, in dollars. Replaces the last figure.' }) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: true,
    approval: 'passkey',
    approvable: { name: 'items.builderPaid', args: (i) => ({ id: i.id, cents: centsOf(i.paidUsd) }) },
    http: { method: 'POST', path: '/v1/items/{id}/builder-paid' },
    run: queueOnly,
  }),

  defineOp({
    name: 'pledges.resendPayLink',
    summary: "Propose making (or re-making) the pay link for a pledge whose charge failed; the funder is sent it. Waits for the maintainer's click.",
    entity: 'pledge',
    verb: 'update',
    input: idOnly,
    output: Loose,
    scope: 'money',
    stakes: 'low',
    reversible: false,
    approval: 'confirm',
    approvable: { name: 'pledges.resendPayLink', args: (i) => ({ pledgeId: i.id }) },
    http: { method: 'POST', path: '/v1/pledges/{id}/pay-link' },
    subjectItem: () => undefined,
    run: queueOnly,
  }),

  // ─── Comments ──────────────────────────────────────────────────────────────────────────────

  defineOp({
    name: 'comments.hide',
    summary: 'Hide a public comment (unhide undoes it).',
    entity: 'comment',
    verb: 'delete',
    input: idOnly,
    output: T.Object({ id: T.String(), status: T.String() }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/comments/{id}/hide' },
    run: (i, ctx) => hideComment(i.id, true, actorOf(ctx)),
  }),

  defineOp({
    name: 'comments.unhide',
    summary: "Show a hidden comment again. Undoing your own hide runs at once; one the maintainer hid waits for their click. A rejected comment stays rejected.",
    entity: 'comment',
    verb: 'update',
    input: idOnly,
    output: T.Object({ id: T.String(), status: T.String() }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    tier: (i) => unhideTier('comment', i.id),
    effect: (i) => `Shows comment ${i.id} again on the public board; the maintainer hid it.`,
    http: { method: 'POST', path: '/v1/comments/{id}/unhide' },
    run: (i, ctx) => hideComment(i.id, false, actorOf(ctx)),
  }),
];
