/**
 * The one way an agent's machine fetches an address it read from third-party metadata (a
 * dependency's package.json, a repo's FUNDING.yml, a board's descriptor). Every such address is
 * treated as hostile:
 *   - https only (http only for loopback, and only when `allowLocal` says this is development);
 *   - no user:password@ in the address;
 *   - the host is resolved first, and every address it resolves to must be public: no private,
 *     loopback, link-local, carrier-grade NAT, multicast or reserved ranges, IPv4 or IPv6, and no
 *     IPv6 form that embeds an IPv4 address (mapped, NAT64, 6to4, Teredo);
 *   - the connection goes to the address that was checked (the lookup is pinned), so DNS can't
 *     answer differently between the check and the connect;
 *   - every redirect is checked again the same way (at most three; never from https to http, never
 *     on a POST);
 *   - a hard size cap, read as it streams, and one short timeout for the whole exchange;
 *   - no cookies, and never an Authorization header: nothing of the agent's own credentials.
 *
 * The Upfund server never calls this: only the CLI and MCP server, on the agent's machine, do.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';

export const FETCH_MAX_BYTES = 64 * 1024;
export const FETCH_TIMEOUT_MS = 5_000;
export const FETCH_MAX_REDIRECTS = 3;
export const USER_AGENT = 'upfund-cli (agent discovery)';

export class Refused extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface Resolved {
  address: string;
  family: 4 | 6;
}

export interface TransportRequest {
  url: URL;
  /** The checked address to connect to. */
  address: Resolved;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}
export interface TransportResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: AsyncIterable<Buffer | string> | Iterable<Buffer | string>;
}

export interface SafeFetchOptions {
  /** Development: allow http:// and loopback addresses (localhost, 127.0.0.0/8, ::1). Never other private ranges. */
  allowLocal?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  method?: 'GET' | 'POST';
  /** A JSON body for a POST. */
  json?: unknown;
  /** Extra request headers (an agent declaration). Authorization and Cookie are refused. */
  headers?: Record<string, string>;
  /** Test seams: DNS and the wire. */
  resolve?: (host: string) => Promise<Resolved[]>;
  transport?: (r: TransportRequest) => Promise<TransportResponse>;
}

export interface SafeResponse {
  /** Where the bytes really came from, after redirects. */
  url: string;
  status: number;
  contentType: string;
  text: string;
}

// ─── Which addresses are public ───────────────────────────────────────────────────────────────

// Two lists: Node checks an IPv4 address against a list's IPv4-mapped IPv6 rule (::ffff:0:0/96)
// too, so one shared list would refuse every IPv4 address.
const denied4 = new BlockList();
const denied6 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback (allowed only in development, below)
  ['169.254.0.0', 16], // link-local, and cloud metadata at 169.254.169.254
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, and 255.255.255.255
] as const)
  denied4.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [
  ['::', 128], // unspecified
  ['::1', 128], // loopback (allowed only in development, below)
  ['::ffff:0:0', 96], // IPv4-mapped
  ['::', 96], // IPv4-compatible (deprecated)
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48],
  ['100::', 64], // discard
  ['2001::', 32], // Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
] as const)
  denied6.addSubnet(net, bits, 'ipv6');

const loopback4 = new BlockList();
loopback4.addSubnet('127.0.0.0', 8, 'ipv4');
const loopback6 = new BlockList();
loopback6.addAddress('::1', 'ipv6');
const isLoopbackIp = (ip: string) => (isIP(ip) === 4 ? loopback4.check(ip, 'ipv4') : isIP(ip) === 6 && loopback6.check(ip, 'ipv6'));

const bare = (host: string) => host.replace(/^\[|\]$/g, '');

/** Is this address one an agent may connect to? Loopback only in development. */
export function addressAllowed(ip: string, allowLocal = false): boolean {
  const v = isIP(ip);
  if (!v) return false;
  if (allowLocal && isLoopbackIp(ip)) return true;
  return v === 4 ? !denied4.check(ip, 'ipv4') : !denied6.check(ip, 'ipv6');
}

const isLoopbackName = (host: string) => {
  const h = bare(host).toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || (isIP(h) > 0 && isLoopbackIp(h));
};

/** The checks that need no network: scheme, credentials, names. Throws Refused. */
export function checkUrl(raw: string | URL, allowLocal = false): URL {
  let u: URL;
  try {
    u = typeof raw === 'string' ? new URL(raw) : raw;
  } catch {
    throw new Refused('bad_url', `not an address: ${String(raw).slice(0, 200)}`);
  }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && allowLocal && isLoopbackName(u.hostname))) {
    throw new Refused('scheme', `only https addresses are fetched (got ${u.protocol}${u.protocol === 'http:' ? ' to a non-local host' : ''})`);
  }
  if (u.username || u.password) throw new Refused('credentials', 'addresses with a user name or password are refused');
  const host = bare(u.hostname).toLowerCase();
  if (!host) throw new Refused('bad_url', 'no host');
  if (!allowLocal && isLoopbackName(host)) throw new Refused('private_address', `${host} is this machine`);
  if (isIP(host) && !addressAllowed(host, allowLocal)) throw new Refused('private_address', `${host} is not a public address`);
  if (u.toString().length > 2048) throw new Refused('bad_url', 'address too long');
  return u;
}

const systemResolve = async (host: string): Promise<Resolved[]> =>
  (await dnsLookup(host, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));

/** Resolve and check every answer: one private answer refuses the host (no "pick the public one"). */
async function resolvePublic(u: URL, o: SafeFetchOptions): Promise<Resolved[]> {
  const host = bare(u.hostname);
  const answers = isIP(host) ? [{ address: host, family: isIP(host) as 4 | 6 }] : await (o.resolve ?? systemResolve)(host).catch(() => [] as Resolved[]);
  if (!answers.length) throw new Refused('dns', `${host} does not resolve`);
  const bad = answers.find((a) => !addressAllowed(a.address, o.allowLocal));
  if (bad) throw new Refused('private_address', `${host} resolves to ${bad.address}, which is not a public address`);
  return answers;
}

// No connection was made, so nothing was sent and the next checked address can be tried, a POST included.
const NOT_CONNECTED = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'EAFNOSUPPORT']);

// ─── The wire ─────────────────────────────────────────────────────────────────────────────────

/** Node's http(s) with the lookup pinned to the address that was checked. No agent: no pooled sockets. */
const nodeTransport = (r: TransportRequest): Promise<TransportResponse> =>
  new Promise((done, fail) => {
    // Answered on the next tick, as a real lookup would: an address this machine can't use at all (IPv6
    // with no IPv6) fails at once, and an error before `req.on('error')` below would end the process.
    const pinned = (_h: string, opts: { all?: boolean } | number, cb: (...a: unknown[]) => void) =>
      process.nextTick(() =>
        typeof opts === 'object' && opts?.all ? cb(null, [{ address: r.address.address, family: r.address.family }]) : cb(null, r.address.address, r.address.family),
      );
    const req = (r.url.protocol === 'https:' ? httpsRequest : httpRequest)(
      {
        protocol: r.url.protocol,
        hostname: bare(r.url.hostname),
        port: r.url.port || undefined,
        path: r.url.pathname + r.url.search,
        method: r.method,
        headers: r.headers,
        lookup: pinned as never,
        agent: false,
        signal: r.signal,
        servername: isIP(bare(r.url.hostname)) ? undefined : bare(r.url.hostname),
      },
      (res) => done({ status: res.statusCode ?? 0, headers: res.headers, body: res }),
    );
    req.on('error', fail);
    req.end(r.body);
  });

async function readCapped(body: AsyncIterable<Buffer | string> | Iterable<Buffer | string>, max: number): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of body) {
    const b = typeof c === 'string' ? Buffer.from(c) : c;
    n += b.length;
    if (n > max) throw new Refused('too_large', `the answer is over ${max} bytes`);
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Hang up on an answer nobody will read, so it doesn't hold its connection open. */
const hangUp = (body: TransportResponse['body']) => (body as { destroy?: () => void }).destroy?.();

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Fetch an address under every rule above. Throws Refused for anything it won't do. */
export async function safeFetch(raw: string, o: SafeFetchOptions = {}): Promise<SafeResponse> {
  const max = o.maxBytes ?? FETCH_MAX_BYTES;
  const method = o.method ?? 'GET';
  const extra = Object.fromEntries(Object.entries(o.headers ?? {}).filter(([k]) => !/^(authorization|cookie|proxy-authorization)$/i.test(k)));
  const headers: Record<string, string> = {
    'user-agent': USER_AGENT,
    accept: 'application/json, text/plain;q=0.5',
    ...extra,
    ...(o.json !== undefined ? { 'content-type': 'application/json' } : {}),
  };
  const body = o.json !== undefined ? JSON.stringify(o.json) : undefined;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), o.timeoutMs ?? FETCH_TIMEOUT_MS);
  try {
    let url = checkUrl(raw, o.allowLocal);
    for (let hop = 0; ; hop++) {
      const send = async ([address, ...rest]: Resolved[]): Promise<TransportResponse> => {
        try {
          return await (o.transport ?? nodeTransport)({ url, address: address!, method, headers, body, signal: ac.signal });
        } catch (e) {
          // A host with an IPv6 and an IPv4 address may answer on only one of them.
          if (rest.length && NOT_CONNECTED.has((e as NodeJS.ErrnoException).code ?? '')) return send(rest);
          throw e;
        }
      };
      const res = await send(await resolvePublic(url, o)).catch((e: Error) => {
        throw ac.signal.aborted ? new Refused('timeout', 'no answer in time') : e instanceof Refused ? e : new Refused('network', e.message);
      });
      if (REDIRECTS.has(res.status)) {
        hangUp(res.body);
        const loc = res.headers.location;
        if (!loc || method !== 'GET') throw new Refused('redirect', `a ${method} was redirected (${res.status}); not followed`);
        if (hop >= (o.maxRedirects ?? FETCH_MAX_REDIRECTS)) throw new Refused('redirect', 'too many redirects');
        const next = checkUrl(new URL(String(loc), url), o.allowLocal);
        if (url.protocol === 'https:' && next.protocol !== 'https:') throw new Refused('scheme', 'a redirect from https to http is refused');
        url = next;
        continue;
      }
      const declared = Number(res.headers['content-length']);
      if (declared > max) {
        hangUp(res.body);
        throw new Refused('too_large', `the answer is ${declared} bytes, over ${max}`);
      }
      const text = await readCapped(res.body, max).catch((e) => {
        throw ac.signal.aborted ? new Refused('timeout', 'no answer in time') : e;
      });
      return { url: url.toString(), status: res.status, contentType: String(res.headers['content-type'] ?? ''), text };
    }
  } finally {
    clearTimeout(timer);
  }
}

/** safeFetch, then JSON. */
export async function safeJson(raw: string, o: SafeFetchOptions = {}): Promise<{ url: string; status: number; json: unknown }> {
  const r = await safeFetch(raw, o);
  try {
    return { url: r.url, status: r.status, json: JSON.parse(r.text) };
  } catch {
    throw new Refused('not_json', `${r.url} answered ${r.status} with something that isn't JSON`);
  }
}
