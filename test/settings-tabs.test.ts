import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Settings is split into tabs, each its own address (#/<project>/settings/<tab>). The browser side
// (clicking, back and forward, the unsaved-edits confirm, a phone) is walked in
// scripts/ux-walkthrough.mjs; here, the addresses themselves.
type Tabs = { TABS: [string, string, string?][]; tabOf: (rest: string[]) => string; tabHref: (slug: string, tab: string) => string };
const load = async (): Promise<Tabs> => (await import(new URL('../src/admin/settings.js', import.meta.url).href)) as Tabs;

test('settings deep links: every tab has an address, none or an unknown one is Project', async () => {
  const { TABS, tabOf, tabHref } = await load();
  assert.deepEqual(TABS.map(([k]) => k), ['project', 'github', 'labels', 'trust', 'voting', 'funding', 'support', 'look', 'history'], 'History stays reachable, as its own tab');
  for (const [k] of TABS) assert.equal(tabOf([k]), k, k + ' deep-links to itself');
  assert.equal(tabOf([]), 'project', 'no tab → Project');
  assert.equal(tabOf(['nope']), 'project', 'an unknown tab → Project');
  assert.equal(tabOf(['Funding']), 'project', 'addresses are exact');
  assert.equal(tabHref('acme-cli', 'funding'), '#/acme-cli/settings/funding');
  assert.equal(tabHref('a b', 'look'), '#/a%20b/settings/look', 'the project part is encoded');
  // Look is the "Public words and look" section: the config section each tab edits is a real one.
  assert.deepEqual(TABS.filter((t) => t[2]).map(([k, , s]) => [k, s]), [['voting', 'voting'], ['funding', 'funding'], ['support', 'support'], ['look', 'display']]);
});

test('settings tabs keep their save rules: the passkey where it applied, one click where it applied', () => {
  const src = readFileSync(new URL('../src/admin/settings.js', import.meta.url), 'utf8');
  for (const [key, passkey] of [['voting', true], ['funding', true], ['support', true], ['display', false]] as const)
    assert.match(src, new RegExp(`key: '${key}',[\\s\\S]{0,120}?passkey: ${passkey},`), key + (passkey ? ' waits for the passkey' : ' saves at once'));
});

test('the router lets a section with unsaved edits hold the page, and nothing is kept in storage for tabs', () => {
  const admin = readFileSync(new URL('../src/admin/admin.js', import.meta.url), 'utf8');
  assert.match(admin, /if \(leaveGuard && !leaveGuard\(location\.hash, /, 'route() asks before it re-renders');
  assert.match(admin, /ctx\.holdLeave = /, 'sections get the hook');
  const src = readFileSync(new URL('../src/admin/settings.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /localStorage|sessionStorage|window\.confirm|\bconfirm\(/, 'the tab lives in the address; the confirm is in the page');
});

test('a view change on the board keeps the history entry’s own state (the leave guard reads back from forward there)', () => {
  const board = readFileSync(new URL('../src/admin/board.js', import.meta.url), 'utf8');
  const kept = [...board.matchAll(/history\.replaceState\(([^,]+),/g)].map((m) => m[1]);
  assert.ok(kept.length > 0);
  assert.deepEqual(kept.filter((s) => s !== 'history.state'), []);
});
