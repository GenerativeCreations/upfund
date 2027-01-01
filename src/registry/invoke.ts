/**
 * The one code path every surface goes through: validate → check scope → check tier → run, or
 * propose into Lane A's approvals queue → log. REST calls it; the CLI and MCP are HTTP clients of
 * REST, so they call it too. Tool annotations and client prompts are hints; this is enforcement.
 * Deciding an approval is never here: it is Lane A's passkey page (security C1).
 */
import type { FastifyInstance } from 'fastify';
import { Value } from '@sinclair/typebox/value';
import { propose, registerApprovable, view, type Approvable } from '../approvals';
import { relyingParty } from '../approvals/passkey';
import { CoreError } from '../core';
import { db } from '../db';
import { markUntrusted } from './untrusted';
import { type AnyOp, type Approval, keyCanRun, type OpContext, tierFor } from './op';
import { canonical, logOp, runsSince } from './store';

// ─── The catalog, by name ─────────────────────────────────────────────────────────────────────

const ops = new Map<string, AnyOp>();

/**
 * Register operations. A second op with the same name, or the same route, is a bug: it throws.
 * A confirm-tier op with no approvable of Lane A's is registered into Lane A's queue under its
 * own name, so the maintainer decides it on the same page as everything else.
 */
export function registerOps(list: AnyOp[]) {
  for (const op of list) {
    if (ops.has(op.name)) throw new Error(`duplicate operation ${op.name}`);
    const route = `${op.http.method} ${op.http.path}`;
    for (const o of ops.values()) if (`${o.http.method} ${o.http.path}` === route) throw new Error(`${op.name} and ${o.name} share ${route}`);
    ops.set(op.name, op);
    if (op.approval !== 'none' && !op.approvable) registerApprovable(op.name, queueable(op));
  }
}
export const opByName = (name: string) => ops.get(name);
export const allOps = () => [...ops.values()];

let appRef: FastifyInstance | undefined;
/** The running app, for ops that call an existing route in-process after approval. */
export const setApp = (app: FastifyInstance) => {
  appRef = app;
};

// ─── Input ────────────────────────────────────────────────────────────────────────────────────

/** Coerce (query strings arrive as text), apply defaults, and check. Unknown fields are refused. */
export function validInput(op: AnyOp, raw: unknown): Record<string, unknown> {
  const converted = Value.Convert(op.input, raw ?? {});
  const withDefaults = Value.Default(op.input, converted) as Record<string, unknown>;
  if (Value.Check(op.input, withDefaults)) return withDefaults;
  const errors = [...Value.Errors(op.input, withDefaults)].slice(0, 5).map((e) => ({ path: e.path || '/', message: e.message }));
  throw new CoreError(400, 'invalid_input', { errors });
}

// ─── What an operation is about ───────────────────────────────────────────────────────────────

const projectIdOfSlug = (slug: unknown) =>
  typeof slug === 'string' ? ((db.prepare('SELECT id FROM projects WHERE slug = ?').get(slug) as { id: string } | undefined)?.id ?? null) : null;

function itemOf(op: AnyOp, input: Record<string, unknown>): string | null {
  if (op.subjectItem) return op.subjectItem(input as never) ?? null;
  return op.entity === 'item' && typeof input.id === 'string' ? input.id : null;
}

/** The item as the public and funders see it; an approval about it is stale once this changes. */
export function itemSnapshot(itemId: string) {
  return (
    (db.prepare('SELECT status, title, body, goal_cents, deadline_at, hidden, merged_into, archived_at, ship_url, reviewed_at, held_reasons FROM features WHERE id = ?').get(itemId) as
      | Record<string, unknown>
      | undefined) ?? null
  );
}

function subjectOf(op: AnyOp, input: Record<string, unknown>) {
  const itemId = itemOf(op, input);
  const itemProject = itemId ? ((db.prepare('SELECT project_id FROM features WHERE id = ?').get(itemId) as { project_id: string } | undefined)?.project_id ?? null) : null;
  return { itemId, projectId: projectIdOfSlug(input.project) ?? itemProject };
}

/**
 * Refuse a proposal whose target doesn't exist, at once (404), instead of parking an approval that
 * can only fail when the maintainer approves it. Covers every op that parks: the project it names
 * and the item it is about.
 */
function targetsExist(op: AnyOp, input: Record<string, unknown>) {
  if (typeof input.project === 'string' && projectIdOfSlug(input.project) === null) {
    throw new CoreError(404, 'project_not_found', { project: input.project });
  }
  const itemId = itemOf(op, input);
  if (itemId && !db.prepare('SELECT 1 AS x FROM features WHERE id = ?').get(itemId)) throw new CoreError(404, 'feature_not_found');
}

/** The context an approved operation runs in: the maintainer decided it on the passkey page. */
const approvedContext = (): OpContext => ({
  principal: { kind: 'owner', name: 'maintainer (passkey session)' },
  app: appRef!,
  ip: '',
  headers: {},
  base: relyingParty().origin,
  approved: true,
});

/** A registry op as an entry in Lane A's approvals queue. */
function queueable(op: AnyOp): Approvable<Record<string, unknown>> {
  return {
    tier: op.approval === 'passkey' ? 'approval' : 'confirm',
    parse(input) {
      const args = validInput(op, input);
      op.precheck?.(args as never);
      return args;
    },
    subject: (args) => {
      const s = subjectOf(op, args);
      return { projectId: s.projectId, featureId: s.itemId };
    },
    version: (args) => {
      const id = itemOf(op, args);
      return id ? canonical(itemSnapshot(id)) : 'none';
    },
    describe: (args) => ({ summary: op.effect?.(args as never) ?? op.summary, details: { operation: op.name, arguments: args } }),
    async run(args) {
      const { itemId, projectId } = subjectOf(op, args);
      const result = await op.run(args, approvedContext());
      logOp({ op: op.name, actor: 'maintainer (passkey session)', client: 'admin', outcome: 'done (approved)', projectId, itemId });
      return result ?? null;
    },
  };
}

// ─── Outcomes ─────────────────────────────────────────────────────────────────────────────────

export interface ProposedApproval {
  id: string;
  op: string;
  tier: 'passkey' | 'confirm';
  status: string;
  effect: string;
  expiresAt: string;
  /** Where the maintainer reviews it. It carries only the id and signs nobody in (C1). */
  url: string;
}

export type Outcome = { status: 'done'; result: unknown } | { status: 'approval_required'; approval: ProposedApproval; next: string };

/** Lane A calls its passkey tier `approval`; the registry and its clients say `passkey`. */
export const tierName = (t: string) => (t === 'approval' ? 'passkey' : t);

const waitingNote = (a: ProposedApproval) =>
  a.tier === 'passkey'
    ? `Parked for the maintainer, who approves it with a passkey in their Upfund admin (${a.url}). No token, CLI command or tool can approve it. Check its status with approvals.get ${a.id}.`
    : `Parked for the maintainer's one-click confirm in their Upfund admin (${a.url}). An agent can't confirm it. Check its status with approvals.get ${a.id}.`;

/**
 * How many board and listing changes one key makes in a day without a click. Far more than looking
 * after boards takes; it bounds the mess from a stolen key or an agent in a loop. Past it, they wait.
 */
export const KEY_DAILY = 200;
const underKeyLimit = (actor: string) => runsSince(actor, allOps().filter(keyCanRun).map((o) => o.name), new Date(Date.now() - 86_400_000)) < KEY_DAILY;

// ─── Invoke ───────────────────────────────────────────────────────────────────────────────────

/**
 * Run one operation for a caller. `raw` is the merged path, query and body input. Throws
 * CoreError for refusals (the REST layer turns them into `{ status: 'failed', error }`).
 */
export async function invoke(op: AnyOp, raw: unknown, ctx: OpContext, client = 'http'): Promise<Outcome> {
  if (op.scope !== 'public' && ctx.principal.kind === 'public') throw new CoreError(401, 'unauthorized');
  if (op.ownerOnly && ctx.principal.kind !== 'owner') throw new CoreError(403, 'owner_only', { hint: 'The maintainer does this in /admin, signed in with their passkey.' });
  const input = validInput(op, raw);
  await op.prepare?.(input as never);
  op.precheck?.(input as never);
  const tier: Approval = tierFor(op, input);
  // Lane A's money operations always wait, even for the owner (C1: no direct path to money).
  // Confirm-tier ops wait for an agent; the owner's own click in /admin is the confirm.
  const byKey = tier === 'confirm' && ctx.principal.key === true && keyCanRun(op) && op.keyRuns!(input as never) && underKeyLimit(ctx.principal.name);
  const parks = Boolean(op.approvable) || tier === 'passkey' || (tier === 'confirm' && ctx.principal.kind !== 'owner' && !byKey);
  const { itemId, projectId } = subjectOf(op, input);
  const write = op.verb !== 'read';

  if (parks) {
    targetsExist(op, input);
    const name = op.approvable?.name ?? op.name;
    const asked = propose(name, op.approvable?.args ? op.approvable.args(input as never) : input, ctx.principal.name, new Date(), ctx.principal.kind === 'owner' ? 'owner' : 'agent');
    const v = view(asked.approvalId);
    const approval: ProposedApproval = { id: asked.approvalId, op: name, tier: tierName(asked.tier) as 'passkey', status: v.status, effect: v.summary, expiresAt: v.expires_at, url: asked.url };
    logOp({ op: op.name, actor: ctx.principal.name, client, outcome: 'proposed', projectId, itemId, approvalId: asked.approvalId });
    return { status: 'approval_required', approval, next: waitingNote(approval) };
  }

  try {
    const result = await op.run(input, ctx);
    if (write) logOp({ op: op.name, actor: ctx.principal.name, client, outcome: 'done', projectId, itemId });
    return { status: 'done', result: markUntrusted(result, op.untrusted) };
  } catch (e) {
    if (write) logOp({ op: op.name, actor: ctx.principal.name, client, outcome: 'failed', projectId, itemId, error: e instanceof CoreError ? e.code : 'error' });
    throw e;
  }
}
