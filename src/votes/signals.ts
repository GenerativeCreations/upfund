/**
 * What the vote guards may know about a visitor, reduced to coarse, non-identifying signals. None
 * of it is stored raw: the server keeps only HMACs of these, under a per-request secret.
 */
import { isIP } from 'node:net';

/** The eight hextets of an IPv6 address, zero-padded, or null when it doesn't parse as one. */
function v6groups(ip: string): string[] | null {
  const bare = ip.toLowerCase().split('%')[0];
  if (isIP(bare) !== 6) return null;
  const [head, tail = ''] = bare.split('::');
  const h = head ? head.split(':') : [];
  const t = bare.includes('::') && tail ? tail.split(':') : [];
  // A trailing embedded IPv4 (::ffff:1.2.3.4, 64:ff9b::1.2.3.4) is two hextets.
  const expand = (xs: string[]) =>
    xs.flatMap((g) => (g.includes('.') ? ((o) => [((o[0] << 8) | o[1]).toString(16), ((o[2] << 8) | o[3]).toString(16)])(g.split('.').map(Number)) : [g]));
  const [hh, tt] = [expand(h), expand(t)];
  const groups = bare.includes('::') ? [...hh, ...Array(8 - hh.length - tt.length).fill('0'), ...tt] : hh;
  return groups.map((g) => g.padStart(4, '0'));
}

/** Four hextets of an IPv6 address, zero-padded (the /64 a household or phone gets). */
const v6prefix = (ip: string) => (v6groups(ip) ?? Array(8).fill('0000')).slice(0, 4).join(':');

const mappedV4 = (ip: string) => /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];

/** The network part the private-tab key uses: an IPv4 address, or an IPv6 /64. */
export function network(ip: string): string {
  const mapped = mappedV4(ip);
  if (mapped) return mapped;
  return isIP(ip) === 6 ? `${v6prefix(ip)}::/64` : ip;
}

/**
 * How wide a network group is. Every network is grouped the same way at every size; nothing here
 * singles out a kind of network (holding datacenter ranges was rejected).
 *   address  one IPv4 address, or one IPv6 /64: a household, a phone, a small office
 *   site     one IPv6 /56: what one customer is usually given (IPv4 has no such level)
 *   block    an IPv4 /24 (carrier-grade NAT puts many customers here), or an IPv6 /48 (what a
 *            free tunnel broker hands anyone: 65,536 /64s, so /64 alone is no unit at all)
 */
export type GroupLevel = 'address' | 'site' | 'block';
export type GroupSize = 'v4/32' | 'v4/24' | 'v6/64' | 'v6/56' | 'v6/48';
export interface NetworkGroup {
  level: GroupLevel;
  size: GroupSize;
  /** A readable id for the group (never stored: the guards keep only an HMAC of it). */
  id: string;
}

/** Every group an address belongs to, narrowest first. Something that isn't an IP is its own address. */
export function networkGroups(ip: string): NetworkGroup[] {
  const v4 = mappedV4(ip) ?? (isIP(ip) === 4 ? ip : null);
  if (v4) {
    const o = v4.split('.');
    return [
      { level: 'address', size: 'v4/32', id: v4 },
      { level: 'block', size: 'v4/24', id: `${o[0]}.${o[1]}.${o[2]}.0/24` },
    ];
  }
  const g = v6groups(ip);
  if (!g) return [{ level: 'address', size: 'v4/32', id: `raw:${ip.slice(0, 64)}` }];
  return [
    { level: 'address', size: 'v6/64', id: `${g.slice(0, 4).join(':')}::/64` },
    { level: 'site', size: 'v6/56', id: `${g.slice(0, 3).join(':')}:${g[3].slice(0, 2)}00::/56` },
    { level: 'block', size: 'v6/48', id: `${g.slice(0, 3).join(':')}::/48` },
  ];
}

/** The key rate limits use: the address-level group, so one IPv6 host can't rotate through its /64. */
export const rateKey = (ip: string) => networkGroups(ip)[0].id;

/** The browser family, never the full user-agent string. */
export function browserFamily(ua: string): string {
  const s = ua.toLowerCase();
  if (s.includes('edg/')) return 'edge';
  if (s.includes('opr/') || s.includes('opera')) return 'opera';
  if (s.includes('firefox/') || s.includes('fxios/')) return 'firefox';
  if (s.includes('chrome/') || s.includes('crios/') || s.includes('chromium/')) return 'chrome';
  if (s.includes('safari/')) return 'safari';
  return 'other';
}

/**
 * The primary language, from a fixed list, for the maintainer's view of a hold only. It is never
 * part of any key: `Accept-Language` is whatever the sender types, so as identity it would let one
 * script mint a fresh "profile" per vote (security review H1).
 */
const LANGUAGES = new Set('ar bn cs da de el en es fa fi fr he hi hu id it ja ko ms nl no pl pt ro ru sk sv th tr uk ur vi zh'.split(' '));
export function primaryLanguage(acceptLanguage: string): string {
  const tag = (acceptLanguage.split(',')[0] ?? '').split(';')[0].trim().toLowerCase().split(/[-_]/)[0];
  return LANGUAGES.has(tag) ? tag : tag ? 'other' : 'none';
}

// ─── iCloud Private Relay exits ───────────────────────────────────────────────────────────────
// Apple publishes its egress ranges. Relay users share exits with strangers, so the network signal
// is ignored for them rather than lumping them together.

type Range = [bigint, bigint];
let v4: Range[] = [];
let v6: Range[] = [];

const v4num = (ip: string) => ip.split('.').reduce((a, o) => (a << 8n) | BigInt(Number(o)), 0n);
const v6num = (ip: string) => BigInt(`0x${v6prefix(ip).replace(/:/g, '')}`); // the top 64 bits

/** Load the published list (one CIDR per line, extra CSV columns ignored). */
export function setRelayRanges(text: string) {
  const a4: Range[] = [];
  const a6: Range[] = [];
  for (const line of text.split('\n')) {
    const [addr, bitsRaw] = line.split(',')[0].trim().split('/');
    const bits = Number(bitsRaw);
    if (isIP(addr) === 4 && bits >= 0 && bits <= 32) {
      const size = 1n << BigInt(32 - bits);
      const start = (v4num(addr) / size) * size;
      a4.push([start, start + size - 1n]);
    } else if (isIP(addr) === 6 && bits >= 0 && bits <= 128) {
      const size = 1n << BigInt(Math.max(0, 64 - bits));
      const start = (v6num(addr) / size) * size;
      a6.push([start, start + size - 1n]);
    }
  }
  // Sorted and merged, so a binary search over disjoint ranges answers "inside any of them?".
  const merged = (xs: Range[]) =>
    xs
      .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0))
      .reduce<Range[]>((out, r) => {
        const last = out[out.length - 1];
        if (last && r[0] <= last[1] + 1n) last[1] = r[1] > last[1] ? r[1] : last[1];
        else out.push([r[0], r[1]]);
        return out;
      }, []);
  [v4, v6] = [merged(a4), merged(a6)];
  return v4.length + v6.length;
}

const within = (ranges: Range[], x: bigint) => {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid][0] > x) hi = mid - 1;
    else if (ranges[mid][1] < x) lo = mid + 1;
    else return true;
  }
  return false;
};

export function isRelayExit(ip: string): boolean {
  const n = network(ip);
  if (isIP(n) === 4) return within(v4, v4num(n));
  return n.endsWith('::/64') && within(v6, BigInt(`0x${n.slice(0, -5).replace(/:/g, '')}`));
}
