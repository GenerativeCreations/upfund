/**
 * GitHub → Upfund: the maintainer's own App's webhooks (security L3). Verified before anything is
 * read: `X-Hub-Signature-256`, an HMAC-SHA256 of the exact bytes with the App's webhook secret,
 * compared in constant time. GitHub's signatures carry no timestamp, so every delivery id is kept
 * for good: a replayed delivery is acknowledged and ignored.
 *
 * `installation` and `installation_repositories` say where the App is installed and which repos
 * it sees; `issues` and `pull_request` feed issue sync and PR triage (github/sync.ts), where
 * Upfund's own writes are dropped by the sender's App identity. Everything else is acknowledged and
 * ignored. No tracker event ever moves money: at most it raises a proposal.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { CoreError } from '../core';
import { db } from '../db';
import { changeRepos, forgetInstallation, refreshPermissions, saveInstallation, suspendInstallation, webhookSecret } from '../github/app';
import { onWebhook } from '../github/sync';

interface RepoRef {
  name?: unknown;
  private?: unknown;
}
const repoList = (v: unknown) =>
  (Array.isArray(v) ? (v as RepoRef[]) : []).filter((r) => typeof r?.name === 'string' && /^[A-Za-z0-9._-]{1,100}$/.test(r.name as string)).map((r) => ({ name: r.name as string, private: r.private === true }));

export default async function githubWebhookRoutes(app: FastifyInstance) {
  // The signature is over the exact bytes sent, so this plugin keeps JSON bodies raw.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.post('/api/webhooks/github', { config: { rateLimit: { max: 300, timeWindow: '1 minute' } } }, async (req, reply) => {
    let hook: ReturnType<typeof webhookSecret>;
    try {
      hook = webhookSecret();
    } catch {
      return reply.code(503).send({ error: 'github_secrets_unreadable' });
    }
    if (!hook) return reply.code(404).send({ error: 'github_not_connected' });
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    const given = String(req.headers['x-hub-signature-256'] ?? '');
    const want = 'sha256=' + createHmac('sha256', hook.secret).update(raw).digest('hex');
    if (given.length !== want.length || !timingSafeEqual(Buffer.from(given), Buffer.from(want))) return reply.code(401).send({ error: 'bad_signature' });

    const delivery = String(req.headers['x-github-delivery'] ?? '');
    const event = String(req.headers['x-github-event'] ?? '');
    if (!/^[A-Za-z0-9-]{1,100}$/.test(delivery) || !/^[a-z_]{1,60}$/.test(event)) return reply.code(400).send({ error: 'bad_delivery' });
    let payload: {
      action?: string;
      installation?: { id?: number; app_id?: number; account?: { login?: string; type?: string }; repository_selection?: string; permissions?: Record<string, string>; events?: string[] };
      repositories?: unknown;
      repositories_added?: unknown;
      repositories_removed?: unknown;
      [k: string]: unknown;
    };
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return reply.code(400).send({ error: 'bad_json' });
    }

    // Claim the delivery first (insert-or-ignore), so two copies arriving together run once.
    const key = `github:${delivery}`;
    const claimed = Number(db.prepare('INSERT INTO provider_events (id, provider, type) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING').run(key, 'github', event).changes);
    if (!claimed) return { received: true, duplicate: true };

    try {
      const inst = payload.installation;
      const mine = inst && String(inst.app_id ?? hook.appId) === hook.appId && Number.isInteger(inst.id);
      let result = 'ignored';
      if (event === 'installation' && mine) {
        const id = String(inst!.id);
        if (payload.action === 'deleted') result = forgetInstallation(id) ? 'installation_forgotten' : 'unknown_installation';
        else if (payload.action === 'suspend' || payload.action === 'unsuspend') {
          suspendInstallation(id, payload.action === 'suspend');
          result = payload.action;
        } else if (payload.action === 'created' || payload.action === 'new_permissions_accepted') {
          saveInstallation(
            {
              id: inst!.id!,
              account: { login: String(inst!.account?.login ?? ''), type: String(inst!.account?.type ?? 'User') },
              repository_selection: inst!.repository_selection,
              // What the account accepted, as GitHub's signed delivery says (the App's new permissions).
              ...(inst!.permissions && typeof inst!.permissions === 'object' ? { permissions: inst!.permissions } : {}),
              ...(Array.isArray(inst!.events) ? { events: inst!.events } : {}),
            },
            payload.action === 'created' ? repoList(payload.repositories) : undefined,
          );
          result = 'installation_saved';
          if (payload.action === 'new_permissions_accepted') await refreshPermissions().catch(() => null);
        }
      } else if (event === 'installation_repositories' && mine) {
        result = changeRepos(String(inst!.id), repoList(payload.repositories_added), repoList(payload.repositories_removed).map((r) => r.name)) ? 'repos_changed' : 'unknown_installation';
      } else if ((event === 'issues' || event === 'issue_comment' || event === 'pull_request') && mine) {
        // Tracker events never move money: at most they raise a proposal for the maintainer.
        result = await onWebhook(event, payload as Record<string, any>);
      } else if (event === 'ping') result = 'pong';
      req.log.info({ provider: 'github', delivery, event, action: payload.action ?? null, result }, 'github webhook');
      return { received: true, result };
    } catch (err) {
      // Let GitHub redeliver: forget the claim. (A refusal about the data is final, not a failure.)
      if (err instanceof CoreError) {
        req.log.warn({ provider: 'github', delivery, event, refused: err.code }, 'github webhook refused');
        return { received: true, refused: err.code };
      }
      db.prepare('DELETE FROM provider_events WHERE id = ?').run(key);
      req.log.error({ provider: 'github', delivery, event }, 'github webhook failed');
      return reply.code(500).send({ error: 'processing_failed' });
    }
  });
}
