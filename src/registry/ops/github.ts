/**
 * GitHub, for onboarding: look up an account's repos to start a project from one (no sign-in:
 * GitHub's public API), and, once the maintainer has connected their own GitHub App, the repos
 * they installed it on. The server only ever calls GitHub paths it builds from checked names
 * (src/github/names.ts); no op takes a URL to fetch.
 */
import { Type as T } from '@sinclair/typebox';
import { CoreError } from '../../core';
import { completeInstall, completeManifest, connectRequest, disconnect, installedRepos, manifest, status } from '../../github/app';
import { isLogin, parseGitHub } from '../../github/names';
import { lookupPublic } from '../../github/repos';
import { recheckProjects } from '../../github/visibility';
import { configure, confirmPrivateIssue, issuesOf, publishItem, syncAll, syncState } from '../../github/sync';
import { dismiss, proposals } from '../../github/proposals';
import { CHECK_NAME, pullsOf } from '../../github/pulls';
import { checkVerdict, giveVerdict, undoVerdict, verdictsOf, VERDICTS, type Verdict } from '../../github/verdicts';
import { drain, outboxState } from '../../trackers/outbox';
import { linkOfFeature, trackerRepo } from '../../trackers/store';
import { db } from '../../db';
import { defineOp } from '../op';
import { vettedText } from '../vetted';
import { Id, itemById, Loose, projectBySlug, Slug, Strict } from './common';

const Label = T.String({ minLength: 1, maxLength: 50, pattern: '^[A-Za-z0-9:._ -]{1,50}$', description: 'The GitHub label that means "on the Upfund board" (default upfund).' });
const onOff = (b: boolean | undefined, what: string) => (b === undefined ? null : `${b ? 'turns on' : 'turns off'} ${what}`);

export const githubOps = [
  defineOp({
    name: 'github.lookup',
    summary:
      "A GitHub account's public repos, to start a project from one: type a username or organisation, `owner/repo`, or paste a github.com link. Each repo comes with the projects.create input it suggests (review it, then create). No sign-in; GitHub allows this server 60 lookups an hour, and answers are cached for 10 minutes. Descriptions are the repo owner's words, returned as untrusted data.",
    entity: 'repo',
    verb: 'read',
    input: T.Object({ source: T.String({ minLength: 1, maxLength: 300, description: 'A GitHub username or organisation, owner/repo, or a github.com link.' }) }, Strict),
    output: T.Object({ account: Loose, repos: T.Array(Loose), picked: T.Union([T.String(), T.Null()]), partial: T.Boolean(), cached: T.Boolean(), rateLimit: T.Union([Loose, T.Null()]) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/github/lookup' },
    untrusted: ['account.name', 'repos[].description', 'repos[].suggested.tagline'],
    run: (i) => {
      const ref = parseGitHub(i.source);
      if (!ref) throw new CoreError(400, 'not_github', { hint: 'Type a GitHub username or organisation, owner/repo, or paste a link on github.com.' });
      return lookupPublic(ref);
    },
  }),

  defineOp({
    name: 'github.status',
    summary:
      "Whether this Upfund is connected to the maintainer's own GitHub App: the App, where it's installed, how many repos (and private ones) it sees, the webhook address, and what connecting asks for now and later. Never a key or secret.",
    entity: 'connection',
    verb: 'read',
    input: T.Object({}, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/github' },
    run: () => status(),
  }),

  defineOp({
    name: 'github.installed',
    summary:
      "The repos the maintainer installed their GitHub App on, private ones included (marked), each with the projects.create input it suggests. Importing a private repo publishes its name and description on a public board, so projects.create needs confirmPrivate: true for one.",
    entity: 'repo',
    verb: 'read',
    input: T.Object({}, Strict),
    output: T.Object({ account: T.String(), repos: T.Array(Loose) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/github/repos' },
    untrusted: ['repos[].description', 'repos[].suggested.tagline'],
    run: () => installedRepos(),
  }),

  defineOp({
    name: 'github.connect',
    summary:
      "Ask the maintainer to connect GitHub: returns a link to their Upfund's Connect GitHub page. The link carries only an id and signs nobody in; creating the App and picking repos is always the maintainer, in their passkey session, on GitHub. Agents never see or handle a GitHub key.",
    entity: 'connection',
    verb: 'create',
    input: T.Object(
      {
        account: T.Optional(T.String({ maxLength: 39, description: 'The GitHub user or organisation you expect the App on (checked and shown to the maintainer).' })),
        repo: T.Optional(T.String({ maxLength: 100, pattern: '^[A-Za-z0-9._-]{1,100}$', description: 'A repo you expect them to pick (a warning if they don’t).' })),
      },
      Strict,
    ),
    output: T.Object({ url: T.String(), expiresAt: T.String(), next: T.String() }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/github/connect' },
    run: (i, ctx) => {
      if (i.account !== undefined && !isLogin(i.account)) throw new CoreError(400, 'not_github', { hint: 'account is a GitHub username or organisation.' });
      return { ...connectRequest(i, ctx.base), next: 'Give this link to the maintainer. It opens in their passkey session; they click Create on GitHub, then pick repos. Check progress with github.status.' };
    },
  }),

  // ─── The owner's own steps (web only: they create and hold credentials) ─────────────────────
  defineOp({
    name: 'github.manifest',
    summary:
      "Start connecting: the GitHub App manifest (metadata read-only; webhooks only when GitHub can reach this server) and the address of GitHub's pre-filled Create screen, with a single-use state bound to this passkey session.",
    entity: 'connection',
    verb: 'create',
    input: T.Object(
      {
        account: T.Optional(T.String({ maxLength: 39, description: 'An organisation to create the App on; omit for your personal account.' })),
        name: T.Optional(T.String({ minLength: 1, maxLength: 34, pattern: '^[A-Za-z0-9 ._-]+$', description: 'The App’s name (unique on GitHub).' })),
        request: T.Optional(T.String({ maxLength: 40, pattern: '^[A-Za-z0-9_-]+$' })),
      },
      Strict,
    ),
    output: Loose,
    scope: 'triage',
    stakes: 'high',
    reversible: true,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'POST', path: '/v1/github/manifest' },
    run: (i, ctx) => {
      if (i.account !== undefined && !isLogin(i.account)) throw new CoreError(400, 'not_github', { hint: 'The organisation is its GitHub login, e.g. octo-org.' });
      return manifest(i, ctx.session);
    },
  }),

  defineOp({
    name: 'github.completeManifest',
    summary: "Finish creating the App: exchange GitHub's one-time code (with the state, spent) for the App's credentials, sealed on this server and never returned.",
    entity: 'connection',
    verb: 'create',
    input: T.Object({ code: T.String({ minLength: 1, maxLength: 100 }), state: T.String({ minLength: 1, maxLength: 100 }) }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'high',
    reversible: true,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'POST', path: '/v1/github/manifest/complete' },
    run: (i, ctx) => completeManifest(i, ctx.session),
  }),

  defineOp({
    name: 'github.completeInstall',
    summary: "Record where the App is installed, as GitHub's API describes it to this App (never as the redirect claims), and the repos it can see.",
    entity: 'connection',
    verb: 'update',
    input: T.Object({ installationId: T.String({ pattern: '^[0-9]{1,15}$' }), state: T.Optional(T.String({ maxLength: 100 })) }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'high',
    reversible: true,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'POST', path: '/v1/github/installation' },
    run: async (i, ctx) => {
      const done = await completeInstall(i, ctx.session);
      // Connected now: check every project's repo link through the installation (L8).
      await recheckProjects().catch(() => []);
      return done;
    },
  }),

  defineOp({
    name: 'github.disconnect',
    summary: 'Disconnect GitHub: forget the App, its sealed keys and the installation. The App stays on GitHub until you delete it there (the answer links to its page). Projects are unchanged.',
    entity: 'connection',
    verb: 'delete',
    input: T.Object({}, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'high',
    reversible: false,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'POST', path: '/v1/github/disconnect' },
    run: () => disconnect(),
  }),

  // ─── Issue sync (part 2) ────────────────────────────────────────────────────────────────────
  defineOp({
    name: 'github.configure',
    summary:
      "Turn issue sync on or off for a project, and choose what Upfund writes on GitHub: issues labelled `upfund` become community requests (held and untrusted like any request); one status comment per synced issue (numbers and a link only); one \"Roadmap & funding\" issue (adopted items only); pull-request triage (off, suggest, or hold); whether contributors may claim items, and for how long. It writes in public under the maintainer's App, so an agent's call waits for their confirm.",
    entity: 'connection',
    verb: 'update',
    input: T.Object(
      {
        project: Slug,
        sync: T.Optional(T.Boolean({ description: 'Sync this project with its GitHub repo.' })),
        label: T.Optional(Label),
        statusComment: T.Optional(T.Boolean({ description: 'One status comment per synced issue, edited in place.' })),
        roadmapIssue: T.Optional(T.Boolean({ description: 'One "Roadmap & funding" issue, edited in place.' })),
        pulls: T.Optional(T.Union([T.Literal('off'), T.Literal('suggest'), T.Literal('hold')], { description: 'Pull request triage: off, suggest (admin only), or hold (adds the upfund:held label).' })),
        autoRetry: T.Optional(T.Boolean({ description: 'Retry a repo whose webhook delivery or sync failed, after 1, 5 and 15 minutes (default on). Off: the failure shows at once.' })),
        safetyNet: T.Optional(T.Union([T.Literal('off'), T.Literal('15m'), T.Literal('1h')], { description: 'While webhooks work, also read the repo this often in case one was missed: off, 15m (default) or 1h. A server GitHub cannot reach polls every 5 minutes regardless.' })),
        pushLabels: T.Optional(T.Boolean({ description: 'Put a label added (or taken off) in Upfund onto the synced issue too, through the outbox (default off). GitHub’s own labels always come in either way; upfund and upfund:… labels never move.' })),
        claims: T.Optional(T.Boolean({ description: 'Let contributors claim a roadmap item: `/upfund claim` on its issue, or a draft pull request that closes it (default on). Off: only you assign, with claims.create.' })),
        claimLeaseDays: T.Optional(T.Integer({ minimum: 1, maximum: 60, description: 'How many days a claim lasts without new work (default 14).' })),
        claimsPerItem: T.Optional(T.Integer({ minimum: 1, maximum: 10, description: 'How many people may build the same item at once (default 1).' })),
      },
      Strict,
    ),
    output: Loose,
    scope: 'triage',
    stakes: 'high',
    reversible: true,
    approval: 'confirm',
    precheck: (i) => {
      projectBySlug(i.project);
      if ([i.sync, i.label, i.statusComment, i.roadmapIssue, i.pulls, i.autoRetry, i.safetyNet, i.pushLabels, i.claims, i.claimLeaseDays, i.claimsPerItem].every((v) => v === undefined)) throw new CoreError(400, 'nothing_to_update');
    },
    effect: (i) => {
      const parts = [
        onOff(i.sync, 'issue sync'),
        i.label ? `uses the label "${i.label}"` : null,
        onOff(i.statusComment, 'the status comment on each synced issue'),
        onOff(i.roadmapIssue, 'the "Roadmap & funding" issue'),
        i.pulls ? `sets pull request triage to ${i.pulls}` : null,
        onOff(i.autoRetry, 'automatic retries after a failed delivery'),
        i.safetyNet ? (i.safetyNet === 'off' ? 'turns off the safety-net check' : `sets the safety-net check to every ${i.safetyNet === '15m' ? '15 minutes' : 'hour'}`) : null,
        onOff(i.pushLabels, 'pushing labels added or taken off in Upfund to the issue'),
        onOff(i.claims, 'contributors claiming roadmap items on GitHub'),
        i.claimLeaseDays ? `makes a claim last ${i.claimLeaseDays} day${i.claimLeaseDays === 1 ? '' : 's'}` : null,
        i.claimsPerItem ? `lets ${i.claimsPerItem} ${i.claimsPerItem === 1 ? 'person' : 'people'} build the same item at once` : null,
      ].filter(Boolean);
      return `For ${i.project}'s GitHub repo: ${parts.join('; ')}. Upfund's App then writes on GitHub in public (only numbers, links and adopted titles).`;
    },
    http: { method: 'POST', path: '/v1/projects/{project}/github' },
    run: (i) => configure(projectBySlug(i.project).id, { sync: i.sync, label: i.label, statusComment: i.statusComment, roadmapIssue: i.roadmapIssue, pulls: i.pulls, autoRetry: i.autoRetry, safetyNet: i.safetyNet, pushLabels: i.pushLabels, claims: i.claims, claimLeaseDays: i.claimLeaseDays, claimsPerItem: i.claimsPerItem }),
  }),

  defineOp({
    name: 'github.sync',
    summary:
      "Sync now: read the repo's labelled issues (and pull requests) from GitHub, retry failed writes, and send what's queued at GitHub's pace. The same pass runs on a timer (every 5 minutes when GitHub can't reach this server; with webhooks, the project's safety net: 15 minutes by default). A success clears a failed or retrying sync. Never moves money.",
    entity: 'connection',
    verb: 'update',
    input: T.Object({ project: T.Optional(Slug) }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/github/sync' },
    run: async (i) => {
      const p = i.project ? projectBySlug(i.project) : null;
      const all = await syncAll({ force: true });
      if (!p) return all;
      const { projectId: _id, ...mine } = all.projects.find((x) => x.projectId === p.id) ?? { projectId: p.id, skipped: 'not_synced' };
      return { project: i.project, sync: mine, outbox: all.outbox, state: syncState(p.id) };
    },
  }),

  defineOp({
    name: 'github.issues',
    summary:
      "A project's GitHub sync: the repo, what's synced (issue numbers, links, states, 👍 counts, status comments), what's waiting in the outbox or failed, when it last synced, whether a failed delivery is being retried (sync.retry: state, next attempt, the error in plain words), and the issues from a private repo waiting for the maintainer's confirm. Numbers and ids only: read an item's words with items.get.",
    entity: 'connection',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/github' },
    run: (i) => {
      const p = projectBySlug(i.project);
      return { sync: syncState(p.id), outbox: outboxState(p.id), issues: trackerRepo(p.id) ? issuesOf(p.id) : [] };
    },
  }),

  defineOp({
    name: 'github.confirmPublish',
    summary:
      "Publish an issue from a PRIVATE repo on the public board (security L8): until the maintainer confirms, a labelled issue from a private repo stays held, because anyone with the Triage role could label private text into public. Its title and text become public. An agent's call waits for the maintainer's confirm.",
    entity: 'item',
    verb: 'update',
    input: T.Object({ id: Id }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'high',
    reversible: true,
    approval: 'confirm',
    precheck: (i) => {
      const f = db.prepare('SELECT held_reasons FROM features WHERE id = ?').get(i.id) as { held_reasons: string | null } | undefined;
      if (!f) throw new CoreError(404, 'feature_not_found');
      if (!(f.held_reasons ?? '').split(',').includes('private_repo')) throw new CoreError(409, 'not_waiting_for_confirm');
    },
    effect: (i) => {
      const f = db.prepare('SELECT github_repo, github_issue FROM features WHERE id = ?').get(i.id) as { github_repo: string | null; github_issue: number | null } | undefined;
      return `Publishes ${f?.github_repo ?? 'a private repo'}#${f?.github_issue ?? '?'} on the public board. The repo is PRIVATE: the issue's title and text become public.`;
    },
    http: { method: 'POST', path: '/v1/items/{id}/confirm-publish' },
    run: (i) => confirmPrivateIssue(i.id),
  }),

  defineOp({
    name: 'items.publishIssue',
    summary:
      "Open a GitHub issue for an adopted request or roadmap item, in the project's synced repo: its title and the maintainer's summary (quoted, mentions neutralised), a link to the board, and a hidden marker so it is never opened twice. Refused unless the item is the maintainer's words. Public text under the maintainer's App, so an agent's call waits for their confirm.",
    entity: 'item',
    verb: 'create',
    input: T.Object({ id: Id }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'high',
    reversible: false,
    approval: 'confirm',
    precheck: (i) => {
      itemById(i.id);
      const on = linkOfFeature(i.id);
      if (on) throw new CoreError(409, 'already_on_github', { issue: on.number, url: on.url });
      if (!vettedText(i.id)) throw new CoreError(409, 'not_adopted', { hint: 'Adopt the request (items.adopt) first: only the maintainer\'s words go to GitHub.' });
    },
    effect: (i) => {
      const f = itemById(i.id);
      const tr = trackerRepo(f.project_id);
      return `Opens an issue in ${tr?.repo ?? "the project's GitHub repo"} titled "${vettedText(i.id)?.title ?? f.title}", with the summary and a link to the board. It is public on GitHub.`;
    },
    http: { method: 'POST', path: '/v1/items/{id}/publish-issue' },
    run: async (i) => {
      const queued = publishItem(i.id);
      // Sent now when the pace allows; otherwise the outbox sends it shortly.
      await drain().catch(() => null);
      const link = linkOfFeature(i.id);
      return { ...queued, issue: link ? { number: link.number, url: link.url } : null };
    },
  }),

  defineOp({
    name: 'github.proposals',
    summary:
      "What closed issues proposed (security M1): an issue closed as completed on an accepted item proposes ship; not planned proposes decline (or hide, for a community request); duplicate proposes merge, with a suggested target. Only when whoever closed it has write access; an issue closed by its author or another non-collaborator leaves a note and proposes nothing. Proposals move no money: act with items.ship (passkey, and a public release link), items.decline (passkey), items.merge or items.hide.",
    entity: 'decision',
    verb: 'read',
    input: T.Object({ project: Slug, state: T.Optional(T.Union([T.Literal('open'), T.Literal('all')], { default: 'open' })) }, Strict),
    output: T.Object({ proposals: T.Array(Loose) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/github/proposals' },
    run: (i) => ({ proposals: proposals(projectBySlug(i.project).id, i.state ?? 'open') }),
  }),

  defineOp({
    name: 'github.dismissProposal',
    summary: 'Dismiss a proposal (or note) a closed GitHub issue raised. Nothing else changes.',
    entity: 'decision',
    verb: 'update',
    input: T.Object({ id: Id }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'POST', path: '/v1/github/proposals/{id}/dismiss' },
    subjectItem: () => undefined,
    run: (i) => dismiss(i.id),
  }),

  defineOp({
    name: 'github.pulls',
    summary: `Open pull requests Upfund triaged (architecture §1e): the issue each closes and the item that is, possible duplicates (same issue, shared files, similar titles), related requests on the board, and why one would be held. On GitHub each gets one check run, "${CHECK_NAME}", that always concludes neutral, and at most one label. Upfund never closes, merges or blocks a pull request. Titles are the contributors' words, returned as untrusted data.`,
    entity: 'repo',
    verb: 'read',
    input: T.Object({ project: Slug }, Strict),
    output: T.Object({ pulls: T.Array(Loose) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/github/pulls' },
    untrusted: ['pulls[].title', 'pulls[].author', 'pulls[].trust.warnings[].reason'],
    run: (i) => ({ pulls: pullsOf(projectBySlug(i.project).id) }),
  }),

  // ─── Verdicts on triaged pull requests: the maintainer's labels ─────────────────────────────
  defineOp({
    name: 'pulls.verdict',
    summary:
      "Record the maintainer's verdict on a pull request Upfund triaged (held, a possible duplicate, or linked): duplicate (with of: the pull request it duplicates), spam, or fine. It goes into the decision log with the maintainer as the labeller. fine takes Upfund's label off the pull request on GitHub (and triage leaves it off); spam keeps it held; duplicate links the two. Nothing is closed. An agent may propose one; it counts only when the maintainer confirms it.",
    entity: 'decision',
    verb: 'create',
    input: T.Object(
      {
        project: Slug,
        number: T.Integer({ minimum: 1, maximum: 999_999_999, description: 'The pull request number.' }),
        verdict: T.Union(VERDICTS.map((v) => T.Literal(v)), { description: 'duplicate (a real one), spam, or fine.' }),
        of: T.Optional(T.Integer({ minimum: 1, maximum: 999_999_999, description: 'For duplicate: the pull request it duplicates.' })),
      },
      Strict,
    ),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    precheck: (i) => void checkVerdict(projectBySlug(i.project).id, { number: i.number, verdict: i.verdict as Verdict, of: i.of }),
    effect: (i) =>
      `Records your verdict on pull request #${i.number} of ${i.project}: ${i.verdict === 'duplicate' ? `a real duplicate of #${i.of}` : i.verdict}. ${i.verdict === 'fine' ? "Upfund's label comes off it on GitHub. " : i.verdict === 'spam' ? 'It stays held. ' : 'The two are linked. '}Nothing is closed; you can undo it.`,
    http: { method: 'POST', path: '/v1/projects/{project}/github/pulls/{number}/verdict' },
    subjectItem: () => undefined,
    run: async (i, ctx) => {
      const out = giveVerdict(projectBySlug(i.project).id, { number: i.number, verdict: i.verdict as Verdict, of: i.of }, ctx.approved ? 'confirmed_agent_proposal' : 'maintainer');
      await drain().catch(() => null);
      return out;
    },
  }),

  defineOp({
    name: 'pulls.undoVerdict',
    summary: "Undo the maintainer's verdict on a pull request: it flips back (a label fine took off goes back on) and the flip is recorded in the decision log. An agent may propose it; the maintainer confirms.",
    entity: 'decision',
    verb: 'update',
    input: T.Object({ project: Slug, number: T.Integer({ minimum: 1, maximum: 999_999_999 }) }, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'confirm',
    precheck: (i) => void projectBySlug(i.project),
    effect: (i) => `Undoes your verdict on pull request #${i.number} of ${i.project}, and records that you did.`,
    http: { method: 'POST', path: '/v1/projects/{project}/github/pulls/{number}/verdict/undo' },
    subjectItem: () => undefined,
    run: async (i, ctx) => {
      const out = undoVerdict(projectBySlug(i.project).id, i.number, ctx.approved ? 'confirmed_agent_proposal' : 'maintainer');
      await drain().catch(() => null);
      return out;
    },
  }),

  defineOp({
    name: 'pulls.verdicts',
    summary:
      "The maintainer's labelled history of pull request verdicts, newest first (undone ones included and marked): each verdict with the signals triage saw when it was given (held reasons, possible duplicates and why, the linked issue, size, the author's association). For a classifier or a few-shot prompt. Titles and authors are contributors' words, returned as untrusted data.",
    entity: 'decision',
    verb: 'read',
    input: T.Object({ project: Slug, limit: T.Optional(T.Integer({ minimum: 1, maximum: 500, default: 100 })), includeUndone: T.Optional(T.Boolean({ default: true })) }, Strict),
    output: T.Object({ verdicts: T.Array(Loose) }),
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/projects/{project}/github/verdicts' },
    untrusted: ['verdicts[].title', 'verdicts[].author'],
    run: (i) => ({ verdicts: verdictsOf(projectBySlug(i.project).id, { limit: i.limit, includeUndone: i.includeUndone }) }),
  }),
];
