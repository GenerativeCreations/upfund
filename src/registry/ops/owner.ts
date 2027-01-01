/**
 * The owner's own screens: funders' private data and the sweep. Web surface only (the admin
 * UI), never generated into the CLI or MCP: an agent token must not read every funder's email
 * (security C1 d), and the sweep's clock override must not be in an agent's reach.
 */
import { Type as T } from '@sinclair/typebox';
import { CoreError } from '../../core';
import { isProduction } from '../../config';
import { audit, engine, markNoticeSent } from '../../pledges';
import { unsentNotices } from '../../pledges/notices';
import { defineOp } from '../op';
import { Id, Loose, Strict } from './common';

export const ownerOps = [
  defineOp({
    name: 'audit.get',
    summary: 'Every pledge with its provider ids, and a check that the board\'s numbers equal them.',
    entity: 'audit',
    verb: 'read',
    input: T.Object({}, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'GET', path: '/v1/audit' },
    untrusted: ['features[].title', 'pledges[].feature_title'],
    run: () => audit(),
  }),

  defineOp({
    name: 'notices.list',
    summary: 'Funder notices no email provider delivered, to send by hand.',
    entity: 'notice',
    verb: 'read',
    input: T.Object({}, Strict),
    output: T.Object({ notices: T.Array(Loose) }),
    scope: 'money',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'GET', path: '/v1/notices' },
    run: () => ({ notices: unsentNotices() }),
  }),

  defineOp({
    name: 'notices.markSent',
    summary: 'Mark a notice as sent by hand. For a deadline extension, that is when the funder has been told, so their pledge moves to the new deadline.',
    entity: 'notice',
    verb: 'update',
    input: T.Object({ id: Id }, Strict),
    output: T.Object({ id: T.String(), sent: T.Boolean() }),
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'POST', path: '/v1/notices/{id}/sent' },
    run: (i) => {
      if (!markNoticeSent(i.id)) throw new CoreError(404, 'notice_not_found_or_sent');
      return { id: i.id, sent: true };
    },
  }),

  defineOp({
    name: 'sweep.run',
    summary: 'Run the sweep now: deadlines, pay-link windows, unfinished checkouts. Outside production `now` may be moved forward to rehearse a lapse.',
    entity: 'sweep',
    verb: 'update',
    input: T.Object({ now: T.Optional(T.String({ format: 'date-time' })) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: false,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'POST', path: '/v1/sweep' },
    run: (i) => {
      if (i.now && isProduction()) throw new CoreError(400, 'now_override_not_allowed');
      const now = i.now ? new Date(i.now) : new Date();
      if (Number.isNaN(now.getTime())) throw new CoreError(400, 'bad_now');
      return engine.sweep(now);
    },
  }),
];
