import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTestApp, ORIGIN, PROJECT_SLUG, pricedItem, roadmapItem, type TestApp } from './helpers';
import type { Resolved, SafeFetchOptions, TransportRequest, TransportResponse } from '../src/agents/safe-fetch';
import type { DiscoverEnv } from '../src/agents/discover';

// Discovery runs on the agent's machine and follows addresses from third-party metadata, so every
// fetch is refused unless it is https to a public address (http only to loopback in development),
// small, quick, and every redirect passes the same checks. The board is the test app, reached
// through a transport that hands requests to app.inject: no sockets except where a test says so.
let ctx: TestApp;
let dir: string;
const seen: TransportRequest[] = [];
const FUNDING: Record<string, string> = {};

before(async () => {
  ctx = await createTestApp({ env: { UPFUND_POW_MAX: '2000' } });
  dir = mkdtempSync(join(tmpdir(), 'upfund-agent-'));
  process.env.UPFUND_STATE_DIR = join(dir, 'state');
  process.env.UPFUND_TOKEN = 'the-agents-own-upfund-token'; // must never reach a foreign board
});
after(async () => {
  await ctx.close();
  rmSync(dir, { recursive: true, force: true });
});

/** DNS for the tests: the board is localhost; raw.test and public.test are public; the rest are private. */
const DNS: Record<string, Resolved[]> = {
  localhost: [{ address: '127.0.0.1', family: 4 }],
  'raw.test': [{ address: '93.184.216.34', family: 4 }],
  'public.test': [{ address: '93.184.216.35', family: 4 }],
  'internal.test': [{ address: '10.1.2.3', family: 4 }],
  'mixed.test': [{ address: '93.184.216.36', family: 4 }, { address: '192.168.1.9', family: 4 }],
  'v6loop.test': [{ address: '::1', family: 6 }],
  'meta.test': [{ address: '169.254.169.254', family: 4 }],
};
const resolve = async (host: string) => DNS[host] ?? [];

const respond = (status: number, text: string, headers: Record<string, string> = {}): TransportResponse => ({ status, headers: { 'content-type': 'application/json', ...headers }, body: [Buffer.from(text)] });

/** localhost → the test app; raw.test → the FUNDING.yml files above; anything else → 404. */
async function transport(r: TransportRequest): Promise<TransportResponse> {
  seen.push(r);
  if (r.url.hostname === 'localhost') {
    const res = await ctx.app.inject({ method: r.method, url: r.url.pathname + r.url.search, headers: r.headers, payload: r.body, remoteAddress: '198.51.100.99' });
    return { status: res.statusCode, headers: res.headers as never, body: [Buffer.from(res.body)] };
  }
  if (r.url.hostname === 'raw.test' && FUNDING[r.url.pathname]) return respond(200, FUNDING[r.url.pathname], { 'content-type': 'text/plain' });
  return respond(404, '{}');
}

const env = (fetch: Partial<SafeFetchOptions> = {}): DiscoverEnv => ({ cwd: join(dir, 'app'), githubRaw: 'https://raw.test', fetch: { allowLocal: true, resolve, transport, ...fetch } });

/** A dependency installed in the agent's own project. */
function installed(name: string, pkg: object) {
  const d = join(dir, 'app', 'node_modules', ...name.split('/'));
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'package.json'), JSON.stringify({ name, version: '1.0.0', ...pkg }));
}

// ─── The refusals ─────────────────────────────────────────────────────────────────────────────

test('refused before any connection: file:, http to a public host, credentials, loopback, private and link-local literals', async () => {
  const { safeFetch, Refused } = await import('../src/agents/safe-fetch');
  const cases: [string, string, boolean?][] = [
    ['file:///etc/passwd', 'scheme'],
    ['data:application/json,{}', 'scheme'],
    ['http://public.test/p/x', 'scheme'],
    ['http://localhost:4999/p/x', 'scheme'], // http to loopback only in development
    ['https://user:pw@public.test/', 'credentials'],
    ['https://127.0.0.1/', 'private_address'],
    ['https://[::1]/', 'private_address'],
    ['https://[::ffff:127.0.0.1]/', 'private_address'],
    ['https://localhost/', 'private_address'],
    ['https://10.0.0.5/', 'private_address'],
    ['https://169.254.169.254/latest/meta-data', 'private_address'],
    ['https://[fe80::1]/', 'private_address'],
    ['https://[fd00::1]/', 'private_address'],
    ['https://100.64.0.1/', 'private_address'],
    ['https://192.168.1.1/', 'private_address', true], // even in development, only loopback is allowed
  ];
  seen.length = 0;
  for (const [url, code, allowLocal] of cases) {
    await assert.rejects(safeFetch(url, { resolve, transport, allowLocal: Boolean(allowLocal) }), (e: unknown) => e instanceof Refused && e.code === code, `${url} should be refused as ${code}`);
  }
  assert.equal(seen.length, 0, 'nothing was ever requested');
});

test('DNS that resolves to a private address is refused, even when another answer is public', async () => {
  const { safeFetch, Refused } = await import('../src/agents/safe-fetch');
  seen.length = 0;
  for (const host of ['internal.test', 'mixed.test', 'v6loop.test', 'meta.test']) {
    await assert.rejects(safeFetch(`https://${host}/upfund.json`, { resolve, transport }), (e: unknown) => e instanceof Refused && e.code === 'private_address', host);
  }
  assert.equal(seen.length, 0);
});

test('every redirect is checked again: to 127.0.0.1, to IPv6 loopback, to a private name, https → http, and too many', async () => {
  const { safeFetch, Refused } = await import('../src/agents/safe-fetch');
  const redirectTo = (loc: string) => async (r: TransportRequest) => (seen.push(r), respond(302, '', { location: loc }));
  const cases: [string, string][] = [
    ['http://127.0.0.1/admin', 'scheme'],
    ['https://127.0.0.1/admin', 'private_address'],
    ['https://[::1]/admin', 'private_address'],
    ['https://internal.test/admin', 'private_address'],
    ['http://public.test/x', 'scheme'],
    ['file:///etc/passwd', 'scheme'],
  ];
  for (const [loc, code] of cases) {
    seen.length = 0;
    await assert.rejects(safeFetch('https://public.test/p/x/upfund.json', { resolve, transport: redirectTo(loc) }), (e: unknown) => e instanceof Refused && e.code === code, loc);
    assert.equal(seen.length, 1, `${loc}: the redirect target was never contacted`);
  }
  seen.length = 0;
  await assert.rejects(safeFetch('https://public.test/a', { resolve, transport: redirectTo('https://public.test/a') }), (e: unknown) => e instanceof Refused && e.code === 'redirect');
  assert.equal(seen.length, 4, 'three redirects, then stop');
  await assert.rejects(safeFetch('https://public.test/a', { resolve, transport: redirectTo('https://public.test/b'), method: 'POST', json: {} }), (e: unknown) => e instanceof Refused && e.code === 'redirect', 'a POST is never redirected');
});

test('oversized answers are refused, declared or streamed; a stalled one times out; credentials never leave', async () => {
  const { safeFetch, Refused } = await import('../src/agents/safe-fetch');
  const big = async function* () {
    for (let i = 0; i < 100; i++) yield Buffer.alloc(1024, 120);
  };
  await assert.rejects(safeFetch('https://public.test/x', { resolve, transport: async () => ({ status: 200, headers: {}, body: big() }) }), (e: unknown) => e instanceof Refused && e.code === 'too_large');
  await assert.rejects(safeFetch('https://public.test/x', { resolve, transport: async () => respond(200, '{}', { 'content-length': String(10 ** 9) }) }), (e: unknown) => e instanceof Refused && e.code === 'too_large');
  const stall = (r: TransportRequest) => new Promise<TransportResponse>((_, fail) => r.signal.addEventListener('abort', () => fail(new Error('aborted'))));
  await assert.rejects(safeFetch('https://public.test/x', { resolve, transport: stall, timeoutMs: 50 }), (e: unknown) => e instanceof Refused && e.code === 'timeout');

  seen.length = 0;
  await safeFetch('https://public.test/x', { resolve, transport, headers: { authorization: 'Bearer leak', cookie: 'a=b', 'upfund-agent': 'probe' } });
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal(seen[0].headers.cookie, undefined);
  assert.equal(seen[0].headers['upfund-agent'], 'probe');
  assert.equal(seen[0].address.address, '93.184.216.35', 'the connection goes to the address that was checked');
});

test('over a real socket: the size cap holds on a chunked stream with no length (loopback, development only)', async () => {
  const { safeFetch, Refused } = await import('../src/agents/safe-fetch');
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    for (let i = 0; i < 200; i++) res.write('x'.repeat(1024));
    res.end();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const port = (server.address() as AddressInfo).port;
  try {
    await assert.rejects(safeFetch(`http://127.0.0.1:${port}/`, { allowLocal: true }), (e: unknown) => e instanceof Refused && e.code === 'too_large');
    await assert.rejects(safeFetch(`http://127.0.0.1:${port}/`), (e: unknown) => e instanceof Refused && e.code === 'scheme', 'and not at all outside development');
  } finally {
    server.close();
  }
});

// ─── Discovery ────────────────────────────────────────────────────────────────────────────────

test('a host with two addresses that answers on only one is still reached; an error after connecting is not retried', async () => {
  const { safeFetch, Refused } = await import('../src/agents/safe-fetch');
  const srv = createServer((_req, res) => res.end('{"ok":true}'));
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const both = async (): Promise<Resolved[]> => [{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }];
  try {
    const url = `http://localhost:${(srv.address() as AddressInfo).port}/`;
    assert.equal((await safeFetch(url, { resolve: both, allowLocal: true })).text, '{"ok":true}');
    let sent = 0;
    const reset = async (): Promise<TransportResponse> => {
      sent++;
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    };
    await assert.rejects(safeFetch(url, { resolve: both, allowLocal: true, transport: reset, method: 'POST', json: {} }), (e: unknown) => e instanceof Refused && e.code === 'network');
    assert.equal(sent, 1, 'a request that may have been received is sent once');
  } finally {
    srv.close();
  }
});

test('FUNDING.yml custom links: a string, a flow list or a block list; nothing else is read', async () => {
  const { customLinks, githubRepoOf, fundingUrls, classify } = await import('../src/agents/discover');
  assert.deepEqual(customLinks('github: someone\ncustom: https://a.test/p/x\n'), ['https://a.test/p/x']);
  assert.deepEqual(customLinks('custom: ["https://a.test/p/x", \'https://b.test\']  # two'), ['https://a.test/p/x', 'https://b.test']);
  assert.deepEqual(customLinks('custom:\n  - https://a.test/p/x\n  - "https://b.test"\nko_fi: x'), ['https://a.test/p/x', 'https://b.test']);
  assert.deepEqual(customLinks('patreon: x'), []);
  assert.deepEqual(githubRepoOf({ repository: 'github:o/r' }), { owner: 'o', repo: 'r' });
  assert.deepEqual(githubRepoOf({ repository: { type: 'git', url: 'git+https://github.com/o/r.git' } }), { owner: 'o', repo: 'r' });
  assert.equal(githubRepoOf({ repository: 'https://gitlab.com/o/r' }), null);
  assert.deepEqual(fundingUrls({ funding: [{ type: 'upfund', url: 'https://a.test/p/x' }, 'https://b.test'] }), ['https://a.test/p/x', 'https://b.test']);
  assert.equal(classify('@scope/pkg').kind, 'package');
  assert.equal(classify('owner/repo').kind, 'repo');
  assert.equal(classify('https://a.test/p/x').kind, 'url');
  assert.throws(() => classify('../../etc/passwd'), /Not a package/);
});

test('discover from a package in node_modules (funding → the board) and from a repo (FUNDING.yml)', async () => {
  const { discover } = await import('../src/agents/discover');
  const planned = await roadmapItem(ctx, 'Plugin hooks');
  const priced = await pricedItem(ctx, 'Streaming parser', 200);
  installed('fake-lib', { funding: { type: 'upfund', url: `${ORIGIN}/p/${PROJECT_SLUG}` } });
  const r = await discover('fake-lib', env());
  assert.equal(r.resolved.via, 'package.json funding');
  assert.ok('board' in r && r.board);
  if (!('board' in r)) return;
  assert.equal(r.origin, ORIGIN);
  assert.deepEqual(r.board.name, { untrusted: { text: 'Test Project', author: 'public' } }, 'even the board name is untrusted');
  const ids = r.roadmap.map((i) => i.id);
  assert.ok(ids.includes(planned) && ids.includes(priced));
  assert.ok(!ids.includes(ctx.featureId), 'vetted words only: no community request');
  assert.deepEqual(r.roadmap.find((i) => i.id === priced)!.title, { untrusted: { text: 'Streaming parser', author: 'public' } });
  assert.equal(r.endpoints.submit.url, `${ORIGIN}/v1/projects/${PROJECT_SLUG}/requests`);

  FUNDING['/acme/widget/HEAD/.github/FUNDING.yml'] = `github: acme\ncustom: ["https://ko-fi.test/acme", "${ORIGIN}/p/${PROJECT_SLUG}"]\n`;
  installed('@acme/widget', { repository: { type: 'git', url: 'git+https://github.com/acme/widget.git' } });
  const viaRepo = await discover('@acme/widget', env());
  assert.equal(viaRepo.resolved.via, 'package.json repository → FUNDING.yml custom link');
  assert.equal(viaRepo.resolved.pointer, 'https://raw.test/acme/widget/HEAD/.github/FUNDING.yml');
  const direct = await discover('acme/widget', env());
  assert.equal(direct.resolved.via, 'FUNDING.yml custom link');
  const byUrl = await discover(`${ORIGIN}/p/${PROJECT_SLUG}`, env());
  assert.ok('roadmap' in byUrl);
  const deployment = await discover(`${ORIGIN}/`, env());
  assert.ok('roadmap' in deployment, 'a deployment with one board leads to it');
});

test('discover follows nothing hostile: a file: funding link, a private address, a descriptor pointing off its origin', async () => {
  const { discover, DiscoverError } = await import('../src/agents/discover');
  installed('evil-lib', { funding: ['file:///etc/passwd', 'https://internal.test/p/x', 'https://public.test/p/x', `${ORIGIN}/p/no-such-board`] });
  const offsite = async (r: TransportRequest) => {
    if (r.url.hostname === 'public.test') {
      const real = await ctx.app.inject({ method: 'GET', url: `/p/${PROJECT_SLUG}/upfund.json` });
      const d = JSON.parse(real.body.replaceAll(ORIGIN, 'https://public.test'));
      d.endpoints.pledge_link.url = 'https://phish.test/r/{id}/pledge';
      return respond(200, JSON.stringify(d));
    }
    return transport(r);
  };
  await assert.rejects(discover('evil-lib', env({ transport: offsite })), (e: unknown) => {
    assert.ok(e instanceof DiscoverError && e.code === 'no_board');
    const why = (e as InstanceType<typeof DiscoverError>).tried.map((t) => t.error).join('\n');
    assert.match(why, /refused \(scheme\)/);
    assert.match(why, /refused \(private_address\)/);
    assert.match(why, /off its own origin/);
    assert.match(why, /answered 404/);
    return true;
  });
  await assert.rejects(discover('not-installed', env()), (e: unknown) => e instanceof DiscoverError && e.code === 'not_installed');
});

test('a deployment descriptor is followed once: one whose only board is itself, or another deployment, is refused', async () => {
  const { discover, DiscoverError } = await import('../src/agents/discover');
  let fetches = 0;
  const deployment = (next: (path: string) => string) => async (r: TransportRequest) => {
    if (++fetches > 20) throw new Error('still following after 20 fetches');
    return respond(200, JSON.stringify({ upfund: 1, kind: 'deployment', origin: 'https://public.test', boards: [{ slug: 'x', name: 'x', url: 'https://public.test/p/x', descriptor: `https://public.test${next(r.url.pathname)}` }] }));
  };
  for (const next of [() => '/.well-known/upfund.json', (path: string) => `/a${path}`]) {
    fetches = 0;
    await assert.rejects(discover('https://public.test/', env({ transport: deployment(next) })), (e: unknown) => {
      assert.ok(e instanceof DiscoverError && e.code === 'no_board');
      assert.match((e as InstanceType<typeof DiscoverError>).tried[0].error, /leads to another deployment/);
      return true;
    });
    assert.equal(fetches, 2, 'the deployment and its one board, nothing more');
  }
});

// ─── Ask, vote, draft ─────────────────────────────────────────────────────────────────────────

const AGENT = { name: 'test-coding-agent', operator: 'ops@example.com' };

test('ask: checks for similar requests, solves the proof of work, posts as a declared agent; never sends its own token', async () => {
  const { ask } = await import('../src/agents/client');
  seen.length = 0;
  const r = await ask({ board: `${ORIGIN}/p/${PROJECT_SLUG}`, title: 'Export to Parquet', why: 'Our pipeline needs columnar output.', workaround: 'We convert CSV by hand.' }, AGENT, env());
  assert.equal(r.status, 'done', JSON.stringify(r));
  if (r.status !== 'done') return;
  assert.equal(r.result.submitted, true);
  const id = (r.result.item as { id: string }).id;
  const { db } = await import('../src/db');
  const f = { ...(db.prepare('SELECT title, body, agent_name, status FROM features WHERE id = ?').get(id) as Record<string, string>) };
  assert.deepEqual(f, { title: 'Export to Parquet', body: 'Why: Our pipeline needs columnar output.\n\nWorkaround today: We convert CSV by hand.', agent_name: 'test-coding-agent', status: 'staged' });
  const v = { ...(db.prepare('SELECT status, agent_name, reasons FROM votes WHERE feature_id = ?').get(id) as Record<string, string>) };
  assert.deepEqual(v, { status: 'counted', agent_name: 'test-coding-agent', reasons: null }, 'its own first vote, proof solved, counted apart');
  for (const s of seen) {
    assert.equal(s.headers.authorization, undefined, 'the agent’s own Upfund token never goes to a foreign board');
    assert.ok(!JSON.stringify(s.headers).includes('the-agents-own-upfund-token'));
  }
  assert.ok(seen.some((s) => s.headers['upfund-agent'] === 'test-coding-agent'), 'declared in the header too');

  const again = await ask({ board: `${ORIGIN}/p/${PROJECT_SLUG}`, title: 'Export to Parquet', why: 'Same need.' }, AGENT, env());
  assert.equal(again.status, 'done');
  if (again.status === 'done') {
    assert.equal(again.result.submitted, false, 'a similar request exists: vote there instead');
    assert.ok((again.result.similar as unknown[]).length >= 1);
  }
});

test('vote: by item number, as a declared agent, with a per-board voter token', async () => {
  const { vote } = await import('../src/agents/client');
  const id = await roadmapItem(ctx, 'Agent-votable item');
  const { db } = await import('../src/db');
  const { ensureNumbers } = await import('../src/render/data');
  ensureNumbers(ctx.projectId);
  const n = (db.prepare('SELECT number FROM features WHERE id = ?').get(id) as { number: number }).number;
  const r = await vote({ board: `${ORIGIN}/p/${PROJECT_SLUG}`, number: n }, AGENT, env());
  assert.equal(r.status, 'done', JSON.stringify(r));
  const v = db.prepare('SELECT status, agent_name, browser_token FROM votes WHERE feature_id = ?').get(id) as Record<string, string>;
  assert.equal(v.status, 'counted');
  assert.equal(v.agent_name, 'test-coding-agent');
  assert.match(v.browser_token, /^agent-/);
  assert.equal((await vote({ board: `${ORIGIN}/p/${PROJECT_SLUG}`, number: 99999 }, AGENT, env())).status, 'failed');
});

test('an answer that is not read (a redirect, or one that says it is too large) is hung up on, not left open', async () => {
  const { createServer } = await import('node:http');
  const { safeFetch } = await import('../src/agents/safe-fetch');
  const closed: string[] = [];
  const server = createServer((req, res) => {
    res.on('close', () => closed.push(String(req.url)));
    if (req.url === '/moved') res.writeHead(302, { location: '/here' }).write('a body that never ends');
    else if (req.url === '/huge') res.writeHead(200, { 'content-length': '99999999' }).write('x');
    else res.end('ok');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    assert.equal((await safeFetch(`${base}/moved`, { allowLocal: true })).text, 'ok');
    await assert.rejects(safeFetch(`${base}/huge`, { allowLocal: true }), /too_large|bytes, over/);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(closed.sort(), ['/here', '/huge', '/moved']);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('pledge draft: a review link on the board’s own origin; amount bounds enforced; never pledges', async () => {
  const { draftPledge } = await import('../src/agents/client');
  const { db } = await import('../src/db');
  const priced = await pricedItem(ctx, 'Draftable item', 300);
  const open = await roadmapItem(ctx, 'Not priced yet');
  const { ensureNumbers } = await import('../src/render/data');
  ensureNumbers(ctx.projectId);
  const num = (id: string) => (db.prepare('SELECT number FROM features WHERE id = ?').get(id) as { number: number }).number;
  const pledgesBefore = (db.prepare('SELECT COUNT(*) AS n FROM pledges').get() as { n: number }).n;
  const board = `${ORIGIN}/p/${PROJECT_SLUG}`;

  const low = await draftPledge({ board, number: num(priced), amountUsd: 1, why: 'x' }, AGENT, env());
  assert.equal(low.status === 'failed' && low.error, 'amount_out_of_range');
  // The review page takes whole dollars only: anything else would reach the human as an empty box.
  const cents = await draftPledge({ board, number: num(priced), amountUsd: 12.5, why: 'x' }, AGENT, env());
  assert.equal(cents.status === 'failed' && cents.error, 'whole_dollars_only', JSON.stringify(cents));
  const notOpen = await draftPledge({ board, number: num(open), amountUsd: 25, why: 'x' }, AGENT, env());
  assert.equal(notOpen.status === 'failed' && notOpen.error, 'not_open_for_pledges');
  const r = await draftPledge({ board, number: num(priced), amountUsd: 25, why: 'We rely on this for the importer.' }, AGENT, env());
  assert.equal(r.status, 'done', JSON.stringify(r));
  if (r.status !== 'done') return;
  const link = new URL(String(r.result.link));
  assert.equal(link.origin, ORIGIN);
  assert.equal(link.pathname, `/r/${priced}/pledge`);
  assert.equal(link.searchParams.get('amount'), '25');
  assert.equal(link.searchParams.get('note'), 'We rely on this for the importer.');
  assert.equal(link.searchParams.get('agent'), 'test-coding-agent');
  assert.equal(r.result.paid, false);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM pledges').get() as { n: number }).n, pledgesBefore, 'nothing was pledged');
});

test('MCP: the dependency tools are listed even with no Upfund server of your own; pledge_draft is described as never paying', async () => {
  const saved = process.env.UPFUND_URL;
  process.env.UPFUND_URL = 'http://127.0.0.1:9';
  try {
    const { handle } = await import('../src/mcp/server');
    const r = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, {});
    const tools = r!.result.tools as { name: string; description: string }[];
    assert.deepEqual(tools.map((t) => t.name), ['discover', 'ask', 'vote', 'pledge_draft']);
    assert.match(tools.find((t) => t.name === 'pledge_draft')!.description, /never pledges or pays/);
    const bad = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'discover', arguments: { target: 'file:///etc/passwd' } } }, {});
    assert.equal(bad!.result.isError, true);
    assert.match(bad!.result.structuredContent.error, /^refused_scheme$/);
  } finally {
    if (saved === undefined) delete process.env.UPFUND_URL;
    else process.env.UPFUND_URL = saved;
  }
});
