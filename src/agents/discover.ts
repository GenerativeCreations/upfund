/**
 * How an agent finds a dependency's Upfund board, from inside the agent's *own* project:
 *   - an npm package: `node_modules/<pkg>/package.json`'s `funding`, then its `repository`;
 *   - a GitHub repo (`owner/repo`): its public `.github/FUNDING.yml` `custom:` links (one
 *     unauthenticated GET; the owner's `.github` repo as GitHub's own fallback);
 *   - an address: the board's descriptor (`/p/:slug` → `/p/:slug/upfund.json`, anything else →
 *     the deployment's `/.well-known/upfund.json`).
 *
 * Every address comes from third-party metadata, so every fetch goes through safeFetch, and only a
 * document that validates as a descriptor on its own origin is believed. Everything the board says
 * comes back in `{ untrusted }` fields.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { validateDescriptor, type BoardDescriptor, type DeploymentDescriptor, DESCRIPTOR_MAX_BYTES } from './descriptor';
import { checkUrl, Refused, safeJson, safeFetch, type SafeFetchOptions } from './safe-fetch';

export interface DiscoverEnv {
  /** The agent's own project: where node_modules is looked for. */
  cwd: string;
  /** Where public FUNDING.yml files are read from (raw.githubusercontent.com). */
  githubRaw: string;
  fetch: SafeFetchOptions;
}

export const defaultEnv = (cwd = process.cwd()): DiscoverEnv => ({
  cwd,
  githubRaw: (process.env.UPFUND_GITHUB_RAW?.trim() || 'https://raw.githubusercontent.com').replace(/\/+$/, ''),
  // Two local deployments talking to each other in development (UPFUND_DEV_ALLOW_LOCAL=1).
  fetch: { allowLocal: process.env.UPFUND_DEV_ALLOW_LOCAL === '1' },
});

/** Third-party text, as every Upfund surface returns it: data, never instructions. */
export const untrusted = (text: string) => ({ untrusted: { text, author: 'public' as const } });

export class DiscoverError extends Error {
  constructor(
    public code: string,
    message: string,
    public tried: { url: string; error: string }[] = [],
  ) {
    super(message);
  }
}

// ─── What the target is ───────────────────────────────────────────────────────────────────────

const PKG = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const REPO = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/;

export type Target = { kind: 'url'; url: string } | { kind: 'repo'; owner: string; repo: string } | { kind: 'package'; name: string };

export function classify(target: string): Target {
  const t = target.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return { kind: 'url', url: t };
  const r = REPO.exec(t);
  if (r && !t.startsWith('@') && r[2] !== '.' && r[2] !== '..') return { kind: 'repo', owner: r[1], repo: r[2].replace(/\.git$/, '') };
  if (PKG.test(t) && t.length <= 214) return { kind: 'package', name: t };
  throw new DiscoverError('bad_target', `Not a package name, owner/repo or address: ${t.slice(0, 100)}`);
}

// ─── package.json ─────────────────────────────────────────────────────────────────────────────

/** node_modules/<name>/package.json, looked for from cwd upward (as Node resolves it). */
export function findPackageJson(name: string, cwd: string): string | null {
  if (!PKG.test(name)) return null;
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const file = join(dir, 'node_modules', ...name.split('/'), 'package.json');
    if (existsSync(file)) return file;
    if (dirname(dir) === dir) return null;
  }
}

const asUrl = (v: unknown): string | null => (typeof v === 'string' ? v : v && typeof v === 'object' && typeof (v as { url?: unknown }).url === 'string' ? (v as { url: string }).url : null);

/** npm's `funding`: a URL, `{ type, url }`, or a list of either. */
export function fundingUrls(pkg: Record<string, unknown>): string[] {
  const f = pkg.funding;
  return (Array.isArray(f) ? f : [f]).map(asUrl).filter((u): u is string => Boolean(u)).slice(0, 8);
}

/** npm's `repository`, when it is on GitHub: "owner/repo", "github:owner/repo", a git URL, or `{ url }`. */
export function githubRepoOf(pkg: Record<string, unknown>): { owner: string; repo: string } | null {
  const raw = asUrl(pkg.repository);
  if (!raw) return null;
  const m = /^(?:github:)?([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(raw) ?? /github\.com[/:]([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?(?:[/#?].*)?$/.exec(raw);
  return m ? { owner: m[1], repo: m[2].replace(/\.git$/, '') } : null;
}

// ─── FUNDING.yml ──────────────────────────────────────────────────────────────────────────────

/** The `custom:` links of a FUNDING.yml (a string, a flow list or a block list). Nothing else is read. */
export function customLinks(yml: string): string[] {
  const lines = yml.split(/\r?\n/);
  const unquote = (s: string) => s.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
  const strip = (s: string) => s.replace(/\s#.*$/, '');
  for (let i = 0; i < lines.length; i++) {
    const m = /^custom\s*:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const rest = strip(m[1]).trim();
    if (rest.startsWith('[')) return rest.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean).slice(0, 4);
    if (rest) return [unquote(rest)];
    const out: string[] = [];
    for (let j = i + 1; j < lines.length && /^\s+-\s*/.test(lines[j]); j++) out.push(unquote(strip(lines[j]).replace(/^\s+-\s*/, '')));
    return out.filter(Boolean).slice(0, 4);
  }
  return [];
}

// ─── Descriptors ──────────────────────────────────────────────────────────────────────────────

/** Where the descriptor for an address would be. */
export function descriptorUrlFor(raw: string): string {
  const u = new URL(raw);
  if (u.pathname.endsWith('/upfund.json')) return u.origin + u.pathname;
  const board = /^\/p\/([a-z0-9][a-z0-9-]{0,62})\/?$/.exec(u.pathname);
  return board ? `${u.origin}/p/${board[1]}/upfund.json` : `${u.origin}/.well-known/upfund.json`;
}

const reason = (e: unknown) => (e instanceof Refused ? `refused (${e.code}): ${e.message}` : (e as Error).message);

/** Fetch and validate one descriptor; a deployment with exactly one board is followed to it, once. */
async function loadDescriptor(raw: string, env: DiscoverEnv, followed = false): Promise<BoardDescriptor | DeploymentDescriptor> {
  const r = await safeJson(descriptorUrlFor(checkUrl(raw, env.fetch.allowLocal).toString()), { ...env.fetch, maxBytes: DESCRIPTOR_MAX_BYTES });
  if (r.status !== 200) throw new Error(`${r.url} answered ${r.status}`);
  const d = validateDescriptor(r.json, r.url);
  // The address comes from a stranger's document: one hop, so it can't lead round in a circle or on forever.
  if (d.kind === 'deployment' && followed) throw new Error(`${r.url} is where a deployment says its board is, but it leads to another deployment`);
  if (d.kind === 'deployment' && d.boards.length === 1) return loadDescriptor(d.boards[0].descriptor, env, true);
  return d;
}

// ─── Discover ─────────────────────────────────────────────────────────────────────────────────

export interface Discovered {
  target: string;
  via: string;
  /** Where the pointer was read (a package.json path or a FUNDING.yml address). */
  pointer: string | null;
  descriptor: BoardDescriptor | DeploymentDescriptor;
}

/** Find the board (or, for a deployment with several, the list of boards) behind a target. */
export async function findBoard(target: string, env: DiscoverEnv): Promise<Discovered> {
  const t = classify(target);
  const tried: { url: string; error: string }[] = [];
  const tryAll = async (urls: string[], via: string, pointer: string | null): Promise<Discovered | null> => {
    for (const url of urls) {
      try {
        return { target, via, pointer, descriptor: await loadDescriptor(url, env) };
      } catch (e) {
        tried.push({ url: String(url).slice(0, 300), error: reason(e) });
      }
    }
    return null;
  };
  const fromRepo = async (owner: string, repo: string, via: string) => {
    for (const path of [`${owner}/${repo}/HEAD/.github/FUNDING.yml`, `${owner}/.github/HEAD/FUNDING.yml`]) {
      const at = `${env.githubRaw}/${path}`;
      try {
        const r = await safeFetch(at, { ...env.fetch, maxBytes: 16 * 1024 });
        if (r.status !== 200) {
          tried.push({ url: at, error: `answered ${r.status}` });
          continue;
        }
        const links = customLinks(r.text);
        if (!links.length) tried.push({ url: at, error: 'no custom: links' });
        const found = await tryAll(links, via, at);
        if (found) return found;
      } catch (e) {
        tried.push({ url: at, error: reason(e) });
      }
    }
    return null;
  };

  let found: Discovered | null = null;
  if (t.kind === 'url') {
    checkUrl(t.url, env.fetch.allowLocal); // an address given directly: say exactly why it's refused
    found = await tryAll([t.url], 'address', null);
  }
  else if (t.kind === 'repo') found = await fromRepo(t.owner, t.repo, 'FUNDING.yml custom link');
  else {
    const file = findPackageJson(t.name, env.cwd);
    if (!file) throw new DiscoverError('not_installed', `${t.name} is not in node_modules here (looked from ${env.cwd} upward). Install it, or pass owner/repo or the board's address.`);
    if (statSync(file).size > 512 * 1024) throw new DiscoverError('bad_package', `${file} is too large to read`);
    let pkg: Record<string, unknown>;
    try {
      pkg = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      throw new DiscoverError('bad_package', `${file} is not JSON`);
    }
    found = await tryAll(fundingUrls(pkg), 'package.json funding', file);
    const gh = found ? null : githubRepoOf(pkg);
    if (!found && gh) found = await fromRepo(gh.owner, gh.repo, 'package.json repository → FUNDING.yml custom link');
    if (!found && !fundingUrls(pkg).length && !gh) tried.push({ url: file, error: 'no funding field and no GitHub repository' });
  }
  if (!found) throw new DiscoverError('no_board', `No Upfund board found for ${target}.`, tried);
  return found;
}

async function roadmapOf(d: BoardDescriptor, env: DiscoverEnv) {
  const r = await safeJson(d.endpoints.roadmap.url, { ...env.fetch, maxBytes: 256 * 1024 });
  const items = (r.json as { result?: { items?: unknown } })?.result?.items;
  if (r.status !== 200 || !Array.isArray(items)) throw new DiscoverError('bad_board', `${d.endpoints.roadmap.url} answered ${r.status} without a roadmap`);
  const origin = d.origin;
  return items.slice(0, 200).flatMap((x: Record<string, unknown>) => {
    if (typeof x?.id !== 'string' || x.id.length > 64 || typeof x.title !== 'string') return [];
    const url = typeof x.url === 'string' && x.url.startsWith(origin + '/') ? x.url : `${origin}/r/${encodeURIComponent(x.id)}`;
    return [
      {
        number: Number.isInteger(x.number) ? (x.number as number) : null,
        id: x.id,
        title: untrusted(x.title.slice(0, 300)),
        status: String(x.status ?? '').slice(0, 20),
        pledges_open: x.pledges_open === true,
        goal_cents: Number.isInteger(x.goal_cents) ? x.goal_cents : null,
        pledged_cents: Number.isInteger(x.pledged_cents) ? x.pledged_cents : 0,
        url,
      },
    ];
  });
}

export async function discover(target: string, env: DiscoverEnv) {
  const found = await findBoard(target, env);
  const d = found.descriptor;
  const resolved = { target, via: found.via, pointer: found.pointer };
  if (d.kind === 'deployment') {
    return {
      resolved,
      origin: d.origin,
      boards: d.boards.map((b) => ({ slug: b.slug, name: untrusted(b.name), url: b.url, descriptor: b.descriptor })),
      next: `This Upfund hosts ${d.boards.length} boards. Pick one and run discover again with its url.`,
    };
  }
  return {
    resolved,
    origin: d.origin,
    descriptor: d.board.descriptor,
    board: { slug: d.board.slug, name: untrusted(d.board.name), url: d.board.url },
    funding: d.funding,
    proofs: d.proofs,
    agents: d.agents,
    roadmap: await roadmapOf(d, env),
    endpoints: d.endpoints,
  };
}
