// Payments: paste a Stripe key, see whose it is and what it can do, then turn pledges on with your
// passkey. Upfund makes the webhook itself, and nothing is set on the host or restarted.
// The key goes once to the server (payments.checkStripe), which keeps it encrypted; after that this
// page, the approval and every agent know it only by an id.
import { $, approveHref, day, discover, el, errorText, op, report, whoami } from './lib.js';
import { startShell } from './shell.js';

const main = $('main');
const show = (...kids) => main.replaceChildren(...kids.filter(Boolean));
const frame = (title, kids, id = 'pay-h') => el('section', { class: 'panel', 'aria-labelledby': id }, [el('h1', { class: 'panel-h', id, text: title }), ...kids]);
const money = (live) => (live ? 'real money' : 'test money');
const out = (href, text) => el('a', { href, target: '_blank', rel: 'noopener', text: text + ' ↗' });
const field = (id, label, input, help) => el('div', { class: 'field' }, [el('label', { class: 'label', for: id, text: label }), input, help ? el('span', { class: 'help', text: help }) : null]);

/** An op that needs the passkey: straight to its approval, which comes back here. */
function withPasskey(j, fail) {
  if (j.status === 'approval_required') return location.assign(approveHref(j.approval.id));
  if (j.status === 'done') return start();
  fail ? fail(errorText(j)) : report(j);
}

// ─── What is set now ──────────────────────────────────────────────────────────────────────────
function current(s) {
  const st = s.stripe;
  if (!st.on && st.source === 'host') return [el('p', { class: 'note alert', text: 'A Stripe key is set on this server but pledges through Stripe are off. The server’s log says why when it starts: most often STRIPE_WEBHOOK_SECRET is missing.' })];
  if (!st.on && st.source === 'page') return [el('p', { class: 'note alert', text: 'A Stripe key is saved but it isn’t working. The server’s log says why. Paste the key again below to fix it.' })];
  if (!st.on) return [];
  if (st.source === 'fake') return [el('p', { class: 'note', text: 'This is a development server, so pledges run on a pretend Stripe: try everything, no account needed and no money moves.' })];
  const who = st.accountName ? st.accountName + ' (' + st.account + ')' : st.account;
  return [
    el('p', {}, [el('strong', { text: 'Stripe is on, with ' + money(st.live) + '.' }), who ? ' Pledges are paid into ' + who + '.' : '']),
    st.live ? null : el('p', { class: 'small muted', text: 'Try it: pledge on your board with the card 4242 4242 4242 4242, any future date and any CVC. When you’re ready, change to a live key.' }),
    el('p', { class: 'small muted', text: 'People see the name ' + (s.merchant || '“the maintainer”') + (s.contact ? ', and ' + s.contact + ' as the contact' : '') + '.' + (st.connectedAt ? ' Connected ' + day(st.connectedAt) + '.' : '') }),
    st.webhookMoved ? el('p', { class: 'note alert', text: 'This server’s address changed since Stripe was connected, so Stripe is writing to the old one. Paste the key again below.' }) : null,
    st.source === 'host' ? el('p', { class: 'note', text: 'The key is set on the server (STRIPE_SECRET_KEY). Change it there, or remove it there to use this page.' }) : null,
  ];
}

// ─── Connect ──────────────────────────────────────────────────────────────────────────────────
function connect(s) {
  const c = s.canConnect;
  const stop = !c.host
    ? null
    : !c.publicAddress
      ? 'Stripe has to be able to reach this server, and it only has a local address. Put Upfund online first, or give it a tunnel’s https address in UPFUND_WEBHOOK_URL and restart.'
      : !c.secret
        ? 'Set UPFUND_SECRET (32 or more random characters) on the server and restart. It locks your key away.'
        : '';
  if (stop === null) return [];
  if (stop) return [el('p', { class: 'note alert', id: 'pay-stop', text: stop })];

  const err = el('p', { class: 'error-text', role: 'alert', hidden: true });
  const fail = (text) => {
    err.textContent = text;
    err.hidden = false;
  };
  const key = el('input', { id: 'pay-key', type: 'password', maxlength: '400', autocomplete: 'off', spellcheck: 'false', placeholder: 'rk_test_…', required: true });
  const check = el('button', { type: 'submit', class: 'btn primary', id: 'pay-check', text: 'Check the key' });
  const next = el('div', { id: 'pay-next', 'aria-live': 'polite' });
  const form = el('form', { class: 'form', novalidate: true, 'aria-label': 'Check a Stripe key' }, [
    field('pay-key', 'Stripe key', key, 'It goes to this server only, and is stored encrypted. No page or agent can read it back.'),
    err,
    el('div', { class: 'row' }, [check]),
  ]);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.hidden = true;
    next.replaceChildren();
    if (!key.value.trim()) return fail('Paste the key first.');
    check.disabled = true;
    check.textContent = 'Asking Stripe…';
    const j = await op('payments.checkStripe', { key: key.value.trim() }).catch(() => ({ error: 'server_unreachable', hint: 'Try again in a moment.' }));
    check.disabled = false;
    check.textContent = 'Check the key';
    if (j.status !== 'done') return fail(errorText(j));
    if (j.result.ready) key.value = '';
    next.replaceChildren(...checked(j.result, s).filter(Boolean));
  });

  return [
    el('h2', { class: 'sub', text: '1. Make a key in Stripe' }),
    el('p', { class: 'small' }, ['Open ', out('https://dashboard.stripe.com/test/apikeys', 'your test keys'), ' (or ', out('https://dashboard.stripe.com/apikeys', 'live keys'), ' for real money). Start with a test key: you can change it later. Make a ', el('strong', { text: 'restricted key' }), ' and set these, leaving the rest at None:']),
    ...['Write', 'Read'].map((level) => el('p', { class: 'small' }, [el('strong', { text: level + ': ' }), s.permissions.filter((p) => p.level === level).map((p) => p.name).join(', ') + '.'])),
    el('h2', { class: 'sub', text: '2. Paste it here' }),
    form,
    next,
  ];
}

/** What Stripe said about the key: the last step, or what to fix. */
function checked(r, s) {
  const missing = r.permissions.filter((p) => !p.ok);
  const whose = r.accountName ? r.accountName + ' (' + r.account + ')' : r.account || 'an account that keeps its name private';
  const about = el('p', { class: 'note' }, [el('strong', { text: 'This key is for ' + money(r.live) + '. ' }), 'It belongs to ' + whose + '.']);
  if (missing.length)
    return [
      about,
      el('div', { class: 'note alert', id: 'pay-missing' }, [
        el('p', { text: 'It can’t do everything Upfund needs yet. In Stripe, edit the key and add:' }),
        el('ul', { class: 'list' }, missing.map((p) => el('li', { text: p.name + ': ' + p.level }))),
        el('p', { text: 'Then check it again.' }),
      ]),
    ];
  if (r.waiting) return [about, el('p', { class: 'note alert', id: 'pay-waiting' }, ['Stripe hasn’t switched on payments for this account yet. ', out('https://dashboard.stripe.com/', 'Stripe’s dashboard'), ' says what it is waiting for. A test key works meanwhile.'])];

  const name = el('input', { id: 'pay-merchant', maxlength: '200', autocomplete: 'organization', value: s.merchant || '' });
  const contact = el('input', { id: 'pay-contact', type: 'email', maxlength: '200', autocomplete: 'off', value: s.contact || '' });
  const err = el('p', { class: 'error-text', role: 'alert', hidden: true });
  const go = el('button', { type: 'submit', class: 'btn primary big', id: 'pay-on', text: 'Turn it on with your passkey' });
  const form = el('form', { class: 'form', novalidate: true, 'aria-label': 'Turn on Stripe' }, [
    field('pay-merchant', 'Who is charging them', name, 'Your legal name or your company’s. It goes in the terms people agree to.'),
    field('pay-contact', 'Contact email (optional)', contact, 'Shown publicly on this server’s privacy page.'),
    err,
    el('div', { class: 'row' }, [go]),
    el('p', { class: 'help', text: 'Upfund then sets up its webhook in Stripe and starts taking pledges. Nothing to restart.' }),
  ]);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.hidden = true;
    const fail = (text) => {
      err.textContent = text;
      err.hidden = false;
      go.disabled = false;
    };
    if (name.value.trim().length < 2) return fail('Say who is charging them.');
    go.disabled = true;
    withPasskey(await op('payments.connectStripe', { id: r.id, merchant: name.value.trim(), ...(contact.value.trim() ? { contact: contact.value.trim() } : {}) }), fail);
  });
  return [
    about,
    el('p', { class: 'small muted', id: 'pay-ok', text: 'It has every permission Upfund needs.' + (r.fullAccess ? ' It can also do everything else in your account: a restricted key is safer.' : '') }),
    el('h2', { class: 'sub', text: '3. Turn it on' }),
    form,
  ];
}

async function start() {
  const j = await op('payments.status', {});
  if (j.status !== 'done') return show(frame('Payments', [el('p', { class: 'error-text', text: errorText(j) })]));
  const s = j.result;
  const mine = s.stripe.source === 'page';
  const setup = connect(s);
  const off = mine
    ? el('div', { class: 'row' }, [el('button', { type: 'button', class: 'btn danger small', id: 'pay-off', text: 'Disconnect Stripe…', on: { click: async () => withPasskey(await op('payments.disconnectStripe', {})) } })])
    : null;
  show(
    frame('Payments', [
      s.stripe.on && s.stripe.source !== 'fake' ? null : el('p', { text: 'Connect your own Stripe account and people can pledge toward items you price. Their card is saved, and charged only when you ship. The money goes straight to you: Upfund never holds it.' }),
      ...current(s),
      s.paypal.on ? el('p', { class: 'small', text: 'PayPal is on too, set on the server.' }) : null,
      ...(mine && s.stripe.on && !s.stripe.webhookMoved ? [el('details', { id: 'pay-change' }, [el('summary', { text: 'Use a different key' }), ...setup])] : setup),
      s.paypal.on ? null : el('p', { class: 'small muted', text: 'PayPal can sit beside Stripe. It is still set on the server: the README has the steps.' }),
      off,
    ].filter(Boolean)),
  );
}

async function boot() {
  $('toast-close').addEventListener('click', () => ($('toast').hidden = true));
  await discover();
  const me = await whoami();
  if (me.principal !== 'owner') {
    $('top').hidden = true;
    return show(frame('Sign in first', [el('p', { text: 'Payments are yours alone: sign in with your passkey, and you come straight back here.' }), el('p', {}, [el('a', { class: 'btn primary big', href: '/admin/approve?return=' + encodeURIComponent('/admin/payments'), text: 'Sign in with your passkey' })])]));
  }
  startShell(null).catch(() => {}); // the page works without the bar's counts
  await start();
}
boot().catch((e) => show(frame('Payments', [el('p', { class: 'error-text', text: 'Could not start: ' + e.message })])));
