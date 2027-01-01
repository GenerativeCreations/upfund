/**
 * `/v1`, generated: one route per operation, plus discovery (`/v1/ops`), the OpenAPI document
 * (`/v1/openapi.json`) and `/v1/whoami`. Every route goes through `invoke`, the one place scope
 * and tier are enforced.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { CoreError } from '../core';
import { clientIp } from '../lib/client-ip';
import { cookie } from '../auth';
import { SESSION_COOKIE } from '../approvals/passkey';
import { sessionHash } from '../github/sealing';
import { publicBase } from '../routes/pledges';
import { allOps } from './catalog';
import { describeOp, openApi } from './describe';
import { invoke, setApp } from './invoke';
import { type AnyOp, keyCanRun, type OpContext } from './op';
import { clientOf, principalOf } from './principal';

export function contextOf(req: FastifyRequest, app: FastifyInstance): OpContext {
  const h = (name: string) => String(req.headers[name] ?? '').slice(0, 400);
  const principal = principalOf(req);
  const sid = principal.kind === 'owner' ? cookie(req, SESSION_COOKIE) : undefined;
  return {
    principal,
    ...(sid ? { session: sessionHash(sid) } : {}),
    app,
    ip: clientIp(req),
    headers: { 'user-agent': h('user-agent'), 'accept-language': h('accept-language'), ...(req.headers['upfund-agent'] ? { 'upfund-agent': h('upfund-agent') } : {}) },
    base: publicBase(req),
  };
}

function failed(reply: FastifyReply, e: unknown) {
  if (!(e instanceof CoreError)) throw e;
  const { status, error: _error, ...extra } = e.extra as Record<string, unknown>;
  return reply.code(e.status).send({ ...extra, ...(status !== undefined ? { current_status: status } : {}), status: 'failed', error: e.code });
}

function route(app: FastifyInstance, op: AnyOp) {
  const globalMax = Number(process.env.RATE_LIMIT_MAX) || 120;
  app.route({
    method: op.http.method,
    url: op.http.path.replace(/\{(\w+)\}/g, ':$1'),
    ...(op.typeahead && op.verb === 'read' ? { config: { rateLimit: { max: (req: FastifyRequest) => (principalOf(req).kind === 'public' ? globalMax : globalMax * 5) } } } : {}),
    handler: async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const input: Record<string, unknown> = { ...((op.http.method === 'GET' ? req.query : req.body) as object), ...(req.params as object) };
      if (op.http.method === 'GET') {
        // A query string carries a list as `a,b` or as a repeated key; the schema says which fields are lists.
        const props = (op.input.properties ?? {}) as Record<string, { type?: string }>;
        for (const [k, v] of Object.entries(input)) if (props[k]?.type === 'array' && typeof v === 'string') input[k] = v.split(',').filter(Boolean);
      }
      try {
        const out = await invoke(op, input, contextOf(req, app), clientOf(req));
        return reply.code(out.status === 'approval_required' ? 202 : 200).send(out);
      } catch (e) {
        return failed(reply, e);
      }
    },
  });
}

export default async function registryRoutes(app: FastifyInstance) {
  setApp(app);
  for (const op of allOps()) route(app, op);

  // Capability discovery: the CLI and the MCP server build their commands and tools from this.
  app.get('/v1/ops', async () => ({ ops: allOps().map(describeOp) }));
  app.get('/v1/openapi.json', async (req) => openApi(allOps(), publicBase(req)));
  app.get('/v1/whoami', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const p = principalOf(req);
    return {
      principal: p.kind,
      name: p.name,
      can: {
        run: p.kind === 'public' ? 'public operations' : p.kind === 'agent' ? `public operations, and triage operations whose tier is 'none'${p.key ? `; and, without a confirm, ${allOps().filter(keyCanRun).map((o) => o.name).join(', ')} (some inputs still wait)` : ''}` : "every operation that isn't a money operation",
        propose: p.kind === 'public' ? 'nothing' : p.kind === 'agent' ? 'confirm-tier operations, and every money operation' : 'every money operation',
        decide: p.kind === 'owner' ? 'approvals, on the approval page (money needs a fresh passkey assertion)' : 'nothing, ever',
      },
    };
  });
}
