import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';

/**
 * Client-IP resolution for abuse control (rate limiting, the fingerprint-less vote fallback).
 *
 * Behind a reverse proxy the TCP peer (`req.ip` without `trustProxy`) is the proxy, so every
 * visitor would share one rate-limit bucket and one voter identity. Rather than trusting the
 * client-settable `X-Forwarded-For` chain, we read ONE named header that the platform's edge is
 * known to set for us:
 *
 *   - `CLIENT_IP_HEADER` (env) names it explicitly, e.g. `fly-client-ip`.
 *   - With `CLIENT_IP_HEADER` unset but `FLY_APP_NAME` present (Fly sets it on every machine),
 *     we default to `fly-client-ip`, which Fly Proxy sets from its own view of the connection.
 *   - With neither, no header is trusted and `req.ip` is used unchanged — so a plain local
 *     `pnpm dev` behaves exactly as before, and a client-supplied `fly-client-ip` is ignored.
 *
 * The header name is resolved ONCE at module load: env is static for the life of a process
 * (tests that need a different configuration run in their own process — one file per config).
 */

const FLY_CLIENT_IP_HEADER = 'fly-client-ip';

export function resolveClientIpHeader(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.CLIENT_IP_HEADER?.trim().toLowerCase();
  if (explicit) return explicit;
  if (env.FLY_APP_NAME) return FLY_CLIENT_IP_HEADER;
  return undefined;
}

const CLIENT_IP_HEADER = resolveClientIpHeader();

/** The header `clientIp()` trusts in this process, or `undefined` when only `req.ip` is used. */
export function resolvedClientIpHeader(): string | undefined {
  return CLIENT_IP_HEADER;
}

/**
 * Extract a usable IP from a raw header value: first entry if comma-separated (or if Node handed
 * us an array), trimmed, and only if it parses as IPv4/IPv6. Anything else → `undefined`, so a
 * malformed or forged value never becomes a rate-limit key or a voter identity.
 */
export function ipFromHeaderValue(raw: string | string[] | undefined): string | undefined {
  const first = Array.isArray(raw) ? raw[0] : raw;
  if (typeof first !== 'string') return undefined;
  const candidate = first.split(',')[0].trim();
  return candidate && isIP(candidate) ? candidate : undefined;
}

/**
 * The IP to hold this request's client accountable to. Trusted header when configured and
 * well-formed, else Fastify's `req.ip` (the TCP peer, or the `trustProxy`-derived address).
 */
export function clientIp(req: FastifyRequest): string {
  if (CLIENT_IP_HEADER) {
    const fromHeader = ipFromHeaderValue(req.headers[CLIENT_IP_HEADER]);
    if (fromHeader) return fromHeader;
  }
  return req.ip;
}

/**
 * Map the `TRUST_PROXY` env var onto Fastify's `trustProxy` option. This governs `req.ip`,
 * `req.protocol` and `req.hostname` on hosts that speak `X-Forwarded-*` (Railway, nginx, …);
 * rate limiting and the vote fallback go through `clientIp()` and do not depend on it.
 *
 *   "true"            → true   (trust every hop — only behind a proxy that overwrites XFF)
 *   "false" / "" / unset → undefined (option not set; `req.ip` is the TCP peer)
 *   "2"               → refused: a hop count can't check who is really in front of this server, so
 *                       anyone who reaches it directly could forge their address. Fastify ignores
 *                       one; ignoring it here would quietly give every visitor the proxy's address.
 *   anything else     → the string as-is: Fastify accepts comma-separated addresses / CIDRs /
 *                       presets (`loopback`, `linklocal`, `uniquelocal`) and throws at startup
 *                       on garbage, which is the right failure mode for a security setting.
 */
export function parseTrustProxy(
  value: string | undefined,
): true | string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  const lower = v.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return undefined;
  const problem = trustProxyProblem(v);
  if (problem) throw new Error(problem);
  return v;
}

/** Why this TRUST_PROXY can't be used, or undefined. The server says it and doesn't start. */
export function trustProxyProblem(value: string | undefined): string | undefined {
  return /^\d+$/.test(value?.trim() ?? '')
    ? 'TRUST_PROXY can\'t be a number of proxies any more: name your proxy\'s address or range (for example "10.0.0.0/8" or "loopback")'
    : undefined;
}
