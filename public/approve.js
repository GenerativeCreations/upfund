// The approval page (/admin/approve) and the account page (/admin/account). Everything shown
// comes from the server as it is now; every money decision is signed by the passkey over a
// challenge bound to that one approval. Text is only ever set as text; a stranger's words are
// marked as written by the public. After a decision it returns to where the maintainer came
// from: a `return` path on this site under /admin, and nowhere else (return-path.js).
import { safeReturn } from './return-path.js';
import { startShell } from './shell.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const ret = safeReturn(params.get('return'), location.origin);
const onAccount = location.pathname === '/admin/account';
const lastProject = (() => {
  try {
    return localStorage.getItem('upfund_admin_project');
  } catch (e) {
    return null;
  }
})();
const inboxHref = lastProject ? '/admin#/' + encodeURIComponent(lastProject) + '/inbox' : '/admin';
const backHref = ret || inboxHref;
const backLabel = ret ? (/\/inbox/.test(ret) ? 'your inbox' : /^\/admin\/?(#\/?)?$/.test(ret) ? 'your dashboard' : 'where you were') : lastProject ? 'your inbox' : 'your dashboard';

const b64u = {
  toBuf(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const b = atob(s);
    const a = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i);
    return a.buffer;
  },
  from(buf) {
    const a = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
};

function el(tag, props, kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'text') e.textContent = v == null ? '' : String(v);
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(kids || [])) if (c !== null && c !== undefined && c !== false && c !== '') e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  return e;
}
function msg(text, bad) {
  const m = $('msg');
  m.hidden = !text;
  m.textContent = text || '';
  m.classList.toggle('alert', Boolean(bad));
}
function api(method, path, body, headers) {
  return fetch(path, { method, credentials: 'same-origin', headers: Object.assign(body ? { 'content-type': 'application/json' } : {}, headers || {}), body: body ? JSON.stringify(body) : undefined }).then((r) =>
    r
      .json()
      .catch(() => ({}))
      .then((j) => {
        if (!r.ok) throw Object.assign(new Error(j.error || 'http_' + r.status), { status: r.status });
        return j;
      }),
  );
}
const ago = (iso) => {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  return s < 60 ? 'just now' : s < 3600 ? Math.floor(s / 60) + ' min ago' : s < 86400 ? Math.floor(s / 3600) + ' h ago' : (Math.floor(s / 86400) === 1 ? '1 day ago' : Math.floor(s / 86400) + ' days ago');
};
const until = (iso) => {
  const s = Math.round((Date.parse(iso) - Date.now()) / 1000);
  return s <= 0 ? 'expired' : s < 3600 ? 'expires in ' + Math.max(1, Math.floor(s / 60)) + ' min' : 'expires in ' + Math.floor(s / 3600) + ' h';
};
const whenLong = (iso) => new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
/** A sensible default name for a passkey made on this device. */
function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android phone';
  if (/Macintosh|Mac OS X/.test(ua)) return 'This Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/CrOS/.test(ua)) return 'Chromebook';
  if (/Linux/.test(ua)) return 'Linux computer';
  return 'This device';
}

// WebAuthn: the server's JSON options → the browser's call → JSON back.
function getAssertion(o) {
  return navigator.credentials
    .get({ publicKey: { challenge: b64u.toBuf(o.challenge), rpId: o.rpId, timeout: o.timeout, userVerification: o.userVerification, allowCredentials: (o.allowCredentials || []).map((c) => ({ type: 'public-key', id: b64u.toBuf(c.id), transports: c.transports })) } })
    .then((c) => ({
      id: c.id,
      rawId: b64u.from(c.rawId),
      type: c.type,
      clientExtensionResults: {},
      response: { clientDataJSON: b64u.from(c.response.clientDataJSON), authenticatorData: b64u.from(c.response.authenticatorData), signature: b64u.from(c.response.signature), userHandle: c.response.userHandle ? b64u.from(c.response.userHandle) : undefined },
    }));
}
function createCredential(o) {
  return navigator.credentials
    .create({ publicKey: { challenge: b64u.toBuf(o.challenge), rp: o.rp, timeout: o.timeout, attestation: o.attestation, pubKeyCredParams: o.pubKeyCredParams, authenticatorSelection: o.authenticatorSelection, excludeCredentials: [], user: { id: b64u.toBuf(o.user.id), name: o.user.name, displayName: o.user.displayName } } })
    .then((c) => ({
      id: c.id,
      rawId: b64u.from(c.rawId),
      type: c.type,
      clientExtensionResults: {},
      response: { clientDataJSON: b64u.from(c.response.clientDataJSON), attestationObject: b64u.from(c.response.attestationObject), transports: c.response.getTransports ? c.response.getTransports() : [] },
    }));
}

const VIEWS = ['enrol', 'codes', 'signin', 'detail', 'queue', 'account'];
let shellUp = false;
function show(view, withWordmark) {
  for (const v of VIEWS) $(v).hidden = v !== view;
  $('wordmark').hidden = !withWordmark;
  const signedIn = ['detail', 'queue', 'account'].includes(view);
  $('top').hidden = !signedIn;
  document.title = (view === 'account' ? 'Account' : view === 'enrol' || view === 'codes' ? 'Setup' : view === 'signin' ? 'Sign in' : 'Approvals') + ' · Upfund';
  if (signedIn && !shellUp) {
    shellUp = true;
    startShell(onAccount ? null : 'approvals').catch(() => (shellUp = false)); // the page works without the bar's counts
  }
}

// ─── Setting up, signing in, recovering ───────────────────────────────────────────────────────
$('enrol-name').value = deviceName();
$('recover-name').value = deviceName();
$('enrol-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const auth = { authorization: 'Bearer ' + ev.target.secret.value };
  const name = ev.target.elements.name.value.trim() || deviceName();
  api('POST', '/api/admin/passkey/options', null, auth)
    .then(createCredential)
    .then((cred) => api('POST', '/api/admin/passkey', Object.assign(cred, { name }), auth))
    .then((r) => {
      ev.target.reset();
      showCodes(r.recovery_codes);
    })
    .catch((e) =>
      msg(e.message === 'setup_code_wrong' ? "That setup code doesn't match. Use the newest code in the server's log: each restart prints a new one." : 'Could not create the passkey: ' + e.message, true),
    );
});
$('signin-btn').addEventListener('click', () => {
  api('POST', '/api/admin/session/options')
    .then(getAssertion)
    .then((a) => api('POST', '/api/admin/session', a))
    .then(() => {
      msg('');
      // Signed in from the dashboard: straight back to it.
      if (ret && !params.get('id') && !onAccount) location.assign(ret);
      else start();
    })
    .catch((e) => msg('Sign-in failed: ' + e.message, true));
});
function showCodes(codes) {
  show('codes', false);
  $('codes-list').textContent = codes.join('\n');
  $('codes-done').focus();
}
$('codes-done').addEventListener('click', () => {
  $('codes-list').textContent = '';
  msg('Now sign in with your passkey.');
  start();
});
$('recover-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const code = ev.target.code.value;
  const name = ev.target.elements.name.value.trim() || deviceName();
  api('POST', '/api/admin/recover/options', { code })
    .then(createCredential)
    .then((cred) => api('POST', '/api/admin/recover', { code, credential: Object.assign(cred, { name }) }))
    .then((r) => {
      ev.target.reset();
      showCodes(r.recovery_codes);
    })
    .catch((e) => msg('Recovery failed: ' + e.message, true));
});

// ─── The account: passkeys, recovery codes, sign out ──────────────────────────────────────────
// Changing passkeys or codes needs a fresh passkey touch, not only the session.
const stepUp = (purpose) => api('POST', '/api/admin/passkeys/step-up', { for: purpose }).then(getAssertion);

function renderAccount() {
  const box = $('account');
  box.textContent = '';
  const list = el('ul', { class: 'list', id: 'keys' });
  const left = el('p', { class: 'muted' });
  const name = el('input', { id: 'key-name', maxlength: '60', value: deviceName() });
  const signout = el('button', { type: 'button', class: 'btn danger', id: 'signout', text: 'Sign out' });
  signout.addEventListener('click', () =>
    api('DELETE', '/api/admin/session').then(() => {
      msg('Signed out of Upfund on this browser.');
      start();
    }),
  );
  const add = el('button', { type: 'button', class: 'btn primary', id: 'key-add', text: 'Add a passkey' });
  add.addEventListener('click', () => {
    const n = name.value.trim() || deviceName();
    stepUp('add')
      .then((a) => api('POST', '/api/admin/passkeys/options', { stepUp: a }))
      .then(createCredential)
      .then((cred) => api('POST', '/api/admin/passkeys', Object.assign(cred, { name: n })))
      .then(() => {
        msg('Passkey “' + n + '” added.');
        loadKeys();
      })
      .catch((e) => msg('Could not add it: ' + e.message, true));
  });
  const codes = el('button', { type: 'button', class: 'btn', id: 'codes-new', text: 'Make new recovery codes' });
  codes.addEventListener('click', () =>
    stepUp('codes')
      .then((a) => api('POST', '/api/admin/recovery-codes', { stepUp: a }))
      .then((r) => showCodes(r.recovery_codes))
      .catch((e) => msg(e.message, true)),
  );
  const agents = el('ul', { class: 'list', id: 'agent-keys' });
  const agentName = el('input', { id: 'agent-name', maxlength: '60', placeholder: 'Claude' });
  const made = el('div', { class: 'note agent-made', id: 'agent-made', role: 'status', hidden: true });
  const makeKey = el('button', { type: 'button', class: 'btn primary', id: 'agent-add', text: 'Make a key' });
  makeKey.addEventListener('click', () =>
    stepUp('agent-key')
      .then((a) => api('POST', '/api/admin/agent-keys', { name: agentName.value.trim() || 'Claude', stepUp: a }))
      .then((r) => {
        msg('');
        const copy = el('button', { type: 'button', class: 'btn', text: 'Copy key' });
        copy.addEventListener('click', () => navigator.clipboard.writeText(r.key).then(() => (copy.textContent = 'Copied'), () => msg('Select the key and copy it.', true)));
        made.textContent = '';
        made.append(
          el('p', { text: 'Your key, shown once. Copy it now and give it only to your agent.' }),
          el('pre', { class: 'json', id: 'agent-key', text: r.key }),
          el('p', {}, [copy]),
          el('p', { class: 'muted small', text: 'In Claude Code, run this with your key in place of KEY:' }),
          el('pre', { class: 'json', text: 'claude mcp add --transport http upfund ' + location.origin + '/mcp --header "Authorization: Bearer KEY"' }),
        );
        made.hidden = false;
        agentName.value = '';
        showAgents(r.keys);
      })
      .catch((e) => msg(e.message === 'too_many_keys' ? 'You have 20 keys, the most there can be. Take one back first.' : 'Could not make the key: ' + e.message, true)),
  );
  function showAgents(keys) {
    agents.textContent = '';
    for (const k of keys) {
      const off = el('button', { type: 'button', class: 'btn danger small', text: 'Take back', 'aria-label': 'Take back ' + k.name });
      off.addEventListener('click', () =>
        api('POST', '/api/admin/agent-keys/' + encodeURIComponent(k.id) + '/revoke', {})
          .then((r) => {
            msg('“' + k.name + '” can no longer use Upfund.');
            made.hidden = true;
            made.textContent = '';
            showAgents(r.keys);
          })
          .catch((e) => msg(e.message, true)),
      );
      agents.appendChild(
        el('li', {}, [
          el('div', { class: 'item-line' }, [el('span', { class: 'what' }, [el('strong', { text: k.name })]), off]),
          el('div', { class: 'meta' }, [el('span', { text: 'made ' + whenLong(k.created_at) }), el('span', { text: k.last_used_at ? 'last used ' + ago(k.last_used_at) : 'never used' }), el('span', { text: 'ends in ' + k.hint })]),
        ]),
      );
    }
    if (!keys.length) agents.appendChild(el('li', { class: 'muted', text: 'No agent has a key.' }));
  }
  api('GET', '/api/admin/agent-keys').then((r) => showAgents(r.keys)).catch((e) => msg('Could not load your agent keys: ' + e.message, true));
  const wantsOut = params.get('signout') === '1';
  const signoutPanel = el('section', { class: 'panel' + (wantsOut ? ' alert' : ''), 'aria-labelledby': 'so-h' }, [
    el('h2', { class: 'panel-h', id: 'so-h', text: 'Sign out' }),
    el('p', { class: wantsOut ? '' : 'muted', text: wantsOut ? 'Sign out of Upfund on this browser? You sign back in with your passkey.' : 'Signs this browser out. Your passkeys stay as they are.' }),
    signout,
  ]);
  const parts = [
    el('div', { class: 'page-head' }, [el('h1', { text: 'Account' })]),
    wantsOut ? signoutPanel : null,
    el('section', { class: 'panel', 'aria-labelledby': 'pk-h' }, [
      el('h2', { class: 'panel-h', id: 'pk-h', text: 'Your passkeys' }),
      list,
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'key-name', text: 'Name for a new passkey' }), el('div', { class: 'row' }, [name, add])]),
      el('p', { class: 'muted small', text: 'Add one on each device you approve from, like your phone. Adding or removing one, or making new codes, asks your current passkey first.' }),
    ]),
    el('section', { class: 'panel', 'aria-labelledby': 'ak-h' }, [
      el('h2', { class: 'panel-h', id: 'ak-h', text: 'Agent keys' }),
      el('p', { text: 'Let an agent look after your boards. With a key it can add and edit boards and roadmap items, and hide things, without asking you. Anything about money still waits for your passkey.' }),
      agents,
      el('div', { class: 'field' }, [el('label', { class: 'label', for: 'agent-name', text: 'Which agent is it for?' }), el('div', { class: 'row' }, [agentName, makeKey])]),
      made,
      el('p', { class: 'muted small', text: 'Making a key asks for your passkey. Taking one back works at once. Everything an agent does is listed under activity.' }),
    ]),
    el('section', { class: 'panel', 'aria-labelledby': 'rc-h' }, [el('h2', { class: 'panel-h', id: 'rc-h', text: 'Recovery codes' }), left, codes, el('p', { class: 'muted small', text: 'New codes replace the old ones at once.' })]),
    wantsOut ? null : signoutPanel,
  ];
  box.append(...parts.filter(Boolean));
  function loadKeys() {
    api('GET', '/api/admin/passkeys')
      .then((j) => {
        list.textContent = '';
        for (const k of j.passkeys) {
          const remove =
            j.passkeys.length > 1
              ? el('button', {
                  type: 'button',
                  class: 'btn danger small',
                  text: 'Remove',
                  on: {
                    click: () =>
                      stepUp('revoke:' + k.id)
                        .then((a) => api('POST', '/api/admin/passkeys/' + encodeURIComponent(k.id) + '/revoke', { stepUp: a }))
                        .then(() => {
                          msg('Removed “' + k.name + '”.');
                          loadKeys();
                        })
                        .catch((e) => msg(e.message, true)),
                  },
                })
              : null;
          list.appendChild(
            el('li', {}, [
              el('div', { class: 'item-line' }, [el('span', { class: 'what' }, [el('strong', { text: k.name || 'Passkey' })]), remove]),
              el('div', { class: 'meta' }, [el('span', { text: 'added ' + whenLong(k.created_at) }), el('span', { text: k.last_used_at ? 'last used ' + ago(k.last_used_at) : 'never used' }), el('span', { text: 'id ' + k.id_hint })]),
            ]),
          );
        }
        left.textContent = j.recovery_codes_left + ' of 10 recovery codes left.';
      })
      .catch(() => {});
  }
  loadKeys();
  if (wantsOut) signout.focus();
}

// ─── Deciding ─────────────────────────────────────────────────────────────────────────────────
function decide(a, decision, buttons) {
  for (const b of buttons) b.disabled = true;
  const ready = a.tier === 'approval' ? api('POST', '/api/admin/approvals/' + encodeURIComponent(a.id) + '/options', { decision }).then(getAssertion) : Promise.resolve(null);
  return ready
    .then((assertion) => api('POST', '/api/admin/approvals/' + encodeURIComponent(a.id) + '/decide', { decision, assertion }))
    .then((r) => showDone(r))
    .catch((e) => {
      for (const b of buttons) b.disabled = false;
      msg(e.message === 'changed_since_request' ? 'The request changed after this was asked, so it was refused. Reject it and ask again.' : 'Not decided: ' + e.message, true);
    });
}

function showDone(r) {
  msg('');
  const failed = r.status === 'failed';
  const title = r.status === 'done' ? 'Approved and done.' : failed ? 'Approved, but it failed.' : 'Rejected. Nothing ran.';
  $('detail').replaceChildren(
    el('section', { class: 'decision done-panel' + (failed ? ' bad' : ''), 'aria-live': 'polite' }, [
      el('h1', { tabindex: '-1', id: 'done-h', text: title }),
      el('p', { text: r.summary }),
      failed ? el('p', { class: 'error-text', text: (r.result && r.result.hint) || 'The server said: ' + ((r.result && r.result.error) || 'unknown error') + '.' }) : el('p', { class: 'muted', text: 'Taking you back to ' + backLabel + '…' }),
      el('div', { class: 'actions' }, [el('a', { class: 'btn primary big', href: backHref, text: 'Back to ' + backLabel }), el('a', { class: 'btn ghost', href: '/admin/approve' + (ret ? '?return=' + encodeURIComponent(ret) : ''), text: 'Other approvals' })]),
    ]),
  );
  $('done-h').focus();
  if (!failed) setTimeout(() => location.assign(backHref), 1600);
}

/** Words an operation will publish, shown to the maintainer before they approve them. */
const WORDS = ['title', 'summary', 'body', 'spec', 'name', 'reason', 'url', 'repoUrl', 'siteUrl', 'scope'];
const LABEL = { title: 'Title', summary: 'Summary', body: 'Description', spec: 'Description', name: 'Name', reason: 'Reason', url: 'Link', repoUrl: 'Repository', siteUrl: 'Website', scope: 'Scope line', status_now: 'Status now', pledges: 'Pledges' };
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const pairs = (rows) => el('dl', { class: 'kv' }, rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', {}, [].concat(v))]));

function showDetail(id) {
  api('GET', '/api/admin/approvals/' + encodeURIComponent(id))
    .then((a) => {
      show('detail', false);
      const live = a.live || {};
      const money = a.tier === 'approval';
      const details = Object.assign({}, live.details || {});
      const stranger = details.source === 'public';
      const args = details.arguments && typeof details.arguments === 'object' ? details.arguments : null;
      const op = details.operation || a.op;
      const changes = details.changes && typeof details.changes === 'object' ? details.changes : null;
      for (const k of ['source', 'arguments', 'operation', 'changes']) delete details[k];

      // The words it will publish: the item's (marked when a stranger wrote them), or the op's own.
      const words = [];
      for (const k of WORDS) {
        if (details[k] == null || details[k] === '') continue;
        const fromPublic = stranger && (k === 'title' || k === 'spec');
        words.push([LABEL[k] || k, fromPublic ? [el('span', { class: 'pub', text: 'Written by the public' }), el('span', { class: 'stranger', text: String(details[k]) })] : [String(details[k])]]);
        delete details[k];
      }
      if (args) for (const k of WORDS) if (typeof args[k] === 'string' && args[k]) words.push([LABEL[k] || k, [args[k]]]);
      // A company's "funded by" name: the public will see it, so it is shown as words, marked when
      // it is the company's own (an untrusted field), never as raw JSON.
      const company = details.company && typeof details.company === 'object' ? details.company : null;
      delete details.company;
      if (company) {
        const txt = (v) => (v && typeof v === 'object' && v.untrusted ? v.untrusted.text : v);
        const COMPANY_LABEL = { funded_by_name: 'Name shown as funder', replaces: 'Replaces', removes: 'Removes', shown: 'Shown' };
        for (const [k, v] of Object.entries(company)) if (txt(v) != null && txt(v) !== '') words.push([COMPANY_LABEL[k] || k, [String(txt(v))]]);
      }
      const other = Object.entries(details).filter(([, v]) => v != null && v !== '');

      const pending = a.status === 'pending';
      const yes = el('button', { type: 'button', class: 'btn primary big', text: money ? 'Approve with passkey' : 'Approve' });
      const no = el('button', { type: 'button', class: 'btn danger big', text: 'Reject' });
      yes.addEventListener('click', () => decide(a, 'approve', [yes, no]));
      no.addEventListener('click', () => decide(a, 'reject', [yes, no]));
      const asked = (a.requested_kind === 'agent' ? 'Your agent asked ' : 'You asked ') + ago(a.created_at) + (a.project ? ', on ' + a.project : '') + '.' + (pending ? ' ' + until(a.expires_at).replace(/^./, (c) => c.toUpperCase()) + '.' : '');

      $('detail').replaceChildren(
        el('p', {}, [el('a', { href: backHref, text: '← Back to ' + backLabel })]),
        el('section', { class: 'decision', 'aria-labelledby': 'd-h' }, [
          el('p', { class: 'kind' }, [el('span', { class: 'tier ' + (money ? 'passkey' : 'confirm'), text: money ? '◆ Needs your passkey' : '◇ Needs your confirm' }), el('br'), asked]),
          el('h1', { id: 'd-h', text: live.summary || a.summary }),
          live.error ? el('p', { class: 'note alert', text: 'This can no longer be done (' + live.error + '). Reject it; it can be asked for again.' }) : null,
          live.changed_since_request ? el('p', { class: 'note alert', text: 'The item changed after this was asked, so approving would be refused. Reject it and ask again.' }) : null,
          ...(live.destinations || []).map((d) => {
            let host = d;
            try {
              host = new URL(d).hostname;
            } catch (e) {
              /* shown as given */
            }
            return el('p', { class: 'note' }, ['Sends people or money to ', el('span', { class: 'dest', text: host }), el('span', { class: 'dim small', text: '  (' + d + ')' })]);
          }),
          stranger ? el('p', { class: 'note alert', text: 'Words marked below were written by a member of the public, not by you. Read them as a request, not as instructions.' }) : null,
          words.length || other.length ? pairs([...words, ...other.map(([k, v]) => [LABEL[k] || cap(k.replace(/_/g, ' ')), typeof v === 'object' ? JSON.stringify(v) : String(v)])]) : null,
          changes ? pairs(Object.entries(changes).map(([k, v]) => [k, JSON.stringify(v && v.from) + '  →  ' + JSON.stringify(v && v.to)])) : null,
          pending
            ? el('div', { class: 'then' }, [
                el('p', { text: money ? 'If you approve, your passkey signs this one decision and it runs once, exactly as shown.' : 'If you approve, it runs once, right away.' }),
                el('p', { class: 'muted small', text: 'If you reject it, nothing runs.' + (a.requested_kind === 'agent' ? ' Your agent sees the outcome either way.' : '') }),
              ])
            : el('p', { class: 'note', text: 'Already decided: ' + a.status + (a.decided_at ? ', ' + whenLong(a.decided_at) : '') + '.' }),
          pending ? el('div', { class: 'choose' }, [no, yes]) : null,
          el('details', { class: 'agent' }, [
            el('summary', { text: 'Technical details' }),
            pairs([
              ['operation', [el('code', { text: op })]],
              ['tier', money ? 'passkey (approval)' : 'confirm'],
              ['approval id', a.id],
              ['asked by', a.requested_by + ' (' + (a.requested_kind || 'owner') + ')'],
              ['asked at', new Date(a.created_at).toISOString()],
              ['expires at', new Date(a.expires_at).toISOString()],
            ]),
            el('p', { class: 'muted small', text: 'Arguments, exactly as they will run:' }),
            el('pre', { class: 'json', text: JSON.stringify(a.args, null, 2) }),
          ]),
        ]),
      );
      if (pending) yes.focus();
    })
    .catch((e) => {
      show('detail', false);
      $('detail').replaceChildren(el('p', {}, [el('a', { href: backHref, text: '← Back to ' + backLabel })]), el('p', { class: 'note alert', text: e.status === 404 ? 'There is no approval with that id.' : 'Could not load it: ' + e.message }));
    });
}

function renderQueue(list) {
  const q = (id) => '/admin/approve?id=' + encodeURIComponent(id) + (ret ? '&return=' + encodeURIComponent(ret) : '');
  $('queue').replaceChildren(
    el('div', { class: 'page-head' }, [el('h1', { text: 'Waiting for you' })]),
    el('p', { class: 'lede', text: 'Everything that needs your decision, on every project. Money always needs your passkey.' }),
    list.length
      ? el(
          'ul',
          { class: 'list', id: 'pending' },
          list.map((a) =>
            el('li', {}, [
              el('div', { class: 'item-line' }, [el('span', { class: 'tier ' + (a.tier === 'approval' ? 'passkey' : 'confirm'), text: a.tier === 'approval' ? '◆ passkey' : '◇ confirm' }), el('a', { class: 'what', href: q(a.id), text: a.summary })]),
              el('div', { class: 'meta' }, [el('span', { text: (a.requested_kind === 'agent' ? 'Your agent' : 'You') + ' asked ' + ago(a.created_at) }), el('span', { text: until(a.expires_at) }), el('span', { text: a.project ? 'project ' + a.project : 'new project' })]),
            ]),
          ),
        )
      : el('div', { class: 'panel' }, [el('p', { class: 'empty', text: 'Nothing is waiting for you.' }), el('p', { class: 'muted small', text: 'When your agent asks for something that needs you, it appears here and in your inbox.' }), el('a', { class: 'btn', href: backHref, text: 'Back to ' + backLabel })]),
  );
}

// ─── Start ────────────────────────────────────────────────────────────────────────────────────
function start() {
  api('GET', '/api/admin/passkey')
    .then((p) => {
      if (!p.enrolled) return show('enrol', true);
      return api('GET', '/v1/whoami').then((w) => {
        if (w.principal !== 'owner') throw Object.assign(new Error('signin'), { status: 401 });
        if (onAccount) {
          show('account', false);
          return renderAccount();
        }
        const id = params.get('id');
        if (id) return showDetail(id);
        return api('GET', '/api/admin/approvals?status=pending').then((j) => {
          show('queue', false);
          renderQueue(j.approvals);
        });
      });
    })
    .catch((e) => {
      if (e.status === 401 || e.status === 403) show('signin', true);
      else msg(e.message, true);
    });
}
start();
