import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The inbox is split into tabs, each its own address (#/<project>/inbox/<tab>), with a count on
// each. The browser side (clicking, back and forward, the setup banner, a phone) is walked in
// scripts/ux-walkthrough.mjs; here, the addresses and the counts.
type Counts = Record<string, number>;
type Inbox = {
  TABS: [string, string][];
  tabOf: (rest: string[]) => string | null;
  tabHref: (slug: string, tab: string) => string;
  defaultTab: (counts: Counts) => string;
  tabCounts: (slug: string, reads: Record<string, unknown>) => Counts;
  total: (counts: Counts) => number;
};
const load = async (): Promise<Inbox> => (await import(new URL('../src/admin/inbox.js', import.meta.url).href)) as Inbox;

test('inbox deep links: every tab has an address; none or an unknown one picks the default', async () => {
  const { TABS, tabOf, tabHref } = await load();
  assert.deepEqual(TABS.map(([k]) => k), ['decisions', 'closed', 'prs', 'held', 'look']);
  for (const [k] of TABS) assert.equal(tabOf([k]), k, k + ' deep-links to itself');
  assert.equal(tabOf([]), null, 'no tab: the default decides');
  assert.equal(tabOf(['nope']), null, 'an unknown tab: the default decides');
  assert.equal(tabOf(['PRs']), null, 'addresses are exact');
  assert.equal(tabHref('acme-cli', 'prs'), '#/acme-cli/inbox/prs');
  assert.equal(tabHref('a b', 'held'), '#/a%20b/inbox/held', 'the project part is encoded');
});

test('with no tab in the address the inbox opens on the first tab with something waiting', async () => {
  const { defaultTab } = await load();
  const none = { decisions: 0, closed: 0, prs: 0, held: 0, look: 0 };
  assert.equal(defaultTab(none), 'decisions', 'nothing waiting: decisions');
  assert.equal(defaultTab({ ...none, prs: 2, look: 1 }), 'prs');
  assert.equal(defaultTab({ ...none, look: 1 }), 'look');
  assert.equal(defaultTab({ ...none, decisions: 1, held: 4 }), 'decisions', 'in tab order, not by size');
});

test('tab counts: what waits in each, and the command bar badge is their sum', async () => {
  const { tabCounts, total } = await load();
  const reads = {
    approvals: [{ project: 'acme' }, { project: 'acme' }, { project: null }, { project: 'other' }],
    context: { counts: { heldVotes: 3, heldComments: 1, heldRequests: 1 }, ids: { flagged: ['a'], unreviewed: ['b', 'c'], failedCharges: ['d'] } },
    proposals: [{ kind: 'ship' }, { kind: 'note' }, { kind: 'merge' }],
    pulls: [
      { flagged: true, verdict: null, duplicates: [{}], held: [] }, // a possible duplicate: waits
      { flagged: true, verdict: null, duplicates: [], held: ['drive-by'] }, // held: waits
      { flagged: true, verdict: { verdict: 'fine' }, duplicates: [{}], held: [] }, // decided
      { flagged: true, verdict: null, duplicates: [], held: [], linkedItemId: 'x' }, // only linked: nothing to decide
      { flagged: false, verdict: null, duplicates: [], held: [] },
    ],
  };
  const c = tabCounts('acme', reads);
  assert.deepEqual(c, { decisions: 3, closed: 2, prs: 2, held: 5, look: 4 }, 'a new-project approval (no project) waits in every inbox; notes are not counted');
  assert.equal(total(c), 16);
  assert.deepEqual(tabCounts('acme', {}), { decisions: 0, closed: 0, prs: 0, held: 0, look: 0 }, 'failed reads count as nothing');
});

test('the badge and the tabs count from one function; the tab lives in the address', () => {
  const src = readFileSync(new URL('../src/admin/inbox.js', import.meta.url), 'utf8');
  assert.match(src, /export async function waitingCount\(slug\) \{\s*return total\(tabCounts\(slug, /, 'the command bar badge is the sum of the tab badges');
  assert.doesNotMatch(src, /store\.(get|set)\([^)]*tab/i, 'no tab is kept in storage');
  assert.doesNotMatch(src, /window\.confirm|\bconfirm\(/);
});
