// Settings, one tab at a time (project, github, voting, funding, support, look, history; see
// "Tabs" below): real form controls with the ranges the server enforces. Each save is the same registry op as before (voting.update, funding.update,
// support.update, display.update), so it goes through the same approval: money and the vote
// guards wait for the passkey. "View as JSON" keeps the raw config one click away.
import { $, agentHint, ago, btn, count, day, el, labelChip, mount, op, panel, PERM_NAMES, plainText, report, result, toast } from './lib.js';
import { trustBadge, vouchBox } from './trust.js';

const get = (o, path) => path.split('.').reduce((v, k) => (v == null ? v : v[k]), o);
function set(o, path, value) {
  const ks = path.split('.');
  let t = o;
  for (const k of ks.slice(0, -1)) t = t[k] = Object.assign({}, t[k]);
  t[ks[ks.length - 1]] = value;
}

let uid = 0;
/** One field: a real control, its label, and the range in words. Returns { node, read }. */
function field(f, value) {
  const id = 'st-' + ++uid;
  const help = f.help ? el('span', { class: 'help', id: id + '-h', text: f.help }) : null;
  const describedBy = f.help ? id + '-h' : undefined;
  if (f.kind === 'toggle') {
    const box = el('input', { type: 'checkbox', id, 'aria-describedby': describedBy });
    box.checked = Boolean(value);
    return { node: el('div', { class: 'check-field' }, [box, el('label', { class: 'label', for: id, text: f.label }), help]), read: () => box.checked };
  }
  if (f.kind === 'select') {
    const s = el('select', { id, 'aria-describedby': describedBy }, f.options.map(([v, label]) => el('option', { value: v, text: label })));
    if (!f.options.some(([v]) => v === value)) s.appendChild(el('option', { value, text: String(value) }));
    s.value = value;
    return { node: el('div', { class: 'field' }, [el('label', { class: 'label', for: id, text: f.label }), s, help]), read: () => s.value };
  }
  if (f.kind === 'text' || f.kind === 'area' || f.kind === 'lines') {
    const i = f.kind === 'text' ? el('input', { id, maxlength: f.max, 'aria-describedby': describedBy, placeholder: f.placeholder }) : el('textarea', { id, rows: '3', maxlength: f.max, 'aria-describedby': describedBy, placeholder: f.placeholder });
    i.value = f.kind === 'lines' ? (value || []).join('\n') : value ?? '';
    return {
      node: el('div', { class: 'field' }, [el('label', { class: 'label', for: id, text: f.label }), i, help]),
      read: () => (f.kind === 'lines' ? i.value.split(/\s*[\n,]\s*/).filter(Boolean) : f.nullIfEmpty && !i.value.trim() ? null : i.value.trim()),
    };
  }
  if (f.kind === 'checks') {
    const boxes = f.options.map(([v, label]) => {
      const b = el('input', { type: 'checkbox', id: id + v, value: v });
      b.checked = (value || []).includes(v);
      return [b, el('label', { for: id + v, text: label })];
    });
    return {
      node: el('fieldset', { class: 'field', 'aria-describedby': describedBy }, [el('legend', { class: 'label', text: f.label }), el('div', { class: 'row' }, boxes.flat()), help]),
      read: () => boxes.filter(([b]) => b.checked).map(([b]) => b.value),
    };
  }
  if (f.kind === 'color') {
    const on = el('input', { type: 'checkbox', id: id + '-on' });
    const c = el('input', { type: 'color', id, 'aria-label': f.label + ' colour' });
    on.checked = value != null;
    c.value = value || '#3d5afe';
    c.disabled = !on.checked;
    on.addEventListener('change', () => (c.disabled = !on.checked));
    return { node: el('div', { class: 'field' }, [el('span', { class: 'label', text: f.label }), el('div', { class: 'row' }, [on, el('label', { for: id + '-on', text: 'Custom' }), c]), help]), read: () => (on.checked ? c.value : null) };
  }
  if (f.kind === 'dollarlist') {
    // A few whole-dollar amounts ("10, 25, 50"), stored in cents. null = Upfund's suggestions, shown
    // as such; left as shown, it stays null. Empty = none. The server checks them against the bounds.
    const i = el('input', { id, inputmode: 'numeric', autocomplete: 'off', 'aria-describedby': describedBy, placeholder: 'none' });
    const shown = (value == null ? f.suggested : value).map((c) => String(c / 100)).join(', ');
    i.value = shown;
    return {
      node: el('div', { class: 'field' }, [el('label', { class: 'label', for: id, text: f.label }), el('div', { class: 'pre' }, [el('span', { text: '$' }), i]), help]),
      read: () => {
        if (value == null && i.value.trim() === shown) return null;
        const words = i.value.split(/[\s,]+/).map((w) => w.replace(/^\$/, '')).filter(Boolean);
        return words.map((w) => Math.round(Number(w) * 100));
      },
    };
  }
  // Numbers: int, dollars (stored in cents), and "off"/"default" when nullable.
  const scale = f.kind === 'dollars' ? 100 : 1;
  const n = el('input', { type: 'number', id, class: 'num', min: f.min, max: f.max, step: '1', required: true, inputmode: 'numeric', 'aria-describedby': describedBy });
  n.value = value == null ? String(f.nullDefault ?? f.min ?? 0) : String(value / scale);
  let off = null;
  const parts = [f.kind === 'dollars' ? el('div', { class: 'pre' }, [el('span', { text: '$' }), n]) : n];
  if (f.nullable) {
    off = el('input', { type: 'checkbox', id: id + '-off' });
    off.checked = value == null;
    n.disabled = off.checked;
    off.addEventListener('change', () => (n.disabled = off.checked));
    parts.push(off, el('label', { for: id + '-off', text: f.nullable }));
  }
  return {
    node: el('div', { class: 'field' }, [el('label', { class: 'label', for: id, text: f.label }), el('div', { class: 'row' }, parts), help]),
    read: () => (off && off.checked ? null : Math.round(Number(n.value) * scale)),
  };
}

const SECTIONS = [
  {
    key: 'voting',
    title: 'Voting',
    op: 'voting.update',
    passkey: true,
    lede: 'What counts as a vote, and when a request reaches you. The guards decide what counts, so a change waits for your passkey.',
    fixed: (c) => 'Voters are recognised by their ' + c.identity.join(', ') + ' with a ' + c.proofs.map((p) => (p === 'pow' ? 'proof-of-work' : p)).join(', ') + ' check (the only kinds in this version).',
    fields: [
      { path: 'promoteAtVotes', kind: 'int', min: 1, nullable: 'Off', nullDefault: 10, label: 'Votes before a request reaches you', help: 'Counted votes at which a community request is flagged for your review. Any whole number from 1.' },
      { path: 'autoPromote', kind: 'toggle', label: 'Promote automatically at that number', help: 'Off by default: votes are not tied to real identities yet, so with it off you review each request first.' },
      { path: 'maxAutoPromotionsPerWeek', kind: 'int', min: 0, label: 'Automatic promotions per week, at most', help: '0 or more.' },
      { path: 'graceVotesPerProfile', kind: 'int', min: 1, label: 'Votes per network and browser before the rest are held', help: 'Repeats past this (for example from private windows) wait in your inbox. 1 or more; default 2.' },
      { path: 'networkCap', kind: 'int', min: 1, nullable: 'Automatic', nullDefault: 3, label: 'Counted votes one network can give one request', help: 'Automatic is one more than the number above.' },
      { path: 'bandVotesThreshold', kind: 'int', min: 1, label: 'Votes for a roadmap item to rank as wanted', help: '1 or more; default 3.' },
      { path: 'archiveAfterDays', kind: 'int', min: 1, label: 'Archive quiet items after (days)', help: 'Items with no votes and no money leave the public lists after this many days.' },
      { path: 'publicCount.show', kind: 'checks', options: [['interest', 'interest'], ['votes', 'counted votes']], label: 'Numbers shown publicly', help: 'Showing counted votes beside interest tells an attacker how many of theirs were held.' },
      { path: 'publicCount.refresh', kind: 'select', options: [['5m', 'every 5 minutes'], ['15m', 'every 15 minutes'], ['1h', 'every hour'], ['6h', 'every 6 hours'], ['1d', 'every day']], label: 'Refresh public numbers', help: 'Batching hides the effect of any one vote.' },
      { path: 'publicCount.round', kind: 'int', min: 0, label: 'Round public numbers to', help: '0 shows exact numbers.' },
      { path: 'publicCount.labels.interest', kind: 'text', max: '40', label: 'Word for interest' },
      { path: 'publicCount.labels.votes', kind: 'text', max: '40', label: 'Word for votes' },
      {
        path: 'githubReactions',
        kind: 'select',
        options: [['separate', 'Show them on their own (“👍 on GitHub”)'], ['counted', 'Count them as votes'], ['hidden', 'Don’t show them']],
        label: '👍 on synced GitHub issues',
        help: 'Counting them changes the ranking and the promotion threshold, but a GitHub 👍 can’t be told apart from the same person’s Upfund vote: one person can count twice.',
      },
      {
        path: 'agentVotesCount',
        kind: 'toggle',
        label: 'Count votes from agents toward the threshold',
        help: 'Off by default. Agents that say they are agents are always counted apart and shown as “+N from agents”; on, their counted votes also rank requests and can flag them for your review.',
      },
    ],
  },
  {
    key: 'funding',
    title: 'Funding',
    op: 'funding.update',
    passkey: true,
    lede: 'How pledges work on this project. Money settings wait for your passkey, and items already priced keep the terms their funders agreed to.',
    fixed: () => 'Charging for an item shipped after its deadline stays off until the consent wording covers it.',
    fields: [
      { path: 'mode', kind: 'select', options: [['none', 'Off'], ['support', 'Support link only'], ['pledges', 'Pledges on ship'], ['both', 'Pledges and a support link']], label: 'Funding', help: 'To take pledges, connect Stripe first: account menu, Payments.' },
      { path: 'defaultDeadlineDays', kind: 'int', min: 14, max: 365, label: 'Default deadline (days)', help: '14 to 365. Past the deadline, every pledge is released.' },
      { path: 'allowPerItemDeadline', kind: 'toggle', label: 'Let me set a deadline per item' },
      { path: 'shipUndoMinutes', kind: 'int', min: 0, max: 1440, label: 'Undo window after shipping (minutes)', help: '0 to 1440. Charges wait this long, so a wrong ship can be taken back.' },
      { path: 'payLinkDays', kind: 'int', min: 3, max: 30, label: 'Pay link lasts (days)', help: '3 to 30. When a charge fails, the funder gets a link to pay.' },
      { path: 'funderCancel', kind: 'select', options: [['before_charge', 'Funders may cancel until they are charged'], ['never', 'Pledges cannot be canceled']], label: 'Canceling' },
      { path: 'deadlineExtension', kind: 'select', options: [['keep_and_notify', 'Keep pledges and tell funders (they may cancel)'], ['release_all', 'Release every pledge'], ['forbid', 'Deadlines cannot be extended']], label: 'When you extend a deadline' },
      { path: 'goalAllOrNothing', kind: 'toggle', label: 'All or nothing', help: 'Charge only if the price is covered when you ship, by card pledges and the company promises you accepted together. Items already priced keep the rule they were priced under.' },
      { path: 'minimumPledgeCents', kind: 'dollars', min: 1, max: 10000, label: 'Smallest pledge', help: '$1 to $10,000.' },
      { path: 'maximumPledgeCents', kind: 'dollars', min: 1, max: 100000, label: 'Largest pledge', help: 'Up to $100,000, and at least the smallest.' },
      { path: 'companyPledges', kind: 'toggle', label: 'Companies may pledge by invoice', help: 'No card: a company promises to pay an invoice if the item ships. You accept each promise with your passkey before it shows; it is invoiced from your Stripe account after the undo window. Needs Stripe.' },
      { path: 'companyMinimumCents', kind: 'dollars', min: 1, max: 100000, label: 'Smallest company promise', help: '$1 to $100,000.' },
      { path: 'companyMaximumCents', kind: 'dollars', min: 1, max: 100000, label: 'Largest company promise', help: 'Up to $100,000, and at least the smallest.' },
      { path: 'invoiceDueDays', kind: 'int', min: 7, max: 90, label: 'Company invoices due after (days)', help: '7 to 90.' },
      { path: 'invoiceGraceDays', kind: 'int', min: 0, max: 180, label: 'Shown unpaid after the due date (days)', help: '0 to 180. The invoice stays open; a late payment still counts.' },
      { path: 'matching', kind: 'toggle', label: 'Sponsors may offer a match', help: 'A sponsor offers to match small pledges (by card, or by invoice). You accept each offer with your passkey before it shows. It is charged per item, after the item ships and its pledges are collected, and only on what was collected. Needs Stripe.' },
      { path: 'matchMinimumCents', kind: 'dollars', min: 1, max: 100000, label: 'Smallest match offer (its cap)', help: '$1 to $100,000.' },
      { path: 'matchMaximumCents', kind: 'dollars', min: 1, max: 100000, label: 'Largest match offer (its cap)', help: 'Up to $100,000, and at least the smallest.' },
      {
        path: 'pledgePresetsCents',
        kind: 'dollarlist',
        suggested: [1000, 2500, 5000],
        label: 'One-click amounts',
        help: 'Up to 4 whole-dollar amounts, smallest first, between your smallest and largest pledge, like 10, 25, 50. They sit beside the amount box; the middle one is filled in and used for “split the price”. Empty shows none.',
      },
    ],
  },
  {
    key: 'support',
    title: 'Support link',
    op: 'support.update',
    passkey: true,
    whole: true,
    lede: 'Where the “Support” button on your board sends people. It routes money, so a change waits for your passkey.',
    fields: [
      { path: 'provider', kind: 'select', options: [['none', 'No support link'], ['github-sponsors', 'GitHub Sponsors'], ['open-collective', 'Open Collective'], ['url', 'Another https page']], label: 'Send people to' },
      { path: 'url', kind: 'text', max: '500', nullIfEmpty: true, placeholder: 'https://github.com/sponsors/you', label: 'Address', help: 'GitHub Sponsors: https://github.com/sponsors/<name>. Open Collective: https://opencollective.com/<name>.' },
    ],
  },
  {
    key: 'display',
    title: 'Public words and look',
    op: 'display.update',
    passkey: false,
    lede: 'What your public board says and how it looks. Your own change saves at once; an agent’s waits for your click.',
    fields: [
      { path: 'buildNotes', kind: 'area', max: '4000', label: 'How to build here (for contributors)', help: 'Added to the end of every brief: how to run the tests, the style you want, what to avoid. Public, and read by contributors’ agents. Up to 4,000 characters.' },
      { path: 'scope', kind: 'area', max: '300', label: 'One line above the request form', help: 'What the project is, and what it does not plan to do. Up to 300 characters.' },
      { path: 'theme.accent', kind: 'color', label: 'Accent colour', help: 'Buttons and progress bars on the public board and README card.' },
      { path: 'theme.radius', kind: 'int', min: 0, max: 32, nullable: 'Default', nullDefault: 12, label: 'Corner radius (px)', help: '0 to 32.' },
      { path: 'duplicates.suggest', kind: 'toggle', label: 'Suggest similar requests while someone types' },
      { path: 'duplicates.askDifference', kind: 'toggle', label: 'Ask “how is yours different?” when they post anyway' },
      { path: 'duplicates.rememberDeclinedDays', kind: 'int', min: 1, label: 'Remember a declined suggestion for (days)', help: '1 or more.' },
      { path: 'embed.frameAncestors', kind: 'lines', max: '2000', label: 'Sites that may embed the board in an iframe', help: 'One origin per line, like https://example.com, or * for any site.' },
    ],
  },
];

/**
 * The project itself: its name, one line and links (projects.update), and archiving
 * (projects.archive / projects.restore). The slug is the public link, so it is shown, not edited.
 */
/** What GitHub last said about the repo link (security L8): public only when GitHub confirmed it. */
const VISIBILITY = {
  public: 'Public on GitHub',
  private: 'Private on GitHub: its name and link are on your public board because you ticked the box',
  unknown: 'GitHub doesn’t show it publicly (private, missing, or it couldn’t be checked): linked with your tick',
  not_github: 'Not a GitHub repo: not checked',
};

function projectPanel(ctx, gh, watch) {
  const p = ctx.project;
  const seen = gh && Array.isArray(gh.projects) ? gh.projects.find((x) => x.project === p.slug) : null;
  const slug = p.slug;
  const input = (id, value, attrs) => {
    const i = el('input', Object.assign({ id, autocomplete: 'off' }, attrs));
    i.value = value || '';
    return i;
  };
  const name = input('pj-name', p.name, { maxlength: '80', required: true });
  const tagline = input('pj-tagline', p.tagline, { maxlength: '200', placeholder: 'What it is, in one line' });
  const repo = input('pj-repo', p.repo_url, { type: 'url', maxlength: '300', placeholder: 'https://github.com/you/' + slug });
  const site = input('pj-site', p.site_url, { type: 'url', maxlength: '300', placeholder: 'https://' + slug + '.dev' });
  const visibility = el('span', { class: 'help', id: 'pj-repo-visibility' }, seen && seen.visibility ? [VISIBILITY[seen.visibility] || seen.visibility, seen.checkedAt ? ' · checked ' + day(seen.checkedAt) : ''] : []);
  const tickBox = el('input', { type: 'checkbox', id: 'pj-private' });
  const tickText = el('label', { class: 'label', for: 'pj-private' });
  const tick = el('div', { class: 'check-field note alert', id: 'pj-private-field', hidden: true }, [tickBox, tickText]);
  repo.addEventListener('input', () => (tick.hidden = true));
  const err = el('p', { class: 'error-text', role: 'alert', hidden: true });
  const fail = (text, f) => {
    err.textContent = text;
    err.hidden = false;
    if (f) f.focus();
  };
  const save = el('button', { type: 'submit', class: 'btn primary', text: 'Save' });
  const form = el('form', { class: 'form wide', 'aria-label': 'Project details', novalidate: true }, [
    el('div', { class: 'settings-grid' }, [
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'pj-name', text: 'Name' }), name, el('span', { class: 'help', text: 'Shown at the top of the public board.' })]),
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'pj-tagline', text: 'One-line description' }), tagline, el('span', { class: 'help', text: 'Under the name on the board. Up to 200 characters.' })]),
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'pj-repo', text: 'Repository' }), repo, visibility]),
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'pj-site', text: 'Website' }), site, el('span', { class: 'help', text: 'Both appear as links on the public board. Empty removes one.' })]),
    ]),
    el('p', { class: 'fixed', id: 'pj-slug' }, ['Address: ', el('code', { text: location.origin + '/p/' + slug }), '. It stays fixed: it is the link people already share, and their votes and pledges hang off it.']),
    tick,
    err,
    el('div', { class: 'row' }, [save]),
  ]);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.hidden = true;
    const next = { project: slug };
    if (!name.value.trim()) return fail('Give the project a name.', name);
    if (name.value.trim() !== p.name) next.name = name.value.trim();
    if (tagline.value.trim() !== (p.tagline || '')) next.tagline = tagline.value.trim() || null;
    for (const [k, f, was] of [['repoUrl', repo, p.repo_url], ['siteUrl', site, p.site_url]]) {
      const v = f.value.trim();
      if (v && !/^https?:\/\/\S+$/.test(v)) return fail('Links start with https:// (or http://).', f);
      if (v !== (was || '')) next[k] = v || null;
    }
    if (Object.keys(next).length === 1) return toast('Nothing changed.');
    if (!tick.hidden) {
      if (!tickBox.checked) return fail('Tick the box to link that repo anyway, or change the link.', tickBox);
      next.confirmPrivate = true;
    }
    save.disabled = true;
    const j = await op('projects.update', next);
    save.disabled = false;
    if (j.error === 'private_repo_needs_confirm') {
      tickText.textContent = (j.wording || 'GitHub doesn’t show this repo publicly.') + ' I understand: link it anyway.';
      tickBox.checked = false;
      tick.hidden = false;
      return fail('GitHub didn’t confirm that repo is public: tick the box to link it anyway, or change the link.', tickBox);
    }
    report(j, 'Saved. The board shows it now.');
    if (j.status === 'done') {
      await ctx.reloadProjects();
      ctx.go(location.hash);
    }
  });

  const archived = Boolean(p.archived_at);
  const archiveBox = el('div', { class: 'archive' });
  const paintArchive = () => {
    if (archived) {
      archiveBox.replaceChildren(
        el('p', { class: 'note' }, ['Archived ' + day(p.archived_at) + '. It is off your project list, and its public board says it is archived and takes no new requests, votes or pledges.']),
        el('div', { class: 'row' }, [
          btn('Restore this project', async () => {
            const j = report(await op('projects.restore', { project: slug }), 'Restored. Its board is open again.');
            if (j.status === 'done') {
              await ctx.reloadProjects();
              ctx.go(location.hash);
            }
          }),
        ]),
      );
      return;
    }
    const ask = btn('Archive this project…', () => {
      archiveBox.replaceChildren(
        el('p', { class: 'note alert' }, [
          'Archive ' + p.name + '? It leaves your project list; its public board stays readable, says it is archived, and takes no new requests, votes or pledges. You can restore it any time. Archiving is refused while any pledge is live.',
        ]),
        el('div', { class: 'row' }, [
          btn('Archive it', async () => {
            const j = report(await op('projects.archive', { project: slug }), 'Archived. Restore it from here, or from "show archived" in the project list.');
            if (j.status === 'done') {
              await ctx.reloadProjects();
              ctx.go(location.hash);
            } else paintArchive();
          }, 'danger'),
          btn('Keep it', paintArchive, 'ghost'),
        ]),
      );
    }, 'danger');
    archiveBox.replaceChildren(el('p', { class: 'muted small', text: 'Done with it? Archiving hides it from your list and closes its board to anything new. Nothing is deleted.' }), el('div', { class: 'row' }, [ask]));
  };
  paintArchive();
  if (watch) watch(form, () => [name, tagline, repo, site].map((i) => i.value).join('\n'));

  return panel('Project', [
    el('p', { class: 'muted small', text: 'What the public board shows about the project. Your own edit saves at once; an agent’s waits for your click.' }),
    form,
    el('h3', { class: 'sub', text: archived ? 'Archived' : 'Archive' }),
    archiveBox,
    agentHint(['projects.update', archived ? 'projects.restore' : 'projects.archive'], { project: slug }),
  ], { id: 'set-project' });
}

/** Connected to GitHub, or how to connect (github.status / github.disconnect; connecting is its own page). */
function githubPanel(ctx, s, sync, watch) {
  if (!s) return panel('GitHub', [el('p', { class: 'muted small', text: 'Could not read the GitHub connection.' })], { id: 'set-github' });
  const hint = agentHint(['github.status', 'github.connect', 'github.installed', 'github.configure', 'github.sync', 'github.issues'], { project: ctx.project.slug });
  if (!s.connected) {
    return panel(
      'GitHub',
      [
        el('p', { text: 'Not connected. Connecting creates a GitHub App you own and lets you pick the repos it sees.' }),
        el('ul', { class: 'list small' }, [
          el('li', {}, [el('strong', { text: 'Repos: ' }), 'New project → From GitHub also lists those repos, private ones included (each needs your tick to import).']),
          el('li', {}, [el('strong', { text: 'Issue sync: ' }), 'issues you label upfund become requests; one status comment per issue; closed issues become proposals you approve; a neutral check on pull requests. Never your code, never money.']),
          el('li', {}, [
            el('strong', { text: 'Webhooks: ' }),
            s.canConnect.webhook.public
              ? 'GitHub will reach this server at ' + s.canConnect.webhook.url + '.'
              : 'GitHub can’t reach a local server. It works without them for now; for webhooks, run a tunnel (e.g. cloudflared) and set UPFUND_WEBHOOK_URL to its https address before connecting.',
          ]),
        ]),
        el('p', {}, [el('a', { class: 'btn primary', id: 'connect-github', href: '/admin/connect/github', text: 'Connect GitHub →' })]),
        hint,
      ],
      { id: 'set-github' },
    );
  }
  const i = s.installation;
  const box = el('div', { class: 'disconnect' });
  const paint = () =>
    box.replaceChildren(
      btn('Disconnect…', () =>
        box.replaceChildren(
          el('p', { class: 'note alert', text: 'Disconnect GitHub? Upfund forgets the App and its keys; your projects stay as they are. The App stays on GitHub until you delete it there.' }),
          el('div', { class: 'row' }, [
            btn('Disconnect', async () => {
              const j = report(await op('github.disconnect', {}), 'Disconnected.');
              if (j.status === 'done') {
                toast(['Disconnected. To delete the App on GitHub too: ', el('a', { href: j.result.deleteOnGitHub, target: '_blank', rel: 'noopener', text: 'its settings page' }), ' → Advanced → Delete GitHub App.']);
                ctx.go(location.hash);
              }
            }, 'danger'),
            btn('Keep it', paint, 'ghost'),
          ]),
        ),
      'danger'),
    );
  paint();
  return panel(
    'GitHub',
    [
      el('p', { class: 'gh-status' }, [el('span', { class: 'money-t', text: '● Connected to GitHub' }), ' · the App ', el('strong', { text: s.app.name }), ' on ', el('strong', { text: s.app.owner })]),
      i
        ? el('p', { class: 'small' }, [
            'Installed on ' + i.account + (i.repos === null ? '' : ': ' + i.repos + ' repo' + (i.repos === 1 ? '' : 's') + (i.privateRepos ? ' (' + i.privateRepos + ' private)' : '')) + '.',
            i.suspended ? el('span', { class: 'error-text', text: ' Suspended on GitHub.' }) : null,
          ])
        : el('p', { class: 'note alert' }, ['Created but not installed. ', el('a', { href: s.installUrl, text: 'Pick repos on GitHub →' })]),
      permissionsBox(s),
      i ? syncBox(ctx, s, sync, watch) : null,
      el('p', { class: 'small muted' }, ['Webhooks: ', s.app.webhookUrl ? el('code', { text: s.app.webhookUrl }) : 'off (GitHub couldn’t reach this server when it was connected). Upfund asks GitHub every 5 minutes instead, and when you press Sync now.']),
      el('div', { class: 'row' }, [el('a', { class: 'btn', href: s.app.settingsUrl, target: '_blank', rel: 'noopener', text: 'Manage on GitHub ↗' }), el('a', { class: 'btn', href: '#/new', text: 'Start a project from a repo' })]),
      el('h3', { class: 'sub', text: 'Disconnect' }),
      box,
      hint,
    ],
    { id: 'set-github' },
  );
}

const level = (v) => (v === 'write' ? 'read and write' : v === 'read' ? 'read' : v || 'none');

/** Each permission: what it is for, and whether GitHub has it for this App (and this installation). */
function permissionsBox(s) {
  const a = s.access;
  if (!a) return null;
  const rows = a.list.map((p) =>
    el('li', { 'data-perm': p.name }, [
      el('div', { class: 'perm-head' }, [
        el('strong', { text: (PERM_NAMES[p.name] || p.name) + ': ' + level(p.want) }),
        el('span', { class: 'small ' + (p.ok ? 'money-t' : 'error-text'), text: p.ok ? '✓ granted' : p.app && p.app === p.want ? 'waiting for you to accept' : 'not granted yet' }),
      ]),
      el('p', { class: 'small muted', text: p.why }),
    ]),
  );
  const action = a.appNeedsUpdate
    ? el('div', { class: 'note alert', id: 'gh-perm-update' }, [
        el('p', { text: 'This App was made before issue sync. Give it the permissions below on GitHub (Permissions & events' + (a.eventsMissing.length ? ', and subscribe to the ' + a.eventsMissing.join(' and ') + ' events' : '') + '), save, then accept them for the installation.' }),
        el('p', {}, [el('a', { class: 'btn primary', href: a.updateUrl, target: '_blank', rel: 'noopener', text: 'Update permissions on GitHub ↗' })]),
      ])
    : a.installationNeedsAccept
      ? el('div', { class: 'note alert', id: 'gh-perm-accept' }, [
          el('p', { text: 'The App has new permissions. GitHub waits for you to accept them for your account before Upfund can use them.' }),
          a.acceptUrl ? el('p', {}, [el('a', { class: 'btn primary', href: a.acceptUrl, target: '_blank', rel: 'noopener', text: 'Review and accept on GitHub ↗' })]) : null,
        ])
      : null;
  return el('div', { class: 'gh-perms' }, [
    el('h3', { class: 'sub', text: 'What the App may do, and why' }),
    action,
    el('ul', { class: 'perm-list', id: 'gh-perms' }, rows),
    el('p', { class: 'small muted', text: a.never + ' The check run always ends neutral, and nothing on GitHub is ever closed, merged or blocked by Upfund.' + (a.checkedAt ? ' Checked ' + ago(a.checkedAt) + '.' : '') }),
  ]);
}

/** This project's issue sync: on or off, what it writes, what's synced, what's waiting, and Sync now. */
function syncBox(ctx, s, g, watch) {
  const slug = ctx.project.slug;
  const sy = g && g.sync;
  const wrap = el('div', { class: 'gh-sync', id: 'gh-sync' }, [el('h3', { class: 'sub', text: 'Issue sync for ' + ctx.project.name })]);
  const reload = () => ctx.go(location.hash);
  const repo = ctx.project.repo_url;
  if (!sy || !sy.settings.sync) {
    wrap.append(
      el('p', { class: 'small', text: repo ? 'Off. Turning it on reads the issues labelled upfund in ' + (sy ? sy.repo : repo.replace(/^https:\/\/github\.com\//, '')) + ' onto this board as community requests (held and checked like any request), posts one status comment per synced issue (numbers and a link, never the request’s words) and keeps a “Roadmap & funding” issue.' : 'Set this project’s repository (Settings → Project) to a GitHub repo the App is installed on, then turn sync on.' }),
      repo
        ? el('div', { class: 'row' }, [
            btn('Turn on issue sync', async () => {
              const j = report(await op('github.configure', { project: slug, sync: true }), 'Issue sync is on.');
              if (j.status === 'done') reload();
            }, 'primary', { id: 'gh-sync-on' }),
          ])
        : null,
    );
    return wrap;
  }
  const st = sy.settings;
  const o = g.outbox;
  const facts = [
    ['Repository', [el('a', { href: 'https://github.com/' + sy.repo, target: '_blank', rel: 'noopener', text: sy.repo + ' ↗' }), ' ', sy.private ? el('span', { class: 'flag hot', text: 'private: each issue waits for your confirm before it goes on the board' }) : null]],
    ['Last synced', sy.lastSyncedAt ? ago(sy.lastSyncedAt) + (sy.lastWebhookAt ? ' · last webhook ' + ago(sy.lastWebhookAt) : '') : 'not yet'],
    ['Synced', sy.issues.imported + ' labelled issue' + (sy.issues.imported === 1 ? '' : 's') + ' on the board, ' + sy.issues.published + ' opened by you from the board, ' + sy.issues.statusComments + ' status comment' + (sy.issues.statusComments === 1 ? '' : 's') + (sy.issues.unlabelled ? ', ' + sy.issues.unlabelled + ' unlabelled (off the board)' : '')],
    ['Waiting', o.pending + ' write' + (o.pending === 1 ? '' : 's') + ' queued' + (o.nextAt && o.pending ? ' (next ' + (Date.parse(o.nextAt) > Date.now() ? 'at ' + new Date(o.nextAt).toLocaleTimeString() : 'now') + ')' : '') + (o.failed ? ', ' + o.failed + ' failed (Sync now retries them)' : '') + (sy.issues.waitingForConfirm ? ', ' + sy.issues.waitingForConfirm + ' private issue' + (sy.issues.waitingForConfirm === 1 ? '' : 's') + ' waiting for your confirm (Board → the item)' : '')],
    ['Roadmap issue', sy.roadmapIssue ? [el('a', { href: sy.roadmapIssue.url, target: '_blank', rel: 'noopener', text: '#' + sy.roadmapIssue.number + ' ↗' }), ' · pin it on GitHub (Pin issue, in its sidebar) so visitors see it first.'] : st.roadmapIssue ? 'queued' : 'off'],
  ];
  // A failed delivery or sync: retrying (and when), or stopped with the error in plain words.
  const rt = sy.retry || { state: 'healthy' };
  const clock = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (rt.state === 'retrying')
    facts.unshift(['Updates', el('span', { class: 'flag hot', id: 'gh-retry', text: count(rt.failures, 'update') + ' failed, retrying (next at ' + clock(rt.nextAt) + ', try ' + rt.attempt + ' of ' + rt.of + ')' + (rt.message ? ': ' + rt.message : '') })]);
  else if (rt.state === 'failed')
    facts.unshift(['Updates', el('span', { class: 'error-text', id: 'gh-retry' }, [count(rt.failures, 'update') + ' failed' + (st.autoRetry ? ', stopped retrying' : '') + ': ', el('button', { type: 'button', class: 'btn small primary', id: 'gh-retry-sync', on: { click: () => $('gh-sync-now').click() } }, ['sync now']), rt.message ? ' ' + rt.message : ''])]);
  if (sy.lastError && sy.lastError !== rt.error) facts.push(['Problem', el('span', { class: 'error-text', text: sy.lastError === 'needs_issues_permission' ? 'The App can’t read issues yet: update and accept its permissions (above).' : sy.lastError })]);
  const dl = el('dl', { class: 'facts small', id: 'gh-sync-facts' }, facts.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', {}, Array.isArray(v) ? v : [v])]));
  const toggle = (id, label, on, help) => {
    const b = el('input', { type: 'checkbox', id });
    b.checked = on;
    return { box: b, node: el('div', { class: 'check-field' }, [b, el('label', { class: 'label', for: id, text: label }), help ? el('span', { class: 'help', text: help }) : null]) };
  };
  const comment = toggle('gh-st-comment', 'One status comment per synced issue', st.statusComment, 'Votes, pledged and deadline, and a link. Edited in place; delete it on GitHub and it stays deleted.');
  const roadmap = toggle('gh-st-roadmap', 'The “Roadmap & funding” issue', st.roadmapIssue, 'Adopted items only, with their numbers. Comments locked.');
  const label = el('input', { id: 'gh-st-label', maxlength: '50', value: st.label });
  const push = toggle('gh-st-push', 'Push labels to GitHub', st.pushLabels, 'A label you (or your agent) add or take off an item here goes onto its synced issue too. Off by default. GitHub’s own labels always come in; upfund labels never move.');
  const claims = toggle('gh-st-claims', 'Contributors can claim items', st.claims, 'Someone comments /upfund claim on an item’s issue, or opens a draft pull request that closes it, and the board says they are building it. Only for items on the roadmap in your words. Off: only you assign people, on the item.');
  const lease = el('input', { id: 'gh-st-lease', type: 'number', min: '1', max: '60', step: '1', required: true, value: String(st.claimLeaseDays) });
  const perItem = el('input', { id: 'gh-st-peritem', type: 'number', min: '1', max: '10', step: '1', required: true, value: String(st.claimsPerItem) });
  const retry = toggle('gh-st-retry', 'Retry automatically when an update fails', st.autoRetry, 'GitHub doesn’t resend a delivery Upfund couldn’t apply, so Upfund re-reads the repo after 1, 5 and 15 minutes, then stops and shows it here.');
  const net = el('select', { id: 'gh-st-net' }, [['15m', 'Every 15 minutes'], ['1h', 'Every hour'], ['off', 'Off (webhooks only)']].map(([v, t]) => el('option', { value: v, text: t })));
  net.value = st.safetyNet;
  const pulls = el('select', { id: 'gh-st-pulls' }, [['off', 'Off'], ['suggest', 'Suggest (only here)'], ['hold', 'Hold (adds the upfund:held label)']].map(([v, t]) => el('option', { value: v, text: t })));
  pulls.value = st.pulls;
  const form = el('form', { class: 'form wide', 'aria-label': 'Issue sync settings' }, [
    el('div', { class: 'settings-grid' }, [
      comment.node,
      roadmap.node,
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'gh-st-label', text: 'Label that puts an issue on the board' }), label, el('span', { class: 'help', text: 'Default upfund. Removing it from an issue takes the request off the board.' })]),
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'gh-st-pulls', text: 'Pull request triage' }), pulls, el('span', { class: 'help', text: 'A neutral check run and at most one label. Never closes, merges or blocks.' })]),
      push.node,
      claims.node,
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'gh-st-lease', text: 'Days a claim lasts' }), lease, el('span', { class: 'help', text: 'New work on the pull request renews it. When it runs out, the item is open again and the issue says so.' })]),
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'gh-st-peritem', text: 'People per item' }), perItem, el('span', { class: 'help', text: 'How many can build the same item at once.' })]),
      retry.node,
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'gh-st-net', text: 'Safety-net check' }), net, el('span', { class: 'help', text: 'While webhooks work, re-read the repo this often in case one was missed. A server GitHub can’t reach checks every 5 minutes regardless.' })]),
    ]),
    el('div', { class: 'row' }, [el('button', { type: 'submit', class: 'btn', text: 'Save' })]),
  ]);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const j = report(await op('github.configure', { project: slug, statusComment: comment.box.checked, roadmapIssue: roadmap.box.checked, label: label.value.trim() || 'upfund', pulls: pulls.value, autoRetry: retry.box.checked, safetyNet: net.value, pushLabels: push.box.checked, claims: claims.box.checked, claimLeaseDays: Number(lease.value), claimsPerItem: Number(perItem.value) }), 'Saved.');
    if (j.status === 'done') reload();
  });
  if (watch) watch(form, () => [comment.box.checked, roadmap.box.checked, label.value, pulls.value, retry.box.checked, net.value, push.box.checked, claims.box.checked, lease.value, perItem.value].join('\n'));
  const list = (g.issues || []).slice(0, 50);
  wrap.append(
    dl,
    el('div', { class: 'row' }, [
      btn('Sync now', async () => {
        const r = await op('github.sync', { project: slug });
        // A pass that failed is still an answer: say so, and the Updates line says what happens next.
        const failed = r.status === 'done' && r.result && r.result.sync && r.result.sync.error;
        const j = report(r, failed ? 'That sync failed; see Updates.' : 'Synced.');
        if (j.status === 'done') reload();
      }, 'primary', { id: 'gh-sync-now' }),
      btn('Turn off', async () => {
        const j = report(await op('github.configure', { project: slug, sync: false }), 'Issue sync is off. Nothing is deleted on GitHub.');
        if (j.status === 'done') reload();
      }, 'ghost'),
    ]),
    form,
    list.length
      ? el('details', { class: 'agent', id: 'gh-issues' }, [
          el('summary', { text: 'Synced issues (' + g.issues.length + ')' }),
          el('ul', { class: 'list small' }, list.map((x) =>
            el('li', {}, [
              el('a', { href: x.url, target: '_blank', rel: 'noopener', text: '#' + x.number + ' ↗' }),
              ' → ',
              x.feature_id ? el('a', { href: '#/' + encodeURIComponent(slug) + '/board/' + encodeURIComponent(x.feature_id), text: 'request #' + (x.item_number || '?') }) : 'nothing',
              ' · ' + (x.direction === 'published' ? 'opened from the board' : 'labelled on GitHub') + ' · ' + x.state + (x.state_reason ? ' (' + x.state_reason.replace('_', ' ') + ')' : '') + (x.labelled ? '' : ' · unlabelled') + (x.plus_ones ? ' · 👍 ' + x.plus_ones : '') + (x.held_reasons.includes('private_repo') ? ' · waiting for your confirm' : '') + (x.comment_state === 'posted' ? ' · status comment' : ''),
            ]))),
        ])
      : null,
  );
  return wrap;
}


// ─── Tabs ─────────────────────────────────────────────────────────────────────────────────────
// One tab at a time, chosen by the address: #/<project>/settings/<tab>. The address is the only
// memory (no storage): back, forward, reload and a shared link all land on the same tab; with no
// tab, or an unknown one, it is Project. A tab with unsaved edits shows a mark, and leaving it (a
// tab, a section, another project, back) asks first, in the page.

/** The tabs in order: [key in the address, label, the config section it edits (if any)]. */
export const TABS = [
  ['project', 'project'],
  ['github', 'github'],
  ['labels', 'labels'],
  ['trust', 'trust'],
  ['voting', 'voting', 'voting'],
  ['funding', 'funding', 'funding'],
  ['support', 'support', 'support'],
  ['look', 'look', 'display'],
  ['history', 'history'],
];
/** The tab a settings address names: rest is what follows /settings/ in the hash. */
export const tabOf = (rest) => (rest && TABS.some(([k]) => k === rest[0]) ? rest[0] : 'project');
export const tabHref = (slug, tab) => '#/' + encodeURIComponent(slug) + '/settings/' + tab;

/** The open tab's unsaved edits: { tab, label } or null. Only the open tab can have any. */
let dirty = null;
let unloadHooked = false;

function setDirty(tab, on) {
  dirty = on ? { tab, label: (TABS.find(([k]) => k === tab) || [tab, tab])[1] } : null;
  const mark = document.getElementById('st-dirty-' + tab);
  if (mark) mark.hidden = !on;
}

/**
 * Watch a tab's edits: `snap` reads what the controls hold now; any difference from what they held
 * when drawn (or when last saved) marks the tab. Returns reset(), for after a save was proposed.
 */
function watcher(tab) {
  return (root, snap) => {
    let base = snap();
    const check = () => setDirty(tab, snap() !== base);
    root.addEventListener('input', check);
    root.addEventListener('change', check);
    return {
      reset: () => {
        base = snap();
        check();
      },
    };
  };
}

/** The in-page "leave without saving?" confirm. Esc or "Stay" keeps editing. */
function askLeave(next, how) {
  let d = document.getElementById('st-leave');
  if (!d) {
    d = el('dialog', { id: 'st-leave', 'aria-labelledby': 'st-leave-h', 'aria-describedby': 'st-leave-t' }, [
      el('h2', { id: 'st-leave-h', text: 'Unsaved changes' }),
      el('p', { id: 'st-leave-t' }),
      el('div', { class: 'row' }, [
        el('button', { type: 'button', class: 'btn primary', id: 'st-leave-stay', text: 'Stay and keep editing' }),
        el('button', { type: 'button', class: 'btn danger', id: 'st-leave-go', text: 'Discard changes and leave' }),
      ]),
    ]);
    document.body.appendChild(d);
    d.querySelector('#st-leave-stay').addEventListener('click', () => d.close());
    d.querySelector('#st-leave-go').addEventListener('click', () => {
      const { next: to, how: way } = d.dataset;
      if (dirty) setDirty(dirty.tab, false);
      d.close();
      // Discarded means gone: the edited form leaves the page now, not when the next render lands.
      // (The next render can be superseded by a quicker navigation, and until one mounts the old,
      // edited controls would still be on screen, under the same ids as the fresh tab's.)
      const main = document.getElementById('main');
      if (main) main.replaceChildren(el('p', { class: 'muted', text: 'Loading…' }));
      // Go where the maintainer was going, the way they were going (back stays back).
      if (way === 'back') history.back();
      else if (way === 'forward') history.forward();
      else location.hash = to;
    });
  }
  d.dataset.next = next;
  d.dataset.how = how;
  d.querySelector('#st-leave-t').textContent = 'Your edits on the ' + (dirty ? dirty.label : '') + ' tab are not saved. Leave and lose them?';
  if (!d.open) d.showModal();
  d.querySelector('#st-leave-stay').focus();
}

/**
 * Held by the dashboard's router, which calls it before every render with the new address and how
 * it was reached (push, back or forward). With unsaved edits it keeps this tab: it undoes the move
 * in history (so back and forward stay honest) and asks. The undo's own arrival is not re-rendered.
 */
function leaveGuard(own) {
  let undoing = false;
  return (next, how) => {
    if (undoing && next === own) {
      undoing = false;
      return false;
    }
    if (!dirty || next === own) return true;
    undoing = true;
    if (how === 'back') history.forward();
    else history.back();
    askLeave(next, how);
    return false;
  };
}

function tabStrip(slug, tab) {
  return el(
    'nav',
    { class: 'tabs st-tabs', 'aria-label': 'Settings' },
    TABS.map(([k, label]) =>
      el('a', { class: 'tab', id: 'st-tab-' + k, href: tabHref(slug, k), 'aria-current': k === tab ? 'page' : undefined }, [
        label,
        el('span', { class: 'dirty-mark', id: 'st-dirty-' + k, title: 'Unsaved changes', hidden: true }, [el('span', { 'aria-hidden': 'true', text: ' ●' }), el('span', { class: 'sr', text: ' (unsaved changes)' })]),
      ]),
    ),
  );
}

/** One config section's panel: its fields, Save, "View as JSON" and the agent line. */
function configPanel(ctx, c, s, watch) {
  const slug = ctx.project.slug;
  const reload = () => ctx.go(location.hash);
  const current = c.config[s.key];
  const fields = s.fields.map((f) => ({ f, ...field(f, get(current, f.path)) }));
  const save = el('button', { type: 'submit', class: 'btn primary', text: s.passkey ? 'Save (needs your passkey)' : 'Save' });
  const form = el('form', { class: 'form wide', 'aria-label': s.title + ' settings' }, [el('div', { class: 'settings-grid' }, fields.map((x) => x.node)), el('div', { class: 'row' }, [save])]);
  const json = el('textarea', { class: 'code', 'aria-label': s.title + ' as JSON', spellcheck: 'false' });
  json.value = JSON.stringify(current, null, 2);
  let tracker = null;
  const propose = async (next) => {
    const changes = Object.fromEntries(Object.entries(next).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(current[k])));
    if (!Object.keys(changes).length) return toast('Nothing changed.');
    const j = s.whole ? await op('support.update', { project: slug, revision: c.revision, support: next }) : s.key === 'voting' ? await op('voting.update', { project: slug, revision: c.revision, changes }) : s.key === 'funding' ? await op('funding.update', { project: slug, revision: c.revision, changes }) : await op('display.update', { project: slug, revision: c.revision, changes });
    report(j, 'Saved.');
    if (j.status === 'done') reload();
    else if (j.status === 'approval_required') {
      // Proposed: the edit is out of this page and waiting for a decision, so it no longer counts as unsaved.
      if (tracker) tracker.reset();
      ctx.refreshBadge();
    }
  };
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const next = JSON.parse(JSON.stringify(current));
    for (const x of fields) set(next, x.f.path, x.read());
    propose(next);
  });
  const raw = el('details', { class: 'agent' }, [
    el('summary', { text: 'View as JSON' }),
    el('p', { class: 'muted small', text: 'The same setting as .upfund/config.json holds it. Edit and propose; it goes through the same approval.' }),
    json,
    el('div', { class: 'actions' }, [
      btn('Propose this JSON', () => {
        let next;
        try {
          next = JSON.parse(json.value);
        } catch (e) {
          return toast('That is not valid JSON: ' + e.message, true);
        }
        propose(next);
      }),
    ]),
  ]);
  const node = panel(s.title, [el('p', { class: 'muted small', text: s.lede }), s.fixed ? el('p', { class: 'fixed', text: s.fixed(current) }) : null, form, raw, agentHint([s.op], { project: slug })], { id: 'set-' + s.key });
  tracker = watch(node, () => JSON.stringify(fields.map((x) => x.read())) + '\n' + json.value);
  return node;
}

/** Labels: the areas items belong to. Make, rename, recolour, describe, delete (labels.*). */
function labelsPanel(ctx, got, watch) {
  const slug = ctx.project.slug;
  const reload = () => ctx.go(location.hash);
  const { labels, palette } = result(got, { labels: [], palette: [] });
  const colourSelect = (id, value) => {
    const c = el('select', { id, class: 'mini' }, palette.map((x) => el('option', { value: x, text: x })));
    c.value = value;
    return c;
  };
  const rows = labels.map((l, i) => {
    const name = plainText(l.name);
    const li = el('li', { 'data-label-row': name });
    const paint = () =>
      li.replaceChildren(
        el('div', { class: 'item-line' }, [
          el('span', { class: 'what' }, [labelChip(l), el('span', { class: 'dim small', text: ' ' + (l.description || '') })]),
          el('span', { class: 'dim small', text: count(l.items, 'item') + (l.source === 'github' ? ' · from GitHub' : '') }),
        ]),
        el('div', { class: 'actions' }, [btn('edit', edit, 'ghost small'), btn('delete…', del, 'ghost small')]),
      );
    function edit() {
      const n = el('input', { id: 'lb-name-' + i, maxlength: '50' });
      n.value = name;
      const c = colourSelect('lb-colour-' + i, l.color);
      const d = el('input', { id: 'lb-desc-' + i, maxlength: '200', placeholder: 'What it is for' });
      d.value = l.description || '';
      const f = el('form', { class: 'inline-form' }, [
        el('div', { class: 'row' }, [el('label', { class: 'mini-field', for: 'lb-name-' + i }, [el('span', { text: 'name' }), n]), el('label', { class: 'mini-field', for: 'lb-colour-' + i }, [el('span', { text: 'colour' }), c]), el('label', { class: 'mini-field grow', for: 'lb-desc-' + i }, [el('span', { text: 'description' }), d])]),
        el('div', { class: 'row' }, [el('button', { type: 'submit', class: 'btn small primary', text: 'Save' }), btn('Cancel', paint, 'ghost small')]),
      ]);
      f.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const change = { project: slug, label: name };
        if (n.value.trim() && n.value.trim() !== name) change.rename = n.value.trim();
        if (c.value !== l.color) change.color = c.value;
        if (d.value.trim() !== (l.description || '')) change.description = d.value.trim() || null;
        if (Object.keys(change).length === 2) return paint();
        const j = report(await op('labels.update', change), 'Saved. Every item keeps it.');
        if (j.status === 'done') reload();
      });
      li.appendChild(f);
    }
    function del() {
      li.appendChild(
        el('div', { class: 'inline-form note alert' }, [
          el('p', { text: 'Delete ' + name + '? It comes off ' + count(l.items, 'item') + ' here. GitHub keeps its own label, and sync won’t bring this one back until you make it again.' }),
          el('div', { class: 'row' }, [btn('Delete it', async () => {
            const j = report(await op('labels.delete', { project: slug, label: name }), 'Deleted.');
            if (j.status === 'done') reload();
          }, 'danger small'), btn('Keep it', paint, 'ghost small')]),
        ]),
      );
    }
    paint();
    return li;
  });
  const name = el('input', { id: 'lb-new-name', maxlength: '50', autocomplete: 'off', placeholder: 'docs' });
  const colour = colourSelect('lb-new-colour', 'blue');
  const desc = el('input', { id: 'lb-new-desc', maxlength: '200', autocomplete: 'off', placeholder: 'Documentation and the README' });
  const make = el('form', { class: 'form wide', id: 'lb-new', 'aria-label': 'New label' }, [
    el('div', { class: 'row' }, [
      el('label', { class: 'mini-field', for: 'lb-new-name' }, [el('span', { text: 'name' }), name]),
      el('label', { class: 'mini-field', for: 'lb-new-colour' }, [el('span', { text: 'colour' }), colour]),
      el('label', { class: 'mini-field grow', for: 'lb-new-desc' }, [el('span', { text: 'description' }), desc]),
      el('button', { type: 'submit', class: 'btn primary', text: 'Make label' }),
    ]),
  ]);
  make.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!name.value.trim()) return name.focus();
    const j = report(await op('labels.create', { project: slug, name: name.value.trim(), color: colour.value, ...(desc.value.trim() ? { description: desc.value.trim() } : {}) }), 'Label made.');
    if (j.status === 'done') reload();
  });
  if (watch) watch(make, () => [name.value, desc.value].join('\n'));
  return panel('Labels', [
    el('p', { class: 'muted small', text: 'Labels sort items by area (docs, cli, performance). Put them on items from the board’s item panel, and filter the board by them. Labels on synced GitHub issues come in on their own: made here the first time they are seen, and never deleted here automatically. To send yours to the issues, turn on Push labels in the GitHub tab.' }),
    labels.length ? el('ul', { class: 'list', id: 'lb-list' }, rows) : el('p', { class: 'dim', text: 'No labels yet.' }),
    el('h3', { class: 'sub', text: 'New label' }),
    make,
    agentHint(['labels.list', 'labels.create', 'labels.update', 'labels.delete', 'items.label'], { project: slug }),
  ], { id: 'set-labels', count: labels.length || undefined });
}

const SOURCE_NAMES = { collaborators: 'Collaborators (write access)', own_list: 'Your VOUCHED.td', merged_prs: 'Merged pull requests', maintained: 'Lists of repos your people maintain', named: 'Sources you trust by name' };
const STATUS_WORDS = { found: 'read', read: 'read', missing: 'no VOUCHED.td yet', private: 'private: can’t be read', pasted: 'your pasted list', not_read: 'not read yet', owner_only: 'the repo’s owner only (GitHub not connected)', off: 'off', needs_github: 'needs GitHub connected', no_repo: 'no GitHub repo', too_big: 'too big to read', unreadable: 'unreadable' };
const fileLine = (f) => (f ? [f.repo ? f.repo + '/' : '', f.path || '', ' · ', STATUS_WORDS[f.status] || f.status, f.sha ? ' · ' + f.sha.slice(0, 7) : '', f.fetchedAt ? ' · read ' + ago(f.fetchedAt) : '', f.people ? ' · ' + count(f.people, 'person', 'people') : ''].join('') : '');

/** Circles of trust (built on Vouch): what it does and doesn't, the settings, the sources, a check and a vouch. */
function trustPanel(ctx, c, got, watch) {
  const slug = ctx.project.slug;
  const reload = () => ctx.go(location.hash);
  const t = c.config.trust;
  const src = result(got, null);
  const box = (id, label, on, help) => {
    const b = el('input', { type: 'checkbox', id });
    b.checked = on;
    return { b, node: el('div', { class: 'check-field' }, [b, el('label', { class: 'label', for: id, text: label }), help ? el('span', { class: 'help', text: help }) : null]) };
  };
  const enabled = box('tr-enabled', 'Use circles of trust in triage', t.enabled, 'Reads public VOUCHED.td files without signing in, daily.');
  const depth = el('select', { id: 'tr-depth' }, [['1', '1 · your people and your list'], ['2', '2 · plus their lists (default)'], ['3', '3 · one more hop']].map(([v, x]) => el('option', { value: v, text: x })));
  depth.value = String(t.depth);
  const weight = (id, v) => {
    const n = el('input', { type: 'number', id, class: 'num', min: '0', max: '1', step: '0.05', inputmode: 'decimal' });
    n.value = String(v);
    return n;
  };
  const w1 = weight('tr-w1', t.weights.ring1);
  const w2 = weight('tr-w2', t.weights.ring2);
  const w3 = weight('tr-w3', t.weights.ring3);
  const sources = el('textarea', { id: 'tr-sources', rows: '3', placeholder: 'owner/repo, one per line' });
  sources.value = t.sources.join('\n');
  const merged = box('tr-merged', 'People with merged pull requests count as ring 1', t.mergedPrs, 'Needs GitHub connected. Off by default.');
  const every = el('select', { id: 'tr-every' }, [['6', 'every 6 hours'], ['12', 'every 12 hours'], ['24', 'daily'], ['72', 'every 3 days'], ['168', 'weekly']].map(([v, x]) => el('option', { value: v, text: x })));
  every.value = String(t.refreshHours);
  const own = src && src.sources.find((x) => x.name === 'own_list');
  const pasted = el('textarea', { id: 'tr-pasted', rows: '5', spellcheck: 'false', placeholder: '# your VOUCHED.td\nsomeone\n-spammer reason' });
  pasted.value = t.pasted || '';
  const form = el('form', { class: 'form wide', id: 'tr-form', 'aria-label': 'Trust settings' }, [
    el('div', { class: 'settings-grid' }, [
      enabled.node,
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'tr-depth', text: 'How far the circles reach' }), depth]),
      el('fieldset', { class: 'field' }, [el('legend', { class: 'label', text: 'Weight in triage, by ring (0 to 1)' }), el('div', { class: 'row tr-weights' }, [['tr-w1', 'ring 1', w1], ['tr-w2', 'ring 2', w2], ['tr-w3', 'ring 3', w3]].map(([id, t, n]) => el('label', { class: 'mini-field', for: id }, [el('span', { text: t }), n]))), el('span', { class: 'help', text: 'Ring 0, your collaborators, is always 1. Ring 2 applies at depth 2 and up, ring 3 at depth 3.' })]),
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'tr-sources', text: 'Sources you trust by name (ring 2)' }), sources, el('span', { class: 'help', text: 'Repos whose VOUCHED.td you trust, e.g. an organisation’s main repo.' })]),
      merged.node,
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'tr-every', text: 'Read the lists again' }), every]),
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'tr-pasted', text: 'Your list, pasted' }), pasted, el('span', { class: 'help', text: 'Only used when your repo’s VOUCHED.td can’t be read (a private repo). Paste the file’s text.' })]),
    ]),
    el('div', { class: 'row' }, [el('button', { type: 'submit', class: 'btn primary', text: 'Save' })]),
  ]);
  const read = () => ({ enabled: enabled.b.checked, depth: Number(depth.value), weights: { ring1: Number(w1.value), ring2: Number(w2.value), ring3: Number(w3.value) }, sources: sources.value.split(/\s*[\n,]\s*/).filter(Boolean), mergedPrs: merged.b.checked, refreshHours: Number(every.value), pasted: pasted.value.trim() ? pasted.value : null });
  let tracker = null;
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const next = read();
    const changes = Object.fromEntries(Object.entries(next).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(t[k])));
    if (!Object.keys(changes).length) return toast('Nothing changed.');
    const j = report(await op('trust.update', { project: slug, revision: c.revision, changes }), 'Saved. The lists are read now.');
    if (j.status === 'done') reload();
    else if (j.status === 'approval_required' && tracker) tracker.reset();
  });
  tracker = watch(form, () => JSON.stringify(read()));

  const sourceRows = src
    ? src.sources.map((x) =>
        el('li', { 'data-source': x.name }, [
          el('div', { class: 'item-line' }, [el('strong', { text: SOURCE_NAMES[x.name] + ' · ring ' + x.ring }), el('span', { class: 'dim small', text: x.people ? count(x.people, 'person', 'people') : '' })]),
          x.status ? el('div', { class: 'small ' + (x.status === 'private' ? 'error-text' : 'dim'), text: STATUS_WORDS[x.status] || x.status }) : null,
          x.file ? el('div', { class: 'small dim', text: fileLine({ ...x.file, repo: x.repo }) }) : null,
          ...(x.files || []).map((f) => el('div', { class: 'small dim', text: (f.by ? '@' + f.by + ': ' : '') + fileLine(f) })),
          x.files && !x.files.length ? el('div', { class: 'small dim', text: x.enabled === false ? 'off at depth 1' : x.name === 'named' ? 'none named yet' : 'none read yet' }) : null,
          x.note ? el('p', { class: 'small note', text: x.note }) : null,
        ]),
      )
    : [];
  const sourcesBox = src
    ? el('div', { id: 'tr-sources-list' }, [
        el('p', { class: 'small', id: 'tr-counts' }, [
          t.enabled ? `${src.counts.ring0} in ring 0 · ${src.counts.ring1} in ring 1 · ${src.counts.ring2} in ring 2` + (t.depth >= 3 ? ` · ${src.counts.ring3} in ring 3` : '') + (src.counts.denounced ? ` · ${src.counts.denounced} denounced (held)` : '') : 'Off: nothing is read.',
          src.refreshedAt ? el('span', { class: 'dim', text: ' · read ' + ago(src.refreshedAt) + (src.partial ? ' (partly: the rest on the next pass, to spare GitHub’s hourly budget)' : '') }) : null,
        ]),
        el('ul', { class: 'list' }, sourceRows),
        el('div', { class: 'row' }, [btn('Refresh now', async () => {
          const j = report(await op('trust.refresh', { project: slug }), 'Read again.');
          if (j.status === 'done') reload();
        }, t.enabled ? '' : 'ghost', { id: 'tr-refresh', disabled: !t.enabled })]),
      ])
    : el('p', { class: 'error-text', text: 'Could not read the sources.' });

  const who = el('input', { id: 'tr-who', maxlength: '40', autocomplete: 'off', placeholder: 'a GitHub username' });
  const answer = el('div', { id: 'tr-answer', 'aria-live': 'polite' });
  const checkForm = el('form', { class: 'row', 'aria-label': 'Check a person' }, [el('label', { class: 'sr', for: 'tr-who', text: 'GitHub username' }), who, el('button', { type: 'submit', class: 'btn', text: 'Check' })]);
  checkForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const h = who.value.trim().replace(/^@/, '');
    if (!h) return who.focus();
    const j = await op('trust.check', { project: slug, handle: h });
    if (j.status !== 'done') return report(j);
    const r = j.result;
    answer.replaceChildren(el('p', {}, [trustBadge(r) || el('span', { class: 'dim', text: 'not in your circles ' }), el('span', { class: 'small', text: ' ' + r.why })]), vouchBox(slug, r.handle));
  });

  return panel('Circles of trust', [
    el('p', { id: 'tr-what', text: 'Trust changes triage only: people you, your collaborators and the maintainers you trust have vouched for come first in pull request and request triage and skip first-time contributor holds, and anyone your own VOUCHED.td denounces is held. It never changes votes, money, merges or who can approve anything.' }),
    el('p', { class: 'muted small' }, [
      'Built on ',
      el('a', { href: 'https://github.com/mitchellh/vouch', target: '_blank', rel: 'noopener', text: 'Vouch' }),
      '’s VOUCHED.td: ring 0 is write access to the repo, ring 1 your list, ring 2 the lists of repos your ring 0/1 people maintain (their own repos) and sources you name, ring 3 one more hop. Upfund’s GitHub App has no Contents permission: public lists are read without signing in, and a private repo’s list can’t be read, so paste it. Upfund never writes to your repo: “Vouch for” gives your agent the line to commit, and Vouch’s manage-by-issue Action does it from an issue comment.',
    ]),
    form,
    el('h3', { class: 'sub', text: 'Sources' }),
    own && own.status === 'private' ? el('p', { class: 'note alert', id: 'tr-private', text: own.note }) : null,
    sourcesBox,
    el('h3', { class: 'sub', text: 'Check someone, vouch or denounce' }),
    checkForm,
    answer,
    agentHint(['trust.check', 'trust.sources', 'trust.refresh', 'trust.update', 'vouch.propose'], { project: slug }),
  ], { id: 'set-trust' });
}

function historyPanel(slug, hist) {
  const revisions = result(hist, { revisions: [] }).revisions;
  return panel(
    'History',
    [
      revisions.length ? el('ul', { class: 'list small' }, revisions.map((r) => el('li', { text: 'Revision ' + r.revision + ', ' + day(r.created_at) + ', ' + r.actor }))) : el('p', { class: 'dim', text: 'No changes yet.' }),
      el('p', { class: 'muted small', text: 'To roll back, propose the old values from a revision.' }),
      agentHint(['config.get', 'config.history'], { project: slug }),
    ],
    { id: 'set-history' },
  );
}

export async function render(main, ctx) {
  const slug = ctx.project.slug;
  const asked = ctx.rest[0];
  const tab = tabOf(ctx.rest);
  const hadFocus = Boolean(document.activeElement && document.activeElement.closest && document.activeElement.closest('.st-tabs'));
  const gh = tab === 'project' || tab === 'github';
  const [cfg, hist, ghStatus, ghSync, labels, trust] = await Promise.all([
    op('config.get', { project: slug }),
    tab === 'history' ? op('config.history', { project: slug, limit: 20 }) : null,
    gh ? op('github.status', {}) : null,
    tab === 'github' ? op('github.issues', { project: slug }) : null,
    tab === 'labels' ? op('labels.list', { project: slug }) : null,
    tab === 'trust' ? op('trust.sources', { project: slug }) : null,
  ]);
  if (!ctx.live()) return;
  const c = result(cfg, null);
  if (!c) return mount(main, el('p', { class: 'error-text', text: 'Could not load the settings: ' + cfg.error }));
  if (asked && asked !== tab) toast('There is no settings tab "' + asked + '". Showing project.');

  setDirty(tab, false);
  const watch = watcher(tab);
  const section = TABS.find(([k]) => k === tab)[2];
  let body;
  if (tab === 'project') body = [projectPanel(ctx, result(ghStatus, null), watch)];
  else if (tab === 'github') body = [githubPanel(ctx, result(ghStatus, null), result(ghSync, null), watch)];
  else if (tab === 'history') body = [historyPanel(slug, hist)];
  else if (tab === 'labels') body = [labelsPanel(ctx, labels, watch)];
  else if (tab === 'trust') body = [trustPanel(ctx, c, trust, watch)];
  else
    body = [
      el('p', { class: 'lede', text: 'This change is proposed from revision ' + c.revision + ' and refused if the settings moved on meanwhile, so two edits never silently overwrite each other.' }),
      configPanel(ctx, c, SECTIONS.find((s) => s.key === section), watch),
    ];

  mount(main, el('div', { class: 'page-head' }, [el('h1', { text: 'Settings' }), el('span', { class: 'dim small', text: 'revision ' + c.revision })]), tabStrip(slug, tab), ...body);
  const cur = document.getElementById('st-tab-' + tab);
  if (cur) {
    cur.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (hadFocus) cur.focus();
  }
  if (ctx.holdLeave) ctx.holdLeave(leaveGuard(location.hash));
  if (!unloadHooked) {
    unloadHooked = true;
    window.addEventListener('beforeunload', (e) => {
      if (dirty) e.preventDefault();
    });
  }
}
