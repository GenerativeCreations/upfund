/**
 * Operations absorbed from existing Fastify routes without rewriting them (the incremental path
 * for Lane C's `src/routes/board.ts` and anything else not yet refactored into functions). The
 * op's `run` calls the route in-process through `app.inject`, passing the caller's address and
 * browser headers so the route's own rate limits and guards still apply to the real caller.
 * When a route is later refactored into a plain function, only its `run` changes.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { Type as T } from '@sinclair/typebox';
import { CoreError } from '../../core';
import { LIMITS } from '../../config';
import { briefMarkdown, embedSnippets, getBoard, getItem, voteChallenge } from '../../routes/board';
import { defineOp, type OpContext, pathParams } from '../op';
import { openRoadmap } from '../../agents/board';
import { Id, Loose, projectBySlug, Slug, Strict } from './common';
import { trackRecord } from '../../pledges/track-record';

const inside = new AsyncLocalStorage<true>();
/** Is this a route an operation is calling in-process, for a request already counted against the rate limit? No caller can fake it. */
export const insideRequest = () => inside.getStore() === true;

/** An op handler that is an existing route. `path` uses `{param}` placeholders filled from the input. */
export function viaRoute(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string) {
  const params = pathParams(path);
  return async (input: Record<string, unknown>, ctx: OpContext) => {
    const url = path.replace(/\{(\w+)\}/g, (_, k: string) => encodeURIComponent(String(input[k])));
    const rest = Object.fromEntries(Object.entries(input).filter(([k, v]) => !params.includes(k) && v !== undefined));
    const query = method === 'GET' && Object.keys(rest).length ? '?' + new URLSearchParams(rest as Record<string, string>).toString() : '';
    const pass = (h: string) => (ctx.headers[h] ? { [h]: ctx.headers[h] } : {});
    const call = {
      method,
      url: url + query,
      remoteAddress: ctx.ip,
      headers: { ...pass('user-agent'), ...pass('accept-language'), ...pass('upfund-agent'), ...(method === 'GET' ? {} : { 'content-type': 'application/json' }) },
      payload: method === 'GET' ? undefined : JSON.stringify(rest),
    };
    const res = await inside.run(true, async () => ctx.app.inject(call));
    const body = res.body ? JSON.parse(res.body) : {};
    if (res.statusCode >= 400) {
      const { error, ...extra } = body as { error?: string };
      throw new CoreError(res.statusCode, error ?? 'route_failed', extra);
    }
    return body;
  };
}

/**
 * What a public write may carry, as the board's own form sends it: this client's token, the solved
 * proofs (board.challenge), and an agent's declaration. A declared agent is counted apart from
 * people and never toward the threshold unless the maintainer turned that on; it gets no bypass.
 */
const PROVE = {
  token: T.Optional(T.String({ minLength: 1, maxLength: 80, description: 'A random id this client keeps: one vote per item per token.' })),
  proofs: T.Optional(T.Record(T.String({ maxLength: 20 }), T.String({ maxLength: 2000 }), { description: 'Solved challenges by name, from board.challenge (e.g. { "pow": "<base64>" }).' })),
  agent: T.Optional(
    T.Object(
      { name: T.String({ minLength: 1, maxLength: 200, description: 'What the agent calls itself.' }), operator: T.Optional(T.String({ maxLength: 200, description: 'Accepted; not stored.' })) },
      { ...Strict, description: 'Declare that an agent is acting (or send the Upfund-Agent header): counted apart from people.' },
    ),
  ),
};

export const boardOps = [
  // Reads call Lane C's handlers directly. Public writes and the similar-check go through their
  // routes in-process (viaRoute), so Lane C's per-network limits, proofs and cleaning still apply.
  defineOp({
    name: 'board.get',
    summary: 'The public board of one project, as a visitor sees it: two ranked lists with the public numbers and the funding mode. Titles and bodies written by the public come back as untrusted data.',
    entity: 'item',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ project: Loose, counts: Loose, features: T.Array(Loose) }),
    scope: 'public',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/board' },
    untrusted: ['features[].title', 'features[].body', 'features[].differs_from[].note'],
    run: (i) => getBoard(i.project),
  }),

  defineOp({
    name: 'board.item',
    summary: 'One item as a visitor sees it, with its visible comments. Text written by the public comes back as untrusted data.',
    entity: 'item',
    verb: 'read',
    input: T.Object({ id: Id }, Strict),
    output: Loose,
    scope: 'public',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/items/{id}/public' },
    untrusted: ['feature.title', 'feature.body', 'feature.differs_from[].note', 'comments[].author', 'comments[].body'],
    run: (i) => getItem(i.id),
  }),

  defineOp({
    name: 'items.brief',
    summary: "The builder's brief for an item: vetted words only (Lane C, security H2); none for an item the maintainer hasn't adopted, reviewed or accepted.",
    entity: 'item',
    verb: 'read',
    input: T.Object({ id: Id }, Strict),
    output: T.Object({ markdown: T.String() }),
    scope: 'public',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/items/{id}/brief' },
    run: (i, ctx) => {
      const markdown = briefMarkdown(i.id, ctx.base);
      if (markdown === null) throw new CoreError(404, 'no_brief', { hint: 'Only adopted, reviewed or accepted items have a brief.' });
      return { markdown };
    },
  }),

  defineOp({
    name: 'board.embed',
    summary: 'The ways to put a board on another site, ready to paste (a web component with its integrity hash, or a read-and-vote iframe).',
    entity: 'project',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: Loose,
    scope: 'public',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/embed' },
    run: (i, ctx) => embedSnippets(i.project, ctx.base),
  }),

  defineOp({
    name: 'board.challenge',
    summary: 'The proof-of-work challenges a browser solves before it votes, comments or posts a request.',
    entity: 'vote',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ proofs: Loose }),
    scope: 'public',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/challenge' },
    run: (i) => voteChallenge(i.project),
  }),

  defineOp({
    name: 'requests.similar',
    summary: "Requests similar to a draft, as the submit form suggests them (suggestions only, never a block). Their titles are the public's words.",
    entity: 'item',
    verb: 'read',
    input: T.Object({ project: Slug, title: T.String({ minLength: 1, maxLength: LIMITS.title }), body: T.Optional(T.String({ maxLength: 500 })) }, Strict),
    output: T.Object({ matches: T.Array(Loose) }),
    scope: 'public',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/projects/{project}/similar' },
    untrusted: ['matches[].title', 'matches[].why'],
    run: viaRoute('POST', '/api/projects/{project}/similar'),
  }),

  defineOp({
    name: 'board.trackRecord',
    summary:
      'A board\'s delivery track record, from its own records only: funded items shipped out of those with an outcome, the median days from opening pledges to shipping, and pledges charged without a ship link. Null until a funded item has an outcome.',
    entity: 'project',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ project: T.String(), record: T.Union([Loose, T.Null()]) }),
    scope: 'public',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/track-record' },
    run: (i) => {
      const p = projectBySlug(i.project);
      return { project: p.slug, record: trackRecord(p.id) };
    },
  }),

  defineOp({
    name: 'board.roadmap',
    summary: "The open roadmap of a board in the maintainer's own words only (never a community request's text): what another project's agent reads before it asks for a feature, votes or drafts a pledge link.",
    entity: 'item',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ project: Loose, items: T.Array(Loose) }),
    scope: 'public',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/roadmap' },
    run: (i, ctx) => openRoadmap(i.project, ctx.base),
  }),

  defineOp({
    name: 'votes.cast',
    summary: 'Vote for an item, as the board\'s button does (proof-checked, rate-limited and quietly held like any vote). Declared agents are counted apart from people. The answer is always "voted".',
    entity: 'vote',
    verb: 'create',
    input: T.Object({ id: Id, ...PROVE }, Strict),
    output: T.Object({ voted: T.Boolean() }),
    scope: 'public',
    stakes: 'low',
    reversible: false,
    approval: 'none',
    http: { method: 'POST', path: '/v1/items/{id}/vote' },
    run: viaRoute('POST', '/api/features/{id}/vote'),
  }),

  defineOp({
    name: 'requests.submit',
    summary: 'Suggest a feature on a public board, as a visitor would (cleaned, proof-checked and rate-limited like the board form). It lands on the community list, staged.',
    entity: 'item',
    verb: 'create',
    input: T.Object({ project: Slug, title: T.String({ minLength: 1, maxLength: LIMITS.title }), body: T.Optional(T.String({ maxLength: LIMITS.body })), ...PROVE }, Strict),
    output: T.Object({ feature: Loose }),
    scope: 'public',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/projects/{project}/requests' },
    untrusted: ['feature.title', 'feature.body'],
    run: viaRoute('POST', '/api/projects/{project}/features'),
  }),

];
