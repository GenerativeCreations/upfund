import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createTestApp, type TestApp } from './helpers';
import type { AnyOp } from '../src/registry/op';

// Parity (agent-native): every action in the admin UI is a registry operation, and every such
// operation an agent may call is generated into the CLI and MCP. Plus CRUD completeness per
// entity, where each missing verb carries its reason.
let ops: AnyOp[];
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
  ops = (await import('../src/registry/catalog')).allOps();
});
after(async () => {
  await ctx.close();
});

// The dashboard is a few ES modules; every one the server serves is read here.
const { ADMIN_MODULES } = await import('../src/admin/routes');
const ADMIN_JS = ADMIN_MODULES.map((m) => readFileSync(resolve(import.meta.dirname, '..', 'src', 'admin', m), 'utf8')).join('\n');
const ADMIN_HTML = ['index.html', 'shell.html'].map((f) => readFileSync(resolve(import.meta.dirname, '..', 'src', 'admin', f), 'utf8')).join('\n');

/** What the maintainer can do on /admin, and the operation each is. */
const ADMIN_ACTIONS: Record<string, string> = {
  'see whether payments are on, and with which account': 'payments.status',
  'check a pasted Stripe key': 'payments.checkStripe',
  'take pledges with a checked key': 'payments.connectStripe',
  'disconnect Stripe': 'payments.disconnectStripe',
  'search, sort and filter the board, on one project or all of them': 'items.search',
  'list a project\'s items to merge a duplicate into': 'items.list',
  'open an item (text, original words, comments, history)': 'items.get',
  'promote a request (adopt it: my title and summary)': 'items.promote',
  'adopt an auto-promoted request': 'items.adopt',
  'send a request back to the community list': 'items.unpromote',
  'accept and price': 'items.accept',
  'edit an open item': 'items.update',
  'edit an accepted item\'s terms': 'items.editAccepted',
  'ship': 'items.ship',
  'undo a ship': 'items.undoShip',
  'extend a deadline': 'items.extend',
  'decline': 'items.decline',
  'retry charges': 'items.retryCharges',
  'merge a duplicate': 'items.merge',
  'hide a request': 'items.hide',
  'unhide a request': 'items.unhide',
  'restore an archived request': 'items.restore',
  'hide a comment': 'comments.hide',
  'unhide a comment': 'comments.unhide',
  'add a roadmap item': 'items.create',
  'see held votes and comments, with reasons': 'holds.list',
  'release holds (bulk, by reason)': 'holds.release',
  'reject holds (bulk, by reason)': 'holds.reject',
  'see what is waiting for me': 'approvals.list',
  'withdraw a request for approval': 'approvals.withdraw',
  'see settings': 'config.get',
  'see settings history': 'config.history',
  'change voting settings': 'voting.update',
  'change funding settings': 'funding.update',
  'change the support link': 'support.update',
  'change the public words, look and embed framing': 'display.update',
  'keep two linked requests separate': 'items.keepSeparate',
  'check duplicates with the judge': 'items.related',
  'see the decision log': 'decisions.list',
  'see what my agent did': 'activity.list',
  'refresh the public numbers': 'tally.run',
  'pick a board': 'projects.list',
  'see the audit': 'audit.get',
  'see notices to send by hand': 'notices.list',
  'mark a notice sent': 'notices.markSent',
  'run the sweep': 'sweep.run',
  'create a board': 'projects.create',
  'rename a project, or change its description and links': 'projects.update',
  'archive a project': 'projects.archive',
  'restore an archived project': 'projects.restore',
  "look up a GitHub account's repos to start a project from one": 'github.lookup',
  'see whether GitHub is connected': 'github.status',
  'list the repos the GitHub App is installed on (private ones too)': 'github.installed',
  'start connecting GitHub (the App manifest)': 'github.manifest',
  'finish creating the GitHub App': 'github.completeManifest',
  'record the GitHub installation': 'github.completeInstall',
  'disconnect GitHub': 'github.disconnect',
  'count what is waiting for me (the inbox badge)': 'context.get',
  'get the snippets to put a board on a README or site': 'board.embed',
  'turn issue sync on or off, and choose what Upfund writes on GitHub': 'github.configure',
  'sync with GitHub now': 'github.sync',
  "see a project's GitHub sync (what's synced, waiting, failed)": 'github.issues',
  "publish a private repo's issue on the board (L8)": 'github.confirmPublish',
  'open a GitHub issue for an adopted item': 'items.publishIssue',
  'see what closed GitHub issues proposed (ship, decline, merge)': 'github.proposals',
  'dismiss a proposal from GitHub': 'github.dismissProposal',
  'see the pull requests Upfund triaged': 'github.pulls',
  'give my verdict on a triaged pull request (real duplicate, spam, fine)': 'pulls.verdict',
  'undo my verdict on a pull request': 'pulls.undoVerdict',
  "see a project's labels (to filter by, and to put on an item)": 'labels.list',
  'make a label': 'labels.create',
  'rename, recolour or describe a label': 'labels.update',
  'delete a label': 'labels.delete',
  'put a label on an item': 'items.label',
  'take a label off an item': 'items.unlabel',
  'see the suggested label for an item': 'labels.suggest',
  "check someone's place in the circles of trust": 'trust.check',
  'see the circles of trust sources': 'trust.sources',
  'read the vouch lists again now': 'trust.refresh',
  'change the circles of trust settings': 'trust.update',
  'vouch for or denounce someone (the line and commit for my agent)': 'vouch.propose',
  'see agent demand (agent requests and votes; pledge links opened, started and saved)': 'agents.metrics',
  "see the board's delivery track record": 'board.trackRecord',
  "put a thank-the-builder link on a shipped item": 'items.thankLink',
  "promise a builder a share of what an item collects, and name the reviewer": 'items.builderShare',
  'record what I paid a builder': 'items.builderPaid',
  "see companies' promises to pay by invoice, with their billing details": 'pledges.companyList',
  "accept a company's promise (it shows on the board, and is invoiced if it ships)": 'pledges.acceptCompany',
  "decline a company's promise": 'pledges.declineCompany',
  "release a company promise stuck at the provider, or try it again": 'pledges.resolveStuck',
  "correct a stuck company promise's billing email or tax ID": 'pledges.correctBilling',
  "see sponsors' match offers, with their private details": 'pools.ownerList',
  "accept a match offer (it shows on the board, and matches items that ship)": 'pools.accept',
  'decline a match offer': 'pools.decline',
  'stop a live match': 'pools.end',
  'settle a match without pledges whose payment method is switched off': 'pools.settleWithout',
  'see who is building an item': 'claims.list',
  'assign someone to build an item': 'claims.create',
  'give a builder more time': 'claims.extend',
  "release someone's claim": 'claims.release',
  'see remix sales and what each paid': 'remixes.list',
  'add a creator who can be paid': 'remixes.addCreator',
  'put a remix up for sale': 'remixes.open',
  'take a remix off sale': 'remixes.close',
  'try remix payouts again': 'remixes.retry',
};

/** Web only by design, each with its reason (security C1 d; the rest are the owner's own screens). */
const WEB_ONLY: Record<string, string> = {
  'payments.checkStripe': 'takes the Stripe secret key: only the maintainer ever handles it',
  'payments.connectStripe': 'decides where the money goes; it names a key only the maintainer can have checked',
  'payments.disconnectStripe': 'stops the money; the other half of connecting',
  'audit.get': "every funder's payment details: never in an agent token's reach",
  'notices.list': "funders' email addresses",
  'notices.markSent': 'moves pledges to an extended deadline once the funder has been told',
  'sweep.run': 'can move the clock forward outside production',
  'github.manifest': 'mints the single-use state that creates GitHub credentials; the agent gets github.connect, a link for the maintainer',
  'github.completeManifest': 'creates and stores the GitHub App\'s private key and webhook secret (security M8)',
  'github.completeInstall': 'grants the App access to repos: always the maintainer, on GitHub',
  'github.disconnect': 'removes the maintainer\'s credentials',
  'agents.metrics': 'the pledge funnel beside the agent counts is money data, owner-only like the audit',
  'pledges.correctBilling': "takes a company's billing email and tax ID: private details never pass through an agent",
  'pools.ownerList': "sponsors' private details (emails, billing names, PO numbers): never to an agent",
  'remixes.addCreator': "answers a creator's private link, and whoever has it decides where their money goes",
  'pledges.companyList': "companies' private billing details (names, emails, PO and tax numbers): stranger text, never to an agent",
};

const called = [...ADMIN_JS.matchAll(/\bop\('([a-zA-Z]+\.[a-zA-Z]+)'/g)].map((m) => m[1]);

test('orphan check: every op the admin UI calls is a registered operation', () => {
  const names = new Set(ops.map((o) => o.name));
  assert.ok(called.length > 20);
  for (const n of called) assert.ok(names.has(n), `admin.js calls ${n}, which is not an operation`);
});

test('the admin UI reaches the server only through the registry', () => {
  const fetches = [...ADMIN_JS.matchAll(/fetch\(([^,)]+)/g)].map((m) => m[1].trim());
  assert.deepEqual(fetches.sort(), ["'/v1/ops'", "'/v1/whoami'", 'path'].sort(), 'discovery, identity, and the one op() door');
  assert.doesNotMatch(ADMIN_JS, /\/api\//, 'no legacy /api routes');
  assert.doesNotMatch(ADMIN_JS + ADMIN_HTML, /innerHTML|insertAdjacentHTML|outerHTML/, 'stranger text is only ever textContent');
  assert.doesNotMatch(ADMIN_HTML, /<script>|style="/, 'nothing inline (strict CSP)');
});

test('every admin action is an operation the UI really calls', () => {
  for (const [action, name] of Object.entries(ADMIN_ACTIONS)) {
    assert.ok(ops.some((o) => o.name === name), `${action}: ${name} is not an operation`);
    assert.ok(called.includes(name), `${action}: admin.js never calls ${name}`);
  }
  for (const n of new Set(called)) assert.ok(Object.values(ADMIN_ACTIONS).includes(n), `admin.js calls ${n}; list it in ADMIN_ACTIONS`);
});

test('parity: whatever the maintainer can do on /admin, their agent can do from the CLI and MCP (web-only ones have a reason)', async () => {
  const { generatedInto } = await import('../src/registry/op');
  for (const name of new Set(Object.values(ADMIN_ACTIONS))) {
    const op = ops.find((o) => o.name === name)!;
    const into = generatedInto(op) as readonly string[];
    if (WEB_ONLY[name]) assert.deepEqual([...into], ['rest'], `${name} should be web only`);
    else assert.ok(into.includes('cli') && into.includes('mcp'), `${name} must be in the CLI and MCP`);
  }
  for (const op of ops.filter((o) => o.ownerOnly)) assert.ok(WEB_ONLY[op.name], `${op.name} is web only without a reason in WEB_ONLY`);
});

/** CRUD per entity: an operation, or the reason it is deliberately missing. */
const CRUD: Record<string, Record<'create' | 'read' | 'update' | 'delete', string>> = {
  payments: { create: 'payments.checkStripe', read: 'payments.status', update: 'payments.connectStripe', delete: 'payments.disconnectStripe' },
  project: { create: 'projects.create', read: 'projects.list', update: 'projects.update', delete: 'projects.archive' },
  item: { create: 'items.create', read: 'items.get', update: 'items.update', delete: 'items.hide' },
  config: { create: 'gap: created with the project', read: 'config.get', update: 'voting.update', delete: 'gap: config is never deleted; propose old values from config.history' },
  comment: { create: 'gap: maintainer replies arrive with the public comment surface (Lane C)', read: 'items.get', update: 'comments.unhide', delete: 'comments.hide' },
  hold: { create: 'gap: holds are made by the vote guards, never by hand', read: 'holds.list', update: 'holds.release', delete: 'holds.reject' },
  pledge: { create: 'gap: only a funder pledges, on the money page (S9 consent)', read: 'audit.get', update: 'pledges.resendPayLink', delete: 'gap: only the funder cancels; the maintainer declines the item' },
  approval: { create: 'gap: created by proposing an operation', read: 'approvals.get', update: 'gap: decided only on the passkey page (security C1)', delete: 'approvals.withdraw' },
  decision: { create: 'gap: written by every decision', read: 'decisions.list', update: 'gap: append-only', delete: 'gap: append-only' },
  activity: { create: 'gap: written by every write', read: 'activity.list', update: 'gap: append-only', delete: 'gap: append-only' },
  notice: { create: 'gap: written by the engine', read: 'notices.list', update: 'notices.markSent', delete: 'gap: the record of what funders were told' },
  context: { create: 'gap: generated on demand', read: 'context.get', update: 'gap: generated', delete: 'gap: never stored' },
  audit: { create: 'gap: computed', read: 'audit.get', update: 'gap: computed', delete: 'gap: computed' },
  sweep: { create: 'gap: a job, not a record', read: 'gap: its effects show in items and pledges', update: 'sweep.run', delete: 'gap: a job, nothing to delete' },
  tally: { create: 'gap: a job, not a record', read: 'items.list', update: 'tally.run', delete: 'gap: a job, nothing to delete' },
  connection: { create: 'github.connect', read: 'github.status', update: 'github.completeInstall', delete: 'github.disconnect' },
  repo: { create: 'gap: repos live on GitHub; Upfund only reads them', read: 'github.lookup', update: 'gap: Upfund never writes to a repo (no Contents permission)', delete: 'gap: Upfund never writes to a repo' },
  vote: { create: 'votes.cast', read: 'items.list', update: 'gap: votes are append-only', delete: 'gap: votes are append-only' },
  label: { create: 'labels.create', read: 'labels.list', update: 'labels.update', delete: 'labels.delete' },
  claim: { create: 'claims.create', read: 'claims.list', update: 'claims.extend', delete: 'claims.release' },
  metrics: { create: 'gap: counted from votes, requests, pledges and link opens', read: 'agents.metrics', update: 'gap: computed', delete: 'gap: computed' },
  remix: { create: 'remixes.open', read: 'remixes.list', update: 'gap: a split is fixed once people have agreed to it; close the sale and open another', delete: 'remixes.close' },
  trust: { create: 'vouch.propose', read: 'trust.check', update: 'trust.refresh', delete: 'gap: a vouch lives in the repo’s VOUCHED.td; taking one back is a line the maintainer’s agent removes (or vouch.propose denounce)' },
};

test('CRUD completeness: every entity has each verb, or a reason it does not', () => {
  const names = new Set(ops.map((o) => o.name));
  for (const [entity, verbs] of Object.entries(CRUD))
    for (const [verb, v] of Object.entries(verbs)) {
      if (v.startsWith('gap: ')) assert.ok(v.length > 10, `${entity}.${verb} gap needs a reason`);
      else assert.ok(names.has(v), `${entity}.${verb}: ${v} is not an operation`);
    }
  for (const op of ops) assert.ok(CRUD[op.entity], `entity ${op.entity} (from ${op.name}) is missing from the CRUD table`);
});
