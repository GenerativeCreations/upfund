/**
 * Driftwood, the demo's made-up project, loaded through the real paths over HTTP, as the people
 * involved would: the maintainer's registry calls (with its signed-in session, money approved
 * with its passkey), funders pledging through the dev fake Stripe's checkout and its signed
 * webhooks, and visitors posting and voting from the public board with a solved proof-of-work.
 * So every number on the boards is one the product computed. Demo-only: nothing else imports this.
 */
import { solveChallenge } from 'altcha-lib/v1';
import type { DemoPasskey } from './passkey';
import { demoArmed } from './gate';

export const SLUG = 'driftwood';

interface Seed {
  base: string;
  cookie: string;
  passkey: DemoPasskey;
  /** Resolves when the fake Stripe has delivered every webhook it queued. */
  stripeIdle: () => Promise<void>;
}

type Json = Record<string, any>;

export async function seedDemo(o: Seed) {
  if (!demoArmed()) throw new Error('seedDemo runs only in the demo process');
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(o.base + path, {
      method,
      redirect: 'manual',
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = (await r.json().catch(() => ({}))) as Json;
    if (r.status >= 400) throw new Error(`${method} ${path}: ${r.status} ${j.error ?? ''}`);
    return j;
  };
  const owner = { cookie: o.cookie, origin: o.base, 'x-upfund-client': 'admin' };

  /** The maintainer's call; money waits for an approval, which the demo's passkey signs. */
  async function maintainer(method: string, path: string, body?: unknown): Promise<Json> {
    const j = await call(method, path, body, owner);
    if (j.status === 'done') return j.result;
    if (j.status !== 'approval_required') throw new Error(`${path}: ${j.status}`);
    const id = encodeURIComponent(j.approval.id);
    const options = await call('POST', `/api/admin/approvals/${id}/options`, { decision: 'approve' }, owner);
    const decided = await call('POST', `/api/admin/approvals/${id}/decide`, { decision: 'approve', assertion: o.passkey.assert(options as { challenge: string }) }, owner);
    if (decided.status !== 'done') throw new Error(`${path}: approval ${decided.status}`);
    return decided.result;
  }

  await maintainer('POST', '/v1/projects', { slug: SLUG, name: 'Driftwood', tagline: 'A fast, friendly static site generator.' });
  const item = async (title: string, body: string) => (await maintainer('POST', `/v1/projects/${SLUG}/items`, { title, body })).item.id as string;
  const incremental = await item('Incremental builds', 'Rebuild only the pages that changed, so big sites build in seconds.');
  const plugins = await item('Plugin API', 'A small, stable API for community plugins.');
  const images = await item('Built-in image optimisation', 'Resize and compress images at build time, with modern formats.');
  await maintainer('POST', `/v1/items/${incremental}/accept`, { goalUsd: 400 });
  await maintainer('POST', `/v1/items/${images}/accept`, { goalUsd: 250 });

  // Funders: start a pledge on the public board, save a (fake) card on the fake Stripe's checkout.
  let backer = 0;
  async function pledge(featureId: string, dollars: number) {
    const started = await call('POST', `/api/features/${featureId}/pledge`, { amount_cents: dollars * 100 });
    const form = new URLSearchParams({ email: `backer-${++backer}@example.test`, behavior: 'ok', action: 'save' });
    const r = await fetch(started.checkout_url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form });
    if (r.status !== 303) throw new Error(`checkout: ${r.status}`);
    await o.stripeIdle();
  }
  await pledge(incremental, 150);
  await pledge(incremental, 75);
  await pledge(incremental, 50);
  await pledge(images, 60);

  // Visitors, each their own browser: they post requests and vote, with the proof a browser solves.
  const browsers = [
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Safari/605.1.15', 'en-US,en;q=0.9'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Gecko/20100101 Firefox/130.0', 'de-DE,de;q=0.9,en;q=0.6'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Safari/537.36', 'en-GB,en;q=0.8'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1', 'fr-FR,fr;q=0.9'],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0 Mobile Safari/537.36', 'es-ES,es;q=0.9'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6; rv:130.0) Gecko/20100101 Firefox/130.0', 'nl-NL,nl;q=0.9,en;q=0.5'],
  ];
  const visitor = (n: number) => {
    const [ua, lang] = browsers[n];
    const headers = { 'user-agent': ua, 'accept-language': lang };
    const token = `demo-visitor-${n + 1}-${Math.random().toString(36).slice(2, 10)}`;
    const proofs = async () => {
      const { proofs: c } = await call('GET', `/api/projects/${SLUG}/vote-challenge`);
      const pow = c.pow;
      const solved = await solveChallenge(pow.challenge, pow.salt, pow.algorithm, pow.maxnumber ?? pow.maxNumber).promise;
      if (!solved) throw new Error('could not solve the vote challenge');
      return { pow: Buffer.from(JSON.stringify({ algorithm: pow.algorithm, challenge: pow.challenge, number: solved.number, salt: pow.salt, signature: pow.signature, took: solved.took })).toString('base64') };
    };
    return {
      post: async (title: string, body: string) => (await call('POST', `/api/projects/${SLUG}/features`, { title, body, token, proofs: await proofs(), declined: [], differs: [] }, headers)).feature.id as string,
      vote: async (featureId: string) => void (await call('POST', `/api/features/${featureId}/vote`, { token, proofs: await proofs() }, headers)),
    };
  };
  const [a, b, c, d, e, f] = browsers.map((_, i) => visitor(i));
  const rss = await a.post('RSS and Atom feeds', 'Generate feeds for blog posts automatically.');
  const dark = await b.post('Dark mode for the default theme', 'Follow the reader’s system setting.');
  await c.post('Deploy to Cloudflare Pages in one command', 'driftwood deploy, with no config.');
  await d.vote(incremental);
  await d.vote(rss);
  await e.vote(incremental);
  await e.vote(dark);
  await f.vote(plugins);
  await f.vote(rss);

  // Publish the public numbers now rather than on the hourly refresh.
  await maintainer('POST', `/v1/projects/${SLUG}/tally`, {});
  return call('GET', `/api/projects/${SLUG}`);
}
