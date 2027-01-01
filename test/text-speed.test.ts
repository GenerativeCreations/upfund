import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanText, RAW_MAX } from '../src/votes/text';
import { createTestApp, PROJECT_SLUG, type TestApp } from './helpers';

let ctx: TestApp;
before(async () => {
  ctx = await createTestApp();
});
after(async () => ctx.close());

// Anyone can send text to be cleaned without signing in, and the server has one thread: a pattern
// that backtracks would let one small request stop it for everyone. Each of these repeats what some
// pattern starts with, or what two neighbouring parts of one could both match. At the full RAW_MAX
// each takes a few milliseconds to tens of them; with a backtracking pattern, seconds to hours.
const LIMIT_MS = 1000;
const fill = (unit: string, before = '', after = '') => before + unit.repeat(Math.ceil(RAW_MAX / unit.length)).slice(0, RAW_MAX - before.length - after.length) + after;
const HOSTILE: Record<string, string> = {
  'line breaks': fill('\n', 'x', 'y'),
  'line breaks and spaces': fill('\n ', 'x', 'y'),
  'spaces after a role': fill(' ', 'system', 'x'),
  'line breaks after a role': fill('\n', '\n# system', 'x'),
  'spaces after an opening bracket': fill(' ', '<', 'x'),
  'spaces after a name': fill(' ', 'claude', 'x'),
  'spaces after "new"': fill(' ', 'new', 'x'),
  'spaces after "new system prompt"': fill(' ', 'new system prompt', 'x'),
  'image openings': fill('!['),
  'image addresses': fill('![]('),
  'image references': fill('![]['),
  'link openings': fill('['),
  'link addresses': fill('[]('),
  'link titles': fill('[](x "'),
  'spaces in a link': fill(' ', '[a](', 'x'),
  'spaces after an address': fill(' ', '[a](x', 'y'),
  'bold that never closes': fill('**a '),
  'bold, strong and struck': fill('**a __b ~~c '),
  'role tags': fill('<system '),
  'plain tags': fill('<a '),
  'comments': fill('<!--'),
  'details closings': fill('<details></details '),
  'spaces in a closing tag': fill(' ', '<details></details'),
  'code fences': fill('\n```'),
  'rules': fill('- ', '', 'x'),
  'quotes': fill('>', '', 'x'),
  'reference definitions': fill('\n['),
  'override words': fill('ignore all '),
  'greetings': fill('to the '),
};

test('no text can hold the server up: every hostile shape is cleaned quickly at the full length', () => {
  for (const [name, text] of Object.entries(HOSTILE)) {
    for (const multiline of [true, false]) {
      const t = performance.now();
      cleanText(text, { max: 4000, multiline });
      const ms = performance.now() - t;
      assert.ok(ms < LIMIT_MS, `${name} (${multiline ? 'many lines' : 'one line'}) took ${Math.round(ms)} ms`);
    }
  }
});

test('only the first RAW_MAX characters are read: more than that is too long, however little it cleans to', () => {
  const padded = `Dark mode${' '.repeat(RAW_MAX)}`;
  const r = cleanText(padded, { max: 140 });
  assert.deepEqual([r.text, r.tooLong], ['Dark mode', true]);
  assert.equal(cleanText(`Dark mode${' '.repeat(RAW_MAX - 9)}`, { max: 140 }).tooLong, false);
  const t = performance.now();
  cleanText('\n'.repeat(1_000_000), { max: 4000, multiline: true });
  assert.ok(performance.now() - t < LIMIT_MS);
});

test('"closes #12" in a pull request is found, and a long run of spaces after "close" is not slow', async () => {
  const { CLOSES } = await import('../src/github/pulls');
  const issues = (s: string) => [...s.matchAll(CLOSES)].map((m) => Number(m[1]));
  assert.deepEqual(issues('Fixes #12, closes: #3 and resolved : #4'), [12, 3, 4]);
  assert.deepEqual(issues('fixes#12 and closes:#3'), []);
  const t = performance.now();
  issues(`close${' '.repeat(65_000)}x`);
  assert.ok(performance.now() - t < LIMIT_MS);
});

test('suggestions for a draft stay quick on a board someone has filled with long requests', async () => {
  const { db, uid } = await import('../src/db');
  const add = db.prepare('INSERT INTO features (id, project_id, title, body, interest_count, number) VALUES (?, ?, ?, ?, ?, ?)');
  const wanted = uid();
  db.exec('BEGIN');
  add.run(wanted, ctx.projectId, 'Export notes to EPUB', 'For my Kindle', 5, 100_000);
  for (let i = 0; i < 1500; i++) add.run(uid(), ctx.projectId, `Filler ${i}`, Array.from({ length: 500 }, (_, k) => `w${(i * 31 + k * 17) % 5000}`).join(' ').slice(0, 4000), 1, 100_001 + i);
  db.exec('COMMIT');
  const ask = async () => {
    const t = performance.now();
    const res = await ctx.app.inject({ method: 'POST', url: `/api/projects/${PROJECT_SLUG}/similar`, payload: { title: 'Export notes as EPUB' } });
    assert.equal(JSON.parse(res.body).matches[0]?.id, wanted, 'the request people want is still suggested');
    return performance.now() - t;
  };
  // Asked on every keystroke: once the board's words are read, the next answers don't read them again.
  const ms = [await ask(), await ask(), await ask()];
  assert.ok(Math.min(...ms) < 150, `took ${ms.map(Math.round).join(', ')} ms`);
});
