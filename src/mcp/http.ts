/**
 * MCP on the deployment itself: `POST /mcp` (the Streamable HTTP transport, answering plain JSON),
 * so an agent anywhere connects with an address and a key and installs nothing.
 *
 * Every call goes through `invoke`, like `/v1`: same scopes, same tiers, same log. It takes a bearer
 * token only. The maintainer's session cookie is refused here, so no web page can drive it with their
 * sign-in, and nothing reached through MCP is ever the owner. There is no session and no stream.
 */
import type { FastifyInstance } from 'fastify';
import { CoreError } from '../core';
import { allOps } from '../registry/catalog';
import { describeOp } from '../registry/describe';
import { invoke } from '../registry/invoke';
import { type AnyOp, generatedInto, mcpName } from '../registry/op';
import { contextOf } from '../registry/rest';
import type { OpContext } from '../registry/op';
import { INSTRUCTIONS, SUPPORTED, toolOf, type Json } from './tools';

/**
 * What an agent looking after boards needs. Every tool costs the agent context in every
 * conversation, so the rest (money proposals, GitHub, trust, settings) is one `?tools=all` away.
 */
const BOARD_TOOLS = new Set([
  'context.get',
  ...['list', 'create', 'update', 'archive', 'restore'].map((v) => `projects.${v}`),
  ...['list', 'get', 'search', 'create', 'update', 'promote', 'unpromote', 'merge', 'restore', 'hide', 'unhide'].map((v) => `items.${v}`),
  ...['comments.hide', 'comments.unhide'],
  ...['list', 'get', 'withdraw'].map((v) => `approvals.${v}`),
]);
const toolsFor = (all: boolean) => allOps().filter((o) => (generatedInto(o) as readonly string[]).includes('mcp') && (all || BOARD_TOOLS.has(o.name)));

const text = (v: unknown) => ({ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) });

async function call(op: AnyOp, input: unknown, ctx: OpContext): Promise<Json> {
  try {
    // The data and the server's own guidance are separate blocks, so no instruction ever sits inside the data.
    const { next, ...data } = (await invoke(op, input, ctx, 'mcp')) as Json;
    return { content: [text(data), ...(next ? [text(`Upfund server: ${next}`)] : [])], structuredContent: data, isError: false };
  } catch (e) {
    if (!(e instanceof CoreError)) throw e;
    const { status, error: _error, ...extra } = e.extra as Json;
    const data = { ...extra, ...(status !== undefined ? { current_status: status } : {}), status: 'failed', error: e.code };
    return { content: [text(data)], structuredContent: data, isError: true };
  }
}

export default async function mcpRoutes(app: FastifyInstance) {
  app.post('/mcp', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const ctx = contextOf(req, app);
    const msg = req.body as Json | null;
    const id = msg?.id ?? null;
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (ctx.principal.kind !== 'agent') {
      return reply.code(401).header('www-authenticate', 'Bearer').send(fail(-32001, 'Send an agent key as "Authorization: Bearer <key>". The maintainer makes one in their Upfund admin, under Account.'));
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') return reply.code(400).send(fail(-32600, 'Send one JSON-RPC message.'));
    if (msg.id === undefined || msg.id === null) return reply.code(202).send(); // a notification needs no answer
    const ok = (result: Json) => ({ jsonrpc: '2.0', id, result });
    const tools = toolsFor((req.query as { tools?: string }).tools === 'all');
    const params = (msg.params ?? {}) as Json;
    switch (msg.method) {
      case 'initialize':
        return ok({
          protocolVersion: SUPPORTED.includes(String(params.protocolVersion)) ? params.protocolVersion : SUPPORTED[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'upfund', version: '1.0.0' },
          instructions: INSTRUCTIONS,
        });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: tools.map((o) => toolOf(describeOp(o) as never, undefined, ctx.principal.key)) });
      case 'tools/call': {
        const op = tools.find((o) => mcpName(o.name) === params.name);
        return op ? ok(await call(op, params.arguments ?? {}, ctx)) : fail(-32602, `Unknown tool: ${String(params.name).slice(0, 100)}`);
      }
      default:
        return fail(-32601, `Method not found: ${msg.method.slice(0, 100)}`);
    }
  });
  // No server-to-client stream and no session to end: the transport's answer to both is 405.
  app.route({ method: ['GET', 'DELETE'], url: '/mcp', handler: async (_req, reply) => reply.code(405).header('allow', 'POST').send({ error: 'post_only' }) });
}
