// The one door to the server, and the small pieces every section of the dashboard shares.
// Every action is `op(name, …)`, resolved through GET /v1/ops: whatever is clickable here is an
// operation the maintainer's agent can call too (test/parity.test.ts checks it). Text written by
// the public is only ever set as textContent.

export let OPS = {};

export async function discover() {
  const r = await fetch('/v1/ops', { credentials: 'same-origin' });
  OPS = Object.fromEntries((await r.json()).ops.map((o) => [o.name, o]));
}

export async function whoami() {
  const r = await fetch('/v1/whoami', { credentials: 'same-origin' });
  return r.json();
}

/**
 * Call one registry operation. Answers its envelope: done, approval_required or failed; with
 * `opts.signal`, a superseded call answers { status: 'aborted' } (the board cancels stale searches).
 */
export async function op(name, input, opts = {}) {
  const d = OPS[name];
  if (!d) throw new Error('Unknown operation ' + name);
  const rest = Object.assign({}, input || {});
  let path = d.http.path;
  for (const p of d.pathParams) {
    path = path.replace('{' + p + '}', encodeURIComponent(rest[p]));
    delete rest[p];
  }
  const get = d.http.method === 'GET';
  if (get) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(rest)) if (v !== undefined) q.set(k, Array.isArray(v) ? v.join(',') : String(v));
    if ([...q.keys()].length) path += '?' + q.toString();
  }
  let r;
  try {
    r = await fetch(path, {
      method: d.http.method,
      credentials: 'same-origin',
      headers: Object.assign({ 'x-upfund-client': 'admin' }, get ? {} : { 'content-type': 'application/json' }),
      body: get ? undefined : JSON.stringify(rest),
      signal: opts.signal,
    });
    return await r.json().catch(() => ({ status: 'failed', error: 'http_' + r.status }));
  } catch (e) {
    if (e && e.name === 'AbortError') return { status: 'aborted' };
    throw e;
  }
}

/** An op's result, or a fallback when it was refused (reads only). */
export const result = (j, fallback) => (j && j.status === 'done' ? j.result : fallback);

// ─── DOM ──────────────────────────────────────────────────────────────────────────────────────
export const $ = (id) => document.getElementById(id);
/** Is someone typing here? Boxes that take text, not tick boxes, sliders, file pickers or lists. */
export const typing = (t) => Boolean(t && (t.isContentEditable || t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && !/^(checkbox|radio|range|file|button|submit|reset|color)$/.test(t.type))));
/** Replace a section's content; null children (a panel that doesn't apply) are skipped. */
export const mount = (root, ...kids) => root.replaceChildren(...kids.filter(Boolean));

export function el(tag, props, kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (k === 'text') e.textContent = v == null ? '' : String(v);
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) e.addEventListener(ev, fn);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of [].concat(kids || [])) if (c !== null && c !== undefined && c !== false && c !== '') e.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  return e;
}

/** A string, an { untrusted } field or a withheld one, rendered as text with its mark. */
export function textOf(v) {
  if (v == null) return el('span', { text: '' });
  if (typeof v === 'string') return el('span', { text: v });
  if (v.untrusted) return el('span', {}, [el('span', { class: 'pub', title: 'Written by the public', text: 'public' }), el('span', { class: 'stranger', text: v.untrusted.text })]);
  if (v.withheld) return el('span', {}, [el('span', { class: 'pub suspect', text: 'suspect: ' + v.suspect.join(', ') }), el('span', { class: 'muted', text: 'text withheld' })]);
  return el('span', { text: JSON.stringify(v) });
}
export const plainText = (v) => (v == null ? '' : typeof v === 'string' ? v : v.untrusted ? v.untrusted.text : '');

/** A label as a small coloured chip (the colour is a class: no inline style). `kids` go inside it (a remove button). */
export function labelChip(l, kids) {
  const tip = [l.description, l.source === 'github' ? 'first seen on GitHub' : null].filter(Boolean).join(' · ');
  return el('span', { class: 'lbl', 'data-c': l.color, 'data-label': plainText(l.name), title: tip || undefined }, [plainText(l.name), ...(kids || [])]);
}

export const btn = (label, fn, cls, extra) => el('button', Object.assign({ type: 'button', class: 'btn ' + (cls || ''), on: { click: fn } }, extra || {}), [label]);

/** A framed panel titled on its top edge. */
export function panel(title, kids, opts = {}) {
  const id = 'p-' + Math.random().toString(36).slice(2, 8);
  const h = el(opts.level || 'h2', { class: 'panel-h', id }, [title, opts.count !== undefined ? el('span', { class: 'count', text: ' ' + opts.count }) : null]);
  return el('section', { class: 'panel' + (opts.alert ? ' alert' : ''), 'aria-labelledby': id, id: opts.id }, [h, ...[].concat(kids)]);
}

/** An empty list says what would appear there and how to get it. */
export function empty(lines, agentOps, vars) {
  return el('div', { class: 'empty' }, [...lines.map((l) => (typeof l === 'string' ? el('p', { text: l }) : l)), agentOps && agentOps.length ? agentHint(agentOps, vars) : null]);
}

// ─── Words and numbers ────────────────────────────────────────────────────────────────────────
/** '1 vote', '2 votes', '0 votes': a count with its noun in the right number. */
export const count = (n, one, many = one + 's') => n + ' ' + (Number(n) === 1 ? one : many);
export const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(Number(c) % 100 ? 2 : 0);
export const day = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');
export const time = (iso) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false }) : '');
export function ago(iso) {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' h ago';
  return Math.floor(s / 86400) + ' d ago';
}
export function until(iso) {
  const s = Math.round((Date.parse(iso) - Date.now()) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s <= 0) return 'expired';
  if (s < 3600) return 'expires in ' + Math.max(1, Math.floor(s / 60)) + ' min';
  return 'expires in ' + Math.floor(s / 3600) + ' h';
}
/** An ASCII progress bar (decoration; the numbers beside it carry the meaning). */
/** The figure every money bar shows, as the board counts it: company promises are in it where the item's terms count them. */
export function covered(it) {
  const cents = Number(it.covered_cents);
  return { cents, note: cents > Number(it.pledged_cents) + Number(it.collected_cents) ? ' covered, company promises included' : '' };
}
export function asciiBar(n, of, width = 20) {
  const k = of > 0 ? Math.max(0, Math.min(width, Math.round((n / of) * width))) : 0;
  return el('span', { class: 'bar-ascii', 'aria-hidden': 'true' }, ['[', '█'.repeat(k), el('span', { class: 'off', text: '░'.repeat(width - k) }), ']']);
}
export const who = (actor, kind) => (kind === 'agent' || /triage/.test(actor || '') ? 'Your agent' : 'You');

/** Refusal codes in words. */
const ERRORS = {
  slug_taken: 'That address is taken by another project. Pick another slug.',
  slug_reserved: 'The dashboard uses that word in its own addresses. Pick another slug.',
  bad_window: 'That time window is not one Upfund understands.',
  bad_cursor: 'That page of results is out of date. Search again.',
  invalid_input: 'Some of that input is not valid.',
  project_not_found: 'That project does not exist (any more).',
  feature_not_found: 'That item does not exist (any more).',
  config_revision_behind: 'The settings changed since this page loaded. Reload and try again.',
  nothing_to_update: 'Nothing changed.',
  adopt_first: 'Adopt it first: give it a title and summary in your own words.',
  owner_only: 'Only you can do that, signed in with your passkey.',
  unauthorized: 'You are signed out. Sign in again.',
  ship_url_must_be_public_https: 'The release link must be a public https address.',
  live_pledges_first: 'Pledges are still live on this project. Ship, decline or let each priced request lapse first.',
  already_archived: 'This project is already archived.',
  not_archived: 'This project is not archived.',
  project_archived: 'This project is archived: it takes nothing new until you restore it.',
  name_required: 'Give the project a name.',
  tagline_too_long: 'The one-line description is too long (200 characters at most).',
  not_github: 'That isn’t a GitHub name or link. Type a username or organisation, owner/repo, or paste a github.com link.',
  github_account_not_found: 'GitHub has no user or organisation by that name.',
  github_repo_not_found: 'GitHub has no public repo by that name. A private repo shows up once GitHub is connected.',
  github_rate_limited: 'GitHub’s hourly limit for lookups is used up. Try again later, or start blank.',
  github_unreachable: 'GitHub did not answer. Try again in a moment.',
  private_repo_needs_confirm: 'That repo is private on GitHub: publishing its name needs your tick.',
  secret_required: 'Set UPFUND_SECRET (32+ random characters) in .env and restart: it encrypts the keys kept on this server.',
  github_already_connected: 'GitHub is already connected. Disconnect it in Settings first.',
  github_not_connected: 'GitHub is not connected.',
  bad_state: 'That link did not come from this server and this sign-in. Start again from Settings → GitHub.',
  state_used_or_expired: 'That step was already finished, or took over an hour. Start again from Settings → GitHub.',
  code_used_or_expired: 'GitHub no longer accepts that code (it works once, within an hour). Start again.',
  github_owner_mismatch: 'GitHub made the App on a different account than you chose. Nothing was saved.',
  installation_not_found: 'That installation is not one of this App’s.',
  installation_account_mismatch: 'The App was installed on a different account than its owner.',
  label_exists: 'A label by that name is already on this project.',
  label_not_found: 'That label is not on this project (any more).',
  bad_label_name: 'A label name is one line of up to 50 characters, with no commas, quotes, backslashes or angle brackets.',
  reserved_label: 'upfund and upfund:… are Upfund’s own labels on GitHub. Pick another name.',
  bad_colour: 'Pick a colour from the palette.',
  github_secrets_unreadable: 'The stored GitHub keys can’t be read (UPFUND_SECRET changed). Disconnect and connect again.',
};
export const errorText = (j) => {
  const base = ERRORS[j.error] || 'Refused: ' + (j.error || 'unknown error') + '.';
  const detail = j.error === 'invalid_input' && j.errors && j.errors[0] ? ' ' + j.errors[0].path.replace(/^\//, '') + ': ' + j.errors[0].message + '.' : j.field ? ' (' + j.field + ')' : '';
  return base + detail + (j.hint && !ERRORS[j.error] ? ' ' + j.hint : '');
};

// ─── What just happened ───────────────────────────────────────────────────────────────────────
let toastTimer;
export function toast(content, bad) {
  const t = $('toast');
  const text = $('toast-text');
  text.textContent = '';
  text.append(...[].concat(content));
  t.classList.toggle('bad', Boolean(bad));
  t.hidden = false;
  clearTimeout(toastTimer);
  if (!bad) toastTimer = setTimeout(() => (t.hidden = true), 7000);
}

/** Where the maintainer is now, so an approval page can bring them back. */
export const here = () => location.pathname + (location.hash || '');
export const approveHref = (id) => '/admin/approve?id=' + encodeURIComponent(id) + '&return=' + encodeURIComponent(here());

/** Say what an op did: done, waiting for a decision (with the link), or refused and why. */
export function report(j, doneText) {
  if (j.status === 'done') toast(doneText || 'Done.');
  else if (j.status === 'approval_required') {
    const pass = j.approval.tier === 'passkey';
    toast([pass ? 'Waiting for your passkey: ' : 'Waiting for your confirm: ', j.approval.effect + ' ', el('a', { href: approveHref(j.approval.id), text: pass ? 'Approve with passkey' : 'Review' })]);
  } else toast(errorText(j), true);
  return j;
}

// ─── Agents as first-class users ──────────────────────────────────────────────────────────────
const kebab = (s) => s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
const quote = (v) => (/^[\w./:@-]+$/.test(String(v)) ? String(v) : '"' + String(v).replace(/(["\\$`])/g, '\\$1') + '"');

/**
 * The CLI line for an op, from its own schema: positional ids, then flags (required ones, and
 * those given). A true boolean is a bare flag (--all), a list is a,b, an optional project that
 * isn't given is left out (the CLI's default project applies).
 */
export function cliLine(o, vars = {}) {
  const words = ['upfund', ...o.cli];
  const props = (o.input && o.input.properties) || {};
  const required = new Set((o.input && o.input.required) || []);
  for (const p of o.pathParams) if (p !== 'project') words.push(vars[p] !== undefined ? quote(vars[p]) : '<' + kebab(p) + '>');
  for (const k of Object.keys(props)) {
    if (o.pathParams.includes(k) && k !== 'project') continue;
    const v = vars[k];
    if (k === 'project') {
      if (v || required.has('project')) words.push('--project', v ? quote(v) : '<project>');
      continue;
    }
    if (v === true) words.push('--' + kebab(k));
    else if (v === false) words.push('--no-' + kebab(k));
    else if (v !== undefined) words.push('--' + kebab(k), quote(Array.isArray(v) ? v.join(',') : v));
    else if (required.has(k)) words.push('--' + kebab(k), '<' + kebab(k) + '>');
  }
  return words.join(' ');
}

const TIER_NOTE = {
  none: 'Runs at once.',
  confirm: "Your agent's call waits for your one-click confirm.",
  passkey: 'Always waits for your passkey approval.',
};

/** "Do this with your agent": the CLI command and MCP tool for each op, from the registry. */
export function agentHint(names, vars = {}) {
  const rows = names
    .map((n) => OPS[n])
    .filter(Boolean)
    .map((o) =>
      o.ownerOnly
        ? el('div', { class: 'agent-row' }, [el('span', { class: 'dim', text: o.name + ': only you, here in the browser. Agents never get this one.' })])
        : el('div', { class: 'agent-row' }, [
            el('code', { class: 'cli', text: cliLine(o, vars) }),
            el('span', { class: 'dim' }, ['MCP tool ', el('code', { text: o.mcp }), '. ', o.approvalDependsOnInput ? 'Some calls wait for your confirm.' : TIER_NOTE[o.approval]]),
          ]),
    );
  if (!rows.length) return null;
  return el('details', { class: 'agent' }, [el('summary', { text: 'Do this with your agent' }), el('div', { class: 'agent-body' }, rows)]);
}

/** GitHub's names for the permissions, as its settings page shows them. */
export const PERM_NAMES = { metadata: 'Metadata', issues: 'Issues', pull_requests: 'Pull requests', checks: 'Checks' };
