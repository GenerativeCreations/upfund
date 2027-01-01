// The board's one script (/p/:slug and /r/:id). The pages are server-rendered; this adds only what
// needs a browser: proveVote() (ALTCHA proof-of-work, solved by altcha-lib's own workers), votes,
// pledges, duplicate suggestions while typing, and comments. Everything it writes into the page
// goes through textContent: request titles are strangers' words.

import { solveChallenge, solveChallengeWorkers } from '/vendor/altcha/index.js';

const data = JSON.parse(document.getElementById('upfund-data').textContent);
const M = data.messages;
const fill = (t, v = {}) => t.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m));
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const JSON_HEADERS = { 'content-type': 'application/json' };
const usd = (c) => '$' + (c / 100).toFixed(c % 100 ? 2 : 0);

function note(text) {
  const n = $('#upf-note');
  if (!n) return;
  n.textContent = text;
  n.hidden = !text;
}

// ─── The browser token and what this browser voted on ─────────────────────────────────────────
// A random id kept in this browser: one vote per request per token. Not a fingerprint.

function token() {
  try {
    let t = localStorage.getItem('upfund_token');
    if (!t) {
      t = crypto.randomUUID();
      localStorage.setItem('upfund_token', t);
    }
    return t;
  } catch {
    return null;
  }
}
function votedSet() {
  try {
    return new Set(JSON.parse(localStorage.getItem('upfund_voted') || '[]'));
  } catch {
    return new Set();
  }
}
function markVoted(id) {
  const s = votedSet();
  s.add(id);
  try {
    localStorage.setItem('upfund_voted', JSON.stringify([...s].slice(-500)));
  } catch {}
  showVoted(id);
}
// The voter always sees "✓ voted", whether the server counted the vote or quietly held it.
function showVoted(id) {
  for (const b of $$(`.vote[data-id="${CSS.escape(id)}"]`)) {
    b.textContent = M['vote.done'];
    b.disabled = true;
    b.classList.add('voted');
  }
}

// ─── proveVote(): one proof per vote, post or comment ─────────────────────────────────────────
// The next proof is solved in the background as soon as someone reaches for a button, so the
// click itself doesn't wait on a slow phone.

async function solve() {
  const r = await fetch(`/api/projects/${encodeURIComponent(data.slug)}/vote-challenge`, { cache: 'no-store' });
  if (!r.ok) throw new Error('challenge ' + r.status);
  const { proofs } = await r.json();
  const out = {};
  const c = proofs.pow;
  if (c) {
    const max = c.maxnumber ?? c.maxNumber ?? 1e6;
    const workers = Math.max(1, Math.min(navigator.hardwareConcurrency || 2, 8));
    const solution =
      typeof Worker === 'function'
        ? await solveChallengeWorkers(new URL('/vendor/altcha/worker.js', location.href), workers, c.challenge, c.salt, c.algorithm, max)
        : await solveChallenge(c.challenge, c.salt, c.algorithm, max).promise;
    if (solution) {
      out.pow = btoa(JSON.stringify({ algorithm: c.algorithm, challenge: c.challenge, number: solution.number, salt: c.salt, signature: c.signature, took: solution.took }));
    }
  }
  return { proofs: out, at: Date.now() };
}

let pending = null;
function warm() {
  if (!pending) {
    pending = solve();
    pending.catch(() => {
      pending = null;
    });
  }
}
export async function proveVote() {
  const p = pending;
  pending = null;
  let r = p ? await p.catch(() => null) : null;
  if (!r || Date.now() - r.at > 10 * 60_000) r = await solve(); // challenges expire after 15 minutes
  warm();
  return r.proofs;
}
for (const ev of ['pointerover', 'focusin', 'touchstart']) {
  document.addEventListener(ev, (e) => e.target.closest?.('.vote, #suggest, #comment') && warm(), { passive: true });
}

// ─── Votes ────────────────────────────────────────────────────────────────────────────────────

async function vote(id, btn) {
  if (btn) {
    btn.disabled = true;
    btn.textContent = M['vote.working'];
  }
  try {
    const proofs = await proveVote();
    const r = await fetch(`/api/features/${encodeURIComponent(id)}/vote`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ token: token(), proofs }) });
    if (!r.ok) throw new Error(String(r.status));
    markVoted(id);
    return true;
  } catch {
    if (btn) {
      btn.disabled = false;
      btn.textContent = M['vote.button'];
    }
    note(M['vote.failed']);
    return false;
  }
}

for (const id of votedSet()) showVoted(id);
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('button.vote[data-id]');
  if (btn && !btn.disabled) vote(btn.dataset.id, btn);
});

// ─── Pledges (money pages always open on this deployment) ─────────────────────────────────────

for (const form of $$('form.pledge')) {
  // One-click amounts fill the box (they never submit); typing your own amount clears the pick.
  const box = form.elements.namedItem('amount');
  const picks = $$('.upf-preset', form);
  const mark = () => picks.forEach((b) => b.setAttribute('aria-pressed', String(String(box.value) === b.dataset.dollars)));
  for (const b of picks) {
    b.addEventListener('click', () => {
      box.value = b.dataset.dollars;
      mark();
    });
  }
  box.addEventListener('input', mark);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = e.submitter || $('button[type=submit]', form);
    const rail = btn.dataset.rail || null;
    const dollars = Math.round(Number(form.elements.namedItem('amount').value));
    if (!(dollars >= 1)) return note('Enter a whole-dollar amount.');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = M['pledge.opening'];
    try {
      // A review page opened from an agent's pledge link says so (a count for the maintainer; the
      // amount, item and payee are the ones on this page, never the link's).
      const origin = form.dataset.origin === 'agent_draft' ? { origin: 'agent_draft', agent: form.dataset.agent || '' } : {};
      const r = await fetch(`/api/features/${encodeURIComponent(form.dataset.id)}/pledge`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ amount_cents: dollars * 100, ...(rail ? { rail } : {}), ...origin }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.checkout_url) {
        location.href = j.checkout_url;
        return;
      }
      note(
        j.error === 'amount_out_of_range'
          ? `Pledges are between ${usd(j.min_cents)} and ${usd(j.max_cents)}.`
          : j.error === 'pledges_not_configured'
            ? 'Pledging is not open yet.'
            : `Could not start the pledge (${j.error || 'error'}).`,
      );
    } catch {
      note('Could not reach the server.');
    }
    btn.disabled = false;
    btn.textContent = label;
  });
}

// ─── Pledge as a company: a promise to pay by invoice if it ships (no card) ───────────────────

const company = $('#company-pledge');
if (company) {
  company.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button[type=submit]', company);
    const done = $('.upf-company-done', company);
    const v = (n) => {
      const x = company.elements.namedItem(n);
      return x ? (x.type === 'checkbox' ? x.checked : String(x.value || '').trim()) : '';
    };
    const dollars = Math.round(Number(v('amount')));
    if (!(dollars >= 1)) return note('Enter a whole-dollar amount.');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = M['company.sending'];
    try {
      const r = await fetch(`/api/features/${encodeURIComponent(company.dataset.id)}/company-pledge`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          amount_cents: dollars * 100,
          name: v('name'),
          email: v('email'),
          po_number: v('po'),
          reference: v('reference'),
          country: v('country'),
          tax_type: v('tax_type'),
          tax_value: v('tax_value'),
          recognize: v('recognize'),
          recognition: v('recognition'),
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.manage_url) {
        done.textContent = '';
        done.append(M['company.done'] + ' ');
        const a = document.createElement('a');
        a.href = j.manage_url;
        a.textContent = j.manage_url;
        done.append(a);
        done.hidden = false;
        btn.hidden = true;
        return;
      }
      note(j.error === 'amount_out_of_range' ? `Company promises are between ${usd(j.min_cents)} and ${usd(j.max_cents)}.` : `Could not send the promise (${j.error || 'error'}).`);
    } catch {
      note('Could not reach the server.');
    }
    btn.disabled = false;
    btn.textContent = label;
  });
}

// ─── Match small pledges as a sponsor (an offer the maintainer accepts before it shows) ──────

const offer = $('#match-offer');
if (offer) {
  const invoiceBox = $('.upf-offer-invoice', offer);
  const payBy = () => (offer.querySelector('input[name=collect_by]:checked') || {}).value || 'card';
  for (const r of $$('input[name=collect_by]', offer)) r.addEventListener('change', () => (invoiceBox.hidden = payBy() !== 'invoice'));
  offer.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button[type=submit]', offer);
    const done = $('.upf-company-done', offer);
    const v = (n) => {
      const x = offer.elements.namedItem(n);
      return x ? (x.type === 'checkbox' ? x.checked : String(x.value || '').trim()) : '';
    };
    const whole = (n) => Math.round(Number(v(n)));
    const by = payBy();
    btn.disabled = true;
    try {
      const r = await fetch('/api/matches', {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          ...(v('project') ? { project: data.slug } : { feature_id: offer.dataset.id }),
          ratio_pct: whole('ratio'),
          per_pledge_cap_cents: whole('per') * 100,
          cap_cents: whole('cap') * 100,
          days: whole('days'),
          collect_by: by,
          recognize: v('recognize'),
          recognition: v('recognition'),
          ...(by === 'invoice' ? { name: v('name'), email: v('email'), po_number: v('po') } : {}),
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.checkout_url) {
        location.href = j.checkout_url; // the card is saved on the provider's page; nothing is charged
        return;
      }
      if (r.ok && j.manage_url) {
        done.textContent = '';
        done.append(M['offer.done'] + ' ');
        const a = document.createElement('a');
        a.href = j.manage_url;
        a.textContent = j.manage_url;
        done.append(a);
        done.hidden = false;
        btn.hidden = true;
        return;
      }
      note(`Could not send the offer (${j.error || 'error'}).`);
    } catch {
      note('Could not reach the server.');
    }
    btn.disabled = false;
  });
}

// ─── Suggest a feature, with duplicate suggestions ────────────────────────────────────────────
// A suggestion, never a block: "Mine's different → post anyway" is always there and always works.

const form = $('#suggest');
if (form) {
  const title = form.elements.namedItem('title');
  const body = form.elements.namedItem('body');
  const differ = form.elements.namedItem('differ');
  const panel = $('#similar');
  const list = $('.upf-similar-list', panel);
  const differBox = $('#differ');
  const submit = $('#submit-button');
  let shown = []; // the matches on screen now
  let seq = 0;
  let timer = 0;

  const statusLine = (m) => {
    if (m.status === 'shipped') return M['status.shipped'] + (m.shipped_at ? ' ' + new Date(m.shipped_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
    if (m.status === 'declined') return M['status.declined'] + (m.close_reason ? ': ' + m.close_reason : '');
    const parts = [m.list === 'community' ? M['list.community'] : M['list.roadmap']];
    if (m.interest !== undefined) parts.push(fill(M['count.interest'], { n: m.interest, label: data.interestLabel }));
    return parts.join(' · ');
  };

  function render(matches) {
    shown = matches;
    list.textContent = '';
    for (const m of matches) {
      const li = document.createElement('li');
      li.className = 'upf-similar-item';
      const a = document.createElement('a');
      a.href = m.url;
      a.className = 'upf-similar-link';
      a.textContent = `#${m.number} ${m.title}`;
      const meta = document.createElement('span');
      meta.className = 'upf-muted small';
      meta.textContent = statusLine(m);
      li.append(a, ' ', meta, ' ');
      if (m.open) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'secondary upf-similar-vote';
        b.textContent = fill(M['similar.vote'], { n: m.number });
        b.addEventListener('click', async () => {
          b.disabled = true;
          if (await vote(m.id, null)) {
            form.reset();
            hide();
            note(fill(M['similar.voted'], { n: m.number }));
          } else b.disabled = false;
        });
        li.append(b);
      } else {
        const v = document.createElement('a');
        v.href = m.url;
        v.className = 'upf-button secondary';
        v.textContent = M['similar.view'];
        li.append(v);
      }
      list.append(li);
    }
    panel.hidden = !matches.length;
    submit.hidden = Boolean(matches.length);
    if (!matches.length) differBox.hidden = true;
  }
  function hide() {
    render([]);
    differBox.hidden = true;
  }

  async function lookup() {
    if (!data.suggest) return;
    const mine = ++seq;
    const t = title.value.trim();
    if (t.length < 3) return render([]);
    try {
      const r = await fetch(`/api/projects/${encodeURIComponent(data.slug)}/similar`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ title: t, body: body.value.trim(), token: token() }),
      });
      const j = await r.json();
      if (mine === seq && differBox.hidden) render(j.matches || []);
    } catch {}
  }
  const debounce = () => {
    clearTimeout(timer);
    timer = setTimeout(lookup, 350);
  };
  title.addEventListener('input', debounce);
  body.addEventListener('input', debounce);

  async function post(differNote) {
    const t = title.value.trim();
    if (!t) return title.focus();
    const top = shown[0];
    const buttons = $$('button', form);
    buttons.forEach((b) => (b.disabled = true));
    try {
      const proofs = await proveVote();
      const r = await fetch(`/api/projects/${encodeURIComponent(data.slug)}/features`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          title: t,
          body: body.value.trim(),
          token: token(),
          proofs,
          declined: shown.map((m) => ({ itemId: m.id, score: m.score })),
          differs: differNote && top ? [{ itemId: top.id, note: differNote }] : [],
        }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status !== 201) throw new Error(j.error || String(r.status));
      markVoted(j.feature.id);
      location.href = `/r/${encodeURIComponent(j.feature.id)}`;
    } catch {
      note(M['submit.failed']);
      buttons.forEach((b) => (b.disabled = false));
    }
  }

  function anyway() {
    if (!data.askDifference || !shown.length) return post(null);
    $('#differ-label').textContent = fill(M['similar.differ'], { n: shown[0].number });
    differBox.hidden = false;
    panel.hidden = true;
    differ.focus();
  }
  $('#post-anyway').addEventListener('click', anyway);
  $('#differ-skip').addEventListener('click', () => post(null));
  $('#differ-post').addEventListener('click', () => post(differ.value.trim() || null));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!differBox.hidden) return post(differ.value.trim() || null);
    if (shown.length) return anyway();
    post(null);
  });
}

// ─── Comments (community requests) ────────────────────────────────────────────────────────────

const comment = $('#comment');
if (comment) {
  comment.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('button[type=submit]', comment);
    const text = comment.elements.namedItem('body').value.trim();
    if (!text) return;
    btn.disabled = true;
    try {
      const proofs = await proveVote();
      const r = await fetch(`/api/features/${encodeURIComponent(comment.dataset.id)}/comments`, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ body: text, author: comment.elements.namedItem('author').value.trim(), token: token(), proofs }),
      });
      if (r.status !== 201) throw new Error(String(r.status));
      const { comment: c } = await r.json();
      let ol = $('.upf-comments');
      if (!ol) {
        ol = document.createElement('ol');
        ol.className = 'upf-comments';
        comment.before(ol);
        ol.previousElementSibling?.matches('p.upf-muted') && ol.previousElementSibling.remove();
      }
      const li = document.createElement('li');
      li.className = 'upf-comment';
      const meta = document.createElement('p');
      meta.className = 'upf-comment-meta';
      const who = document.createElement('strong');
      who.textContent = c.author;
      meta.append(who);
      const p = document.createElement('p');
      p.className = 'body';
      p.textContent = c.body;
      li.append(meta, p);
      ol.append(li);
      comment.reset();
      note(M['comment.posted']);
    } catch {
      note(M['comment.failed']);
    }
    btn.disabled = false;
  });
}

// ─── The maintainer's keys ────────────────────────────────────────────────────────────────────
// 0–6 open the dashboard's home, sections and approvals from the public board too, for the signed-in maintainer only.
// A browser that never opened the dashboard asks nothing, and a visitor's keys do nothing.

const SECTIONS = ['inbox', 'board', 'money', 'settings', 'activity'];
document.addEventListener('keydown', async (e) => {
  const t = e.target;
  const typing = t.isContentEditable || t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && !/^(checkbox|radio|range|file|button|submit)$/.test(t.type));
  if (typing || e.metaKey || e.ctrlKey || e.altKey || !/^[0-6]$/.test(e.key) || window.top !== window) return;
  try {
    if (!localStorage.getItem('upfund_admin_project')) return;
    const me = await (await fetch('/v1/whoami', { credentials: 'same-origin' })).json();
    if (me.principal !== 'owner') return;
    const section = SECTIONS[Number(e.key) - 1];
    location.assign(e.key === '6' ? '/admin/approve' : section ? `/admin#/${encodeURIComponent(data.slug)}/${section}` : '/admin#/');
  } catch {
    /* storage blocked, or offline: the page carries on */
  }
});
