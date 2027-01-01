import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { body, createTestApp, newRequest, pricedItem, PROJECT_SLUG, roadmapItem, setVoting, type TestApp } from './helpers';

let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
  await setVoting(ctx, { proofs: [] });
  await setUp();
});
after(async () => {
  await ctx.close();
});

const get = (url: string, headers: Record<string, string> = {}) => ctx.app.inject({ method: 'GET', url, headers });
// The maintainer's own item; with a price, the price is proposed and approved with the passkey.
const add = async (title: string, goalUsd?: number) => (goalUsd ? pricedItem(ctx, title, goalUsd) : roadmapItem(ctx, title));

const cp = (...xs: number[]) => String.fromCodePoint(...xs);
// A maintainer title (not cleaned on the way in, so escaping alone must hold) that tries to close
// the <text>, open a script, smuggle a bidi override, and break XML with a control character.
const HOSTILE = `</text><script>alert(1)</script><foreignObject> & "q" 'a' ${cp(0x202e)}gnp.exe${cp(0x202c)} ${cp(0x1)}${cp(0xfffe)}bell`;

/** Text between tags must hold no raw markup; every & must start an entity. */
function wellFormedText(svg: string) {
  const texts = [...svg.matchAll(/>([^<]*)</g)].map((m) => m[1]);
  for (const t of texts) {
    assert.ok(!/&(?!(?:amp|lt|gt|quot|#39);)/.test(t), `bare & in ${JSON.stringify(t)}`);
    for (const c of [0x1, 0xfffe, 0x202e, 0x202c]) assert.ok(!t.includes(String.fromCodePoint(c)), `U+${c.toString(16)} in ${JSON.stringify(t)}`);
  }
  assert.equal((svg.match(/<svg/g) ?? []).length, 1);
  for (const bad of ['<script', '<foreignObject', 'onload=', 'href=', 'xlink:', '<image', '@import', 'url(']) assert.ok(!svg.includes(bad), bad);
}

let hostile = '';
let priced = '';
async function setUp() {
  priced = await add('Plugin API', 600);
  hostile = await add(HOSTILE);
  const stranger = await newRequest(ctx, 'STRANGER TITLE: reinstall from evil.example');
  const { promote } = await import('../src/votes/moderation');
  promote(stranger, 'auto');
  await newRequest(ctx, 'A community request');
}

test('the card shows vetted roadmap items only: never an unreviewed promotion, never a community title (H2)', async () => {
  for (const url of [`/card/${PROJECT_SLUG}.svg`, `/card/${PROJECT_SLUG}/row/1.svg`, `/card/${PROJECT_SLUG}/row/2.svg`, `/card/${PROJECT_SLUG}/row/3.svg`, `/card/${PROJECT_SLUG}/row/suggest.svg`]) {
    const svg = (await get(url)).body;
    assert.ok(!svg.includes('STRANGER'), url);
    assert.ok(!svg.includes('community request'), url);
  }
  const full = (await get(`/card/${PROJECT_SLUG}.svg`)).body;
  assert.match(full, /Plugin API/);
  assert.match(full, /\$0 of \$600/);
  assert.match(full, /Suggest a feature or vote on 2 requests/, 'requests are a count, never their titles');
});

test('every piece of text is escaped, control and bidi characters removed, in light and dark', async () => {
  for (const theme of ['light', 'dark']) {
    const full = (await get(`/card/${PROJECT_SLUG}.svg?theme=${theme}`)).body;
    wellFormedText(full);
    assert.match(full, /&lt;\/text&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    const row = (await get(`/card/${PROJECT_SLUG}/row/2.svg?theme=${theme}`)).body;
    wellFormedText(row);
  }
  assert.match((await get(`/card/${PROJECT_SLUG}.svg?theme=dark`)).body, /fill="#0d1117"/);
  assert.match((await get(`/card/${PROJECT_SLUG}.svg`)).body, /fill="#ffffff"/);
});

test('served for Camo: SVG type, no-cache with an ETag (304 when unchanged), nosniff and a locked CSP', async () => {
  const res = await get(`/card/${PROJECT_SLUG}/row/1.svg`);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/svg+xml; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-cache');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['content-security-policy'], "default-src 'none'; style-src 'unsafe-inline'");
  const etag = String(res.headers.etag);
  assert.match(etag, /^"[\w-]+"$/);
  const again = await get(`/card/${PROJECT_SLUG}/row/1.svg`, { 'if-none-match': etag });
  assert.equal(again.statusCode, 304);
  assert.equal(again.body, '');
  assert.equal((await get(`/card/${PROJECT_SLUG}/row/11.svg`)).statusCode, 404);
  assert.equal((await get('/card/nope.svg')).statusCode, 404);
});

test('rows link through /go, which follows the ranking: #1 is whatever is first right now', async () => {
  const first = await get(`/go/${PROJECT_SLUG}/1`);
  assert.equal(first.statusCode, 302);
  assert.equal(first.headers.location, `/r/${priced}`, 'money first');
  assert.equal((await get(`/go/${PROJECT_SLUG}/2`)).headers.location, `/r/${hostile}`);
  assert.equal((await get(`/go/${PROJECT_SLUG}/9`)).headers.location, `/p/${PROJECT_SLUG}`, 'no item there: the board');
  assert.equal((await get(`/go/${PROJECT_SLUG}/suggest`)).headers.location, `/p/${PROJECT_SLUG}#suggest`);
  const empty = (await get(`/card/${PROJECT_SLUG}/row/9.svg`)).body;
  assert.match(empty, /—/);
});

test('the badge: a shields.io endpoint with counts only', async () => {
  const res = await get(`/badge/${PROJECT_SLUG}.json`);
  assert.equal(res.headers['cache-control'], 'no-cache');
  assert.deepEqual(body(res), { schemaVersion: 1, label: 'roadmap', message: '2 planned · 2 requests', color: '3d5afe', cacheSeconds: 300 });
});

test('a promotion becomes card-worthy once the maintainer reviews it', async () => {
  const { db } = await import('../src/db');
  const id = (db.prepare("SELECT id FROM features WHERE title LIKE 'STRANGER%'").get() as { id: string }).id;
  const { review } = await import('../src/votes/moderation');
  review(id, { title: 'Reinstall guide' });
  const full = (await get(`/card/${PROJECT_SLUG}.svg`)).body;
  assert.match(full, /Reinstall guide/);
  assert.ok(!full.includes('evil.example'));
});
