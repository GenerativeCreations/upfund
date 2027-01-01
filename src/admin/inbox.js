// Inbox: everything waiting for the maintainer, one tab at a time: decisions (approvals, this
// project or all of them), what closed GitHub issues suggest, pull requests triage flagged, what
// the vote guards held, and requests that need a look. Until it's done or hidden, a short setup
// checklist sits above the tabs as a banner.
import { verdictBox } from './verdicts.js';
import { trustBadge, vouchBox } from './trust.js';
import { agentHint, ago, approveHref, btn, count, el, empty, mount, op, panel, plainText, report, result, textOf, toast, until, who } from './lib.js';

// ─── Tabs ─────────────────────────────────────────────────────────────────────────────────────
// Each tab is its own address, #/<project>/inbox/<tab>, so back, forward, reload and a shared link
// land on it. With no tab in the address the inbox opens on the first tab with something waiting
// (decisions when nothing is). Each tab's badge counts what waits in it; the command bar's badge is
// their sum.

/** The tabs in order: [key in the address, label]. */
export const TABS = [
  ['decisions', 'decisions'],
  ['closed', 'closed on github'],
  ['prs', 'pull requests'],
  ['held', 'held'],
  ['look', 'needs a look'],
];
/** The tab an inbox address names (rest is what follows /inbox/), or null for none or an unknown one. */
export const tabOf = (rest) => (rest && TABS.some(([k]) => k === rest[0]) ? rest[0] : null);
export const tabHref = (slug, tab) => '#/' + encodeURIComponent(slug) + '/inbox/' + tab;
/** No tab in the address: the first with something waiting, else decisions. */
export const defaultTab = (counts) => (TABS.find(([k]) => counts[k] > 0) || TABS[0])[0];

/** A triaged pull request still waiting for the maintainer's verdict. */
const needsVerdict = (p) => Boolean(p.flagged && !p.verdict && ((p.duplicates && p.duplicates.length) || (p.held && p.held.length)));

/**
 * What waits in each tab, from the same reads the inbox renders: the tab badges, and (summed) the
 * command bar's. Approvals with no project (a proposed new project) wait in every project's inbox.
 */
export function tabCounts(slug, { approvals = [], context = {}, proposals = [], pulls = [] }) {
  const n = context.counts || {};
  const ids = context.ids || {};
  return {
    decisions: approvals.filter((a) => a.project === slug || !a.project).length,
    closed: proposals.filter((p) => p.kind !== 'note').length,
    prs: pulls.filter(needsVerdict).length,
    held: (n.heldVotes || 0) + (n.heldComments || 0) + (n.heldRequests || 0),
    look: (ids.flagged || []).length + (ids.unreviewed || []).length + (ids.failedCharges || []).length,
  };
}
export const total = (counts) => TABS.reduce((s, [k]) => s + (counts[k] || 0), 0);

/** The inbox's reads, shaped for tabCounts (the badge needs only these, not holds or items). */
async function countReads(slug) {
  const [c, a, g, p] = await Promise.all([op('context.get', { project: slug }), op('approvals.list', { status: 'pending' }), op('github.proposals', { project: slug }), op('github.pulls', { project: slug })]);
  return { context: result(c, {}), approvals: result(a, { approvals: [] }).approvals, proposals: result(g, { proposals: [] }).proposals, pulls: result(p, { pulls: [] }).pulls };
}

/** How many things wait for the maintainer on this project (the command bar's badge). */
export async function waitingCount(slug) {
  return total(tabCounts(slug, await countReads(slug)));
}

const store = {
  get: (k) => {
    try {
      return localStorage.getItem(k);
    } catch (e) {
      return null;
    }
  },
  set: (k, v) => {
    try {
      localStorage.setItem(k, v);
    } catch (e) {
      /* private mode: the checklist just shows again */
    }
  },
};

function tabStrip(slug, tab, counts) {
  return el(
    'nav',
    { class: 'tabs in-tabs', 'aria-label': 'Inbox' },
    TABS.map(([k, label]) =>
      el('a', { class: 'tab', id: 'in-tab-' + k, href: tabHref(slug, k), 'aria-current': k === tab ? 'page' : undefined }, [
        label,
        ' ',
        el('span', { class: 'n' + (counts[k] ? '' : ' zero'), id: 'in-n-' + k, text: String(counts[k]) }),
        el('span', { class: 'sr', text: ' waiting' }),
      ]),
    ),
  );
}

export async function render(main, ctx) {
  const slug = ctx.project.slug;
  const scope = ctx.query.get('approvals') === 'all' ? 'all' : 'this';
  const asked = ctx.rest[0];
  const hadFocus = Boolean(document.activeElement && document.activeElement.closest && document.activeElement.closest('.in-tabs'));
  const [ap, holds, items, context, cfg, gp, pr] = await Promise.all([
    op('approvals.list', { status: 'pending' }),
    op('holds.list', { project: slug }),
    op('items.list', { project: slug, limit: 500 }),
    op('context.get', { project: slug }),
    op('config.get', { project: slug }),
    op('github.proposals', { project: slug }),
    op('github.pulls', { project: slug }),
  ]);
  if (!ctx.live()) return;
  const allApprovals = result(ap, { approvals: [] }).approvals;
  const mine = allApprovals.filter((a) => a.project === slug || !a.project);
  const list = result(items, { items: [] }).items;
  const ids = result(context, { ids: {} }).ids;
  const proposals = result(gp, { proposals: [] }).proposals;
  const pulls = result(pr, { pulls: [] }).pulls;
  const counts = tabCounts(slug, { approvals: allApprovals, context: result(context, {}), proposals, pulls });
  ctx.setBadge(total(counts));
  // ?approvals=all is the decisions tab's own view (older links carry it without a tab).
  const tab = tabOf(ctx.rest) || (scope === 'all' ? 'decisions' : defaultTab(counts));
  if (asked && asked !== tab) toast('There is no inbox tab "' + asked + '". Showing ' + TABS.find(([k]) => k === tab)[1] + '.');
  // After an action, stay on this tab: an address without one is pinned to it in place (no new
  // history entry), so the re-render doesn't hop to whichever tab now comes first.
  const arrived = location.hash;
  const reload = () => {
    if (location.hash === arrived && !tabOf(ctx.rest)) history.replaceState(history.state, '', tabHref(slug, tab) + (scope === 'all' ? '?approvals=all' : ''));
    ctx.go(location.hash);
  };

  let body;
  if (tab === 'decisions') body = approvalsPanel(ctx, scope === 'all' ? allApprovals : mine, scope, allApprovals.length, mine.length, reload);
  else if (tab === 'closed') body = githubPanel(ctx, proposals, list, reload, counts.closed);
  else if (tab === 'prs') body = pullsPanel(ctx, pulls, reload, counts.prs);
  else if (tab === 'held') body = holdsPanel(ctx, result(holds, null), reload, counts.held);
  else body = lookPanel(ctx, list, ids, counts.look);

  mount(
    main,
    el('div', { class: 'page-head' }, [el('h1', { text: 'Inbox' })]),
    el('p', { class: 'lede', text: 'What is waiting for you on ' + ctx.project.name + ': decisions your agent asked for, what GitHub suggests, votes the guards held back, and requests that need a look.' }),
    setup(ctx, list, result(cfg, null), reload),
    tabStrip(slug, tab, counts),
    body,
  );
  const cur = document.getElementById('in-tab-' + tab);
  if (cur) {
    cur.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (hadFocus) cur.focus();
  }
}

/** Projects whose setup steps are open on this page (until it's reloaded). */
const setupOpen = new Set();

// ─── Setup checklist ──────────────────────────────────────────────────────────────────────────
function setup(ctx, items, cfg, reload) {
  const slug = ctx.project.slug;
  const key = (k) => 'upfund_setup_' + slug + '_' + k;
  if (store.get(key('hidden'))) return null;
  const hasItem = items.some((i) => i.source === 'maintainer');
  const embedded = Boolean(store.get(key('embed')));
  const mode = cfg && cfg.config.funding.mode;
  const on = mode === 'pledges' || mode === 'both';
  // Done only when the maintainer says so: whether Stripe keys are set is the server's, not this page's.
  const pledges = Boolean(store.get(key('money')));
  if (hasItem && embedded && pledges) return null;

  const base = location.origin;
  const readme = '[![' + ctx.project.name.replace(/[[\]]/g, '') + ' roadmap](' + base + '/card/' + slug + '.svg)](' + base + '/p/' + slug + ')';
  const snippets = el('div', {}, [el('p', { class: 'muted small', text: 'Loading the snippets…' })]);
  const embedDetails = el('details', {}, [el('summary', { text: 'Show the snippets' }), snippets]);
  embedDetails.addEventListener('toggle', async () => {
    if (!embedDetails.open || snippets.dataset.loaded) return;
    snippets.dataset.loaded = '1';
    const j = await op('board.embed', { project: slug });
    const s = result(j, null);
    snippets.replaceChildren(
      el('p', { class: 'small', text: 'README card (Markdown):' }),
      el('pre', { text: readme }),
      ...(s
        ? [
            el('p', { class: 'small', text: 'On your site, as a web component:' }),
            el('pre', { text: s.component }),
            el('p', { class: 'small', text: 'Or as an iframe (read and vote only):' }),
            el('pre', { text: s.iframe }),
            el('p', { class: 'muted small', text: s.note }),
            el('p', { class: 'small', text: 'In .github/FUNDING.yml (GitHub’s Sponsor button opens your board; add it to any custom links you have, up to four):' }),
            el('pre', { text: s.fundingYml }),
            el('p', { class: 'small', text: 'In package.json (`npm fund` lists it):' }),
            el('pre', { text: s.packageJson }),
            el('p', { class: 'muted small', text: 'Both lines also let your users’ coding agents find this board, ask for features and vote. Agents are counted apart from people, and they can only draft a pledge for their human to review: they never pay.' }),
          ]
        : [el('p', { class: 'error-text', text: 'Could not load the embed snippets.' })]),
    );
  });

  const step = (done, title, body) => el('li', { class: done ? 'done' : '' }, [el('span', { class: 'box', 'aria-hidden': 'true', text: done ? '[x]' : '[ ]' }), el('div', {}, [el('div', { class: 'step-title' }, [el('span', { class: 'sr', text: done ? 'Done: ' : 'To do: ' }), title]), ...body])]);
  const steps = el('ol', { class: 'check' }, [
    step(hasItem, 'Add your first roadmap item', [
      el('p', { class: 'muted small', text: 'What you plan to build, in your words. Visitors vote on it; later you can price it.' }),
      hasItem ? null : el('a', { class: 'btn small', href: '#/' + encodeURIComponent(slug) + '/board/new', text: 'Add a roadmap item' }),
    ]),
    step(embedded, 'Put the board on your README or site', [
      el('p', { class: 'muted small' }, ['Your public board is at ', el('a', { href: '/p/' + encodeURIComponent(slug), target: '_blank', rel: 'noopener', text: '/p/' + slug }), '. Link it, or paste a snippet.']),
      embedDetails,
      embedded ? null : btn("I've added it", () => (store.set(key('embed'), '1'), reload()), 'small'),
    ]),
    step(pledges, 'Optional: connect Stripe to take pledges', [
      el('p', { class: 'muted small', text: 'Funders pledge toward items you price, and are charged only when you ship. Paste a Stripe key on the Payments page and Upfund does the rest.' }),
      el('p', { class: 'muted small', text: on ? 'Pledges are on for this project (Settings, Funding).' : 'Pledges are off for this project; turn them on under Settings, Funding.' }),
      pledges ? null : el('div', { class: 'row' }, [el('a', { class: 'btn small primary', href: '/admin/payments', text: 'Set up payments' }), el('a', { class: 'btn small', href: '#/' + encodeURIComponent(slug) + '/settings/funding', text: 'Open funding settings' }), btn('Done', () => (store.set(key('money'), '1'), reload()), 'small'), btn('Skip', () => (store.set(key('money'), '1'), reload()), 'ghost small')]),
    ]),
  ]);
  // A banner above the tabs: one line (how far along, what's next), the steps one click away. It
  // stays open across this page's re-renders once opened (kept in memory, not storage).
  const done = [hasItem, embedded, pledges].filter(Boolean).length;
  const next = !hasItem ? 'add your first roadmap item' : !embedded ? 'put the board on your README or site' : 'connect Stripe to take pledges (optional)';
  const more = el('details', { class: 'setup-steps', id: 'setup-steps', open: setupOpen.has(slug) }, [el('summary', { text: 'Show the steps' }), steps]);
  more.addEventListener('toggle', () => (more.open ? setupOpen.add(slug) : setupOpen.delete(slug)));
  return el('section', { class: 'setup-banner', id: 'setup', 'aria-labelledby': 'setup-h' }, [
    el('div', { class: 'setup-line' }, [
      el('h2', { class: 'setup-h', id: 'setup-h', text: 'Set up ' + ctx.project.name }),
      el('span', { class: 'dim small', id: 'setup-progress', text: done + ' of 3 done · next: ' + next }),
      btn('Hide this checklist', () => (store.set(key('hidden'), '1'), reload()), 'ghost small'),
    ]),
    more,
  ]);
}
// ─── Approvals ────────────────────────────────────────────────────────────────────────────────
function approvalsPanel(ctx, list, scope, allN, mineN, reload) {
  const slug = ctx.project.slug;
  const base = tabHref(slug, 'decisions');
  const tabs = el('div', { class: 'tabs', role: 'group', 'aria-label': 'Which approvals' }, [
    el('button', { type: 'button', class: 'tab', 'aria-pressed': String(scope === 'this'), on: { click: () => ctx.go(base) } }, ['this project', ' ', el('span', { class: 'n', text: String(mineN) })]),
    el('button', { type: 'button', class: 'tab', 'aria-pressed': String(scope === 'all'), on: { click: () => ctx.go(base + '?approvals=all') } }, ['all projects', ' ', el('span', { class: 'n', text: String(allN) })]),
  ]);
  const body = list.length
    ? el(
        'ul',
        { class: 'list' },
        list.map((a) => {
          const pass = a.tier === 'passkey';
          return el('li', {}, [
            el('div', { class: 'item-line' }, [
              el('span', { class: 'tier ' + a.tier, text: pass ? '◆ passkey' : '◇ confirm' }),
              el('span', { class: 'what', text: a.summary }),
              el('span', { class: 'row' }, [
                el('a', { class: 'btn ' + (pass ? 'primary' : ''), href: approveHref(a.id), text: pass ? 'Review and approve' : 'Review' }),
                btn('Withdraw', () => op('approvals.withdraw', { id: a.id }).then((j) => report(j, 'Withdrawn: nothing will run.')).then(reload), 'ghost small'),
              ]),
            ]),
            el('div', { class: 'meta' }, [el('span', { text: who(a.requested_by, a.requested_kind) + ' asked ' + ago(a.created_at) }), el('span', { text: until(a.expires_at) }), scope === 'all' || !a.project ? el('span', { text: a.project ? 'project ' + a.project : 'new project' }) : null]),
          ]);
        }),
      )
    : empty(
        scope === 'all'
          ? ['Nothing is waiting on any project.']
          : ['Nothing is waiting for your decision.', 'When your agent asks for something that needs you (a new roadmap item, a price, a ship), it lands here. Money always needs your passkey.'],
        ['approvals.list'],
      );
  return panel('Waiting for your decision', [tabs, body], { count: list.length || undefined });
}

// ─── Closed on GitHub ─────────────────────────────────────────────────────────────────────────
const PROPOSES = {
  ship: 'closed as completed: mark it shipped?',
  decline: 'closed as not planned: decline it and release its pledges?',
  merge: 'closed as a duplicate: merge it?',
  hide: 'closed as not planned: take it off the board?',
};
const NOTES = {
  closed_by_author: 'closed by its own author, who can’t write to the repo: nothing to approve',
  closed_by_non_collaborator: 'closed by someone without write access: nothing to approve',
  closed_by_unknown: 'closed, but GitHub didn’t say by whom: nothing to approve',
  completed_unpriced: 'closed as completed. It isn’t priced, so there is nothing to ship or charge: hide or decline it if it’s done',
};
function githubPanel(ctx, props, items, reload, waiting) {
  const slug = ctx.project.slug;
  if (!props.length) {
    return panel('Closed on GitHub', [
      empty(['Nothing closed on GitHub needs you.', 'When someone who can write to the repo closes a synced issue, Upfund suggests what to do with its item here: ship, decline or merge. It only ever suggests.'], ['github.proposals'], { project: slug }),
    ]);
  }
  const byId = new Map(items.map((i) => [i.id, i]));
  const after = (text) => (j) => (report(j, text), reload());
  const rows = props.map((p) => {
    const it = byId.get(p.feature_id);
    const box = el('div', { class: 'actions' });
    const d = p.details || {};
    const what = p.kind === 'note' ? NOTES[p.reason] || p.reason.replace(/_/g, ' ') : PROPOSES[p.kind];
    if (p.kind === 'ship') {
      const url = el('input', { type: 'url', id: 'gp-url-' + p.id, placeholder: 'https://… the public release', 'aria-label': 'Public release link' });
      box.append(url, btn('Propose ship (passkey)', () => (url.value.trim() ? op('items.ship', { id: p.feature_id, url: url.value.trim() }).then(after()) : url.focus()), 'primary'));
    }
    if (p.kind === 'decline') box.append(btn('Propose decline (passkey)', () => op('items.decline', { id: p.feature_id, reason: 'Closed on GitHub as ' + String(d.stateReason || 'not planned').replace('_', ' ') + '.' }).then(after()), 'danger'));
    if (p.kind === 'merge' && d.suggestInto) box.append(btn('Merge into #' + (d.suggestNumber || '?'), () => op('items.merge', { id: p.feature_id, into: d.suggestInto }).then(after('Merged.')), 'primary'));
    if (p.kind === 'hide') box.append(btn('Take it off the board', () => op('items.hide', { id: p.feature_id }).then(after('Hidden.')), 'primary'));
    box.append(btn(p.kind === 'note' ? 'OK' : 'Dismiss', () => op('github.dismissProposal', { id: p.id }).then(after('Dismissed.')), 'ghost'));
    return el('li', { 'data-proposal': p.kind }, [
      el('div', { class: 'item-line' }, [
        el('span', { class: 'what' }, [
          el('a', { href: '#/' + encodeURIComponent(slug) + '/board/' + encodeURIComponent(p.feature_id) }, ['#' + (p.item_number || '?') + ' ', it ? textOf(it.title) : '']),
          el('span', { class: 'dim' }, [' · GitHub ', el('a', { href: d.url, target: '_blank', rel: 'noopener', text: '#' + d.issue + ' ↗' }), ' ' + what + (p.actor ? ' (closed by ' + p.actor + ', ' + (p.actor_permission || 'no') + ' access)' : '')]),
        ]),
        el('span', { class: 'dim small', text: ago(p.created_at) }),
      ]),
      box,
    ]);
  });
  return panel(
    'Closed on GitHub',
    [
      el('p', { class: 'muted small', text: 'A closed issue only ever suggests. Shipping and declining still wait for your passkey, and a proposal appears only when whoever closed the issue can write to the repo.' }),
      el('ul', { class: 'list', id: 'gh-proposals' }, rows),
      agentHint(['github.proposals', 'github.dismissProposal', 'items.ship', 'items.decline'], { project: slug }),
    ],
    { count: waiting || undefined },
  );
}

/** Pull requests Upfund triaged: only the ones with something to say (a duplicate, a hold, a link). */
function pullsPanel(ctx, pulls, reload, waiting) {
  const slug = ctx.project.slug;
  const worth = pulls.filter((p) => p.flagged);
  if (!worth.length) {
    return panel('Pull requests', [
      empty(['No pull request needs a look.', 'With pull request triage on (Settings, GitHub), Upfund checks each new pull request for a possible duplicate, a drive-by or a linked item, and lists the ones with something to say here for your verdict.'], ['github.pulls'], { project: slug }),
    ]);
  }
  const rows = worth.map((p) =>
    el('li', { 'data-pull': String(p.number) }, [
      el('div', { class: 'item-line' }, [
        el('span', { class: 'what' }, [
          el('a', { href: p.url, target: '_blank', rel: 'noopener', text: '#' + p.number + ' ↗ ' }),
          textOf(p.title),
          p.author ? el('span', { class: 'dim small', text: ' by @' + plainText(p.author) + ' ' }) : null,
          trustBadge(p.trust),
          el('span', { class: 'dim small' }, [
            p.linkedItemId ? ' · closes #' + p.linkedIssue + ' (on the board)' : p.linkedIssue ? ' · closes #' + p.linkedIssue : '',
            p.duplicates.length ? ' · possible duplicate of ' + p.duplicates.map((d) => '#' + d.number + ' (' + d.why + ')').join(', ') : '',
            p.held.length ? (p.trust && p.trust.denounced ? ' · held: ' : ' · looks like a drive-by: ') + p.held.join(', ') : '',
            p.claimsItem && !p.linkedItemId ? ' · claims an Upfund item in a trailer (not trusted)' : '',
            p.label ? ' · labelled ' + p.label : '',
            p.duplicatedBy && p.duplicatedBy.length ? ' · you marked ' + p.duplicatedBy.map((n) => '#' + n).join(', ') + ' a duplicate of it' : '',
          ]),
        ]),
      ]),
      verdictBox(slug, p, pulls, reload),
      p.author ? el('details', { class: 'agent vouch-details' }, [el('summary', { text: 'vouch or denounce @' + plainText(p.author) }), vouchBox(slug, plainText(p.author))]) : null,
    ]),
  );
  return panel('Pull requests', [
    el('p', { class: 'muted small', text: 'Each gets one neutral “Upfund / triage” check and at most one label on GitHub. Upfund never closes, merges or blocks a pull request; you decide on GitHub. People in your circles of trust come first; hover a badge for why.' }),
    el('ul', { class: 'list', id: 'gh-pulls' }, rows),
    agentHint(['github.pulls', 'pulls.verdict', 'pulls.verdicts', 'trust.check', 'vouch.propose'], { project: slug }),
  ], { count: waiting || undefined });
}

// ─── Holds ────────────────────────────────────────────────────────────────────────────────────
const REASONS = {
  private_tab_repeat: 'Repeat votes from the same network and browser (for example private windows)',
  network_cap: 'More votes from one network than the limit',
  pow_missing: 'Sent without the proof-of-work a browser does (usually a script)',
  pow_invalid: 'Sent with a wrong or expired proof-of-work',
  pow_reused: 'Sent with a proof-of-work that was already used',
  pow_unavailable: 'The proof-of-work could not be checked',
  proof_unchecked: 'The proof-of-work was never checked (the server stopped while it was)',
  suspect: 'Text that looks like instructions or hides content',
  injection: 'Text that looks like instructions to an AI',
  hidden_content: 'Text with hidden characters',
  private_repo: 'Issues from a private GitHub repo, waiting for your confirm before they go public',
  suspect_injection: 'Text that looks like instructions to an AI',
};
function holdsPanel(ctx, h, reload, waiting) {
  const slug = ctx.project.slug;
  if (!h) return panel('Held by the vote guards', [el('p', { class: 'error-text', text: 'Could not load the holds.' })]);
  const reasons = Object.entries(h.byReason);
  if (!reasons.length) {
    return panel('Held by the vote guards', [
      empty(['Nothing is held.', 'The guards quietly hold votes that look like repeats, and comments or requests with suspicious text or no proof-of-work. They wait here: count them, or reject them.'], ['holds.list'], { project: slug }),
    ]);
  }
  const act = (fn, done) => () => fn().then((j) => report(j, done)).then(reload);
  const rows = reasons.map(([reason, n]) =>
    el('li', {}, [
      el('div', { class: 'item-line' }, [
        el('span', { class: 'what' }, [el('strong', { text: REASONS[reason] || reason }), el('span', { class: 'dim', text: '  ' + [n.votes && count(n.votes, 'vote'), n.comments && count(n.comments, 'comment'), n.requests && count(n.requests, 'request')].filter(Boolean).join(', ') })]),
      ]),
      el('div', { class: 'actions' }, [
        n.votes ? btn('Count these votes (passkey)', act(() => op('holds.release', { project: slug, kind: 'vote', reason }))) : null,
        n.votes ? btn('Reject votes', act(() => op('holds.reject', { project: slug, kind: 'vote', reason }), 'Rejected: they never count.'), 'danger') : null,
        n.comments ? btn('Show comments (passkey)', act(() => op('holds.release', { project: slug, kind: 'comment', reason }))) : null,
        n.comments ? btn('Hide comments', act(() => op('holds.reject', { project: slug, kind: 'comment', reason }), 'Hidden.'), 'danger') : null,
        n.requests ? btn('Put requests on the board (passkey)', act(() => op('holds.release', { project: slug, kind: 'request', reason }))) : null,
        n.requests ? btn('Hide requests', act(() => op('holds.reject', { project: slug, kind: 'request', reason }), 'Hidden.'), 'danger') : null,
      ]),
    ]),
  );
  const texts = [];
  for (const q of (h.requests || []).slice(0, 20)) texts.push(el('li', {}, [textOf(q.title), ' ', el('span', { class: 'dim small', text: '(' + q.reasons.join(', ') + ')' })]));
  for (const c of (h.comments || []).slice(0, 20)) texts.push(el('li', {}, [textOf(c.author), ': ', textOf(c.body), ' ', el('span', { class: 'dim small', text: '(' + c.reasons.join(', ') + ')' })]));
  return panel(
    'Held by the vote guards',
    [
      el('p', { class: 'muted small', text: 'Counting held votes or showing held text changes what the public sees, so it waits for your passkey. Rejecting is final.' }),
      el('ul', { class: 'list' }, rows),
      texts.length ? el('details', {}, [el('summary', { text: 'Read the held text (written by the public)' }), el('ul', { class: 'list small' }, texts)]) : null,
      agentHint(['holds.list', 'holds.reject'], { project: slug }),
    ],
    { count: waiting },
  );
}

// ─── Requests that need a look ────────────────────────────────────────────────────────────────
function lookPanel(ctx, items, ids, waiting) {
  const slug = ctx.project.slug;
  const byId = new Map(items.map((i) => [i.id, i]));
  const groups = [
    ['Reached the vote threshold: promote or leave', ids.flagged || []],
    ['On the roadmap but not in your words yet: adopt them', ids.unreviewed || []],
    ['A funder’s charge failed: retry or resend the pay link', ids.failedCharges || []],
  ].filter(([, xs]) => xs.length);
  if (!groups.length) {
    return panel('Needs a look', [
      empty(['Nothing needs a look.', 'Requests that reach your vote threshold, roadmap items still in a stranger’s words, and failed charges show up here.'], ['context.get'], { project: slug }),
    ]);
  }
  const kids = [];
  for (const [title, list] of groups) {
    kids.push(el('h3', { class: 'sub', text: title }));
    kids.push(
      el(
        'ul',
        { class: 'list' },
        list.map((id) => {
          const it = byId.get(id);
          return el('li', {}, [
            el('a', { href: '#/' + encodeURIComponent(slug) + '/board/' + encodeURIComponent(id) }, [it && it.number ? '#' + it.number + ' ' : '', it ? textOf(it.title) : id]),
            it ? el('span', { class: 'dim small', text: '  ' + count(it.votes_now, 'vote') }) : null,
          ]);
        }),
      ),
    );
  }
  return panel('Needs a look', kids, { count: waiting });
}

