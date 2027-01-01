// Money: what is open for pledges on this project, every pledge on it, funder notices to send by
// hand, the audit and the sweep. Funders' details are the maintainer's alone (web only).
import { agentHint, asciiBar, btn, count, covered, day, el, empty, mount, op, panel, plainText, report, result, textOf, usd } from './lib.js';

const PLEDGE_WORDS = {
  active: 'saved, not charged',
  charging: 'charging',
  collected: 'charged',
  released: 'released, never charged',
  canceled: 'canceled by the funder',
  action_required: 'charge failed: needs the funder',
  pending: 'checkout not finished',
  unpaid: 'never paid',
  disputed: 'disputed by the funder',
  refunded: 'refunded',
  promised: 'promised: invoiced only if it ships',
  invoicing: 'invoice being sent',
  invoiced: 'invoice sent, awaiting payment',
};

export async function render(main, ctx) {
  const slug = ctx.project.slug;
  const period = ['day', 'week', 'month'].includes(ctx.query.get('period')) ? ctx.query.get('period') : 'week';
  const [items, audit, notices, cfg, metrics, record, companies, offers] = await Promise.all([
    op('items.list', { project: slug, includeHidden: true, limit: 500 }),
    op('audit.get', {}),
    op('notices.list', {}),
    op('config.get', { project: slug }),
    op('agents.metrics', { project: slug, period }),
    op('board.trackRecord', { project: slug }),
    op('pledges.companyList', { project: slug }),
    op('pools.ownerList', { project: slug }),
  ]);
  if (!ctx.live()) return;
  const list = result(items, { items: [] }).items;
  const ids = new Set(list.map((i) => i.id));
  const byId = new Map(list.map((i) => [i.id, i]));
  const a = result(audit, null);
  const pledges = a ? a.pledges.filter((p) => ids.has(p.feature_id)) : [];
  const open = list.filter((i) => ['accepted', 'shipping'].includes(i.status));
  const sum = (f) => list.reduce((n, i) => n + Number(i[f] || 0), 0);
  const mode = result(cfg, null)?.config.funding.mode;
  const go = (id) => '#/' + encodeURIComponent(slug) + '/board/' + encodeURIComponent(id) + '?t=funding';

  const readout = el('dl', { class: 'readout' }, [
    el('div', {}, [el('dt', { text: 'pledged, not charged' }), el('dd', { class: 'money-t', text: usd(sum('pledged_cents')) })]),
    el('div', {}, [el('dt', { text: 'collected' }), el('dd', { class: 'money-t', text: usd(sum('collected_cents')) })]),
    el('div', {}, [el('dt', { text: 'open for pledges' }), el('dd', { text: String(open.length) })]),
    el('div', {}, [el('dt', { text: 'pledges' }), el('dd', { text: String(pledges.length) })]),
  ]);

  const openPanel = panel(
    'Open for pledges',
    open.length
      ? [
          el(
            'ul',
            { class: 'list' },
            open.map((i) => {
              const got = covered(i);
              return el('li', {}, [
                el('div', { class: 'item-line' }, [el('a', { class: 'what', href: go(i.id) }, [i.number ? '#' + i.number + ' ' : '', textOf(i.title)]), el('span', { class: 'st', 'data-s': i.status, text: i.status })]),
                el('div', {}, [asciiBar(got.cents, i.goal_cents, 24), ' ', el('span', { class: 'money-t', text: usd(got.cents) + ' of ' + usd(i.goal_cents) + got.note }), el('span', { class: 'dim small', text: '  ' + count(i.backers || 0, 'backer') + (i.deadline_at ? ', closes ' + day(i.deadline_at) : '') })]),
              ]);
            }),
          ),
        ]
      : [
          empty(
            [
              mode === 'none' || mode === 'support' ? 'Pledges are off for this project. Turn them on under Settings, Funding.' : 'Nothing is open for pledges.',
              'Open a roadmap item on the board and choose “Accept and set a price”. Funders save a card or wallet; nobody is charged until you ship.',
            ],
            ['items.accept'],
            { project: slug },
          ),
        ],
    { count: open.length || undefined },
  );

  const pledgesPanel = panel(
    'Pledges',
    pledges.length
      ? [
          el('div', { class: 'table-wrap' }, [
            el('table', { class: 'grid' }, [
              el('thead', {}, [el('tr', {}, [el('th', { text: 'item' }), el('th', { class: 'n', text: 'amount' }), el('th', { text: 'state' }), el('th', { class: 'col-m', text: 'funder' }), el('th', { class: 'col-m', text: 'date' })])]),
              el(
                'tbody',
                {},
                pledges.map((p) => {
                  const it = byId.get(p.feature_id);
                  return el('tr', {}, [
                    el('td', {}, [el('a', { href: go(p.feature_id) }, [it && it.number ? '#' + it.number + ' ' : '', it ? textOf(it.title) : textOf(p.feature_title)]), el('div', { class: 'meta-m', text: (p.email || '') + '  ' + day(p.created_at) })]),
                    el('td', { class: 'n money-t', text: usd(p.amount_cents) }),
                    el('td', { class: p.status === 'action_required' ? 'error-text' : '', text: PLEDGE_WORDS[p.status] || p.status }),
                    el('td', { class: 'col-m dim', text: p.email || '—' }),
                    el('td', { class: 'col-m dim', text: day(p.created_at) }),
                  ]);
                }),
              ),
            ]),
          ]),
        ]
      : [empty(['No pledges on this project yet.', 'When someone pledges toward a priced item, it appears here: amount, funder and whether it was charged.'])],
    { count: pledges.length || undefined },
  );

  const ns = result(notices, { notices: [] }).notices;
  const noticesPanel = panel(
    'Notices to send by hand',
    ns.length
      ? [
          el('p', { class: 'muted small', text: 'No email provider is set up, so these funders have not been told yet. Email them, then mark each one sent.' }),
          el(
            'ul',
            { class: 'list' },
            ns.map((x) =>
              el('li', {}, [
                el('div', { class: 'item-line' }, [el('span', { class: 'what' }, [el('strong', { text: x.subject }), el('span', { class: 'dim', text: '  to ' + (x.email || 'no email on file') })]), btn('Mark sent', () => op('notices.markSent', { id: x.id }).then((j) => report(j, 'Marked sent.')).then(() => ctx.go(location.hash)), 'small')]),
              ]),
            ),
          ),
        ]
      : [empty(['No notices waiting.', 'When you extend a deadline or edit a priced item, funders must be told. With RESEND_API_KEY set it is emailed; otherwise it waits here for you to send by hand.'])],
    { count: ns.length || undefined },
  );

  const auditLine = a
    ? a.ok
      ? el('p', {}, [el('span', { class: 'money-t', text: 'OK. ' }), 'The board’s numbers match every pledge record (' + count(a.pledges.length, 'pledge') + ' across all projects).'])
      : el('div', { class: 'note alert' }, [el('p', { text: 'Needs attention:' }), el('ul', {}, a.problems.map((p) => el('li', { text: p })))])
    : el('p', { class: 'error-text', text: 'The audit is unavailable.' });
  const housekeeping = panel('Audit and sweep', [
    auditLine,
    el('p', { class: 'muted small', text: 'The sweep runs every hour: it closes past deadlines (releasing their pledges), expires pay links and cleans up unfinished checkouts. Run it now to see the effect at once.' }),
    el('div', { class: 'actions' }, [btn('Run the sweep now', () => op('sweep.run', {}).then((j) => report(j, 'Sweep done.')).then(() => ctx.go(location.hash)))]),
    agentHint(['audit.get', 'sweep.run']),
  ]);

  const agentsPanel = demandPanel(ctx, result(metrics, null), period);

  // The delivery track record your public board shows, from your own records (board.trackRecord).
  const r = result(record, null);
  const recordPanel = panel('Track record', [
    r && r.record
      ? el('p', {}, [el('span', { class: 'money-t', text: r.record.line })])
      : el('p', { class: 'muted', text: 'Nothing on your board yet. Once a funded item ships, is declined or passes its deadline, your board shows one line of facts from your own records: how many funded items shipped, the median days to ship, and pledges charged without a ship link.' }),
    r && r.record ? el('p', { class: 'muted small', text: 'Shown on your public board under its heading. It counts every funded item with an outcome, hidden ones too, so it can’t be tidied.' }) : null,
    agentHint(['board.trackRecord'], { project: slug }),
  ]);

  const companyPanel = companiesPanel(ctx, result(companies, { promises: [] }).promises, byId, go);
  const offersPanel = matchOffersPanel(ctx, result(offers, { pools: [] }).pools, byId, go);

  mount(
    main,
    el('div', { class: 'page-head' }, [el('h1', { text: 'Money' })]),
    el('p', { class: 'lede', text: 'Pledge on ship: funders save a card or wallet toward a priced item, and are charged once, only after you ship it with a public link. Past the deadline, every pledge is released.' }),
    readout,
    recordPanel,
    openPanel,
    companyPanel,
    offersPanel,
    pledgesPanel,
    noticesPanel,
    agentsPanel,
    housekeeping,
  );
}

// ─── Agent demand ─────────────────────────────────────────────────────────────────────────────
// Counts only: what agents that declared themselves asked for and voted on, and how the pledge
// links they drafted for their humans did, beside every pledge.

// Grouped under two header rows: from agents | from their pledge links | every pledge.
const GROUPS = [
  ['from agents', 2],
  ['pledge links', 3],
  ['all pledges', 2],
];
const COLS = [
  ['agent_requests', 'requests'],
  ['agent_votes', 'votes'],
  ['drafts_opened', 'opened'],
  ['draft_pledges_started', 'started'],
  ['draft_pledges_saved', 'saved'],
  ['pledges_started', 'started'],
  ['pledges_saved', 'saved'],
];

function demandPanel(ctx, m, period) {
  const slug = ctx.project.slug;
  if (!m) return panel('Agent demand', [el('p', { class: 'error-text', text: 'The agent numbers are unavailable.' })]);
  const t = m.totals;
  const share = (a, b) => (b ? Math.round((a * 100) / b) + '%' : '—');
  const readout = el('dl', { class: 'readout' }, [
    el('div', {}, [el('dt', { text: 'requests from agents' }), el('dd', { text: String(t.agent_requests) })]),
    el('div', {}, [el('dt', { text: 'votes from agents' }), el('dd', { text: String(t.agent_votes) })]),
    el('div', {}, [el('dt', { text: 'pledge links opened' }), el('dd', { text: String(t.drafts_opened) })]),
    el('div', {}, [el('dt', { text: 'pledges from links' }), el('dd', { text: t.draft_pledges_saved + ' saved of ' + t.draft_pledges_started + ' started' })]),
    el('div', {}, [el('dt', { text: 'share of all saved pledges' }), el('dd', { text: share(t.draft_pledges_saved, t.pledges_saved) + ' (of ' + t.pledges_saved + ')' })]),
  ]);
  const tabs = el(
    'div',
    { class: 'tabs', role: 'group', 'aria-label': 'Period' },
    [['day', 'by day'], ['week', 'by week'], ['month', 'by month']].map(([k, label]) =>
      el('button', { type: 'button', class: 'tab', 'aria-pressed': String(k === period), on: { click: () => ctx.go('#/' + encodeURIComponent(slug) + '/money?period=' + k) } }, [label]),
    ),
  );
  const table = (head, rows) =>
    el('div', { class: 'table-wrap' }, [
      el('table', { class: 'grid' }, [
        el('thead', {}, [
          el('tr', {}, [el('th', { text: '' }), ...GROUPS.map(([label, n]) => el('th', { class: 'n group', colspan: String(n), text: label }))]),
          el('tr', {}, [el('th', { text: head }), ...COLS.map(([, label]) => el('th', { class: 'n', text: label }))]),
        ]),
        el('tbody', {}, rows),
      ]),
    ]);
  const cells = (r) => COLS.map(([k]) => el('td', { class: 'n', text: String(r[k] || 0) }));
  const go = (id) => '#/' + encodeURIComponent(slug) + '/board/' + encodeURIComponent(id);
  const any = COLS.some(([k]) => t[k] > 0);
  return panel(
    'Agent demand',
    any
      ? [
          el('p', { class: 'muted small', text: 'Agents that say they are agents, counted apart from people. A pledge link is a draft an agent made for its human, who reviews it on your board’s own page and decides. “Opened” counts browsers that opened a link, not people.' }),
          readout,
          tabs,
          table('period', m.periods.slice(0, 12).map((r) => el('tr', {}, [el('td', { class: 'nowrap', text: r.period }), ...cells(r)]))),
          m.items.length ? table('item', m.items.slice(0, 20).map((r) => el('tr', {}, [el('td', { class: 'demand-item' }, [el('a', { href: go(r.id) }, [r.number ? '#' + r.number + ' ' : '', textOf(r.title || '')])]), ...cells(r)]))) : null,
          m.agents.length ? el('p', { class: 'muted small', text: 'By the name each agent gave itself: ' + m.agents.slice(0, 8).map((a) => plainText(a.name) + ' (' + count(a.agent_votes, 'vote') + ', ' + count(a.agent_requests, 'request') + ')').join(' · ') }) : null,
        ]
      : [empty(['No agent activity yet.', 'When coding agents find your board (through FUNDING.yml or package.json), their requests, votes and pledge links show up here, counted apart from people.'])],
  );
}

// ─── Company promises ─────────────────────────────────────────────────────────────────────────
// A company promises to pay by invoice if an item ships. Each one waits here for you: accepting
// (your passkey) puts it on the board as "promised, not yet paid"; it is invoiced only after a ship's
// undo window. Every field below is the company's own text, and private: only you see it.

const EMAIL_CHECK = { confirmed: 'billing email confirmed', not_confirmed: 'billing email NOT confirmed yet', no_email_provider: 'no email provider: billing email unchecked' };

function companiesPanel(ctx, rows, byId, go) {
  const waiting = rows.filter((r) => r.status === 'promised' && !r.accepted_at);
  const line = (r) => {
    const it = byId.get(r.feature_id);
    const facts = [
      'PO ' + (r.po_number || '—'),
      r.reference ? 'ref ' + r.reference : null,
      r.tax_id_type ? r.tax_id_type + ' ' + r.tax_id_value : null,
      EMAIL_CHECK[r.email_check] || r.email_check,
      'history: ' + r.history.paid + ' paid, ' + r.history.unpaid + ' unpaid',
    ].filter(Boolean);
    const kids = [
      el('div', { class: 'item-line' }, [
        el('span', { class: 'what' }, [el('strong', { class: 'money-t', text: usd(r.amount_cents) + ' ' }), el('a', { href: go(r.feature_id) }, [it && it.number ? '#' + it.number + ' ' : '', it ? textOf(it.title) : textOf(r.feature_title)])]),
        el('span', { class: 'st', 'data-s': r.status, text: (r.accepted_at ? '' : 'waiting for you · ') + (PLEDGE_WORDS[r.status] || r.status) }),
      ]),
      el('div', { class: 'small' }, [el('span', { class: 'dim', text: 'written by the company: ' }), r.legal_name + ' · ' + r.email]),
      el('div', { class: 'small dim', text: facts.join(' · ') }),
    ];
    if (r.recognition_requested) kids.push(el('div', { class: 'small' }, [el('span', { class: 'dim', text: 'the company asked to be named as: ' }), el('span', { class: 'stranger', text: r.recognition_text || '' }), r.recognition_approved ? el('span', { class: 'dim', text: ' · you approved “' + r.recognition_approved + '” (shown once paid)' }) : null]));
    // Money that arrived where it wasn't expected, a refused tax ID, a stuck invoice: shown, never silent.
    if (r.last_error && (['invoicing', 'unpaid', 'released', 'invoiced'].includes(r.status) || /^paid_/.test(r.last_error))) kids.push(el('div', { class: 'small error-text', text: r.last_error }));
    const refresh = () => ctx.go(location.hash);
    if (r.status === 'promised' && !r.accepted_at) {
      // The funded-by name is yours: never pre-filled with the company's wording. "Use their wording"
      // copies it in, as an explicit choice.
      const name = r.recognition_requested ? el('input', { type: 'text', maxlength: '60', value: '', placeholder: 'empty: no name shown', 'aria-label': 'Funded-by name, in your words' }) : null;
      kids.push(
        el('div', { class: 'actions' }, [
          name ? el('label', { class: 'small' }, ['Funded-by name, in your words ', name]) : null,
          name ? btn('Use their wording', () => (name.value = r.recognition_text || ''), 'small') : null,
          btn('Accept (passkey)', () => op('pledges.acceptCompany', { id: r.id, ...(name && name.value.trim() ? { recognition: name.value.trim() } : {}) }).then((j) => report(j, 'Accepted.')).then(refresh), 'primary small'),
          btn('Decline', () => op('pledges.declineCompany', { id: r.id }).then((j) => report(j, 'Declined.')).then(refresh), 'small'),
        ]),
      );
    }
    // Offered only when the server says no attempt can be running (its lease has passed), or the
    // promise is waiting on a shipped item; the server checks again when asked.
    if (r.status === 'invoicing' && !r.stuck) kids.push(el('div', { class: 'small dim', text: 'An invoice attempt may be running; release and retry are offered once it has had time to finish.' }));
    if (r.changes && r.changes.length) kids.push(el('div', { class: 'small dim', text: 'Corrected: ' + r.changes.map((c) => c.field + ' ' + (c.old_value || '—') + ' → ' + (c.new_value || '—') + ' (' + day(c.created_at) + ')').join('; ') }));
    if (r.stuck) {
      const email = el('input', { type: 'email', maxlength: '320', placeholder: 'corrected billing email', 'aria-label': 'Corrected billing email' });
      const taxType = el('input', { type: 'text', maxlength: '20', placeholder: 'tax ID type (eu_vat…)', 'aria-label': 'Tax ID type' });
      const taxValue = el('input', { type: 'text', maxlength: '64', placeholder: 'tax ID (empty removes it)', 'aria-label': 'Tax ID' });
      kids.push(
        el('div', { class: 'small' }, ['Stuck at the provider' + (r.invoice_attempts ? ' after ' + count(r.invoice_attempts, 'attempt') : '') + '. Release it, or try again (never a second invoice).']),
        el('div', { class: 'actions' }, [
          r.status === 'invoicing' ? btn('Try again (passkey)', () => op('pledges.resolveStuck', { id: r.id, action: 'retry' }).then((j) => report(j, 'Tried again.')).then(refresh), 'small') : null,
          btn('Release (passkey)', () => op('pledges.resolveStuck', { id: r.id, action: 'release' }).then((j) => report(j, 'Released.')).then(refresh), 'small'),
        ]),
        !r.correctable
          ? null
          : el('div', { class: 'actions' }, [
              email,
              taxType,
              taxValue,
              btn('Correct the details (a new email must confirm)', () => op('pledges.correctBilling', { id: r.id, ...(email.value.trim() ? { email: email.value.trim() } : {}), ...(taxType.value.trim() || taxValue.value.trim() ? { taxType: taxType.value.trim(), taxValue: taxValue.value.trim() } : {}) }).then((j) => report(j, 'Corrected; try again next.')).then(refresh), 'small'),
            ]),
      );
    }
    return el('li', { 'data-company': r.id }, kids);
  };
  return panel(
    'Company promises',
    rows.length
      ? [
          el('p', { class: 'muted small', text: 'Companies promise to pay by invoice if an item ships. Nothing shows on your board until you accept a promise; accepted ones show as “promised, not yet paid”, never as money. Invoices go out after a ship’s undo window. These details are private to you.' }),
          el('ul', { class: 'list' }, rows.map(line)),
        ]
      : [empty(['No company promises yet.', 'On an item open for pledges, companies can promise to pay by invoice when it ships. Each promise waits here for you to accept or decline.'])],
    { count: waiting.length || undefined },
  );
}

// ─── Match offers (a sponsor matches small pledges) ──────────────────────────────────────────
// Each offer waits for you: accepting (your passkey) shows it on the board and makes it match items
// that ship from now on, charged per item only on pledges actually collected. Private to you.

const POOL_WORDS = {
  pending: 'card checkout not finished',
  offered: 'waiting for you',
  active: 'live',
  ended: 'ended',
  withdrawn: 'withdrawn',
  declined: 'declined',
  canceled: 'canceled',
};

function matchOffersPanel(ctx, rows, byId, go) {
  const refresh = () => ctx.go(location.hash);
  const line = (r) => {
    const it = r.feature_id ? byId.get(r.feature_id) : null;
    const scope = r.feature_id ? el('a', { href: go(r.feature_id) }, [it && it.number ? '#' + it.number + ' ' : '', it ? textOf(it.title) : 'an item']) : 'every item of the project';
    const kids = [
      el('div', { class: 'item-line' }, [
        el('span', { class: 'what' }, [el('strong', { class: 'money-t', text: usd(r.ratio_pct) + ' per $1, up to ' + usd(r.per_pledge_cap_cents) + ' each, ' + usd(r.cap_cents) + ' in all ' }), 'on ', scope]),
        el('span', { class: 'st', 'data-s': r.status, text: (POOL_WORDS[r.status] || r.status) + ' · ' + r.collect_by }),
      ]),
      el('div', { class: 'small dim', text: 'used ' + usd(r.used_cents) + ' · pledges started by the end of ' + day(r.ends_at) + ' (UTC)' + (r.email ? ' · ' + r.email : '') + (r.email_check ? ' · ' + r.email_check.replace(/_/g, ' ') : '') }),
    ];
    if (r.legal_name) kids.push(el('div', { class: 'small' }, [el('span', { class: 'dim', text: 'written by the sponsor: ' }), r.legal_name + (r.po_number ? ' · PO ' + r.po_number : '')]));
    if (r.recognition_text) kids.push(el('div', { class: 'small' }, [el('span', { class: 'dim', text: 'the sponsor asked to be named as: ' }), el('span', { class: 'stranger', text: r.recognition_text }), r.recognition_approved ? el('span', { class: 'dim', text: ' · you approved “' + r.recognition_approved + '”' }) : null]));
    if (r.matches.length) kids.push(el('div', { class: 'small', text: 'Matches: ' + r.matches.map((m) => usd(m.amount_cents) + ' ' + (m.status === 'unpaid' ? 'NOT PAID by the sponsor' : m.status) + (m.last_error ? ' (' + m.last_error + ')' : '')).join(' · ') }));
    for (const m of r.matches.filter((x) => x.stuck)) {
      kids.push(el('div', { class: 'actions' }, [
        el('span', { class: 'small error-text', text: 'A ' + usd(m.amount_cents) + ' match invoice is stuck at the provider. ' }),
        btn('Try again (passkey)', () => op('pledges.resolveStuck', { id: m.id, action: 'retry' }).then((j) => report(j, 'Tried again.')).then(refresh), 'small'),
        btn('Release (passkey)', () => op('pledges.resolveStuck', { id: m.id, action: 'release' }).then((j) => report(j, 'Released.')).then(refresh), 'small'),
      ]));
    }
    // Held up for good by a payment method that is switched off here: your decision, never automatic.
    for (const h of r.held_up) {
      const on = byId.get(h.feature_id);
      kids.push(el('div', { class: 'actions' }, [
        el('span', { class: 'small error-text' }, ['The match on ', el('a', { href: go(h.feature_id) }, [on && on.number ? '#' + on.number + ' ' : '', on ? textOf(on.title) : 'an item']), ' waits for ' + count(h.pledges, 'pledge') + ' that can’t be charged: the payment method is switched off on this server. Switch it on again, or settle without. ']),
        btn('Settle without ' + (h.pledges === 1 ? 'it' : 'them') + ' (passkey)', () => op('pools.settleWithout', { id: r.id, item: h.feature_id }).then((j) => report(j, 'Settled.')).then(refresh), 'small'),
      ]));
    }
    // Not something to settle without: that charge may have gone through.
    for (const h of r.waiting_on_charge) {
      const on = byId.get(h.feature_id);
      kids.push(el('div', { class: 'small error-text', 'data-waiting-on-charge': h.feature_id }, ['The match on ', el('a', { href: go(h.feature_id) }, [on && on.number ? '#' + on.number + ' ' : '', on ? textOf(on.title) : 'an item']), ' waits for ' + count(h.pledges, 'pledge') + ' whose charge had started when the payment method was switched off on this server. The money may already have been collected, so the match can’t be settled without ' + (h.pledges === 1 ? 'it' : 'them') + '. Switch that payment method on again: the next sweep asks the provider what happened, and the match follows.']));
    }
    // A match on a pledge later refunded, a card that couldn't be let go: shown, never silent.
    for (const x of r.reversed) kids.push(el('div', { class: 'small error-text', text: 'A match covered pledge ' + x.pledge_id + ', since refunded or disputed: the sponsor paid ' + usd(x.matched_cents) + ' for it.' }));
    if (r.last_error && /^release_error/.test(r.last_error)) kids.push(el('div', { class: 'small error-text', text: r.last_error }));
    if (r.status === 'offered') {
      // The name on the board is yours: never pre-filled with the sponsor's wording.
      const name = r.recognition_text ? el('input', { type: 'text', maxlength: '60', value: '', placeholder: 'empty: "a sponsor"', 'aria-label': 'Sponsor name, in your words' }) : null;
      kids.push(
        el('div', { class: 'actions' }, [
          name ? el('label', { class: 'small' }, ['Sponsor name, in your words ', name]) : null,
          name ? btn('Use their wording', () => (name.value = r.recognition_text || ''), 'small') : null,
          btn('Accept (passkey)', () => op('pools.accept', { id: r.id, ...(name && name.value.trim() ? { recognition: name.value.trim() } : {}) }).then((j) => report(j, 'Accepted.')).then(refresh), 'primary small'),
          btn('Decline', () => op('pools.decline', { id: r.id }).then((j) => report(j, 'Declined.')).then(refresh), 'small'),
        ]),
      );
    }
    if (r.status === 'active') kids.push(el('div', { class: 'actions' }, [btn('Stop this match', () => op('pools.end', { id: r.id }).then((j) => report(j, 'Stopped.')).then(refresh), 'small')]));
    return el('li', { 'data-pool': r.id }, kids);
  };
  const waiting = rows.filter((r) => r.status === 'offered').length;
  return panel(
    'Match offers',
    rows.length
      ? [
          el('p', { class: 'muted small', text: 'Sponsors offer to match small pledges. Nothing shows on your board until you accept an offer. A match is charged (or invoiced) per item, after it ships and its pledges are collected, and only on what was collected. These details are private to you.' }),
          el('ul', { class: 'list' }, rows.map(line)),
        ]
      : [empty(['No match offers yet.', 'With matching on (Settings, Funding), a sponsor can offer to match small pledges on an item or the whole project. Each offer waits here for you.'])],
    { count: waiting || undefined },
  );
}
