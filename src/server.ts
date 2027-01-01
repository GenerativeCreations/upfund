import { hostProblems } from './host'; // first: it fills in what the host already says
import { buildApp } from './app';
import { isProduction, productionProblems } from './config';
import { takeWriterLease } from './pledges/lease';
import { db } from './db';
import { startDevStripe } from './rails';
import { retryPayouts } from './remixes';
import { engine } from './pledges';
import { refreshRelayRanges } from './votes';
import { tallyAll } from './votes/tally';
import { issueSetupCode, relyingParty } from './approvals/passkey';
import { choosePort } from './port';
import { appIdentity } from './github/app';
import { publishAll, syncDue } from './github/sync';
import { trustDue } from './trust/refresh';
import { merchantNameProblem } from './pledges/config';
import { trustProxyProblem } from './lib/client-ip';

// Loopback by default, so `pnpm dev` is never reachable from the network. Containers set
// HOST=0.0.0.0 (Dockerfile + fly.toml) because the platform proxy connects from outside.
const HOST = process.env.HOST?.trim() || '127.0.0.1';

// A production deployment refuses to start half-configured (security L1, H4). Any deployment refuses a
// merchant name too long for the consent text (it would be cut short at the card page).
const problems = [...(isProduction() ? hostProblems(process.env) : []), ...productionProblems(), merchantNameProblem(), trustProxyProblem(process.env.TRUST_PROXY)].filter((x): x is string => Boolean(x));
if (problems.length) {
  console.error(`upfund: not starting.\n  - ${problems.join('\n  - ')}`);
  process.exit(1);
}
// One writer per database (security M4): a second process on the same file refuses to start.
const lease = takeWriterLease();
if (!lease.ok) {
  console.error(`upfund: not starting: this database is in use by ${lease.holder} (seen ${lease.seen}). Run one machine per volume.`);
  process.exit(1);
}
// In development a busy port moves to the next free one; an asked-for port or production refuses.
const PORT = await choosePort({ host: HOST, production: isProduction(), log: console.log }).catch((e: Error) => {
  lease.release();
  console.error(`upfund: not starting: ${e.message}`);
  process.exit(1);
});

const app = await buildApp();

// A new database starts empty: /admin opens on "Create your first project". No example data, ever.
const { n: projectCount } = db.prepare('SELECT COUNT(*) AS n FROM projects').get() as { n: number };
app.log.info({ projects: Number(projectCount) }, 'database ready');

// Dev only: a fake Stripe so the pledge loop runs with no account. Webhooks come back over loopback.
const fake = await startDevStripe(`http://127.0.0.1:${PORT}`, app.log);

// Deadlines, 7-day pay-link windows, unfinished checkouts, then the public numbers (each board on
// its own refresh interval) and Apple's relay list (weekly). Hourly while running, once at boot,
// and (for a host that stops idle machines; fly.toml keeps this one on) at most every 10 minutes
// when a board is viewed.
let lastSweep = 0;
const runSweep = () => {
  lastSweep = Date.now();
  engine
    .sweep()
    .then((r) => Object.values(r).some(Boolean) && app.log.info({ sweep: r }, 'pledge sweep'))
    .catch((err) => app.log.error({ err }, 'pledge sweep failed'))
    .then(() => retryPayouts())
    .then((r) => r.tried && app.log.info({ remix: r }, 'remix payouts tried again'))
    .catch((err) => app.log.error({ err }, 'remix payouts failed'))
    .then(() => app.log.info({ tally: tallyAll() }, 'public numbers'))
    .then(() => publishAll())
    .catch((err) => app.log.error({ err }, 'tally failed'));
  refreshRelayRanges().catch((err) => app.log.warn({ err: String(err) }, 'Private Relay list not refreshed (the network signal is used for everyone until it is)'));
};
const sweepTimer = setInterval(runSweep, 60 * 60 * 1000);
sweepTimer.unref();
app.addHook('onRequest', async (req) => {
  if (req.method === 'GET' && /^\/(api\/projects|p)\//.test(req.url) && Date.now() - lastSweep > 10 * 60 * 1000) runSweep();
});
// GitHub: every 20 seconds the outbox drains at GitHub's pace, a repo whose delivery or sync failed
// is re-synced when its retry is due (1, 5, then 15 minutes), and each synced repo is read as its
// safety net says: every 5 minutes when GitHub can't reach this server (a local server, no tunnel),
// every 15 minutes by default when webhooks work (hourly or never, per project). Nothing runs until
// GitHub is connected and a project turns sync on.
const githubTimer = setInterval(() => {
  const me = appIdentity();
  if (!me) return;
  syncDue({ webhooks: Boolean(me.webhooks) })
    .then((r) => r && r.projects.length && app.log.debug({ github: r }, 'github sync'))
    .catch((err) => app.log.warn({ err: String(err) }, 'github sync failed'));
}, 20_000);
githubTimer.unref();
// Circles of trust: each project that has them on re-reads its public VOUCHED.td lists on its own
// interval (daily by default), or finishes a pass that stopped early to spare GitHub's budget.
const runTrust = () => trustDue().then((r) => r.length && app.log.info({ trust: r }, 'circles of trust re-read')).catch((err) => app.log.warn({ err: String(err) }, 'circles of trust not re-read'));
const trustTimer = setInterval(runTrust, 10 * 60 * 1000);
trustTimer.unref();
app.addHook('onClose', async () => {
  lease.release();
  clearInterval(sweepTimer);
  clearInterval(githubTimer);
  clearInterval(trustTimer);
  await fake?.close();
});

// Finish in-flight requests (a ship mid-charge) before the process exits on a deploy.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    app.log.info(`${signal}: closing`);
    app.close().finally(() => process.exit(0));
  });
}

app
  .listen({ port: PORT, host: HOST })
  .then(() => {
    app.log.info(`upfund API on http://${HOST}:${PORT}`);
    // No passkey yet: print a one-time setup code (never stored; gone once the first passkey lands).
    const setupCode = issueSetupCode();
    if (setupCode) {
      console.log(
        `\n  upfund: no passkey yet. Open ${relyingParty().origin}/admin/approve and enter this one-time setup code:\n\n      ${setupCode}\n\n  It works once, for the first passkey, and a restart replaces it.\n`,
      );
    }
    runSweep();
    runTrust();
  })
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
