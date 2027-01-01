import { db, uid } from '../db';
import { CoreError } from '../core';
import { fundingOf, publicFunding } from '../pledges/config';
import { cardData, projectBySlug } from '../render/data';
import { projectVoting } from '../votes';
import { POW_MAX_NUMBER } from '../votes/verify';
import { DESCRIPTOR_VERSION, type BoardDescriptor, type DeploymentDescriptor } from './descriptor';
import { agentName as agentNameOf } from './declare';

const enc = encodeURIComponent;

/** What agents may and must never do on any Upfund board (the descriptor says it out loud). */
export const AGENTS_MAY = ['read_roadmap', 'request', 'vote', 'draft_pledge_link'];
export const AGENTS_NEVER = ['pay', 'submit_a_pledge', 'approve'];

export function boardDescriptor(slug: string, base: string): BoardDescriptor {
  const p = projectBySlug(slug);
  if (!p) throw new CoreError(404, 'project_not_found');
  if (p.archived_at) throw new CoreError(410, 'project_archived');
  const voting = projectVoting(p.id);
  const pub = publicFunding(p.id);
  const f = fundingOf(p.id);
  const s = enc(p.slug);
  const at = (method: 'GET' | 'POST', path: string) => ({ method, url: base + path }) as never;
  return {
    upfund: DESCRIPTOR_VERSION,
    kind: 'board',
    origin: base,
    board: { slug: p.slug, name: p.name, url: `${base}/p/${s}`, descriptor: `${base}/p/${s}/upfund.json` },
    funding: { mode: pub.mode, pledges: pub.pledges, charged: 'on_ship', currency: 'usd', min_cents: f.minimumPledgeCents, max_cents: f.maximumPledgeCents },
    proofs: voting.proofs.includes('pow') ? [{ kind: 'altcha-pow', algorithm: 'SHA-256', max_number: POW_MAX_NUMBER }] : [],
    agents: {
      declare: { header: 'Upfund-Agent', field: 'agent' },
      votes_count_toward_threshold: voting.agentVotesCount,
      may: AGENTS_MAY,
      never: AGENTS_NEVER,
    },
    endpoints: {
      roadmap: at('GET', `/v1/projects/${s}/roadmap`),
      board: at('GET', `/v1/projects/${s}/board`),
      challenge: at('GET', `/v1/projects/${s}/challenge`),
      similar: at('POST', `/v1/projects/${s}/similar`),
      submit: at('POST', `/v1/projects/${s}/requests`),
      vote: at('POST', '/v1/items/{id}/vote'),
      pledge_link: at('GET', '/r/{id}/pledge'),
    },
  };
}

export function deploymentDescriptor(base: string): DeploymentDescriptor {
  const rows = db.prepare('SELECT slug, name FROM projects WHERE archived_at IS NULL ORDER BY sort_order, created_at LIMIT 500').all() as { slug: string; name: string }[];
  return {
    upfund: DESCRIPTOR_VERSION,
    kind: 'deployment',
    origin: base,
    boards: rows.map((r) => ({ slug: r.slug, name: r.name, url: `${base}/p/${enc(r.slug)}`, descriptor: `${base}/p/${enc(r.slug)}/upfund.json` })),
  };
}

export function openRoadmap(slug: string, base: string) {
  const d = cardData(slug, 200);
  if (!d) throw new CoreError(404, 'project_not_found');
  return {
    project: { slug: d.project.slug, name: d.project.name },
    items: d.rows.map((f) => ({
      id: f.id,
      number: f.number,
      title: f.title,
      status: f.status,
      vetted: true as const, // the maintainer's words, whoever first asked
      pledges_open: f.pledges_open,
      goal_cents: f.goal_cents,
      pledged_cents: f.pledged_cents,
      deadline_at: f.deadline_at,
      url: `${base}/r/${enc(f.id)}`,
    })),
  };
}

/** A pledge link an agent drafted was opened in a browser: a count, with the agent's declared name. */
export function recordDraftOpened(projectId: string, featureId: string, agent: string | null) {
  db.prepare("INSERT INTO agent_events (id, project_id, feature_id, kind, agent_name) VALUES (?, ?, ?, 'draft_opened', ?)").run(uid(), projectId, featureId, agent);
}

/** A pledge started from such a link: marked, for the demand test's counts. Nothing about the person. */
export function markAgentDraft(pledgeId: string, agent: unknown) {
  db.prepare("UPDATE pledges SET origin = 'agent_draft', agent_name = ? WHERE id = ?").run(typeof agent === 'string' && agent.trim() ? agentNameOf(agent) : null, pledgeId);
}
