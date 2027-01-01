import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserFamily, networkGroups, primaryLanguage, rateKey } from '../src/votes/signals';
import { verifyVote, type Checked, type VoteHistory, type VoteProof } from '../src/votes/verify';
import { allow, memoryStore } from '../src/votes/limits';

// verifyVote() against an in-memory history: the guards alone, no server, no database.

interface Row extends Checked {
  at: string;
}
function memory() {
  const rows: Row[] = [];
  let now = new Date('2026-09-26T12:00:00Z');
  const col = { address: 'address', site: 'site', block: 'block' } as const;
  const history: VoteHistory = {
    sameProfile: (k) => rows.filter((r) => r.profileKey === k).length,
    countedFrom: (level, k) => rows.filter((r) => r.networkKeys[col[level]] === k && r.verdict === 'counted').length,
    sameNetworkSince: (level, k, since) => rows.filter((r) => r.networkKeys[col[level]] === k && r.at >= since).length,
    proofSpent: (id) => rows.some((r) => r.proofId === id),
    record: (c) => rows.push({ ...c, at: now.toISOString() }),
  };
  return {
    rows,
    history,
    tick: (ms: number) => (now = new Date(now.getTime() + ms)),
    now: () => now,
  };
}

const FIREFOX = 'Mozilla/5.0 (Macintosh) Gecko/20100101 Firefox/130.0';
const CHROME = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/129.0 Safari/537.36';
const SAFARI = 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15';
const EDGE = 'Mozilla/5.0 Chrome/129.0 Safari/537.36 Edg/129.0';
const OPERA = 'Mozilla/5.0 Chrome/129.0 Safari/537.36 OPR/114.0';

const guards = (o: { grace?: number; networkCap?: number | null; proofs?: string[]; plugs?: Record<string, VoteProof>; relay?: (ip: string) => boolean; burst?: { limit: number; windowMs: number } } = {}) => ({
  config: { proofs: o.proofs ?? [], graceVotesPerProfile: o.grace ?? 2, networkCap: o.networkCap ?? null },
  proofs: o.plugs ?? {},
  isRelayExit: o.relay ?? (() => false),
  burst: o.burst ?? { limit: 1000, windowMs: 600_000 },
});

let n = 0;
const vote = (m: ReturnType<typeof memory>, g: ReturnType<typeof guards>, o: { ip: string; ua?: string; lang?: string; token?: string | null; kind?: 'vote' | 'comment'; proofs?: Record<string, unknown> }) =>
  verifyVote(
    { kind: o.kind ?? 'vote', token: o.token === undefined ? `t${++n}` : o.token, ip: o.ip, userAgent: o.ua ?? FIREFOX, acceptLanguage: o.lang ?? 'en-GB,en;q=0.8', proofs: o.proofs ?? {}, secret: 'request-secret', now: m.now() },
    m.history,
    g,
  );

// ─── Signals ──────────────────────────────────────────────────────────────────────────────────

test('network groups: IPv4 /32 and /24; IPv6 /64, /56 and /48; mapped and embedded forms agree', () => {
  assert.deepEqual(networkGroups('203.0.113.9').map((g) => [g.size, g.id]), [
    ['v4/32', '203.0.113.9'],
    ['v4/24', '203.0.113.0/24'],
  ]);
  assert.deepEqual(networkGroups('::ffff:203.0.113.9'), networkGroups('203.0.113.9'), 'a v4-mapped address is its IPv4 address');
  assert.deepEqual(networkGroups('2001:db8:abcd:1234:5678::1').map((g) => [g.size, g.id]), [
    ['v6/64', '2001:0db8:abcd:1234::/64'],
    ['v6/56', '2001:0db8:abcd:1200::/56'],
    ['v6/48', '2001:0db8:abcd::/48'],
  ]);
  assert.equal(networkGroups('2001:db8::1')[0].id, '2001:0db8:0000:0000::/64', 'compressed zeros expand');
  assert.equal(networkGroups('2001:DB8:0:0:1::%en0')[0].id, '2001:0db8:0000:0000::/64', 'case and zone ids are ignored');
  assert.equal(networkGroups('64:ff9b::192.0.2.33')[2].id, '0064:ff9b:0000::/48', 'an embedded IPv4 tail parses');
  assert.deepEqual(networkGroups('not an ip').map((g) => g.level), ['address'], 'garbage is its own single group');
  assert.equal(rateKey('2001:db8:abcd:1234:ffff::9'), rateKey('2001:db8:abcd:1234::1'), 'rate limits key on the /64');
  assert.notEqual(rateKey('2001:db8:abcd:1235::1'), rateKey('2001:db8:abcd:1234::1'));
});

test('browser family is a fixed set; Accept-Language is reduced to a primary tag from a fixed list', () => {
  assert.deepEqual([FIREFOX, CHROME, SAFARI, EDGE, OPERA, 'curl/8'].map(browserFamily), ['firefox', 'chrome', 'safari', 'edge', 'opera', 'other']);
  assert.deepEqual(['en-GB,en;q=0.8', 'de', 'en-a', 'xx-yy', '', 'ZH-hant'].map(primaryLanguage), ['en', 'de', 'en', 'other', 'none', 'zh']);
});

// ─── The private-tab key and the grace allowance ──────────────────────────────────────────────

test('Accept-Language is never identity: rotating it from one browser doesn’t mint new profiles (H1)', async () => {
  const m = memory();
  const g = guards({ grace: 2, networkCap: 100 });
  const verdicts = [];
  for (const lang of ['en-a', 'en-b', 'en-c', 'fr', 'de-DE', 'x-' + 'q'.repeat(30)]) verdicts.push((await vote(m, g, { ip: '198.51.100.7', lang })).verdict);
  assert.deepEqual(verdicts, ['counted', 'counted', 'held', 'held', 'held', 'held']);
  assert.deepEqual(m.rows[2].reasons, ['private_tab_repeat']);
  assert.equal(new Set(m.rows.map((r) => r.profileKey)).size, 1, 'one profile, whatever the language');
});

test('the grace allowance is the developer’s number: the first N from a network + browser family count', async () => {
  for (const grace of [1, 2, 3, 5]) {
    const m = memory();
    const g = guards({ grace, networkCap: 100 });
    for (let i = 0; i < grace + 2; i++) await vote(m, g, { ip: '198.51.100.7' });
    assert.equal(m.rows.filter((r) => r.verdict === 'counted').length, grace, `grace ${grace}`);
    assert.ok(m.rows.slice(grace).every((r) => r.reasons.includes('private_tab_repeat')));
  }
});

// ─── Life-of-request caps at every group size ────────────────────────────────────────────────

test('one IPv4 address gives a request at most grace + 1 counted votes, however many browser families it claims', async () => {
  const m = memory();
  const g = guards({ grace: 2 });
  const uas = [FIREFOX, CHROME, SAFARI, EDGE, OPERA, 'curl/8'];
  for (const ua of uas) await vote(m, g, { ip: '198.51.100.7', ua });
  assert.deepEqual(m.rows.map((r) => r.verdict), ['counted', 'counted', 'counted', 'held', 'held', 'held']);
  assert.deepEqual(m.rows[3].reasons, ['network_cap']);
  assert.equal(m.rows[3].signals.capped_at, 'v4/32');
});

test('an IPv6 /48 (a free tunnel) is capped as a whole, and a /56 inside it too', async () => {
  const m = memory();
  const g = guards({ grace: 2 }); // address cap 3 → /56 cap 6 → /48 cap 12
  // Every vote from a fresh /64: the address-level guards never see a repeat.
  for (let i = 0; i < 20; i++) await vote(m, g, { ip: `2001:db8:77:${(i * 0x100 + 1).toString(16)}::1` });
  const counted = m.rows.filter((r) => r.verdict === 'counted').length;
  assert.equal(counted, 12, 'the /48 gives 4 × the address cap');
  assert.equal(m.rows[12].signals.capped_at, 'v6/48');
  const m2 = memory();
  for (let i = 0; i < 10; i++) await vote(m2, g, { ip: `2001:db8:77:12${i}::1` }); // all inside 2001:db8:77:1200::/56
  assert.equal(m2.rows.filter((r) => r.verdict === 'counted').length, 6, 'the /56 gives 2 × the address cap');
  assert.equal(m2.rows[6].signals.capped_at, 'v6/56');
});

test('an IPv4 /24 gets the most room (carrier-grade NAT), but not unlimited', async () => {
  const m = memory();
  const g = guards({ grace: 2 });
  for (let i = 1; i <= 30; i++) await vote(m, g, { ip: `203.0.113.${i}` });
  assert.equal(m.rows.filter((r) => r.verdict === 'counted').length, 24, '8 × the address cap');
  assert.equal(m.rows[24].signals.capped_at, 'v4/24');
});

test('networkCap overrides the derived cap, and held votes never count toward it', async () => {
  const m = memory();
  const g = guards({ grace: 1, networkCap: 2 });
  await vote(m, g, { ip: '198.51.100.7', ua: FIREFOX });
  await vote(m, g, { ip: '198.51.100.7', ua: FIREFOX }); // held: private tab
  await vote(m, g, { ip: '198.51.100.7', ua: CHROME }); // counted: second of the cap
  await vote(m, g, { ip: '198.51.100.7', ua: SAFARI }); // held: cap
  assert.deepEqual(m.rows.map((r) => [r.verdict, r.reasons.join()]), [
    ['counted', ''],
    ['held', 'private_tab_repeat'],
    ['counted', ''],
    ['held', 'network_cap'],
  ]);
});

test('a burst is held only when it is concentrated on one network; a diverse burst is organic', async () => {
  const g = guards({ grace: 100, networkCap: 1000, burst: { limit: 5, windowMs: 600_000 } });
  const one = memory();
  for (let i = 0; i < 7; i++) await vote(one, g, { ip: '198.51.100.7' });
  assert.deepEqual(one.rows.map((r) => r.verdict), ['counted', 'counted', 'counted', 'counted', 'counted', 'held', 'held']);
  assert.equal(one.rows[5].signals.burst_at, 'v4/32');
  one.tick(11 * 60_000);
  assert.equal((await vote(one, g, { ip: '198.51.100.7' })).verdict, 'counted', 'the window moves on');

  const many = memory();
  for (let i = 0; i < 40; i++) await vote(many, g, { ip: `10.${i}.0.1` });
  assert.ok(many.rows.every((r) => r.verdict === 'counted'), 'forty networks at once is a link on a busy site');

  const block = memory();
  for (let i = 1; i <= 45; i++) await vote(block, g, { ip: `203.0.113.${i}` });
  assert.equal(block.rows.filter((r) => r.verdict === 'counted').length, 40, 'a /24 bursts at 8 × the address limit');
});

test('comments run the burst guard but not the vote caps', async () => {
  const m = memory();
  const g = guards({ grace: 1, burst: { limit: 3, windowMs: 600_000 } });
  for (let i = 0; i < 4; i++) await vote(m, g, { ip: '198.51.100.7', kind: 'comment' });
  assert.deepEqual(m.rows.map((r) => r.reasons.join()), ['', '', '', 'burst_one_network']);
});

test('Private Relay exits carry no network keys, so strangers sharing one are never lumped together', async () => {
  const m = memory();
  const g = guards({ grace: 1, relay: (ip) => ip.startsWith('172.224.') });
  for (let i = 0; i < 5; i++) await vote(m, g, { ip: '172.224.0.1' });
  assert.ok(m.rows.every((r) => r.verdict === 'counted' && r.profileKey === null && Object.keys(r.networkKeys).length === 0));
});

test('proofs: missing, invalid and reused proofs hold the vote; no browser token holds it too', async () => {
  const plug: VoteProof = { name: 'pow', challenge: async () => ({}), verify: async (p) => (p === 'good' || p === 'good2' ? { ok: true, id: `pow:${p}` } : p ? { ok: false, reason: 'pow_invalid' } : { ok: false, reason: 'pow_missing' }) };
  const m = memory();
  const g = guards({ proofs: ['pow'], plugs: { pow: plug }, grace: 10, networkCap: 100 });
  const r = [
    await vote(m, g, { ip: '10.0.0.1', proofs: { pow: 'good' } }),
    await vote(m, g, { ip: '10.0.0.2', proofs: { pow: 'good' } }),
    await vote(m, g, { ip: '10.0.0.3', proofs: {} }),
    await vote(m, g, { ip: '10.0.0.4', proofs: { pow: 'bad' } }),
    await vote(m, g, { ip: '10.0.0.5', proofs: { pow: 'good2' }, token: null }),
  ].map((c) => c.reasons.join());
  assert.deepEqual(r, ['', 'pow_reused', 'pow_missing', 'pow_invalid', 'no_browser_token']);
});

test('signals are coarse: never an address, a key or the raw language', async () => {
  const m = memory();
  const c = await vote(m, guards(), { ip: '2001:db8:1:2::9', lang: 'en-x-secret-marker' });
  const s = JSON.stringify(c.signals);
  for (const bad of ['2001', 'db8', 'secret-marker', c.profileKey!, c.networkKeys.address!]) assert.ok(!s.includes(bad), `signals leak ${bad}`);
});

test('property: over random traffic, no network group ever exceeds its counted cap and no profile its grace', async () => {
  let seed = 42;
  const rand = (k: number) => ((seed = (seed * 48271) % 2147483647), seed % k);
  for (const grace of [1, 2, 3, 5, 8]) {
    const m = memory();
    const g = guards({ grace });
    const cap = grace + 1;
    const ips: string[] = [];
    for (let i = 0; i < 400; i++) {
      const v6 = rand(2) === 0;
      const ip = v6 ? `2001:db8:${rand(3)}:${rand(4).toString(16)}${rand(3)}${rand(2)}::${rand(9) + 1}` : `198.51.${rand(3)}.${rand(6)}`;
      ips.push(ip);
      await vote(m, g, { ip, ua: [FIREFOX, CHROME, SAFARI, EDGE][rand(4)], lang: ['en', 'de', 'fr', 'en-zz'][rand(4)] });
    }
    const per = new Map<string, number>();
    m.rows.forEach((r, i) => {
      if (r.verdict !== 'counted') return;
      for (const grp of networkGroups(ips[i])) per.set(`${grp.size}|${grp.id}`, (per.get(`${grp.size}|${grp.id}`) ?? 0) + 1);
      per.set(`profile|${r.profileKey}`, (per.get(`profile|${r.profileKey}`) ?? 0) + 1);
    });
    const scale = { 'v4/32': 1, 'v6/64': 1, 'v6/56': 2, 'v6/48': 4, 'v4/24': 8 } as Record<string, number>;
    for (const [k, count] of per) {
      if (k.startsWith('profile|')) assert.ok(count <= grace, `grace ${grace}: ${k} counted ${count}`);
      else assert.ok(count <= cap * scale[k.split('|')[0]], `grace ${grace}: ${k} counted ${count}`);
    }
    assert.ok(m.rows.some((r) => r.verdict === 'counted') && m.rows.some((r) => r.verdict === 'held'), 'the traffic reached both verdicts');
  }
});

// ─── Rate limits by network group ────────────────────────────────────────────────────────────

test('rate limits count every group: rotating through a /48 doesn’t escape it', () => {
  const s = memoryStore();
  const now = 1_000_000;
  let blocked = 0;
  // Each from its own /56 (and so its own /64): only the /48 sees them all.
  for (let i = 0; i < 200; i++) if (!allow('vote', `2001:db8:99:${(i * 0x100).toString(16)}::1`, 10, now, s).ok) blocked++;
  assert.equal(blocked, 200 - 40, 'the /48 allows 4 × 10 a minute, however many /64s');
  let inSite = 0;
  for (let i = 0; i < 50; i++) if (allow('vote', `2001:db8:5:${(0x1200 + i).toString(16)}::1`, 10, now, s).ok) inSite++;
  assert.equal(inSite, 20, 'one /56 allows 2 × 10');
  const r = allow('vote', '2001:db8:99:ff00::1', 10, now, s);
  assert.deepEqual(r, { ok: false, group: 'v6/48' });
  assert.equal(allow('vote', '2001:db8:99:1::1', 10, now + 61_000, s).ok, true, 'the window resets');
  assert.equal(allow('vote', '198.51.100.1', 10, now, s).ok, true, 'other networks are unaffected');
});
