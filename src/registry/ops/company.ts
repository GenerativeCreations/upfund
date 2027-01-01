/**
 * Company promises: pay by invoice if it ships. Accepting one and naming a funder are money-tier
 * proposals that wait for the maintainer's passkey; declining only stops money, so a click is
 * enough. The list carries each company's private billing details, so it is the owner's alone: web
 * only, never generated into the CLI or MCP, never readable with an agent's token.
 */
import { Type as T } from '@sinclair/typebox';
import { CoreError } from '../../core';
import { companyList, correctBilling } from '../../pledges/company';
import { relyingParty } from '../../approvals/passkey';
import { sqliteStore } from '../../pledges/sqlite-store';
import { logDecision } from '../../votes/moderation';
import { defineOp } from '../op';
import { Id, Loose, projectBySlug, Slug, Strict } from './common';

const queueOnly = () => {
  throw new CoreError(500, 'runs_only_from_the_approvals_queue');
};

export const companyOps = [
  defineOp({
    name: 'pledges.acceptCompany',
    summary:
      "Propose accepting a company's promise to pay by invoice if an item ships. Accepted, it shows on the board as promised (never as money) and is invoiced after the ship's undo window. Waits for the maintainer's passkey.",
    entity: 'pledge',
    verb: 'transition',
    input: T.Object(
      {
        id: Id,
        recognition: T.Optional(T.String({ maxLength: 60, description: "The \"funded by\" name in the maintainer's words, shown once the invoice is paid. Only for a company that asked to be named; empty shows none." })),
      },
      Strict,
    ),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'passkey',
    approvable: { name: 'pledges.acceptCompany', args: (i) => ({ pledgeId: i.id, recognition: i.recognition?.trim() || null }) },
    http: { method: 'POST', path: '/v1/pledges/{id}/accept-company' },
    subjectItem: () => undefined,
    run: queueOnly,
  }),

  defineOp({
    name: 'pledges.declineCompany',
    summary: "Propose declining a company's promise: it is released and never invoiced. Waits for the maintainer's click.",
    entity: 'pledge',
    verb: 'transition',
    input: T.Object({ id: Id }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'low',
    reversible: false,
    approval: 'confirm',
    approvable: { name: 'pledges.declineCompany', args: (i) => ({ pledgeId: i.id }) },
    http: { method: 'POST', path: '/v1/pledges/{id}/decline-company' },
    subjectItem: () => undefined,
    run: queueOnly,
  }),

  defineOp({
    name: 'pledges.recognition',
    summary: "Propose setting, changing or removing a company's \"funded by\" name (shown only once its invoice is paid). Public words, so it waits for the maintainer's passkey.",
    entity: 'pledge',
    verb: 'update',
    input: T.Object({ id: Id, recognition: T.String({ maxLength: 60, description: "The name in the maintainer's words; empty takes it off." }) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: true,
    approval: 'passkey',
    approvable: { name: 'pledges.recognition', args: (i) => ({ pledgeId: i.id, recognition: i.recognition.trim() || null }) },
    http: { method: 'POST', path: '/v1/pledges/{id}/recognition' },
    subjectItem: () => undefined,
    run: queueOnly,
  }),

  defineOp({
    name: 'pledges.resolveStuck',
    summary: "Propose releasing a company promise stuck at the payment provider (any invoice it made is withdrawn), or trying it again now (never a second invoice). Waits for the maintainer's passkey.",
    entity: 'pledge',
    verb: 'transition',
    input: T.Object({ id: Id, action: T.Union([T.Literal('release'), T.Literal('retry')]) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'passkey',
    approvable: { name: 'pledges.resolveStuck', args: (i) => ({ pledgeId: i.id, action: i.action }) },
    http: { method: 'POST', path: '/v1/pledges/{id}/resolve-stuck' },
    subjectItem: () => undefined,
    run: queueOnly,
  }),

  defineOp({
    name: 'pledges.correctBilling',
    summary: "Correct a STUCK company promise's billing email or tax ID (no invoice recorded, no attempt running): the next attempt makes a fresh provider customer, and a new email must be confirmed by the company first. The owner's screen only: billing details never pass through an agent.",
    entity: 'pledge',
    verb: 'update',
    input: T.Object(
      { id: Id, email: T.Optional(T.String({ maxLength: 320 })), taxType: T.Optional(T.String({ maxLength: 20 })), taxValue: T.Optional(T.String({ maxLength: 64 })) },
      Strict,
    ),
    output: Loose,
    scope: 'money',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'POST', path: '/v1/pledges/{id}/billing' },
    run: async (i) => {
      const r = await correctBilling(i.id, { email: i.email, ...(i.taxType !== undefined || i.taxValue !== undefined ? { taxType: i.taxType ?? null, taxValue: i.taxValue ?? null } : {}) }, relyingParty().origin);
      // The decision log (which an agent can read) names the fields only; the values stay owner-only.
      const p = sqliteStore.getPledge(i.id)!;
      const f = sqliteStore.getFeature(p.feature_id)!;
      logDecision({ projectId: f.project_id!, featureId: f.id, subject: 'request', subjectId: f.id, action: 'company_billing_corrected', actor: 'maintainer', signals: { fields: r.fields } });
      return r;
    },
  }),

  defineOp({
    name: 'pledges.companyList',
    summary: "Every company promise on a project with its private billing details and each company's paid/unpaid history. The owner's screen only.",
    entity: 'pledge',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ promises: T.Array(Loose) }),
    scope: 'money',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'GET', path: '/v1/projects/{project}/company-promises' },
    run: (i) => ({ promises: companyList(projectBySlug(i.project).id) }),
  }),
];
