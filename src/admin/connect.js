// Connect GitHub: the maintainer creates their own GitHub App in one click (GitHub's manifest
// flow), picks repos, and comes back here. Three screens on one page, chosen by the path:
//   /admin/connect/github            what connecting does, then "Create the App on GitHub"
//   /admin/connect/github/callback   GitHub's code comes back: the server exchanges it (with the state)
//   /admin/connect/github/installed  GitHub says where it was installed: the server checks with GitHub
// Every step is a registry operation, in the passkey session; the keys never reach this page.
import { $, discover, el, errorText, op, OPS, PERM_NAMES, toast, whoami } from './lib.js';
import { startShell } from './shell.js';

const main = $('main');
const show = (...kids) => main.replaceChildren(...kids.filter(Boolean));
const back = el('p', { class: 'small' }, [el('a', { href: '/admin#/', text: '← Back to your dashboard' })]);
const settingsLink = () => {
  let last = null;
  try {
    last = localStorage.getItem('upfund_admin_project');
  } catch (e) {
    /* private mode */
  }
  return last ? '/admin#/' + encodeURIComponent(last) + '/settings/github' : '/admin#/';
};

function frame(title, kids, alert) {
  return el('section', { class: 'panel' + (alert ? ' alert' : ''), 'aria-labelledby': 'cg-h' }, [el('h1', { class: 'panel-h', id: 'cg-h', text: title }), ...kids]);
}

/** What connecting does, what it asks for and why, and what it never does. Shown before the button. */
function explain(s) {
  const hook = s.canConnect.webhook;
  return [
    el('h2', { class: 'sub', text: 'What connecting does' }),
    el('ul', { class: 'list small' }, [
      el('li', { text: 'Creates a GitHub App that you own, on your account or an organisation. GitHub shows it pre-filled; you click Create.' }),
      el('li', { text: 'You pick which repos it can see. New project → From GitHub then lists them, private ones included (marked, and never imported without your tick).' }),
      el('li', { text: 'Issue sync, once you turn it on for a project in Settings: issues you label upfund appear on your board, and requests you adopt can become issues.' }),
      el('li', { text: 'One status comment per synced issue (votes, pledged, deadline), edited in place, and one "Roadmap & funding" issue.' }),
      el('li', { text: 'A closed issue becomes a proposal (ship, decline or merge) that waits for you. GitHub never moves money.' }),
    ]),
    el('h2', { class: 'sub', text: 'What it asks GitHub for, and why' }),
    el('ul', { class: 'list small', id: 'cg-perms' }, Object.entries(s.permissions.needed).map(([name, level]) =>
      el('li', {}, [el('strong', { text: (PERM_NAMES[name] || name) + ': ' + (level === 'write' ? 'read and write' : 'read') + '. ' }), s.permissions.why[name] || '']))),
    el('h2', { class: 'sub', text: 'What it never does' }),
    el('p', { class: 'small muted', text: 'No Contents permission: it can’t read or push your code. It never closes, merges or blocks anything on GitHub. The App’s private key and webhook secret are encrypted on this server; no page, command or agent ever sees them.' }),
    el('h2', { class: 'sub', text: 'Webhooks' }),
    hook.public
      ? el('p', { class: 'small' }, ['GitHub will send installation changes to ', el('code', { text: hook.url }), '.'])
      : el('div', { class: 'note small' }, [
          el('p', { text: 'GitHub can’t reach this server (' + location.origin + '), so the App is created without webhooks. Connecting and importing work anyway; Upfund asks GitHub directly.' }),
          el('p', {}, [
            'For webhooks (part 2 needs them), give GitHub a public https address first: run a tunnel such as ',
            el('code', { text: 'cloudflared tunnel --url ' + location.origin }),
            ', put its https address in ',
            el('code', { text: 'UPFUND_WEBHOOK_URL' }),
            ' in .env, restart, then connect.',
          ]),
        ]),
  ];
}

// ─── /admin/connect/github ────────────────────────────────────────────────────────────────────
async function start() {
  const q = new URLSearchParams(location.search);
  const request = /^[A-Za-z0-9_-]{1,40}$/.test(q.get('request') || '') ? q.get('request') : undefined;
  const j = await op('github.status', {});
  if (j.status !== 'done') return show(frame('Connect GitHub', [el('p', { class: 'error-text', text: errorText(j) }), back], true));
  const s = j.result;
  if (s.connected) {
    return show(
      frame('Connected to GitHub', [
        el('p', {}, ['The App ', el('strong', { text: s.app.name }), ' on ', el('strong', { text: s.app.owner }), s.installed ? ' is installed.' : ' is created but not installed yet.']),
        s.installUrl ? el('p', {}, [el('a', { class: 'btn primary', href: s.installUrl, text: 'Pick repos on GitHub →' })]) : null,
        el('p', {}, [el('a', { href: settingsLink(), text: 'Manage it in Settings → GitHub' })]),
      ]),
    );
  }

  const personal = el('input', { type: 'radio', name: 'on', id: 'cg-personal', value: 'personal', checked: true });
  const orgRadio = el('input', { type: 'radio', name: 'on', id: 'cg-org-on', value: 'org' });
  const org = el('input', { id: 'cg-org', maxlength: '39', autocomplete: 'off', spellcheck: 'false', placeholder: 'your-org', disabled: true, 'aria-label': 'Organisation' });
  const name = el('input', { id: 'cg-name', maxlength: '34', autocomplete: 'off', placeholder: 'Upfund (a name unique on GitHub)' });
  const err = el('p', { class: 'error-text', role: 'alert', hidden: true });
  const go = el('button', { type: 'submit', class: 'btn primary big', id: 'cg-create', text: 'Create the App on GitHub →', disabled: !s.canConnect.secret });
  for (const r of [personal, orgRadio]) r.addEventListener('change', () => (org.disabled = !orgRadio.checked));
  const form = el('form', { class: 'form', novalidate: true, 'aria-label': 'Create the GitHub App' }, [
    el('fieldset', { class: 'field' }, [
      el('legend', { class: 'label', text: 'Create it on' }),
      el('div', { class: 'row' }, [personal, el('label', { for: 'cg-personal', text: 'my personal account' })]),
      el('div', { class: 'row' }, [orgRadio, el('label', { for: 'cg-org-on', text: 'an organisation:' }), org]),
    ]),
    el('div', { class: 'field' }, [el('label', { class: 'label', for: 'cg-name', text: 'App name (optional)' }), name, el('span', { class: 'help', text: 'GitHub App names are unique across GitHub. Leave it empty for a generated one; you can rename it on GitHub.' })]),
    err,
    s.canConnect.secret
      ? null
      : el('p', { class: 'note alert' }, ['Set ', el('code', { text: 'UPFUND_SECRET' }), ' (32+ random characters: ', el('code', { text: 'openssl rand -hex 32' }), ') in .env and restart. It encrypts the App’s private key here.']),
    el('div', { class: 'row' }, [go]),
    el('p', { class: 'help', text: 'GitHub opens with everything filled in. Click Create there, then pick repos. Each step comes back here. The whole thing must finish within an hour.' }),
  ]);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.hidden = true;
    const input = {};
    if (orgRadio.checked) {
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(org.value.trim())) {
        err.textContent = 'Type the organisation’s GitHub login, like octo-org.';
        err.hidden = false;
        return org.focus();
      }
      input.account = org.value.trim();
    }
    if (name.value.trim()) input.name = name.value.trim();
    if (request) input.request = request;
    go.disabled = true;
    const m = await op('github.manifest', input);
    if (m.status !== 'done') {
      go.disabled = false;
      err.textContent = errorText(m);
      err.hidden = false;
      return;
    }
    // GitHub's manifest flow: POST the manifest to GitHub's Create screen (the only place this page's
    // CSP lets a form go). The state in the address is single-use and bound to this sign-in.
    const post = el('form', { method: 'post', action: m.result.action, hidden: true }, [el('input', { type: 'hidden', name: 'manifest', value: JSON.stringify(m.result.manifest) })]);
    document.body.appendChild(post);
    post.submit();
  });

  const asked = request ? el('p', { class: 'note' }, ['Your agent asked you to connect GitHub. Only you can: GitHub asks you, signed in, to create the App and pick repos.']) : null;
  show(
    frame('Connect GitHub', [
      el('p', { text: 'Connect your own GitHub App, so Upfund can list your repos (private ones too) and sync issues. You stay in charge: it is your App, on your account, and you choose the repos.' }),
      asked,
      ...explain(s),
      el('h2', { class: 'sub', text: 'Connect' }),
      form,
      agentNote(),
    ]),
    back,
  );
}

function agentNote() {
  const o = OPS['github.connect'];
  if (!o) return null;
  return el('details', { class: 'agent' }, [
    el('summary', { text: 'Do this with your agent' }),
    el('div', { class: 'agent-body' }, [
      el('div', { class: 'agent-row' }, [
        el('code', { class: 'cli', text: 'upfund github connect --account <your-login>' }),
        el('span', { class: 'dim' }, ['MCP tool ', el('code', { text: o.mcp }), '. Your agent gets a link to this page for you. It can’t connect GitHub itself: creating the App makes credentials, so it is only you, here, signed in.']),
      ]),
    ]),
  ]);
}

// ─── /admin/connect/github/callback ───────────────────────────────────────────────────────────
async function callback() {
  const q = new URLSearchParams(location.search);
  const code = q.get('code') || '';
  const state = q.get('state') || '';
  // The code works once; keep it out of the address bar and history.
  history.replaceState(null, '', location.pathname);
  if (!code || !state) return show(frame('Connect GitHub', [el('p', { text: 'GitHub didn’t send the code back. Start again.' }), el('p', {}, [el('a', { class: 'btn', href: '/admin/connect/github', text: 'Start again' })])], true));
  show(frame('Connect GitHub', [el('p', { class: 'muted', text: 'Finishing the App with GitHub…' })]));
  const j = await op('github.completeManifest', { code, state });
  if (j.status !== 'done') {
    return show(frame('The App was not saved', [el('p', { class: 'error-text', text: errorText(j) }), el('p', {}, [el('a', { class: 'btn', href: '/admin/connect/github', text: 'Start again' })])], true), back);
  }
  const r = j.result;
  show(
    frame('App created', [
      el('p', {}, ['GitHub created ', el('strong', { text: r.app.name }), ' on ', el('strong', { text: r.app.owner }), '. Its keys are encrypted on this server.']),
      ...r.warnings.map((w) => el('p', { class: 'note alert', text: w })),
      el('p', { text: 'Last step: choose the repos it can see.' }),
      el('p', {}, [el('a', { class: 'btn primary big', id: 'cg-install', href: r.installUrl, text: 'Pick repos on GitHub →' })]),
    ]),
  );
}

// ─── /admin/connect/github/installed ──────────────────────────────────────────────────────────
async function installed() {
  const q = new URLSearchParams(location.search);
  const id = q.get('installation_id') || '';
  const state = q.get('state') || undefined;
  history.replaceState(null, '', location.pathname);
  if (!/^\d{1,15}$/.test(id)) return show(frame('Connect GitHub', [el('p', { text: 'GitHub didn’t say where the App was installed.' }), el('p', {}, [el('a', { href: settingsLink(), text: 'Settings → GitHub' })])], true));
  show(frame('Connect GitHub', [el('p', { class: 'muted', text: 'Checking the installation with GitHub…' })]));
  const j = await op('github.completeInstall', { installationId: id, ...(state ? { state } : {}) });
  if (j.status !== 'done') return show(frame('Not connected', [el('p', { class: 'error-text', text: errorText(j) }), el('p', {}, [el('a', { class: 'btn', href: '/admin/connect/github', text: 'Start again' })])], true), back);
  const r = j.result;
  show(
    frame('Connected to GitHub', [
      el('p', {}, ['Installed on ', el('strong', { text: r.installation.account }), '. Upfund can see ', el('strong', { text: r.repos + ' repo' + (r.repos === 1 ? '' : 's') }), r.privateRepos ? ' (' + r.privateRepos + ' private)' : '', '.']),
      ...r.warnings.map((w) => el('p', { class: 'note alert', text: w })),
      el('div', { class: 'row' }, [el('a', { class: 'btn primary', id: 'cg-import', href: '/admin#/new', text: 'Start a project from a repo →' }), el('a', { class: 'btn', href: settingsLink(), text: 'Settings → GitHub' })]),
    ]),
  );
}

async function boot() {
  $('toast-close').addEventListener('click', () => ($('toast').hidden = true));
  await discover();
  const me = await whoami();
  if (me.principal !== 'owner') {
    $('top').hidden = true;
    const ret = encodeURIComponent(location.pathname + location.search);
    return show(frame('Sign in first', [el('p', { text: 'Connecting GitHub is yours alone: sign in with your passkey, and you come straight back here.' }), el('p', {}, [el('a', { class: 'btn primary big', href: '/admin/approve?return=' + ret, text: 'Sign in with your passkey' })])]));
  }
  startShell(null).catch(() => {}); // the page works without the bar's counts
  const path = location.pathname.replace(/\/+$/, '');
  if (path.endsWith('/callback')) return callback();
  if (path.endsWith('/installed')) return installed();
  return start();
}
boot().catch((e) => toast('Could not start: ' + e.message, true));
