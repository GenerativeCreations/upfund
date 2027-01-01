/**
 * Match offers ("a match" on the board). Accepting one is a money proposal that waits for the
 * maintainer's passkey; declining or stopping one only stops money, so a click is enough. No op
 * creates or pays a match (promise 5): a sponsor offers on the board's own page, and a card is saved
 * only through the provider. The owner's list carries sponsors' private details: web only.
 */
import { Type as T } from '@sinclair/typebox';
import { CoreError } from '../../core';
import { ownerPools, publicMatches } from '../../pledges/pools';
import { defineOp } from '../op';
import { Id, Loose, projectBySlug, Slug, Strict } from './common';

const queueOnly = () => {
  throw new CoreError(500, 'runs_only_from_the_approvals_queue');
};

export const poolOps = [
  defineOp({
    name: 'pools.accept',
    summary:
      "Propose accepting a sponsor's match offer: it then shows on the board and matches small pledges on items that ship, charged only on pledges actually collected. Waits for the maintainer's passkey.",
    entity: 'pledge',
    verb: 'transition',
    input: T.Object(
      {
        id: Id,
        recognition: T.Optional(T.String({ maxLength: 60, description: "The sponsor's name as the board shows it, in the maintainer's words. Only for a sponsor that asked to be named; empty shows \"a sponsor\"." })),
      },
      Strict,
    ),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'passkey',
    approvable: { name: 'pools.accept', args: (i) => ({ poolId: i.id, recognition: i.recognition?.trim() || null }) },
    http: { method: 'POST', path: '/v1/matches/{id}/accept' },
    subjectItem: () => undefined,
    run: queueOnly,
  }),

  defineOp({
    name: 'pools.decline',
    summary: "Propose declining a match offer before it is accepted: nothing is ever matched. Waits for the maintainer's click.",
    entity: 'pledge',
    verb: 'transition',
    input: T.Object({ id: Id }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'low',
    reversible: false,
    approval: 'confirm',
    approvable: { name: 'pools.decline', args: (i) => ({ poolId: i.id }) },
    http: { method: 'POST', path: '/v1/matches/{id}/decline' },
    subjectItem: () => undefined,
    run: queueOnly,
  }),

  defineOp({
    name: 'pools.end',
    summary: "Propose stopping a live match: nothing that ships from now on is matched; matches already made stand, an item that already shipped is still owed its match, and funders on its open items are told. Waits for the maintainer's click.",
    entity: 'pledge',
    verb: 'transition',
    input: T.Object({ id: Id }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'low',
    reversible: false,
    approval: 'confirm',
    approvable: { name: 'pools.end', args: (i) => ({ poolId: i.id }) },
    http: { method: 'POST', path: '/v1/matches/{id}/stop' },
    subjectItem: () => undefined,
    run: queueOnly,
  }),

  defineOp({
    name: 'pools.settleWithout',
    summary:
      "Propose settling one shipped item's match without the pledges that hold it up: still not charged only because their payment method (PayPal, say) is switched off on this server. The approval lists each pledge left out and what that does to the amount; the sponsor is then charged the match on what was collected. Final for that item. Waits for the maintainer's passkey; nothing settles this way by itself.",
    entity: 'pledge',
    verb: 'transition',
    input: T.Object({ id: Id, item: Id }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'passkey',
    approvable: { name: 'pools.settleWithout', args: (i) => ({ poolId: i.id, id: i.item }) },
    http: { method: 'POST', path: '/v1/matches/{id}/settle-without' },
    subjectItem: (i) => i.item,
    run: queueOnly,
  }),

  defineOp({
    name: 'pools.list',
    summary: 'The live matches on a project, as the public board shows them: the terms, what is left, and the name the maintainer approved (or "a sponsor").',
    entity: 'pledge',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ matches: T.Array(Loose) }),
    scope: 'public',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/matches' },
    run: (i) => ({ matches: publicMatches(projectBySlug(i.project).id) }),
  }),

  defineOp({
    name: 'pools.ownerList',
    summary: "Every match offer on a project with the sponsor's private details, its matches, and anything that needs attention. The owner's screen only.",
    entity: 'pledge',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ pools: T.Array(Loose) }),
    scope: 'money',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'GET', path: '/v1/projects/{project}/match-offers' },
    run: (i) => ({ pools: ownerPools(projectBySlug(i.project).id) }),
  }),
];
