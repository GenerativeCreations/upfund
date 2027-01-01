import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { countWord } from '../src/render/messages';

// "1 vote", not "1 votes": the admin's count() and the public pages' countWord().
const admin = (name: string): Promise<any> => import(pathToFileURL(resolve(import.meta.dirname, '..', 'src', 'admin', name)).href);

test('counts read "1 vote", "2 votes"; a maintainer’s own word is kept', async () => {
  assert.equal(countWord(1, 'votes'), 'vote');
  assert.equal(countWord('1', 'votes'), 'vote');
  assert.equal(countWord(2, 'votes'), 'votes');
  assert.equal(countWord(0, 'votes'), 'votes');
  assert.equal(countWord('10+', 'votes'), 'votes');
  assert.equal(countWord(1, 'upvotes'), 'upvote');
  assert.equal(countWord(1, 'interest'), 'interest');
  assert.equal(countWord(1, 'thumbs up'), 'thumbs up');
  const { count } = await admin('lib.js');
  assert.equal(count(1, 'vote'), '1 vote');
  assert.equal(count(3, 'vote'), '3 votes');
  assert.equal(count(0, 'comment'), '0 comments');
  assert.equal(count(1, 'match', 'matches'), '1 match');
});

test('the public pages and the README card say "1 vote" and "1 request"', async () => {
  const { castVote, createTestApp, newRequest, PROJECT_SLUG, setVoting, v1 } = await import('./helpers');
  const ctx = await createTestApp();
  try {
    await setVoting(ctx, { proofs: [], publicCount: { show: ['interest', 'votes'] } });
    const id = await newRequest(ctx, 'One lonely request');
    // Just this one community request on the fixture project (the fixture may carry others).
    const { db } = await import('../src/db');
    db.prepare("UPDATE features SET archived_at = '2026-01-01T00:00:00Z' WHERE project_id = ? AND id != ? AND status = 'staged'").run(ctx.projectId, id);
    await castVote(ctx, id, { ip: '10.81.0.1' });
    await v1(ctx, 'POST', `/v1/projects/${PROJECT_SLUG}/tally`);
    const get = async (url: string) => (await ctx.app.inject({ method: 'GET', url })).body;
    const html = await get(`/r/${id}`);
    assert.match(html, /1 interest · 1 vote</);
    assert.doesNotMatch(html, /\b1 votes\b/);
    assert.match(await get(`/card/${PROJECT_SLUG}/row/suggest.svg`), /vote on 1 request</);
    const badge = JSON.parse(await get(`/badge/${PROJECT_SLUG}.json`));
    assert.match(badge.message, /· 1 request$/);
  } finally {
    await ctx.close();
  }
});
