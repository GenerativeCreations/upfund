import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyChange, githubEntries, parseVouchFile, unifiedDiff, writeVouchFile } from '../src/trust/vouchfile';

// Vouch's VOUCHED.td: parse and write round-trip to the byte; only github: (or no platform) apply to
// GitHub; a change touches one line and keeps the file's own conventions.
const FILE = [
  '# Vouched contributors for this project.',
  '#',
  '# See https://github.com/mitchellh/vouch for details.',
  '',
  'alice',
  'github:bob met at a conference, reviews all the docs PRs',
  '-mallory spammed twelve PRs (#12, #19)',
  'gitlab:carol',
  '@not-a-handle',
  'dave  ',
  '  -github:eve   bot account ',
  '!! not a handle, at all ###',
  '',
].join('\n');

test('round-trip: comments, platforms, denounced with reasons, blank lines, junk: the same bytes', () => {
  for (const text of [FILE, FILE.replace(/\n/g, '\r\n'), FILE.trimEnd(), '', '\n', 'alice', 'alice\r\nbob\n', '\r\n\r\n# only comments\r\n', 'x\r', 'mixed\r\nendings\nhere']) {
    assert.equal(writeVouchFile(parseVouchFile(text)), text, JSON.stringify(text));
  }
  const f = parseVouchFile(FILE);
  assert.deepEqual(
    f.lines.map((l) => l.kind),
    ['comment', 'comment', 'comment', 'blank', 'entry', 'entry', 'entry', 'entry', 'junk', 'entry', 'entry', 'junk'],
  );
  const e = githubEntries(f);
  assert.deepEqual([...e.keys()], ['alice', 'bob', 'mallory', 'dave', 'eve'], 'gitlab:carol is not a GitHub vouch; @handles and junk are ignored');
  assert.deepEqual(e.get('bob'), { handle: 'bob', denounced: false, details: 'met at a conference, reviews all the docs PRs' });
  assert.deepEqual(e.get('mallory'), { handle: 'mallory', denounced: true, details: 'spammed twelve PRs (#12, #19)' }, 'a # inside a reason is the reason');
  assert.deepEqual(e.get('eve'), { handle: 'eve', denounced: true, details: 'bot account' });
});

test('a handle listed twice: the denouncement wins', () => {
  const e = githubEntries(parseVouchFile('zed\n-github:Zed changed their mind\n'));
  assert.equal(e.get('zed')?.denounced, true);
});

test('vouching adds one sorted line in the file’s own line ending; the rest is untouched', () => {
  const crlf = FILE.replace(/\n/g, '\r\n');
  const r = applyChange(parseVouchFile(crlf), { action: 'vouch', handle: 'charlie' });
  assert.equal(r.outcome, 'added');
  assert.equal(r.line, 'charlie');
  const out = writeVouchFile(r.file);
  assert.ok(out.includes('github:bob met at a conference, reviews all the docs PRs\r\ncharlie\r\n-mallory'), 'between bob and mallory, CRLF');
  assert.equal(out.replace('charlie\r\n', ''), crlf, 'nothing else changed');
  // Already vouched: nothing to do.
  assert.equal(applyChange(parseVouchFile(FILE), { action: 'vouch', handle: 'Alice' }).outcome, 'unchanged');
});

test('denouncing replaces the person’s line in place, with the reason; vouching again clears it', () => {
  const d = applyChange(parseVouchFile(FILE), { action: 'denounce', handle: 'bob', reason: 'impersonated a maintainer' });
  assert.equal(d.outcome, 'replaced');
  assert.equal(d.was, 'github:bob met at a conference, reviews all the docs PRs');
  assert.equal(d.line, '-github:bob impersonated a maintainer', 'the platform prefix stays');
  const v = applyChange(d.file, { action: 'vouch', handle: 'bob' });
  assert.equal(v.line, 'github:bob');
  const n = applyChange(parseVouchFile(FILE), { action: 'denounce', handle: 'newcomer', reason: 'line\nbreak' });
  assert.equal(n.line, '-newcomer line break', 'a reason is one line');
});

test('an empty or comment-only file, and one without a final newline, keep their shape', () => {
  assert.equal(writeVouchFile(applyChange(parseVouchFile(''), { action: 'vouch', handle: 'alice' }).file), 'alice\n');
  assert.equal(writeVouchFile(applyChange(parseVouchFile('# header\n\n'), { action: 'vouch', handle: 'alice' }).file), '# header\nalice\n\n');
  assert.equal(writeVouchFile(applyChange(parseVouchFile('alice\nzoe'), { action: 'vouch', handle: 'bob' }).file), 'alice\nbob\nzoe');
  assert.equal(writeVouchFile(applyChange(parseVouchFile('alice\nbob'), { action: 'vouch', handle: 'zoe' }).file), 'alice\nbob\nzoe', 'still no final newline');
  assert.throws(() => applyChange(parseVouchFile(''), { action: 'vouch', handle: 'not a login' }), /bad_handle/);
});

test('a file that contradicts itself reads as denounced, so vouching settles it: one line is left', () => {
  for (const text of ['alice\n-alice spam\nbob\n', '-alice spam\nalice\nbob\n', '-alice spam\n-github:Alice more spam\nbob\n']) {
    const r = applyChange(parseVouchFile(text), { action: 'vouch', handle: 'alice' });
    assert.equal(r.outcome, 'replaced', JSON.stringify(text));
    assert.equal(r.was, '-alice spam');
    assert.equal(githubEntries(r.file).get('alice')?.denounced, false, 'the file now says what was asked');
    assert.equal(writeVouchFile(r.file), 'alice\nbob\n');
    assert.equal(applyChange(parseVouchFile(text), { action: 'denounce', handle: 'alice' }).outcome, 'unchanged', 'already read as denounced');
  }
});

test('the diff a maintainer’s agent applies', () => {
  const before = 'alice\nbob\nzoe\n';
  const after = writeVouchFile(applyChange(parseVouchFile(before), { action: 'vouch', handle: 'carol' }).file);
  assert.equal(unifiedDiff('.github/VOUCHED.td', before, after), ['--- a/.github/VOUCHED.td', '+++ b/.github/VOUCHED.td', '@@ -1,3 +1,4 @@', ' alice', ' bob', '+carol', ' zoe', ''].join('\n'));
  assert.equal(unifiedDiff('VOUCHED.td', '', 'alice\n', { created: true }), ['--- /dev/null', '+++ b/VOUCHED.td', '@@ -0,0 +1 @@', '+alice', ''].join('\n'));
  assert.equal(unifiedDiff('VOUCHED.td', 'a\n', 'a\n'), '');
});
