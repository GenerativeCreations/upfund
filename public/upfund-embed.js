// <upfund-board project="slug">: the embeddable board, for any site.
//
// It has zero authority. It reads the public board and casts votes, and nothing else: no tokens,
// no secrets, no money. Votes go through the same proof-of-work and verifyVote() as the hosted
// board. Pledging and suggesting open this deployment's own pages in a new top-level window, so
// a payment never shares a page with the host's scripts. The host page can always run its own
// scripts around this element (Shadow DOM is not a security boundary); for a site that can't
// vouch for its own security, use the iframe mode (/embed/<slug>), a real browser boundary.
//
// One self-contained file with no imports, so its Subresource Integrity hash covers all of it.
// Everything it shows is set with textContent: request titles are strangers' words.

const BASE = new URL(import.meta.url).origin;
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');

// The ALTCHA v1 protocol (SHA-256 over salt + number), solved on the page's own thread in
// batches: a cross-origin script can't start workers of its own.
async function solvePow(c) {
  const max = c.maxnumber ?? c.maxNumber ?? 1e6;
  const started = Date.now();
  for (let n = 0; n <= max; n += 32) {
    const batch = [];
    for (let i = n; i < Math.min(n + 32, max + 1); i++) batch.push(crypto.subtle.digest('SHA-256', enc.encode(c.salt + i)).then((h) => [i, hex(h)]));
    for (const [i, h] of await Promise.all(batch)) {
      if (h === c.challenge) return btoa(JSON.stringify({ algorithm: c.algorithm, challenge: c.challenge, number: i, salt: c.salt, signature: c.signature, took: Date.now() - started }));
    }
  }
  return null;
}

function voteToken() {
  try {
    let t = localStorage.getItem('upfund_token');
    if (!t) localStorage.setItem('upfund_token', (t = crypto.randomUUID()));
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
function remember(id) {
  const s = votedSet();
  s.add(id);
  try {
    localStorage.setItem('upfund_voted', JSON.stringify([...s].slice(-500)));
  } catch {}
}

const CSS = `
:host { display: block; font: 15px/1.5 var(--upfund-font, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif); color: var(--upfund-fg, #1d1d22); }
* { box-sizing: border-box; }
.cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
h2 { font-size: 1rem; margin: 0 0 8px; }
ol { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
li { background: var(--upfund-card, #fff); border: 1px solid var(--upfund-line, #e3e3dc); border-radius: var(--upfund-radius, 12px); padding: 10px 12px; }
.top { display: flex; gap: 8px; justify-content: space-between; align-items: baseline; }
a { color: var(--upfund-accent, #3d5afe); }
.title { font-weight: 600; color: inherit; text-decoration: none; overflow-wrap: anywhere; }
.title:hover { text-decoration: underline; }
.num, .meta { color: var(--upfund-muted, #5d5d69); }
.meta { font-size: .85rem; margin: 4px 0 0; }
.chip { flex: none; font-size: .72rem; border: 1px solid currentColor; border-radius: 999px; padding: 0 7px; color: var(--upfund-muted, #5d5d69); }
.actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 8px; }
button, .button { font: inherit; font-size: .9rem; border-radius: 8px; padding: 4px 12px; cursor: pointer; text-decoration: none; border: 1px solid var(--upfund-line, #e3e3dc); background: transparent; color: inherit; }
.button { border-color: var(--upfund-accent, #3d5afe); background: var(--upfund-accent, #3d5afe); color: var(--upfund-accent-fg, #fff); }
button.voted { color: var(--upfund-ok, #1b7f4b); border-color: currentColor; }
button:disabled { cursor: default; }
footer { display: flex; flex-wrap: wrap; gap: 8px 16px; margin-top: 12px; font-size: .85rem; }
`;

// The words, by the board's message IDs. The project's own (board.copy) win over these.
const WORDS = {
  'board.roadmap': 'Roadmap',
  'board.requests': 'Requests',
  'status.staged': 'Request',
  'status.roadmap': 'On the roadmap',
  'status.accepted': 'Taking pledges',
  'count.interest': '{n} {label}',
  'count.votes': '{n} {label}',
  'vote.button': '▲ Vote',
  'vote.working': 'Voting…',
  'vote.done': '✓ voted',
  'embed.pledge': 'Pledge ↗',
  'embed.suggest': 'Suggest a feature ↗',
  'embed.open': 'Open the board ↗',
};
const fill = (t, v) => t.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m));

class UpfundBoard extends HTMLElement {
  static observedAttributes = ['project', 'view', 'limit'];
  #root = this.attachShadow({ mode: 'open' });
  #proof = null;
  #words = WORDS;

  connectedCallback() {
    this.#load();
  }
  attributeChangedCallback() {
    if (this.isConnected) this.#load();
  }

  #el(tag, props = {}, kids = []) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'text') e.textContent = v;
      else if (k === 'part') e.setAttribute('part', v);
      else e[k] = v;
    }
    e.append(...kids);
    return e;
  }
  // Links always open this deployment's own pages, in a new top-level window.
  #link(path, text, cls) {
    return this.#el('a', { href: BASE + path, target: '_blank', rel: 'noopener noreferrer', className: cls || '', text });
  }

  async #load() {
    const slug = this.getAttribute('project');
    if (!slug) return;
    const view = this.getAttribute('view') || 'both';
    const limit = Math.max(1, Math.min(50, Number(this.getAttribute('limit')) || 10));
    let board;
    try {
      const r = await fetch(`${BASE}/api/projects/${encodeURIComponent(slug)}`, { credentials: 'omit' });
      if (!r.ok) throw new Error(String(r.status));
      board = await r.json();
    } catch {
      this.#root.replaceChildren(this.#el('p', { text: 'The board is unavailable right now.' }));
      return;
    }
    this.#words = { ...WORDS, ...board.copy };
    const M = this.#words;
    const labels = board.counts.labels;
    const open = board.features.filter((f) => ['staged', 'roadmap', 'accepted'].includes(f.status) && !f.archived);
    const voted = votedSet();
    const row = (f) => {
      const top = this.#el('div', { className: 'top' }, [
        this.#link(`/r/${encodeURIComponent(f.id)}`, `${f.number ? `#${f.number} ` : ''}${f.title}`, 'title'),
        this.#el('span', { className: 'chip', text: M[`status.${f.status}`] || f.status }),
      ]);
      const meta = [];
      if (f.interest !== undefined) meta.push(fill(M['count.interest'], { n: f.interest, label: labels.interest }));
      if (f.votes !== undefined) meta.push(fill(M['count.votes'], { n: f.votes, label: f.votes === 1 && /votes$/i.test(labels.votes) ? labels.votes.slice(0, -1) : labels.votes }));
      const btn = this.#el('button', { type: 'button', part: 'vote-button', text: voted.has(f.id) ? M['vote.done'] : M['vote.button'] });
      if (voted.has(f.id)) (btn.disabled = true), btn.classList.add('voted');
      btn.addEventListener('click', () => this.#vote(slug, f.id, btn));
      const actions = this.#el('div', { className: 'actions' }, [btn]);
      if (f.pledges_open) actions.append(this.#link(`/r/${encodeURIComponent(f.id)}`, M['embed.pledge'], 'button'));
      return this.#el('li', { part: 'card' }, [top, ...(meta.length ? [this.#el('p', { className: 'meta', text: meta.join(' · ') })] : []), actions]);
    };
    const list = (heading, items) => this.#el('section', {}, [this.#el('h2', { text: heading }), this.#el('ol', {}, items.slice(0, limit).map(row))]);
    const cols = this.#el('div', { className: 'cols' });
    if (view !== 'requests') cols.append(list(M['board.roadmap'], open.filter((f) => f.list === 'roadmap')));
    if (view !== 'roadmap') cols.append(list(M['board.requests'], open.filter((f) => f.list === 'community')));
    const footer = this.#el('footer', {}, [
      this.#link(`/p/${encodeURIComponent(slug)}#suggest`, M['embed.suggest'], ''),
      this.#link(`/p/${encodeURIComponent(slug)}`, M['embed.open'], ''),
    ]);
    const style = this.#el('style', { text: CSS });
    this.#root.replaceChildren(style, cols, footer);
    // Solve the next proof once someone reaches for a button.
    this.#root.addEventListener('pointerover', () => this.#warm(slug), { once: true });
  }

  #warm(slug) {
    if (this.#proof) return this.#proof;
    this.#proof = (async () => {
      const r = await fetch(`${BASE}/api/projects/${encodeURIComponent(slug)}/vote-challenge`, { credentials: 'omit', cache: 'no-store' });
      const { proofs } = await r.json();
      return { pow: proofs.pow ? await solvePow(proofs.pow) : undefined, at: Date.now() };
    })();
    this.#proof.catch(() => (this.#proof = null));
    return this.#proof;
  }

  async #vote(slug, id, btn) {
    btn.disabled = true;
    btn.textContent = this.#words['vote.working'];
    try {
      let p = await this.#warm(slug);
      this.#proof = null;
      if (Date.now() - p.at > 10 * 60_000) p = await this.#warm(slug).finally(() => (this.#proof = null));
      const r = await fetch(`${BASE}/api/features/${encodeURIComponent(id)}/vote`, {
        method: 'POST',
        credentials: 'omit',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: voteToken(), proofs: p.pow ? { pow: p.pow } : {} }),
      });
      if (!r.ok) throw new Error(String(r.status));
      remember(id);
      btn.textContent = this.#words['vote.done']; // always: a held vote looks the same as a counted one
      btn.classList.add('voted');
      this.dispatchEvent(new CustomEvent('upfund:vote', { detail: { id }, bubbles: true, composed: true }));
    } catch {
      btn.disabled = false;
      btn.textContent = this.#words['vote.button'];
    }
  }
}

if (!customElements.get('upfund-board')) customElements.define('upfund-board', UpfundBoard);
