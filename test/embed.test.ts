import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { body, createTestApp, pricedItem, PROJECT_SLUG, setVoting, type TestApp } from './helpers';

// The embed stays airtight on an insecure host: zero authority, no money, and a real boundary on offer.
let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
  await setVoting(ctx, { proofs: [] });
});
after(async () => {
  await ctx.close();
});

const get = (url: string) => ctx.app.inject({ method: 'GET', url });
const bundle = readFileSync(new URL('../public/upfund-embed.js', import.meta.url), 'utf8');

test('the embed bundle holds no token or secret and no money endpoint', () => {
  const forbidden = [
    /authorization/i,
    /bearer/i,
    /UPFUND_/,
    /upf_(?:triage|money)/,
    /document\.cookie/,
    /\/api\/admin/,
    /\/admin\b/,
    /\/pledge/,
    /\/support/,
    /\/manage/,
    /checkout/i,
    /amount_cents/,
    /\/api\/pledges/,
    /approv/i,
    /credentials:\s*'include'/,
  ];
  for (const re of forbidden) assert.ok(!re.test(bundle.replace(/^\s*\/\/.*$/gm, '')), `embed bundle matches ${re}`);
  // The only endpoints it calls: read the board, fetch a challenge, cast a vote.
  const endpoints = [...bundle.matchAll(/`\$\{BASE\}(\/api\/[^`]*)`/g)].map((m) => m[1].replace(/\$\{[^}]+\}/g, ':x'));
  assert.deepEqual([...new Set(endpoints)].sort(), ['/api/features/:x/vote', '/api/projects/:x', '/api/projects/:x/vote-challenge']);
  assert.ok(!/\bimport\s[^(]/.test(bundle), 'self-contained: its integrity hash covers everything it runs');
  assert.match(bundle, /target: '_blank', rel: 'noopener noreferrer'/, 'links leave in a new top-level window');
});

test('the snippet pins the exact bytes served, with Subresource Integrity', async () => {
  const s = body<{ component: string; iframe: string; integrity: string }>(await get(`/embed/snippet/${PROJECT_SLUG}`));
  const served = (await get('/upfund-embed.js')).body;
  assert.equal(s.integrity, `sha384-${createHash('sha384').update(served).digest('base64')}`);
  assert.match(s.component, /integrity="sha384-[A-Za-z0-9+/=]+" crossorigin="anonymous"/);
  assert.match(s.component, /<upfund-board project="test-project"><\/upfund-board>/);
  assert.match(s.iframe, /<iframe src="[^"]+\/embed\/test-project"/);
  assert.match(s.iframe, /sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"/);
  const js = await get('/upfund-embed.js');
  assert.match(String(js.headers['content-type']), /text\/javascript/);
  assert.equal(js.headers['access-control-allow-origin'], '*', 'crossorigin="anonymous" needs CORS for the integrity check');
});

test('the iframe mode reads and votes only: no pledge form, money opens a new window on this site', async () => {
  const id = await pricedItem(ctx, 'Priced', 50);
  const res = await get(`/embed/${PROJECT_SLUG}`);
  assert.equal(res.statusCode, 200);
  assert.ok(!res.body.includes('class="pledge"'), 'no pledge form');
  assert.ok(!res.body.includes('id="suggest"'), 'no submit form');
  assert.match(res.body, new RegExp(`<a class="upf-button" href="/r/${id}" target="_blank" rel="noopener noreferrer">Pledge ↗</a>`));
  assert.match(res.body, /class="vote secondary" data-id=/);
  assert.equal(res.headers['x-frame-options'], undefined, 'the one page that may be framed');
  assert.match(String(res.headers['content-security-policy']), /frame-ancestors \*$/);
  const { db } = await import('../src/db');
  db.prepare('UPDATE projects SET display = ? WHERE id = ?').run(JSON.stringify({ embed: { frameAncestors: ['https://blog.example.test'] } }), ctx.projectId);
  assert.match(String((await get(`/embed/${PROJECT_SLUG}`)).headers['content-security-policy']), /frame-ancestors https:\/\/blog\.example\.test$/);
  // Everything else still refuses frames.
  for (const url of [`/p/${PROJECT_SLUG}`, `/r/${id}`, '/pledge/manage?pledge=x&t=y', '/admin']) {
    assert.equal((await get(url)).headers['x-frame-options'], 'DENY', url);
  }
});

/** Enough of a browser to run the embed's custom element and read back what it shows. */
async function runEmbed(board: unknown) {
  class El {
    kids: (El | string)[] = [];
    textContent = '';
    append(...k: (El | string)[]) { this.kids.push(...k); }
    replaceChildren(...k: (El | string)[]) { this.kids = k; }
    setAttribute() {}
    addEventListener() {}
    classList = { add() {} };
    attachShadow() { return (root = new El()); }
    getAttribute(n: string) { return n === 'project' ? PROJECT_SLUG : null; }
    text(): string[] { return [this.textContent, ...this.kids.flatMap((k) => (typeof k === 'string' ? [k] : k.text()))].filter(Boolean); }
  }
  let root = new El();
  let made: (new () => { connectedCallback(): void }) | undefined;
  const g = globalThis as Record<string, unknown>;
  const before = { HTMLElement: g.HTMLElement, document: g.document, customElements: g.customElements, fetch: g.fetch };
  Object.assign(g, { HTMLElement: El, document: { createElement: () => new El() }, customElements: { get: () => undefined, define: (_n: string, c: typeof made) => (made = c) }, fetch: async () => ({ ok: true, json: async () => board }) });
  try {
    await import(`../public/upfund-embed.js?${Math.random()}`);
    new made!().connectedCallback();
    await new Promise((r) => setTimeout(r, 10));
    return root.text().filter((x) => !x.includes(':host'));
  } finally {
    Object.assign(g, before);
  }
}

test('the component says what the project says: its own words for statuses, counts, buttons and lists', async () => {
  const { db } = await import('../src/db');
  const id = db.prepare('SELECT id FROM features WHERE project_id = ? AND status = ?').get(ctx.projectId, 'accepted') as { id: string };
  assert.ok(id, 'the priced item from above');
  const plain = await runEmbed(body(await get(`/api/projects/${PROJECT_SLUG}`)));
  for (const words of ['Roadmap', 'Requests', 'Taking pledges', '▲ Vote', 'Pledge ↗', 'Open the board ↗', '0 interest']) assert.ok(plain.includes(words), `${words} in ${plain.join(' | ')}`);
  const copy = { 'status.accepted': 'Finanzierung läuft', 'vote.button': 'Dafür', 'embed.pledge': 'Zusagen ↗', 'embed.open': 'Zur Wunschliste ↗', 'board.roadmap': 'Geplant', 'board.requests': 'Wünsche', 'count.interest': '{label}: {n}' };
  db.prepare('UPDATE projects SET display = ? WHERE id = ?').run(JSON.stringify({ copy }), ctx.projectId);
  await setVoting(ctx, { proofs: [], publicCount: { labels: { interest: 'Interesse' } } });
  const said = await runEmbed(body(await get(`/api/projects/${PROJECT_SLUG}`)));
  for (const words of ['Finanzierung läuft', 'Dafür', 'Zusagen ↗', 'Zur Wunschliste ↗', 'Geplant', 'Wünsche', 'Interesse: 0']) assert.ok(said.includes(words), `${words} in ${said.join(' | ')}`);
  for (const words of ['Taking pledges', '▲ Vote', 'Requests']) assert.ok(!said.includes(words), words);
  // The board's own script gets the word for its "similar requests" list the same way.
  const data = /<script type="application\/json" id="upfund-data">(.*?)<\/script>/s.exec((await get(`/p/${PROJECT_SLUG}`)).body)![1];
  assert.equal((JSON.parse(data) as { interestLabel?: string }).interestLabel, 'Interesse');
});

test('the match form starts inside the project’s own bounds', async () => {
  const { itemPage } = await import('../src/render/pages');
  const { itemData } = await import('../src/render/data');
  const { db } = await import('../src/db');
  const { id } = db.prepare("SELECT id FROM features WHERE status = 'accepted' LIMIT 1").get() as { id: string };
  const per = (minimumPledgeCents: number, maximumPledgeCents: number) => {
    db.prepare('UPDATE projects SET funding = ? WHERE id = ?').run(JSON.stringify({ matching: true, minimumPledgeCents, maximumPledgeCents }), ctx.projectId);
    const page = itemPage(itemData(id) as never, { base: 'http://x', terms: { heading: '', lines: [] } as never, rails: ['stripe'], companyPledges: false });
    return Number(/name="per"[^>]* value="(\d+)"/.exec(page)?.[1]);
  };
  assert.deepEqual([per(500, 100_000), per(5000, 100_000), per(500, 1000)], [25, 50, 10]);
});
