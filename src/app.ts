import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { clientIp, parseTrustProxy, resolvedClientIpHeader } from './lib/client-ip';
import { rateKey } from './votes/signals';
import { frameGuard } from './render/headers';
import { notFoundPage } from './render/pages';
import { sendPage } from './routes/board';
import boardRoutes from './routes/board';
import widgetRoutes from './routes/widget';
import approvalRoutes from './routes/approvals';
import pledgeRoutes from './routes/pledges';
import providerWebhookRoutes from './routes/provider-webhooks';
import githubWebhookRoutes from './routes/github-webhook';
import agentRoutes from './routes/agents';
import { configuredRails, pledgesEnabled, registerRailsFromEnv } from './rails';
import { registerStored } from './payments/stripe-setup';
import remixRoutes from './remixes/routes';
import { insideRequest } from './registry/ops/board';
import mcpRoutes from './mcp/http';
import registryRoutes from './registry/rest';
import adminRoutes from './admin/routes';
import { instanceId } from './pledges/lease';

export interface BuildAppOptions {
  /** Fastify request logging. On by default; tests turn it off. */
  logger?: boolean;
  /** Where the log goes (tests read it to check no secret is ever logged). Default stdout. */
  logStream?: NodeJS.WritableStream;
}

/**
 * Build the configured API with no side effects beyond opening the DB (which `./db` does at
 * import time). Deliberately does NOT listen — `server.ts` does, and tests don't. It never
 * creates data: a new database starts empty, and tests make their own fixtures.
 */
export async function buildApp(opts: BuildAppOptions = {}): Promise<FastifyInstance> {
  const CORS_ORIGINS = (process.env.CORS_ORIGINS || '*').trim();

  // TRUST_PROXY → Fastify's trustProxy (X-Forwarded-* handling for req.ip/protocol/hostname on
  // non-Fly hosts). Unset → option omitted, so req.ip stays the TCP peer. Abuse control below
  // does NOT rely on this; it goes through clientIp() (CLIENT_IP_HEADER / Fly default).
  const trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
  const app: FastifyInstance = Fastify({
    // Request logs drop query strings (pledge pages carry the funder's cancel secret there) and never
    // hold a visitor's address (security M11): the rate limits and vote guards read it themselves.
    logger:
      (opts.logger ?? true)
        ? {
            serializers: {
              req: (req: { method: string; url: string }) => ({ method: req.method, url: req.url.split('?')[0] }),
            },
            ...(opts.logStream ? { stream: opts.logStream } : {}),
          }
        : false,
    ...(trustProxy !== undefined ? { trustProxy } : {}),
  });

  // Tolerate empty bodies on POSTs that send `Content-Type: application/json` with no payload
  // (Fastify's default rejects them with FST_ERR_CTP_EMPTY_JSON_BODY).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const raw = String(body ?? '').trim();
    if (raw === '') return done(null, {});
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      (err as Error & { statusCode?: number }).statusCode = 400;
      done(err as Error, undefined);
    }
  });

  await app.register(cors, {
    origin: CORS_ORIGINS === '*' ? true : CORS_ORIGINS.split(',').map((s) => s.trim()),
  });

  // Global IP rate limit; write endpoints set stricter per-route limits. Tunable via env.
  // Keyed by clientIp() so a proxy in front (Fly) doesn't collapse every visitor into one
  // bucket. Per-route `config.rateLimit` blocks are merged over these params by the plugin
  // (Object.assign in its onRoute hook), so they inherit this keyGenerator.
  await app.register(rateLimit, {
    global: true,
    max: Number(process.env.RATE_LIMIT_MAX) || 120,
    timeWindow: process.env.RATE_LIMIT_WINDOW || '1 minute',
    // An IPv6 host rotates through its /64, so a key per address would limit nothing (security H1).
    keyGenerator: (req) => rateKey(clientIp(req)),
    // A /v1 write that runs a public route in-process was counted when it arrived. A route's own
    // tighter limit still counts it.
    allowList: (req) => insideRequest() && !req.routeOptions.config?.rateLimit,
  });

  registerRailsFromEnv(app.log, registerStored);
  const pledgeStatus = () => ({
    enabled: pledgesEnabled(),
    rails: configuredRails().map((r) => ({ name: r.name, test_mode: r.testMode(), label: (r as { label?: string }).label ?? r.name })),
  });

  app.get('/api/health', async () => ({
    ok: true,
    service: 'upfund',
    pledges: pledgeStatus(),
    // Which header (if any) this deploy trusts for the client IP — checkable from outside.
    client_ip_header: resolvedClientIpHeader() ?? null,
    // Which machine answered: two different ids on one deployment means two databases (M4).
    instance: instanceId(),
    time: new Date().toISOString(),
  }));

  // No HTML page can be framed unless its route opts in (only the read-and-vote embed does).
  frameGuard(app);
  await app.register(boardRoutes);
  await app.register(approvalRoutes);
  await app.register(pledgeRoutes);
  await app.register(providerWebhookRoutes);
  await app.register(githubWebhookRoutes);
  await app.register(widgetRoutes);
  await app.register(agentRoutes);
  await app.register(remixRoutes);
  // /v1: every operation from the one registry (REST + OpenAPI; the CLI and MCP call these).
  await app.register(registryRoutes);
  await app.register(mcpRoutes);
  await app.register(adminRoutes);

  // An unknown page is a page that says so; the APIs keep answering JSON.
  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0];
    if (/^\/(api|v1)(\/|$)/.test(path) || (req.method !== 'GET' && req.method !== 'HEAD')) {
      return reply.code(404).send({ message: `Route ${req.method}:${path} not found`, error: 'Not Found', statusCode: 404 });
    }
    return sendPage(reply, 404, notFoundPage('Nothing lives at this address.', path.slice(0, 200)));
  });
  return app;
}
