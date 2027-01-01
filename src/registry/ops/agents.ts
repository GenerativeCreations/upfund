/**
 * The agent demand test's numbers, for the maintainer in person (the Money tab). Owner-only like
 * the audit: they sit beside the pledge funnel, which is money data an agent token doesn't read.
 */
import { Type as T } from '@sinclair/typebox';
import { agentMetrics } from '../../agents/metrics';
import { defineOp } from '../op';
import { Loose, Slug, Strict, utcStamp } from './common';

export const agentOps = [
  defineOp({
    name: 'agents.metrics',
    summary:
      'Agent demand, in counts: requests and votes from agents that declared themselves, and pledge links agents drafted (opened, started, saved) beside every pledge, per item, per period and per agent name.',
    entity: 'metrics',
    verb: 'read',
    input: T.Object(
      {
        project: Slug,
        period: T.Optional(T.Union([T.Literal('day'), T.Literal('week'), T.Literal('month')], { default: 'week', description: 'How the periods are cut.' })),
        since: T.Optional(T.String({ format: 'date-time', description: 'Only count from this time.' })),
      },
      Strict,
    ),
    output: Loose,
    scope: 'money',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'GET', path: '/v1/projects/{project}/agent-metrics' },
    untrusted: ['items[].title', 'agents[].name'],
    run: (i) => agentMetrics(i.project, i.period ?? 'week', i.since && utcStamp(i.since)),
  }),
];
