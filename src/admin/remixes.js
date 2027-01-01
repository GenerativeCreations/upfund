// Remix sales: who can be paid, what is for sale, and what each sale paid. Test money only.
import { $, btn, discover, el, errorText, op, panel, result, toast, usd, whoami } from './lib.js';
import { startShell } from './shell.js';

const main = $('main');
let link = null; // a new creator's private link: shown once, never asked for again
let sheet = null;
const typed = {}; // what is in the form, kept while the page is drawn again

const PAYOUT = { kept: 'stays here', waiting: 'on its way', sent: 'paid', failed: 'not through yet', taken_back: 'taken back' };
const SALE = { paid: 'Paid', refunded: 'Given back', disputed: 'Disputed' };
const WRONG = {
  payee_not_ready: (j) => j.payee + ' has not said where their money goes yet. Send them their link first.',
  payee_missing: (j) => 'Choose who is paid for ' + j.title + '.',
  slug_taken: () => 'Something else is sold at that address already. Choose another.',
  slug_reserved: () => 'That address is taken by Upfund itself. Choose another.',
  price_out_of_range: (j) => 'The price has to be between ' + usd(j.min_cents) + ' and ' + usd(j.max_cents) + '.',
  remix_sales_are_test_only: () => 'Remix sales take no real money yet. Start Upfund with a Stripe test key.',
  stripe_not_configured: () => 'Stripe is not set up here yet.',
};
/** After an op: go to approve it, say what is wrong, or show what changed. */
function after(j, said) {
  if (j.status === 'approval_required') location.href = '/admin/approve?id=' + encodeURIComponent(j.approval.id) + '&return=' + encodeURIComponent('/admin/remixes');
  else if (j.status === 'done') {
    toast(said);
    return draw();
  } else toast(WRONG[j.error] ? WRONG[j.error](j) : errorText(j), true);
}
const field = (label, input, help) => el('label', { class: 'field' }, [el('span', { class: 'label', text: label }), input, help ? el('span', { class: 'help', text: help }) : null]);
const box = (name, more) => {
  const i = el('input', Object.assign({ name, value: typed[name] || '' }, more));
  i.addEventListener('input', () => (typed[name] = i.value));
  return i;
};
const form = (kids, go) => el('form', { class: 'form', on: { submit: (e) => { e.preventDefault(); go().catch((x) => toast(x.message, true)); } } }, kids);

function creators(list) {
  return panel('Creators you can pay', [
    list.length ? el('ul', { class: 'list' }, list.map((c) => el('li', {}, [el('strong', { text: c.name }), c.ready ? ': ready' : ': has not said where their money goes yet']))) : el('p', { class: 'muted', text: 'Nobody yet. Your own part stays in your account, so you do not add yourself.' }),
    link ? el('div', { class: 'note' }, [el('p', { text: 'Send this link to ' + link.name + ', and to nobody else: whoever has it decides where their money goes. It is shown only now.' }), el('p', {}, [el('code', { id: 'payee-link', text: link.link })])]) : null,
    form([field('Name', box('name', { required: true, maxlength: 100 })), field('Email', box('email', { type: 'email', required: true })), field('Country', box('country', { required: true, pattern: '[A-Za-z]{2}', maxlength: 2, placeholder: 'us' }), 'Two letters. Stripe can pay people in the US, Canada, the UK, the EU, Norway, Iceland, Liechtenstein and Switzerland from the US.'), el('p', {}, [el('button', { class: 'btn', text: 'Add this creator' })])], async () => {
      const j = await op('remixes.addCreator', { name: typed.name, email: typed.email, country: typed.country });
      if (j.status === 'done') {
        link = j.result;
        typed.name = typed.email = '';
      }
      return after(j, 'Added.');
    }),
  ]);
}

function sell(list) {
  const pick = el('input', { type: 'file', accept: '.json,application/json', id: 'sheet-file' });
  pick.addEventListener('change', async () => {
    try {
      const s = JSON.parse(await pick.files[0].text());
      if (!Array.isArray(s.works) || !s.sold) throw new Error();
      sheet = s;
      typed.title = String(s.title);
      typed.slug = typed.slug || String(s.title).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
      return draw();
    } catch {
      toast('That is not a sale sheet from Story Studio.', true);
    }
  });
  const kids = [field('Sale sheet', pick, 'Story Studio makes it: open Remix, then "Make a sale sheet".')];
  if (sheet) {
    const pays = sheet.works.map((w) => {
      const s = el('select', { name: 'pay-' + w.work }, [el('option', { value: '', text: 'Choose' }), el('option', { value: 'owner', text: 'Me (stays in this account)' }), ...list.map((c) => el('option', { value: c.id, text: c.name + (c.ready ? '' : ' (not ready)') }))]);
      s.value = typed['pay-' + w.work] || (list.find((c) => c.name === w.creator) || {}).id || '';
      typed['pay-' + w.work] = s.value;
      s.addEventListener('change', () => (typed['pay-' + w.work] = s.value));
      return field('Who is paid for ' + w.title + (w.creator ? ' by ' + w.creator : ''), s, w.from.length ? 'Passes on ' + w.share + '%: ' + w.from.map((f) => f.percent + '% of that to ' + sheet.works.find((x) => x.work === f.work).title).join(', ') : 'Made from scratch');
    });
    kids.push(
      field('Title', box('title', { required: true, maxlength: 200 })),
      ...pays,
      field('Price in US dollars', box('price', { type: 'number', min: 1, max: 1000, step: '0.01', required: true })),
      field('Address', box('slug', { required: true, pattern: '[a-z0-9]+[a-z0-9\\-]*' }), location.origin + '/remix/…'),
      field('Link to what the buyer gets', box('delivery', { type: 'url', placeholder: 'https://' }), 'Shown once they have paid. You can leave it empty.'),
      el('p', {}, [el('button', { class: 'btn primary', text: 'Put it up for sale (passkey)' })]),
      el('p', { class: 'small muted', text: 'Who gets what is fixed once it is for sale. To change it, close it and open another.' }),
    );
  }
  return panel('Sell a remix', [form(kids, async () => {
    const j = await op('remixes.open', { slug: typed.slug, price_cents: Math.round(Number(typed.price) * 100), sheet: { ...sheet, title: typed.title }, payees: Object.fromEntries(sheet.works.map((w) => [w.work, typed['pay-' + w.work]]).filter((x) => x[1])), ...(typed.delivery ? { delivery_url: typed.delivery } : {}) });
    return after(j, 'It is for sale.');
  })]);
}

const sale = (s) => el('li', {}, [
  el('strong', { text: SALE[s.status] + ' ' + usd(s.price_cents) }), ', card fee ' + usd(s.fee_cents) + (s.refunded_cents && s.status === 'paid' ? ', ' + usd(s.refunded_cents) + ' given back' : ''),
  el('ul', { class: 'list small' }, s.payouts.map((p) => el('li', { class: p.error ? 'error-text' : undefined, text: usd(p.cents) + ' for ' + p.title + ': ' + (p.status === 'kept' && s.status !== 'paid' ? PAYOUT.taken_back : PAYOUT[p.status]) + (p.taken_back_cents && p.status === 'sent' ? ' (' + usd(p.taken_back_cents) + ' taken back)' : '') + (p.error ? '. ' + p.error : '') }))),
]);
function sold(list) {
  const stuck = list.some((o) => o.sales.some((s) => s.payouts.some((p) => p.error)));
  return panel('For sale', [
    stuck ? el('div', { class: 'note alert' }, [el('p', { text: 'Some payouts did not go through. They are tried again every hour.' }), btn('Try again now', async () => after(await op('remixes.retry', {}), 'Tried again.'))]) : null,
    ...(list.length ? list.map((o) => el('div', { class: 'offer' }, [
      el('h3', { class: 'sub' }, [el('a', { href: '/remix/' + o.slug, text: o.title }), ' ' + usd(o.price_cents) + (o.closed ? ', closed' : '')]),
      o.sales.length ? el('ul', { class: 'list' }, o.sales.map(sale)) : el('p', { class: 'muted', text: 'Nothing sold yet.' }),
      o.closed ? null : btn('Close the sale', async () => after(await op('remixes.close', { slug: o.slug }), 'Closed.'), 'small'),
    ])) : [el('p', { class: 'muted', text: 'Nothing is for sale yet.' })]),
  ]);
}

async function draw() {
  const { remixes, creators: people } = result(await op('remixes.list', {}), { remixes: [], creators: [] });
  main.replaceChildren(
    el('p', { class: 'small' }, [el('a', { href: '/admin#/', text: '← Back to your dashboard' })]),
    el('h1', { text: 'Remix sales' }),
    el('p', { class: 'note', text: 'This is a test: it only works with pretend money. Before real money, a lawyer has to write the licence for remixes.' }),
    sold(remixes), sell(people), creators(people),
  );
}

async function boot() {
  $('toast-close').addEventListener('click', () => ($('toast').hidden = true));
  await discover();
  if ((await whoami()).principal === 'owner') {
    startShell(null).catch(() => {}); // the page works without the bar's counts
    return draw();
  }
  $('top').hidden = true;
  main.replaceChildren(panel('Sign in first', [el('p', {}, [el('a', { class: 'btn primary big', href: '/admin/approve?return=' + encodeURIComponent('/admin/remixes'), text: 'Sign in with your passkey' })])], { level: 'h1' }));
}
boot().catch((e) => toast('Could not start: ' + e.message, true));
