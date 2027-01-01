/**
 * The CLI and the MCP server are clients of `/v1`: one code path on the server, one place auth
 * and tiers are checked (architecture §6f). This module is their shared connection.
 *
 * Settings come from the environment, never from `.upfund/` (which may be public):
 *   UPFUND_URL      the server (default http://127.0.0.1:4000)
 *   UPFUND_TOKEN    the agent's token: give agents the TRIAGE token, never the owner's
 *   UPFUND_PROJECT  the default project slug (else `.upfund/config.json`'s `project`)
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface OpDescription {
  name: string;
  summary: string;
  scope: 'public' | 'triage' | 'money';
  approval: 'none' | 'confirm' | 'passkey';
  approvalDependsOnInput: boolean;
  /** An agent key runs it without the confirm. Absent on an older server. */
  keyRuns?: boolean;
  ownerOnly: boolean;
  surfaces: string[];
  http: { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string };
  pathParams: string[];
  input: { properties?: Record<string, JsonSchema>; required?: string[] };
  untrusted: string[];
  cli: string[];
  mcp: string;
  annotations: Record<string, unknown>;
}
export interface JsonSchema {
  type?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  anyOf?: JsonSchema[];
  items?: JsonSchema;
  const?: unknown;
  minimum?: number;
  maximum?: number;
  [k: string]: unknown;
}

export type Envelope =
  | { status: 'done'; result: unknown }
  | { status: 'approval_required'; approval: { id: string; tier: string; effect: string; inbox: string; [k: string]: unknown }; next: string }
  | { status: 'failed'; error: string; [k: string]: unknown };

export const serverUrl = () => (process.env.UPFUND_URL?.trim() || 'http://127.0.0.1:4000').replace(/\/+$/, '');
export const token = () => process.env.UPFUND_TOKEN?.trim() || '';

/** The default project: UPFUND_PROJECT, else the mirror's `project`. */
export function defaultProject(cwd = process.cwd()): string | undefined {
  if (process.env.UPFUND_PROJECT?.trim()) return process.env.UPFUND_PROJECT.trim();
  const file = join(cwd, '.upfund', 'config.json');
  if (!existsSync(file)) return undefined;
  try {
    const p = JSON.parse(readFileSync(file, 'utf8')).project;
    return typeof p === 'string' ? p : undefined;
  } catch {
    return undefined;
  }
}

export async function request(method: string, path: string, body: unknown, client: 'cli' | 'mcp'): Promise<{ code: number; json: any }> {
  const headers: Record<string, string> = { 'x-upfund-client': client, accept: 'application/json' };
  if (token()) headers.authorization = `Bearer ${token()}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(serverUrl() + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) {
    throw new Error(`Can't reach the Upfund server at ${serverUrl()} (${(e as Error).cause ? String(((e as Error).cause as Error).message) : (e as Error).message}). Start it with \`upfund dev\`, or set UPFUND_URL.`);
  }
  const text = await res.text();
  let json: any = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { status: 'failed', error: 'not_json', body: text.slice(0, 200) };
  }
  return { code: res.status, json };
}

let cached: OpDescription[] | undefined;
/** Every operation the server offers (capability discovery), cached for this process. */
export async function fetchOps(client: 'cli' | 'mcp'): Promise<OpDescription[]> {
  if (cached) return cached;
  const r = await request('GET', '/v1/ops', undefined, client);
  if (r.code !== 200) throw new Error(`GET /v1/ops answered ${r.code}`);
  cached = (r.json.ops as OpDescription[]).filter((o) => o.surfaces.includes(client));
  return cached;
}

/** Call one operation with its input: path params go in the URL, the rest in the query or body. */
export async function callOp(op: OpDescription, input: Record<string, unknown>, client: 'cli' | 'mcp'): Promise<Envelope> {
  const rest = { ...input };
  let path = op.http.path;
  for (const p of op.pathParams) {
    if (rest[p] === undefined || rest[p] === '') return { status: 'failed', error: 'missing_input', field: p };
    path = path.replace(`{${p}}`, encodeURIComponent(String(rest[p])));
    delete rest[p];
  }
  const get = op.http.method === 'GET';
  if (get) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(rest)) if (v !== undefined) q.set(k, Array.isArray(v) ? v.join(',') : String(v));
    if ([...q.keys()].length) path += '?' + q.toString();
  }
  const r = await request(op.http.method, path, get ? undefined : rest, client);
  if (r.json && typeof r.json.status === 'string') return r.json as Envelope;
  return { ...r.json, status: 'failed', error: r.json?.error ?? `http_${r.code}` };
}
