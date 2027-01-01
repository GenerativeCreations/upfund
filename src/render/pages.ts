/**
 * The server-rendered public pages: the board (/p/:slug) and one item (/r/:id). Real titles,
 * descriptions, social tags and a canonical link, so a shared link previews properly and search
 * engines see the content. Every string is a message ID; every colour and size is a CSS variable
 * (public/upfund.css); every interpolation is escaped (html.ts). The script is external and does
 * only what needs a browser: the proof-of-work, votes, pledges, suggestions and comments.
 */
import { coveredCents } from '../core';
import type { Band } from '../lib/ranking';
import type { BoardData, Counts, ItemData, PublicItem } from './data';
import type { PublicMatch } from '../pledges/pools';
import { startingAmountCents, thanksLabel, type PledgeChoices } from '../pledges/config';
import type { TrackRecord } from '../pledges/track-record';
import { shareLines } from '../claims/share';
import { esc, html, jsonData, linkify, raw, safeUrl, type Raw } from './html';
import { countWord, fill, messages, type MessageId, type Messages } from './messages';

export interface PageContext {
  /** The deployment's public origin, for canonical and social links. */
  base: string;
  /** "How pledging works", the same words on every surface. */
  terms: string;
  /** Pledge rails configured on this deployment (stripe, paypal). */
  rails: string[];
  /** A configured rail can send company invoices (Stripe today). */
  companyPledges?: boolean;
}

const usd = (c: number) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`;
const day = (isoDate: string) => new Date(isoDate).toLocaleDateString('en-US', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const stamp = (isoDate: string) =>
  new Date(isoDate).toLocaleString('en-US', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }) + ' UTC';
const short = (s: string | null | undefined, n: number) => (!s ? '' : s.length > n ? `${s.slice(0, n - 1)}…` : s);
const DECIDED = ['shipped', 'declined', 'expired'];
const BANDS: Band[] = ['first', 'funded', 'next', 'abandon'];

function layout(o: { title: string; description: string; canonical: string; slug: string; accent: boolean; m: Messages; data: object; body: Raw; page: string; noindex?: boolean }): string {
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${o.title}</title>
<meta name="description" content="${o.description}">
${o.noindex ? raw('<meta name="robots" content="noindex">') : ''}
<link rel="canonical" href="${o.canonical}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Upfund">
<meta property="og:title" content="${o.title}">
<meta property="og:description" content="${o.description}">
<meta property="og:url" content="${o.canonical}">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${o.title}">
<meta name="twitter:description" content="${o.description}">
<link rel="stylesheet" href="/upfund.css">
${o.accent ? html`<link rel="stylesheet" href="/theme/${encodeURIComponent(o.slug)}.css">` : ''}
<script type="module" src="/upfund-board.js"></script>
</head>
<body class="upf" data-page="${o.page}">
<script type="application/json" id="upfund-data">${jsonData(o.data)}</script>
${o.body}
</body>
</html>
`.value;
}

/** The numbers the developer shows ("38 interest"), and the comment count. */
function numbers(f: PublicItem, counts: Counts, m: Messages): Raw {
  const parts: string[] = [];
  if (f.interest !== undefined) parts.push(fill(m['count.interest'], { n: f.interest, label: counts.labels.interest }));
  if (f.votes !== undefined) parts.push(fill(m['count.votes'], { n: f.votes, label: countWord(f.votes, counts.labels.votes) }));
  if (f.github_plus_ones) parts.push(fill(m['count.github'], { n: f.github_plus_ones }));
  // Declared agents: their own figure, never folded into the people's numbers.
  if (f.agent_votes) parts.push(fill(m['count.agents'], { n: f.agent_votes }));
  return parts.length ? html`<p class="upf-numbers">${parts.join(' · ')}</p>` : raw('');
}

type GoalParts = Pick<PublicItem, 'pledged_cents' | 'collected_cents'> & Partial<Pick<PublicItem, 'promised_cents' | 'all_or_nothing'>>;

/**
 * "Split the price": how many pledges at the form's starting amount cover what is left of the goal,
 * from the real pledged total. Only while pledges are open and there is a goal; nothing once it is
 * fully pledged (the money line already says so). No made-up people: it is arithmetic on the goal.
 */
export function splitLine(f: GoalParts & Pick<PublicItem, 'goal_cents' | 'pledges_open'>, choices: PledgeChoices, m: Messages): string | null {
  if (!f.pledges_open || !f.goal_cents) return null;
  const amount = startingAmountCents(choices);
  if (!(amount > 0)) return null;
  const got = coveredCents(f);
  const left = f.goal_cents - got;
  if (left <= 0) return null;
  const n = Math.ceil(left / amount);
  const vars = { n, amount: usd(amount), goal: usd(f.goal_cents), left: usd(left) };
  if (got === 0) return fill(m[n === 1 ? 'split.covers.one' : 'split.covers'], vars);
  return fill(m[n === 1 ? 'split.rest.one' : 'split.rest'], vars);
}

function money(f: PublicItem, m: Messages, choices?: PledgeChoices): Raw {
  if (!f.goal_cents) return raw('');
  const got = coveredCents(f);
  const backers = f.backers === 1 ? m['money.backer'] : fill(m['money.backers'], { n: f.backers });
  const line =
    f.status === 'shipped'
      ? fill(m['money.collected'], { collected: usd(f.collected_cents), goal: usd(f.goal_cents), backers })
      : fill(m['money.pledged'], { pledged: usd(f.pledged_cents), goal: usd(f.goal_cents), backers }) +
        (f.deadline_at && f.status === 'accepted' ? ` · ${fill(m['money.closes'], { date: day(f.deadline_at) })}` : '');
  const split = choices ? splitLine(f, choices, m) : null;
  // The bar is real money only (saved cards and payments), except on an all-or-nothing item whose terms
  // count company promises: there it is what decides whether anyone is charged. Promises always get
  // their own line, which says they aren't paid.
  const rule = f.all_or_nothing && f.pledges_open ? fill(m[f.all_or_nothing === 'cards' ? 'money.allOrNothing.cards' : 'money.allOrNothing'], { covered: usd(got), goal: usd(f.goal_cents) }) : null;
  return html`<div class="money"><progress class="bar" max="${f.goal_cents}" value="${Math.min(got, f.goal_cents)}">${usd(got)}</progress><p class="money-line">${line}</p>${companyLines(f, m)}${rule ? html`<p class="money-line upf-all-or-nothing">${rule}</p>` : ''}${split ? html`<p class="money-line upf-split">${split}</p>` : ''}</div>`;
}

const companies = (n: number, m: Messages) => (n === 1 ? m['money.company'] : fill(m['money.companies'], { n }));

/** Accepted company promises (never money) and, once their invoice is paid, the approved names. */
function companyLines(f: PublicItem, m: Messages): Raw {
  const out: Raw[] = [];
  if (f.promised_cents > 0) out.push(html`<p class="money-line upf-promised">${fill(m['money.promised'], { amount: usd(f.promised_cents), who: companies(f.promised_count, m) })}</p>`);
  if (f.invoiced_cents > 0) out.push(html`<p class="money-line upf-invoiced">${fill(m['money.invoiced'], { amount: usd(f.invoiced_cents), who: companies(f.invoiced_count, m) })}</p>`);
  if (f.funded_by.length) out.push(html`<p class="money-line upf-funded-by">${fill(m['money.fundedBy'], { names: f.funded_by.join(', ') })}</p>`);
  return html`${out}`;
}

/**
 * A live match on an item open for pledges: "Pledges here are matched $1 for every $1 by <name>…".
 * The name is the maintainer's approved version, or "a sponsor". Shown only for accepted offers.
 */
function matchLines(f: PublicItem, all: PublicMatch[], m: Messages, now = Date.now()): Raw | string {
  if (!f.pledges_open) return '';
  // Only while it still counts new pledges: past its end date a new backer would not be matched.
  const here = all.filter((x) => (x.feature_id === null || x.feature_id === f.id) && Date.parse(x.ends_at) > now);
  return html`${here.map((x) =>
    x.left_cents > 0
      ? html`<p class="money-line upf-match">${fill(m['match.line'], { date: day(x.ends_at), rate: `${usd(x.ratio_pct)} for every $1`, who: x.name ?? m['match.sponsor'], per: usd(x.per_pledge_cap_cents), cap: usd(x.cap_cents), left: usd(x.left_cents) })}</p>`
      : html`<p class="money-line upf-match">${fill(m['match.usedUp'], { who: x.name ?? m['match.sponsor'] })}</p>`,
  )}`;
}

/**
 * "Match small pledges as a sponsor": an offer the maintainer accepts before it shows. By card (saved,
 * charged per item only on pledges collected) or by invoice. Item page, while pledges are open.
 */
function offerForm(f: PublicItem, m: Messages, ctx: PageContext, d: ItemData): Raw | string {
  if (!f.pledges_open || !d.offer || !ctx.rails.includes('stripe')) return '';
  const o = d.offer;
  return html`<details class="upf-company upf-offer"><summary>${m['offer.summary']}</summary>
  <form id="match-offer" class="form" data-id="${f.id}" autocomplete="on">
    <p class="upf-muted small">${m['offer.intro']}</p>
    <label>${m['offer.ratio']}<select name="ratio">${o.ratios.map((r) => html`<option value="${r}"${r === 100 ? raw(' selected') : ''}>${usd(r)} for every $1</option>`)}</select></label>
    <label>${m['offer.per']} <input type="number" name="per" min="${Math.ceil(o.perMinCents / 100)}" max="${Math.floor(o.perMaxCents / 100)}" step="1" value="${Math.max(Math.ceil(o.perMinCents / 100), Math.min(25, Math.floor(o.perMaxCents / 100)))}" required></label>
    <label>${m['offer.cap']} <input type="number" name="cap" min="${Math.ceil(o.minCents / 100)}" max="${Math.floor(o.maxCents / 100)}" step="1" value="${Math.ceil(o.minCents / 100)}" required></label>
    <label>${m['offer.days']} <input type="number" name="days" min="1" max="${o.maxDays}" step="1" value="30" required></label>
    <label class="upf-check"><input type="checkbox" name="project"> ${m['offer.project']}</label>
    <label class="upf-check"><input type="checkbox" name="recognize"> ${m['offer.recognize']}</label>
    <label>${m['offer.name']}<input name="recognition" maxlength="60"></label>
    <fieldset><legend class="small">${m['offer.payBy']}</legend>
      <label class="upf-check"><input type="radio" name="collect_by" value="card" checked> ${m['offer.card']}</label>
      ${ctx.companyPledges ? html`<label class="upf-check"><input type="radio" name="collect_by" value="invoice"> ${m['offer.invoice']}</label>` : ''}
    </fieldset>
    <div class="upf-offer-invoice" hidden>
      <label>${m['company.name']}<input name="name" maxlength="256" autocomplete="organization"></label>
      <label>${m['company.email']}<input type="email" name="email" maxlength="320" autocomplete="email"></label>
      <label>${m['company.po']}<input name="po" maxlength="140"></label>
    </div>
    <p class="row"><button type="submit">${m['offer.button']}</button></p>
    <p class="upf-company-done upf-note" role="status" hidden></p>
  </form></details>`;
}

/** Tax ID types offered on the company form (a short list of Stripe's; the provider checks the value). */
const TAX_TYPES = [['eu_vat', 'EU VAT'], ['gb_vat', 'UK VAT'], ['us_ein', 'US EIN'], ['au_abn', 'Australian ABN'], ['ca_bn', 'Canadian BN'], ['ch_vat', 'Swiss VAT'], ['no_vat', 'Norwegian VAT']] as const;

/**
 * "Pledge as a company": a promise to pay an invoice if it ships. No card. Shown on the item page
 * while pledges are open and a rail can invoice. The billing details go to the maintainer only.
 */
function companyForm(f: PublicItem, m: Messages, ctx: PageContext, d: ItemData): Raw | string {
  if (!f.pledges_open || !ctx.companyPledges || !d.company) return '';
  const minUsd = Math.ceil(d.company.minCents / 100);
  const maxUsd = Math.floor(d.company.maxCents / 100);
  return html`<details class="upf-company"><summary>${m['company.summary']}</summary>
  <form id="company-pledge" class="form" data-id="${f.id}" autocomplete="on">
    <p class="upf-muted small">${m['company.intro']}</p>
    <label>${m['company.amount']} <input type="number" name="amount" min="${minUsd}" max="${maxUsd}" step="1" value="${minUsd}" required inputmode="numeric"></label>
    <label>${m['company.name']}<input name="name" maxlength="256" required autocomplete="organization"></label>
    <label>${m['company.email']}<input type="email" name="email" maxlength="320" required autocomplete="email"></label>
    <label>${m['company.po']}<input name="po" maxlength="140"></label>
    <label>${m['company.reference']}<input name="reference" maxlength="140"></label>
    <label>${m['company.country']}<input name="country" maxlength="2" pattern="[A-Za-z]{2}" autocomplete="country"></label>
    <label>${m['company.taxType']}<select name="tax_type"><option value="">—</option>${TAX_TYPES.map(([v, l]) => html`<option value="${v}">${l}</option>`)}</select></label>
    <label>${m['company.taxValue']}<input name="tax_value" maxlength="64"></label>
    <label class="upf-check"><input type="checkbox" name="recognize"> ${m['company.recognize']}</label>
    <label>${m['company.recognizeName']}<input name="recognition" maxlength="60"></label>
    <p class="upf-muted small">${m['company.private']}</p>
    <p class="row"><button type="submit">${m['company.button']}</button></p>
    <p class="upf-company-done upf-note" role="status" hidden></p>
  </form></details>`;
}

/** Who is building it (or built it), with their pull request. Logins and numbers only. */
function claimLines(f: PublicItem, m: Messages): Raw | string {
  if (!f.claims.length) return '';
  return html`${f.claims.map((c) => {
    const [before, after = ''] = m[c.built ? 'claim.built' : 'claim.building'].split('{who}');
    const pull = c.pull ? html` · <a href="${c.pull.url}" rel="noopener nofollow">${fill(m[c.pull.draft ? 'claim.draft' : 'claim.pull'], { n: c.pull.number })}</a>` : '';
    return html`<p class="upf-claim"><span aria-hidden="true">🔨</span> ${before}<a href="https://github.com/${encodeURIComponent(c.login)}" rel="noopener nofollow">@${c.login}</a>${after}${pull}</p>`;
  })}`;
}
/** The builder's share: what whoever builds it is promised, then owed and paid, in fixed words. */
function shareWords(f: PublicItem): Raw | string {
  if (!f.builder_share) return '';
  return html`<div class="upf-share small">${shareLines(f.builder_share, f.status).map((l) => html`<p>${l}</p>`)}</div>`;
}
/** How to take an open item: a comment on its issue. GitHub is the sign-in. */
function claimHow(d: ItemData, m: Messages): Raw | string {
  if (!d.claimOn) return '';
  const parts = m['claim.how'].split(/(\{command\}|\{issue\})/);
  return html`<p class="small upf-claim-how">${parts.map((p) => (p === '{command}' ? html`<code>/upfund claim</code>` : p === '{issue}' ? html`<a href="${d.claimOn!.url}" rel="noopener nofollow">#${d.claimOn!.number}</a>` : p))}</p>`;
}

function outcome(f: PublicItem, m: Messages): Raw {
  if (f.status === 'shipped') {
    const href = safeUrl(f.ship_url);
    return html`<p class="outcome">${fill(m['outcome.shipped'], { date: f.shipped_at ? day(f.shipped_at) : '' })} ${href ? html`<a href="${href}" rel="noopener nofollow">${m['outcome.release']}</a>` : ''}</p>${thanks(f, m)}`;
  }
  if (f.status === 'declined' || f.status === 'expired') {
    const reason = f.status === 'declined' && f.close_reason ? ` ${fill(m['outcome.reason'], { reason: f.close_reason })}` : '';
    return html`<p class="outcome">${m[f.status === 'declined' ? 'outcome.declined' : 'outcome.expired']}${reason}</p>`;
  }
  return raw('');
}

/**
 * "Thank the builder": the contributor's own page, set by the maintainer's passkey approval. It
 * names where it goes (a known service and its host, or the host alone), opens outside Upfund, and
 * sends nothing with it: Upfund never touches that money.
 */
function thanks(f: PublicItem, m: Messages): Raw | string {
  const href = f.status === 'shipped' ? safeUrl(f.thanks_url) : null;
  if (!href || !href.startsWith('https:')) return '';
  const l = thanksLabel(href);
  const where = l.service ? fill(m['thanks.on'], { service: l.service, host: l.host }) : fill(m['thanks.at'], { host: l.host });
  return html`<p class="upf-thanks"><a class="upf-button secondary" href="${href}" rel="noopener noreferrer nofollow" target="_blank">${m['thanks.button']}</a> <span class="upf-muted small">${where}</span></p>`;
}

/** The one-click amounts, as buttons that fill the amount box (they never submit by themselves). */
function presets(choices: PledgeChoices, start: number, m: Messages): Raw | string {
  if (!choices.presetsCents.length) return '';
  return html`<span class="upf-presets" role="group" aria-label="${m['pledge.presets']}">${choices.presetsCents.map(
    (c) => html`<button type="button" class="secondary upf-preset" data-dollars="${c / 100}" aria-pressed="${c === start ? 'true' : 'false'}">${usd(c)}</button>`,
  )}</span>`;
}

/** The amount box, inside the board's bounds, starting on the middle preset. */
function amountBox(choices: PledgeChoices, value: number | null, m: Messages, describedBy?: string): Raw {
  const minUsd = Math.ceil(choices.minCents / 100);
  const maxUsd = Math.floor(choices.maxCents / 100);
  return html`<label class="amount">$ <input type="number" name="amount" min="${minUsd}" max="${maxUsd}" step="1"${value !== null ? html` value="${value}"` : ''} inputmode="numeric" required aria-label="${m['pledge.amount']}"${describedBy ? html` aria-describedby="${describedBy}"` : ''}></label>`;
}

function actions(f: PublicItem, m: Messages, ctx: PageContext, choices: PledgeChoices): Raw {
  const open = ['staged', 'roadmap', 'accepted'].includes(f.status) && !f.archived;
  const vote = open
    ? html`<button type="button" class="vote secondary" data-id="${f.id}" data-number="${f.number ?? ''}">${m['vote.button']}</button>`
    : html`<button type="button" class="vote secondary" disabled>${m['vote.closed']}</button>`;
  let pledge: Raw | string = '';
  if (f.pledges_open) {
    const paypal = ctx.rails.includes('paypal');
    const card = ctx.rails.includes('stripe') || !paypal;
    const start = startingAmountCents(choices);
    pledge = html`<form class="pledge" data-id="${f.id}">
      ${presets(choices, start, m)}
      ${amountBox(choices, start / 100, m)}
      <button type="submit" data-rail=""${card ? '' : raw(' hidden')}>${paypal ? m['pledge.card'] : m['pledge.button']}</button>
      ${paypal ? html`<button type="submit" class="secondary paypal" data-rail="paypal">${m['pledge.paypal']}</button>` : ''}
    </form>`;
  }
  return html`<div class="actions">${vote}${pledge}</div>`;
}

/**
 * The slim bar on a public page: the project's name and, when set, its own site and repository.
 * Nothing of the maintainer's tooling is linked from a public page.
 */
function projectBar(p: BoardData['project']): Raw {
  const site = safeUrl(p.site_url);
  const repo = safeUrl(p.repo_url);
  return html`<nav class="upf-bar" aria-label="${p.name}"><div class="upf-bar-in"><a class="upf-bar-name" href="/p/${encodeURIComponent(p.slug)}">${p.name}</a>${site || repo ? html`<span class="upf-bar-links">${site ? html`<a href="${site}" rel="noopener nofollow">Website</a>` : ''}${repo ? html`<a href="${repo}" rel="noopener nofollow">Source</a>` : ''}</span>` : ''}</div></nav>`;
}

const chip = (f: PublicItem, m: Messages) =>
  html`<span class="chip" data-status="${f.status}">${m[`status.${f.status}` as MessageId] ?? f.status}</span>${f.asked_by_agent ? html` <span class="chip upf-agent-chip">${m['item.byAgent']}</span>` : ''}`;
const num = (f: { number: number | null }) => (f.number ? html`<span class="upf-num">#${f.number}</span> ` : '');

function card(f: PublicItem, d: { counts: Counts; pledge: PledgeChoices; matches?: PublicMatch[] }, m: Messages, ctx: PageContext): Raw {
  return html`<li class="item upf-card" data-id="${f.id}" data-status="${f.status}">
  <div class="item-top"><h3 class="title"><a href="/r/${encodeURIComponent(f.id)}">${num(f)}${f.title}</a></h3>${chip(f, m)}</div>
  ${f.body ? html`<p class="body">${linkify(short(f.body, 280))}</p>` : ''}
  ${money(f, m, d.pledge)}${matchLines(f, d.matches ?? [], m)}${outcome(f, m)}${claimLines(f, m)}${f.builder_share && !f.claims.length && ['roadmap', 'accepted'].includes(f.status) ? html`<p class="upf-claim">${f.builder_share.percent}% of the pledges goes to <a href="/r/${encodeURIComponent(f.id)}">whoever builds it</a></p>` : ''}${numbers(f, d.counts, m)}
  ${actions(f, m, ctx, d.pledge)}
</li>`;
}

const clientData = (slug: string, d: { display: BoardData['display']; counts: Counts }, m: Messages, ctx: PageContext) => ({
  slug,
  messages: m,
  interestLabel: d.counts.labels.interest,
  rails: ctx.rails,
  suggest: d.display.duplicates.suggest,
  askDifference: d.display.duplicates.askDifference,
});

function updated(counts: Counts, m: Messages) {
  const every = counts.refresh.replace(/^1([hmd])$/, (_, u: string) => ({ h: 'hour', m: 'minute', d: 'day' })[u] ?? u);
  return counts.refreshed_at ? fill(m['board.updated'], { time: stamp(counts.refreshed_at), every }) : fill(m['board.updated.never'], { every });
}

/** The delivery track record, from the board's own records; nothing at all before the first outcome. */
function recordLine(r: TrackRecord | null): Raw | string {
  if (!r) return '';
  return html`<p class="upf-record small" id="track-record"><span class="upf-record-h">Track record</span> ${r.line}</p>`;
}

export function boardPage(d: BoardData, ctx: PageContext): string {
  const m = messages(d.display.copy);
  const vars = { project: d.project.name };
  const open = d.features.filter((f) => !DECIDED.includes(f.status));
  const roadmap = open.filter((f) => f.list === 'roadmap');
  const requests = open.filter((f) => f.list === 'community');
  const decided = d.features.filter((f) => DECIDED.includes(f.status));
  const bands = BANDS.map((b) => ({ b, items: roadmap.filter((f) => f.band === b) })).filter((x) => x.items.length);
  const title = fill(m['board.heading'], vars);
  const description = short(d.project.tagline || fill(m['board.description'], vars), 200);
  const archived = Boolean(d.project.archived_at);

  const body = html`${projectBar(d.project)}<main class="upf-wrap">
  <header class="upf-head">
    <p class="upf-eyebrow">${m['board.eyebrow']}</p>
    <h1>${title}</h1>
    ${d.project.tagline ? html`<p class="upf-muted">${d.project.tagline}</p>` : ''}
    ${recordLine(d.record)}
    ${archived ? html`<p class="upf-note upf-archived" role="note">${m['board.archived']}</p>` : html`<p class="upf-head-actions"><a class="upf-button" href="#suggest">${m['board.suggest']}</a></p>`}
  </header>
  ${ctx.terms ? html`<section class="upf-terms" aria-labelledby="terms-h"><h2 id="terms-h">${m['terms.heading']}</h2><p>${ctx.terms}</p></section>` : ''}
  <p id="upf-note" class="upf-note" role="status" hidden></p>
  <div class="upf-columns">
    <section class="upf-col" aria-labelledby="roadmap-h">
      <h2 id="roadmap-h">${m['board.roadmap']}</h2>
      ${bands.length
        ? bands.map(({ b, items }) => html`<h3 class="upf-band" data-band="${b}">${m[`band.${b}` as MessageId]}</h3><ol class="list">${items.map((f) => card(f, d, m, ctx))}</ol>`)
        : html`<p class="upf-muted upf-empty">${m['board.empty.roadmap']}</p>`}
    </section>
    <section class="upf-col" aria-labelledby="requests-h">
      <h2 id="requests-h">${m['board.requests']}</h2>
      <p class="upf-muted small">${m['board.requests.hint']}</p>
      ${requests.length ? html`<ol class="list">${requests.map((f) => card(f, d, m, ctx))}</ol>` : html`<p class="upf-muted upf-empty">${m[archived ? 'board.empty.requests.closed' : 'board.empty.requests']}</p>`}
    </section>
  </div>
  ${decided.length ? html`<section class="upf-decided" aria-labelledby="decided-h"><h2 id="decided-h">${m['board.decided']}</h2><ol class="list">${decided.map((f) => card(f, d, m, ctx))}</ol></section>` : ''}
  ${archived
    ? ''
    : html`<form id="suggest" class="upf-card form" autocomplete="off">
    <h2>${m['submit.heading']}</h2>
    ${d.display.scope ? html`<p class="upf-scope">${d.display.scope}</p>` : ''}
    <label>${m['submit.title']}<input name="title" maxlength="140" required></label>
    <div id="similar" class="upf-similar" hidden aria-live="polite">
      <p class="upf-similar-head">${m['similar.heading']}</p>
      <ul class="upf-similar-list"></ul>
      <button type="button" id="post-anyway" class="secondary">${m['similar.different']}</button>
    </div>
    <div id="differ" class="upf-differ" hidden>
      <label><span id="differ-label"></span><input name="differ" maxlength="300"></label>
      <p class="row"><button type="button" id="differ-skip" class="secondary">${m['similar.skip']}</button><button type="button" id="differ-post">${m['similar.post']}</button></p>
    </div>
    <label>${m['submit.body']}<textarea name="body" rows="3" maxlength="4000"></textarea></label>
    <p class="row"><button type="submit" id="submit-button">${m['submit.button']}</button></p>
    <p class="upf-muted small">${m['submit.note']}</p>
  </form>`}
  <footer class="upf-foot upf-muted small"><span>${updated(d.counts, m)}</span> <span><a href="/privacy">Privacy</a> · ${m['board.powered']}</span></footer>
</main>`;

  return layout({
    title,
    description,
    canonical: `${ctx.base}/p/${encodeURIComponent(d.project.slug)}`,
    slug: d.project.slug,
    accent: Boolean(d.display.theme.accent || d.display.theme.radius !== null),
    m,
    data: clientData(d.project.slug, d, m, ctx),
    body,
    page: 'board',
  });
}

export function itemPage(d: ItemData, ctx: PageContext): string {
  const m = messages(d.display.copy);
  const f = d.item;
  const title = `${f.number ? `#${f.number} ` : ''}${f.title} · ${d.project.name}`;
  const description = short(f.body || fill(m['board.description'], { project: d.project.name }), 200);
  const openThread = f.source === 'visitor' && ['staged', 'roadmap', 'accepted'].includes(f.status) && !f.archived;

  const body = html`${projectBar(d.project)}<main class="upf-wrap upf-item">
  <p class="upf-back"><a href="/p/${encodeURIComponent(d.project.slug)}">${fill(m['item.back'], { project: d.project.name })}</a></p>
  <p id="upf-note" class="upf-note" role="status" hidden></p>
  <article class="item upf-card" data-id="${f.id}" data-status="${f.status}">
    <div class="item-top"><h1 class="title">${num(f)}${f.title}</h1>${chip(f, m)}</div>
    <p class="upf-muted small">${m[f.list === 'community' ? 'list.community' : 'list.roadmap']}</p>
    ${f.body ? html`<p class="body">${linkify(f.body)}</p>` : ''}
    ${f.differs_from.map((x) => {
      const [before, after = ''] = m['item.differs'].split('{n}');
      return html`<aside class="upf-differs"><p>${before}<a href="/r/${encodeURIComponent(x.itemId)}">#${x.number ?? '?'}</a>${after}</p><blockquote>${x.note}</blockquote></aside>`;
    })}
    ${money(f, m, d.pledge)}${matchLines(f, d.matches ?? [], m)}${outcome(f, m)}${claimLines(f, m)}${shareWords(f)}${numbers(f, d.counts, m)}
    ${actions(f, m, ctx, d.pledge)}
    ${companyForm(f, m, ctx, d)}
    ${offerForm(f, m, ctx, d)}
    ${d.vetted && f.status !== 'staged' ? html`<p class="small"><a href="/r/${encodeURIComponent(f.id)}/brief.md">${m['item.brief']}</a></p>` : ''}
    ${claimHow(d, m)}
  </article>
  ${f.source === 'visitor'
    ? html`<section class="upf-thread" aria-labelledby="thread-h">
    <h2 id="thread-h">${m['item.discussion']}</h2>
    ${d.comments.length
      ? html`<ol class="upf-comments">${d.comments.map((c) => html`<li class="upf-comment"><p class="upf-comment-meta"><strong>${c.author}</strong> <time datetime="${c.created_at}">${stamp(c.created_at)}</time></p><p class="body">${linkify(c.body)}</p></li>`)}</ol>`
      : html`<p class="upf-muted">${m['item.discussion.none']}</p>`}
    ${openThread
      ? html`<form id="comment" class="form" data-id="${f.id}">
      <label>${m['comment.body']}<textarea name="body" rows="3" maxlength="2000" required></textarea></label>
      <label>${m['comment.author']}<input name="author" maxlength="40"></label>
      <p class="row"><button type="submit">${m['comment.button']}</button></p>
    </form>`
      : ''}
  </section>`
    : ''}
  <footer class="upf-foot upf-muted small"><span>${updated(d.counts, m)}</span> <span><a href="/privacy">Privacy</a> · ${m['board.powered']}</span></footer>
</main>`;

  return layout({
    title,
    description,
    canonical: `${ctx.base}/r/${encodeURIComponent(f.id)}`,
    slug: d.project.slug,
    accent: Boolean(d.display.theme.accent || d.display.theme.radius !== null),
    m,
    data: clientData(d.project.slug, d, m, ctx),
    body,
    page: 'item',
    noindex: d.held,
  });
}

/** One open board on the front page: its name, its own line, and how many ideas it lists. */
export interface FrontBoard {
  slug: string;
  name: string;
  tagline?: string | null;
  features_count?: number;
}

/**
 * The front door for someone who isn't signed in: what Upfund is, the boards open here, and where
 * the code lives (only when UPFUND_SOURCE_URL is set). Sign-in is one link in the bar. It says
 * "pledge" as something you can do here only when a rail is set up.
 */
export function frontPage(o: { base: string; boards: FrontBoard[]; pledges: boolean; source: string | null; tradenomics?: boolean }): string {
  const title = 'Upfund: pre-orders for features';
  const description = 'A public roadmap where people vote on features and pledge money toward them. Nobody is charged until the feature ships.';
  const code = (o.source ?? '').startsWith('https:') ? safeUrl(o.source) : null;
  const ideas = (n: number) => (n === 1 ? '1 idea' : `${n} ideas`);
  return html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<link rel="canonical" href="${o.base}/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Upfund">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:url" content="${o.base}/">
<meta name="twitter:card" content="summary">
<link rel="stylesheet" href="/upfund.css">
</head>
<body class="upf">
<nav class="upf-bar" aria-label="Upfund"><div class="upf-bar-in"><a class="upf-bar-name" href="/">Upfund</a><span class="upf-bar-links">${code ? html`<a href="${code}" rel="noopener">Source code</a>` : ''}<a href="/admin">Sign in</a></span></div></nav>
<main class="upf-wrap upf-front">
  <header class="upf-front-head">
    <h1>Pre-orders for features</h1>
    <p class="upf-front-lede">Upfund is a public roadmap for a software project. People vote on what gets built next and pledge money toward it. Nobody is charged until the feature ships.</p>
    ${o.boards.length || code ? html`<p class="row">${o.boards.length ? html`<a class="upf-button" href="#boards">See the boards</a>` : ''}${code ? html`<a class="upf-button${o.boards.length ? ' secondary' : ''}" href="${code}" rel="noopener">Get the code</a>` : ''}</p>` : ''}
  </header>
  ${o.boards.length
    ? html`<section id="boards" aria-labelledby="boards-h">
    <h2 id="boards-h">Open boards</h2>
    <ul class="upf-front-boards">${o.boards.map((b) => html`<li class="upf-card"><h3 class="title"><a href="/p/${encodeURIComponent(b.slug)}">${b.name}</a></h3>${b.tagline ? html`<p class="body">${b.tagline}</p>` : ''}${b.features_count ? html`<p class="upf-numbers">${ideas(b.features_count)}</p>` : ''}</li>`)}</ul>
  </section>`
    : ''}
  <section aria-labelledby="how-h">
    <h2 id="how-h">How it works</h2>
    <ol class="upf-front-steps">
      <li><strong>Ask and vote.</strong> Anyone can suggest a feature or vote for one. No account needed.</li>
      <li><strong>Pledge.</strong> The developer puts a price and a deadline on a feature. Backers save a card or PayPal account, and can cancel until it ships.</li>
      <li><strong>Ship.</strong> Each pledge is charged once, after the release is out. If the feature is declined or misses its deadline, nobody pays.</li>
    </ol>
    ${o.pledges ? '' : html`<p class="upf-note">Pledges aren’t switched on here yet. You can vote and suggest features${o.boards.length ? ' today' : ' once a board opens'}.</p>`}
  </section>
  ${o.tradenomics
    ? html`<section aria-labelledby="earn-h">
    <h2 id="earn-h">Get paid to build</h2>
    <p>A project can promise part of a feature’s pledges to whoever builds it. <a href="/tradenomics">See how Tradenomics works</a>.</p>
  </section>`
    : ''}
  ${code
    ? html`<section aria-labelledby="own-h">
    <h2 id="own-h">Run your own</h2>
    <p>Upfund runs on your own server and takes pledges through your own Stripe or PayPal account. <a href="${code}" rel="noopener">The code and setup guide are on ${new URL(code).host}</a>.</p>
  </section>`
    : ''}
  <footer class="upf-foot upf-muted small"><a href="/privacy">Privacy</a></footer>
</main>
</body>
</html>
`.value;
}

/** The small wordmark on Upfund's own screens (sign-in, first run, 404). Decoration: aria-hidden. */
export const WORDMARK = String.raw`              __                 _
 _  _  _ __  / _| _  _  _ _   __| |
| || || '_ \|  _|| || || ' \ / _` + '`' + String.raw` |
 \_,_|| .__/|_|   \_,_||_||_|\__,_|
      |_|`;

/**
 * "Nothing here": Upfund's own page, in the maintainer tool's terminal look. It names what was
 * asked for (escaped) and what to do; it links nowhere a visitor shouldn't go.
 */
export function notFoundPage(what: string, asked = ''): string {
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Not found · Upfund</title><link rel="stylesheet" href="/admin/admin.css"></head><body class="term"><main class="solo" id="main">
<pre class="wordmark" aria-hidden="true">${WORDMARK}</pre>
<section class="panel" aria-labelledby="nf-h"><h1 class="panel-h" id="nf-h">404: not found</h1>
${asked ? html`<p>You asked for <code>${asked}</code></p>` : ''}
<p>${what}</p>
<p class="muted">Check the address for a typo. A link someone shared may point at a board that was renamed or removed.</p>
</section></main></body></html>`.value;
}

/**
 * What this server keeps about a visitor, in plain words. Every line describes the code as it is
 * (votes/, pledges/, db.ts): change what is stored, and change this page with it.
 */
export function privacyPage(o: { who: string; contact: string | null; keyDays: number; rails: string[]; judge: boolean; email: boolean }): string {
  const pay = o.rails.map((r) => (r === 'paypal' ? 'PayPal' : 'Stripe')).join(' or ');
  return html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Privacy</title><link rel="stylesheet" href="/upfund.css"></head><body class="upf"><main class="upf-wrap upf-item">
<h1>What this site keeps about you</h1>
<p>This site is run by ${o.who}. There are no ads and no trackers, and you don't need an account.</p>
<h2>If you only read</h2>
<p>Nothing about you is saved by this site. The company that hosts it may keep its own logs, with your internet address in them.</p>
<h2>If you vote, comment or post a request</h2>
<ul>
<li>What you write is public, with the name you type, if you type one.</li>
<li>Your browser keeps a random number, so that your vote counts once. This site saves it with your vote.</li>
<li>Your internet address is not saved. A scrambled form of it is, to catch people who vote many times. It is erased after ${o.keyDays} days, or sooner if the request closes.</li>
${o.judge ? html`<li>The words of a request are sent to Jev, an AI service, to look for requests that say the same thing.</li>` : ''}
</ul>
${pay ? html`<h2>If you pledge</h2>
<ul>
<li>You give your card or account details to ${pay}. This site never sees them. It keeps a reference that lets it charge your pledge once, if the feature ships.</li>
<li>It keeps your email address, the amount and the terms you agreed to. On this site, only ${o.who} can see your email address.</li>
<li>A scrambled form of the network you pledged from is kept with it, to catch people who start many pledges at once.</li>
<li>If you pledge as a company, it also keeps the billing details you type.</li>
${o.email ? html`<li>Messages about your pledge are sent through Resend, an email service.</li>` : ''}
</ul>` : ''}
<h2>Your choices</h2>
<p>${pay ? 'You can cancel a pledge yourself, with the link you got when you made it. ' : ''}To see or erase what is kept about you, ${o.contact ? html`write to <a href="mailto:${o.contact}">${o.contact}</a>` : html`ask ${o.who}`}. Records of payments may have to be kept for tax.</p>
</main></body></html>`.value;
}

/** A theme stylesheet from the project's settings (validated colours and sizes only). */
export function themeCss(theme: { accent: string | null; radius: number | null }): string {
  const vars = [theme.accent ? `--upfund-accent: ${theme.accent};` : '', theme.radius !== null ? `--upfund-radius: ${theme.radius}px;` : ''].filter(Boolean).join(' ');
  return `:root { ${vars} }\n`;
}

/**
 * The iframe mode: read and vote only, for sites that can't vouch for their own security. A
 * cross-origin frame is a real browser boundary: the host page can't read or change it. It holds
 * no money: Pledge opens the item's page on this deployment in a new top-level window.
 */
export function embedPage(d: BoardData, ctx: PageContext): string {
  const m = messages(d.display.copy);
  const out = raw(' target="_blank" rel="noopener noreferrer"');
  const open = d.features.filter((f) => !DECIDED.includes(f.status));
  const row = (f: PublicItem) => html`<li class="item upf-card" data-id="${f.id}" data-status="${f.status}">
    <div class="item-top"><h3 class="title"><a href="/r/${encodeURIComponent(f.id)}"${out}>${num(f)}${f.title}</a></h3>${chip(f, m)}</div>
    ${numbers(f, d.counts, m)}
    <div class="actions">
      ${f.archived ? '' : html`<button type="button" class="vote secondary" data-id="${f.id}" data-number="${f.number ?? ''}">${m['vote.button']}</button>`}
      ${f.pledges_open ? html`<a class="upf-button" href="/r/${encodeURIComponent(f.id)}"${out}>${m['embed.pledge']}</a>` : ''}
    </div>
  </li>`;
  const list = (items: PublicItem[], heading: MessageId) =>
    items.length ? html`<section class="upf-col"><h2>${m[heading]}</h2><ol class="list">${items.map(row)}</ol></section>` : '';
  const body = html`<main class="upf-wrap upf-embed">
  <header class="upf-head"><h1>${fill(m['board.heading'], { project: d.project.name })}</h1>
    <p class="row"><a class="upf-button" href="/p/${encodeURIComponent(d.project.slug)}#suggest"${out}>${m['embed.suggest']}</a>
    <a href="/p/${encodeURIComponent(d.project.slug)}"${out}>${m['embed.open']}</a></p></header>
  <p id="upf-note" class="upf-note" role="status" hidden></p>
  <div class="upf-columns">${list(open.filter((f) => f.list === 'roadmap'), 'board.roadmap')}${list(open.filter((f) => f.list === 'community'), 'board.requests')}</div>
  <footer class="upf-foot upf-muted small"><span>${updated(d.counts, m)}</span> <span><a href="/privacy">Privacy</a> · ${m['board.powered']}</span></footer>
</main>`;
  return layout({
    title: fill(m['board.heading'], { project: d.project.name }),
    description: short(d.project.tagline || fill(m['board.description'], { project: d.project.name }), 200),
    canonical: `${ctx.base}/p/${encodeURIComponent(d.project.slug)}`,
    slug: d.project.slug,
    accent: Boolean(d.display.theme.accent || d.display.theme.radius !== null),
    m,
    data: clientData(d.project.slug, d, m, ctx),
    body,
    page: 'embed',
  });
}

/** A pledge link an agent drafted, as the review page reads it. Only these three things come from the link. */
export interface PledgeDraft {
  /** The suggested amount when it is a whole number of dollars within the board's bounds; else null. */
  amountUsd: number | null;
  /** What the link suggested when it was out of bounds or not a whole number (to say so). */
  suggested: string | null;
  /** The agent's note, cleaned plain text, or null. */
  note: string | null;
  /** The note reads like instructions (votes/text.ts): say so beside it. */
  noteSuspect: boolean;
  agent: string | null;
  /** The link came from an agent (it carried a note or an agent name). */
  fromAgent: boolean;
}

/**
 * The review screen a human lands on from a pledge link their agent drafted. It never submits by
 * itself: the human reads where they are (the origin, large), what the item is in the maintainer's
 * words, why their agent suggested it (marked as the agent's), sets the amount within the board's
 * bounds, and only then continues to the normal checkout and its consent terms. The link can't
 * change the item (it is the path) or the payee (this deployment's own payment account).
 */
export function pledgeReviewPage(d: ItemData, ctx: PageContext, draft: PledgeDraft, bounds: PledgeChoices): string {
  const m = messages(d.display.copy);
  const f = d.item;
  const host = new URL(ctx.base).host;
  const textVetted = f.source === 'maintainer' || d.vetted;
  const paypal = ctx.rails.includes('paypal');
  const card = ctx.rails.includes('stripe') || !paypal;

  const body = html`${projectBar(d.project)}<main class="upf-wrap upf-item upf-review">
  <section class="upf-origin" aria-labelledby="origin-h">
    <p class="upf-origin-label" id="origin-h">You are on</p>
    <p class="upf-origin-host"><strong>${host}</strong></p>
    <p class="small">A pledge here goes to whoever runs <strong>${host}</strong>. Check that this is the project you mean before you continue: a link, even from your own agent, can point anywhere.</p>
  </section>
  <p id="upf-note" class="upf-note" role="status" hidden></p>
  <h1>Review a pledge</h1>
  <article class="item upf-card" data-id="${f.id}" data-status="${f.status}">
    <p class="upf-muted small">${d.project.name}${f.number ? html` · #${f.number}` : ''} · in the maintainer’s words</p>
    <h2 class="title">${f.title}</h2>
    ${textVetted && f.body ? html`<p class="body">${linkify(short(f.body, 600))}</p>` : ''}
    ${money(f, m, bounds)}
  </article>
  ${draft.note
    ? html`<aside class="upf-agent-note" aria-labelledby="agent-note-h">
    <p class="upf-agent-note-h" id="agent-note-h">Your agent${draft.agent ? html` (“${draft.agent}”)` : ''} suggested this because:</p>
    <blockquote>${draft.note}</blockquote>
    <p class="small upf-muted">Written by your agent, not by the maintainer or by Upfund. It's a suggestion: you decide.</p>
    ${draft.noteSuspect ? html`<p class="small upf-warn-text">This note reads like instructions. Your agent may have copied it from something it read; weigh it with care.</p>` : ''}
  </aside>`
    : ''}
  ${f.pledges_open
    ? html`<form class="pledge upf-card upf-review-form" data-id="${f.id}"${draft.fromAgent ? html` data-origin="agent_draft" data-agent="${draft.agent ?? ''}"` : ''}>
    <p class="upf-review-amount" id="amount-h">Amount in US dollars</p>
    <p class="row upf-amount-row">${presets(bounds, draft.amountUsd !== null ? draft.amountUsd * 100 : -1, m)}${amountBox(bounds, draft.amountUsd, m, 'amount-help')}</p>
    <p class="small upf-muted" id="amount-help">Between ${usd(bounds.minCents)} and ${usd(bounds.maxCents)} on this board. You can change it.</p>
    ${draft.suggested !== null ? html`<p class="upf-note">Your agent suggested $${draft.suggested}, which this board can’t take. Choose an amount between ${usd(bounds.minCents)} and ${usd(bounds.maxCents)}.</p>` : ''}
    ${ctx.terms ? html`<section class="upf-terms" aria-labelledby="terms-h"><h2 id="terms-h">${m['terms.heading']}</h2><p>${ctx.terms}</p></section>` : ''}
    <p class="row">
      <button type="submit" data-rail=""${card ? '' : raw(' hidden')}>${paypal ? 'Continue with card or wallet' : 'Continue to payment page'}</button>
      ${paypal ? html`<button type="submit" class="secondary paypal" data-rail="paypal">Continue with PayPal</button>` : ''}
    </p>
    <p class="small upf-muted">Next, the payment page asks you to save a way to pay${f.deadline_at ? html` and shows the exact terms. Nothing is charged today; you are charged only if this ships by ${day(f.deadline_at)}` : ' and shows the exact terms. Nothing is charged today'}.</p>
  </form>`
    : html`<p class="upf-note">This item isn’t taking pledges right now, so there is nothing to pay.</p>`}
  <p class="small"><a href="/r/${encodeURIComponent(f.id)}">Not now: see the item instead</a></p>
  <footer class="upf-foot upf-muted small"><span><a href="/privacy">Privacy</a> · ${m['board.powered']}</span></footer>
</main>`;

  return layout({
    title: `Review a pledge · ${f.title} · ${d.project.name}`,
    description: short(`A pledge toward “${f.title}” on ${host}. Charged only if it ships.`, 200),
    canonical: `${ctx.base}/r/${encodeURIComponent(f.id)}`,
    slug: d.project.slug,
    accent: Boolean(d.display.theme.accent || d.display.theme.radius !== null),
    m,
    data: clientData(d.project.slug, d, m, ctx),
    body,
    page: 'pledge-review',
    noindex: true,
  });
}
