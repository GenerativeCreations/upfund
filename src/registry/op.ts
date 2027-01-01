/**
 * One operation: the single definition the REST routes, the OpenAPI description, the CLI and the
 * MCP tools are all generated from. Nothing else declares what the maintainer (or their agent)
 * can do, so the surfaces can't drift apart (architecture §6f).
 */
import type { Static, TObject, TSchema } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';

/** Who may call it at all. `money` ops are never *run* by a caller: they are proposed. */
export type Scope = 'public' | 'triage' | 'money';
/**
 * What must happen before it runs (security C1 + H3, enforced on the server, never by a client):
 *   none     runs when called;
 *   confirm  an agent's call is parked as an approval the owner confirms with one click in /admin;
 *            the owner's own click is the confirm;
 *   passkey  every call, the owner's included, is parked; only a passkey approval runs it.
 */
export type Approval = 'none' | 'confirm' | 'passkey';
export type Stakes = 'low' | 'high';
export type Verb = 'create' | 'read' | 'update' | 'delete' | 'transition';
export type Entity =
  | 'project'
  | 'config'
  | 'item'
  | 'comment'
  | 'vote'
  | 'hold'
  | 'pledge'
  | 'approval'
  | 'remix'
  | 'payments'
  | 'decision'
  | 'activity'
  | 'context'
  | 'audit'
  | 'notice'
  | 'sweep'
  | 'tally'
  | 'repo'
  | 'connection'
  | 'label'
  | 'claim'
  | 'trust'
  | 'metrics';

/**
 * The caller. `agent` is the triage bearer token (an agent or a script); `owner` is the
 * maintainer in person, recognised only by a passkey-created session (Lane A, security C1).
 */
export interface Principal {
  kind: 'public' | 'agent' | 'owner';
  name: string;
  /** An agent with a key the maintainer made: it runs `keyRuns` ops without the confirm. */
  key?: boolean;
}

export interface OpContext {
  principal: Principal;
  app: FastifyInstance;
  /** The caller's client IP (as the abuse controls resolve it). */
  ip: string;
  headers: Record<string, string>;
  /** This deployment's public origin, for links. */
  base: string;
  /** Set when this run is the execution of an approval the maintainer decided. */
  approved?: boolean;
  /** The owner's passkey session, hashed (never the cookie itself): binds single-use state to it. */
  session?: string;
}

export interface OpDef<I extends TObject = TObject> {
  /** `group.verb`, e.g. `items.promote` → CLI `upfund items promote`, MCP `items_promote`. */
  name: string;
  /** One sentence: the OpenAPI summary, the CLI help and the MCP description. */
  summary: string;
  entity: Entity;
  verb: Verb;
  input: I;
  output: TSchema;
  scope: Scope;
  stakes: Stakes;
  /** Can one later operation undo it? (MCP `destructiveHint` is its negation for writes.) */
  reversible: boolean;
  /** The highest tier this op can need. With `tier`, the actual tier depends on the input. */
  approval: Approval;
  tier?: (input: Static<I>) => Approval;
  /**
   * An agent key may run this confirm-tier op at once, for these inputs. Only for work on boards and
   * listings that can be undone. Never for money, a link on a board people already trust, a private
   * repo's name, or turning a stranger's words into the maintainer's: those wait for the person.
   */
  keyRuns?: (input: Static<I>) => boolean;
  /**
   * The approvable in Lane A's queue (`src/approvals`) this op proposes into, and how this op's
   * input maps to that approvable's input. A confirm-tier op without one is registered into the
   * same queue under its own name. Deciding is never an op: it is Lane A's passkey page.
   */
  approvable?: { name: string; args?: (input: Static<I>) => unknown };
  /**
   * Called as the maintainer types (the board's live search). Its route gets its own rate-limit
   * bucket, five times the global one for a signed-in caller or token, so typing never uses up
   * the budget every other action shares. Reads only.
   */
  typeahead?: boolean;
  /** Web surface only: the owner in person. Never generated into the CLI or MCP. */
  ownerOnly?: boolean;
  http: { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string };
  /**
   * Output paths holding stranger-written text (`items[].title`, `item.body`). Each string there
   * is returned as `{ untrusted: { text, author: 'public' } }` unless its object says
   * `source: 'maintainer'`. Structured, so no content can close a wrapper and escape it (H3).
   */
  untrusted?: string[];
  /**
   * Ask an outside service what the checks need to know, before `precheck` and before anything
   * parks (for example whether GitHub shows a repo publicly). It caches what it learns, so
   * `precheck` and `effect` stay synchronous.
   */
  prepare?: (input: Static<I>) => Promise<void>;
  /** Refuse early (throw a CoreError) rather than park an approval that can only fail. */
  precheck?: (input: Static<I>) => void;
  /** The effect in plain words, computed on the server when it's proposed (approvals only). */
  effect?: (input: Static<I>) => string;
  /** The item an approval is about, so a change to it before approval makes the approval stale. */
  subjectItem?: (input: Static<I>) => string | undefined;
  run: (input: Static<I>, ctx: OpContext) => unknown;
}

/** Any op, with its input type erased (the catalog holds many). */
export type AnyOp = OpDef<TObject> & { run: (input: any, ctx: OpContext) => unknown };

export const defineOp = <I extends TObject>(def: OpDef<I>): AnyOp => def as unknown as AnyOp;

const ORDER: Approval[] = ['none', 'confirm', 'passkey'];
export const maxTier = (...tiers: Approval[]): Approval => ORDER[Math.max(...tiers.map((t) => ORDER.indexOf(t)))];

/** The tier this call needs. */
export const tierFor = (op: AnyOp, input: unknown): Approval => (op.tier ? op.tier(input as never) : op.approval);

/** May an agent key run this op (for some input) without a confirm? Never a money op or a passkey one, whatever it says. */
export const keyCanRun = (op: AnyOp) => Boolean(op.keyRuns) && op.approval === 'confirm' && op.scope === 'triage' && !op.approvable && !op.ownerOnly;

/** Surfaces an op is generated into. The approve step is never one of them (C1). */
export const generatedInto = (op: AnyOp) => (op.ownerOnly ? (['rest'] as const) : (['rest', 'cli', 'mcp'] as const));

/** Path parameters in `/v1/items/{id}/promote` order. */
export const pathParams = (path: string) => [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);

/** CLI words: `items.retryCharges` → ['items', 'retry-charges']. */
export const cliWords = (name: string) => name.split('.').map((w) => w.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()));
/** MCP tool name: dots are not valid in every client (architecture §6b). */
export const mcpName = (name: string) => name.replace(/\./g, '_');
