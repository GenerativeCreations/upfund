import './temp-db'; // first: src/db opens the database as it loads
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addSequence, db, NEXT_SEQ } from '../src/db';

test('a table from before `seq` keeps the order its rows were made in, and new rows follow', () => {
  db.exec('CREATE TABLE old_rows (id TEXT PRIMARY KEY, created_at TEXT NOT NULL)');
  for (const id of ['c', 'a', 'b']) db.prepare("INSERT INTO old_rows VALUES (?, '2026-10-01T00:00:00Z')").run(id);
  addSequence('old_rows');
  const add = (id: string) => db.prepare(`INSERT INTO old_rows (id, created_at, seq) VALUES (?, '2026-10-01T00:00:00Z', ${NEXT_SEQ('old_rows')})`).run(id);
  add('0');
  addSequence('old_rows'); // every start asks: nothing is renumbered
  add('9');
  const order = (db.prepare('SELECT id FROM old_rows ORDER BY created_at DESC, seq DESC').all() as { id: string }[]).map((r) => r.id);
  assert.deepEqual(order, ['9', '0', 'b', 'a', 'c']);
});

test('two operations in the same second are listed newest first', async () => {
  const { activity, logOp } = await import('../src/registry/store');
  for (const op of ['one', 'two', 'three']) logOp({ op, actor: 'a', client: 'c', outcome: 'done' });
  db.exec("UPDATE op_log SET created_at = '2026-10-01T00:00:00Z'");
  assert.deepEqual((activity() as { op: string }[]).map((r) => r.op), ['three', 'two', 'one']);
});
