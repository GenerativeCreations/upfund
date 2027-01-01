// Run the offline fake GitHub (src/dev/fake-github.ts) on its own, for the UX walkthrough or a
// manual look at the Connect GitHub flow without a real account:
//
//   node --import tsx scripts/fake-github.ts 4062
//   … then start upfund with UPFUND_GITHUB_API=http://127.0.0.1:4062 UPFUND_GITHUB_WEB=http://127.0.0.1:4062
//
// POST /_fake/act {"do":"label","args":["octo-dev/kiln",3,"upfund"]} plays a person on GitHub.
import { startFakeGitHub } from '../src/dev/fake-github';

const port = Number(process.argv[2] || process.env.FAKE_GITHUB_PORT) || 0;
const gh = await startFakeGitHub({ port, control: true });
console.log(JSON.stringify({ fakeGitHub: gh.origin }));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => gh.close().finally(() => process.exit(0)));
