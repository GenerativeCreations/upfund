/**
 * The registry, described: `GET /v1/ops` (capability discovery: the CLI and MCP server build
 * themselves from it) and the OpenAPI document. Both are generated; neither is written by hand.
 */
import { type AnyOp, cliWords, generatedInto, keyCanRun, mcpName, pathParams } from './op';

const plain = (schema: unknown) => JSON.parse(JSON.stringify(schema)) as Record<string, any>;

/** MCP tool annotations. Hints for clients only: the server enforces every tier regardless. */
export const annotationsOf = (op: AnyOp) => ({
  title: op.summary.split('. ')[0].replace(/\.$/, ''),
  readOnlyHint: op.verb === 'read',
  destructiveHint: op.verb !== 'read' && !op.reversible,
  idempotentHint: op.verb === 'read',
  openWorldHint: false,
});

export function describeOp(op: AnyOp) {
  return {
    name: op.name,
    summary: op.summary,
    entity: op.entity,
    verb: op.verb,
    scope: op.scope,
    stakes: op.stakes,
    reversible: op.reversible,
    approval: op.approval,
    approvalDependsOnInput: Boolean(op.tier),
    /** An agent key runs it at once, at least for some inputs. */
    keyRuns: keyCanRun(op),
    ownerOnly: Boolean(op.ownerOnly),
    surfaces: [...generatedInto(op)],
    http: op.http,
    pathParams: pathParams(op.http.path),
    input: plain(op.input),
    output: plain(op.output),
    untrusted: op.untrusted ?? [],
    cli: cliWords(op.name),
    mcp: mcpName(op.name),
    annotations: annotationsOf(op),
  };
}
export type OpDescription = ReturnType<typeof describeOp>;

const ENVELOPE_NOTE =
  'Every response is an envelope: `{ "status": "done", "result" }` (200), `{ "status": "approval_required", "approval", "next" }` (202), or `{ "status": "failed", "error" }` with the HTTP error code. ' +
  'Strings written by the public are returned as `{ "untrusted": { "text", "author": "public" } }`.';

export function openApi(ops: AnyOp[], base: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of ops) {
    const input = plain(op.input);
    const params = pathParams(op.http.path);
    const props = (input.properties ?? {}) as Record<string, unknown>;
    const required = new Set<string>((input.required as string[]) ?? []);
    const rest = Object.fromEntries(Object.entries(props).filter(([k]) => !params.includes(k)));
    const get = op.http.method === 'GET';
    const parameters = [
      ...params.map((name) => ({ name, in: 'path', required: true, schema: props[name] })),
      ...(get ? Object.entries(rest).map(([name, schema]) => ({ name, in: 'query', required: required.has(name), schema })) : []),
    ];
    const bodySchema = { type: 'object', additionalProperties: false, properties: rest, required: [...required].filter((k) => k in rest) };
    const method = op.http.method.toLowerCase();
    (paths[op.http.path] ??= {})[method] = {
      operationId: op.name,
      summary: op.summary,
      tags: [op.name.split('.')[0]],
      security: op.scope === 'public' ? [] : [{ bearer: [] }],
      parameters,
      ...(!get && Object.keys(rest).length ? { requestBody: { required: true, content: { 'application/json': { schema: bodySchema } } } } : {}),
      responses: {
        200: { description: 'Done', content: { 'application/json': { schema: { type: 'object', properties: { status: { const: 'done' }, result: plain(op.output) } } } } },
        ...(op.approval !== 'none' ? { 202: { description: 'Parked as an approval for the maintainer', content: { 'application/json': { schema: { $ref: '#/components/schemas/ApprovalRequired' } } } } } : {}),
        default: { description: 'Refused or failed', content: { 'application/json': { schema: { $ref: '#/components/schemas/Failed' } } } },
      },
      'x-upfund-scope': op.scope,
      'x-upfund-approval': op.approval,
      'x-upfund-approval-depends-on-input': Boolean(op.tier),
      'x-upfund-owner-only': Boolean(op.ownerOnly),
      'x-upfund-untrusted': op.untrusted ?? [],
    };
  }
  return {
    openapi: '3.1.0',
    info: { title: 'Upfund', version: '1', description: 'Generated from the operation registry. ' + ENVELOPE_NOTE },
    servers: [{ url: base }],
    paths,
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
      schemas: {
        ApprovalRequired: {
          type: 'object',
          properties: {
            status: { const: 'approval_required' },
            approval: { type: 'object', properties: { id: { type: 'string' }, op: { type: 'string' }, tier: { enum: ['confirm', 'passkey'] }, effect: { type: 'string' }, inbox: { type: 'string' } } },
            next: { type: 'string' },
          },
        },
        Failed: { type: 'object', properties: { status: { const: 'failed' }, error: { type: 'string' } }, additionalProperties: true },
        Untrusted: { type: 'object', properties: { untrusted: { type: 'object', properties: { text: { type: 'string' }, author: { const: 'public' } } } } },
      },
    },
  };
}
