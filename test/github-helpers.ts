import type { FakeGitHub } from '../src/dev/fake-github';
import { v1, type TestApp } from './helpers';

const stateOf = (url: string) => new URL(url).searchParams.get('state')!;

/**
 * Connect the fake GitHub the way the maintainer does (manifest, create, install), in their passkey
 * session. `permissions` overrides what the App is created with (an older App, for instance).
 */
export async function connectGitHub(ctx: TestApp, gh: FakeGitHub, repos: string[], o: { permissions?: Record<string, string>; events?: string[] } = {}) {
  const m = await v1(ctx, 'POST', '/v1/github/manifest', {}, ctx.owner);
  if (m.status !== 'done') throw new Error(`manifest: ${JSON.stringify(m)}`);
  const manifest = { ...m.result.manifest, ...(o.permissions ? { default_permissions: o.permissions } : {}), ...(o.events ? { default_events: o.events } : {}) };
  const code = gh.createApp(manifest);
  const done = await v1(ctx, 'POST', '/v1/github/manifest/complete', { code, state: stateOf(m.result.action) }, ctx.owner);
  if (done.status !== 'done') throw new Error(`complete: ${JSON.stringify(done)}`);
  const appId = Number(done.result.app.id);
  const inst = gh.install(appId, repos);
  const installed = await v1(ctx, 'POST', '/v1/github/installation', { installationId: String(inst.id) }, ctx.owner);
  if (installed.status !== 'done') throw new Error(`install: ${JSON.stringify(installed)}`);
  return { appId, installationId: inst.id, slug: gh.apps.get(appId)!.slug };
}

/** GitHub's signed deliveries, straight into the app (what a public webhook URL would receive). */
export const deliverInto = (get: () => TestApp | undefined) => async (d: { body: string; headers: Record<string, string> }) => {
  const ctx = get();
  if (!ctx) return;
  const res = await ctx.app.inject({ method: 'POST', url: '/api/webhooks/github', headers: d.headers, payload: d.body });
  return JSON.parse(res.body || '{}');
};

/** The words Upfund wrote on a fake repo: every comment and issue body its App made. */
export function writtenByApp(gh: FakeGitHub, repo: string) {
  const r = gh.repo(repo);
  return [
    ...r.issues.filter((i) => i.performed_via_github_app).map((i) => `${i.title}\n${i.body ?? ''}`),
    ...r.issues.flatMap((i) => i.comments.filter((c) => c.performed_via_github_app).map((c) => c.body)),
    ...r.checkRuns.map((c) => JSON.stringify(c.output)),
  ].join('\n----\n');
}
