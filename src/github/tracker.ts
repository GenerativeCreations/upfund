/**
 * GitHub as a tracker plug (architecture §1b, DX doc §4): the REST calls behind list, get, create,
 * publish and the collaborator check, made as the maintainer's own App installation. Every path is
 * built here from checked names and numbers (names.ts); nothing is fetched from a URL in a
 * request, an issue or a response (§10c.4). Every write carries only a `GitHubText`, which only the
 * vetted builders make (security H2), and is counted against the outbox's pace.
 */
import { CoreError } from '../core';
import { claimMarker, type GitHubText } from '../registry/vetted';
import type { ExternalIssue, Spend, TrackerPlug } from '../trackers/plug';
import { appIdentity, asInstallation } from './app';
import type { GitHubCall } from './client';
import { isLogin, isRepoName } from './names';
import { labelName } from '../labels';

/** GitHub's issue, as the fields Upfund reads. */
export interface GhIssue {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: string;
  state_reason?: string | null;
  labels?: ({ name?: string } | string)[];
  user?: { login?: string; type?: string } | null;
  author_association?: string;
  reactions?: { '+1'?: number };
  html_url?: string;
  updated_at?: string;
  closed_by?: { login?: string } | null;
  performed_via_github_app?: { id?: number } | null;
  pull_request?: unknown;
}

export const ITEM_MARKER = (id: string) => `<!-- upfund:item=${id} -->`;
const MARKER = /<!-- upfund:item=([0-9a-f-]{36}) -->/;

/** owner/repo, checked, for building a path. Anything else is a bug, not input to pass on. */
export function repoPath(repo: string) {
  const [owner, name, extra] = repo.split('/');
  if (extra !== undefined || !isLogin(owner ?? '') || !isRepoName(name ?? '')) throw new CoreError(400, 'bad_repo', { repo });
  return `/repos/${owner}/${name}`;
}
const num = (n: number) => {
  if (!Number.isInteger(n) || n < 1 || n > 1e9) throw new CoreError(400, 'bad_number');
  return String(n);
};
const q = (params: Record<string, string | number | undefined | null>) =>
  Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');

/** Was this made by Upfund's own App? By App id when GitHub says, else the reserved `<slug>[bot]` login (L3). */
export function isOurs(o: { user?: { login?: string; type?: string } | null; performed_via_github_app?: { id?: number } | null }) {
  const me = appIdentity();
  if (!me) return false;
  if (o.performed_via_github_app?.id !== undefined) return Number(o.performed_via_github_app.id) === me.appId;
  return o.user?.type === 'Bot' && o.user.login === me.bot;
}
/** The event's sender is Upfund's own bot (webhooks carry `sender`, not `performed_via_github_app`). */
export const senderIsUs = (sender: { login?: string; type?: string } | null | undefined) => {
  const me = appIdentity();
  return Boolean(me && sender?.type === 'Bot' && sender.login === me.bot);
};

export function toExternal(repo: string, g: GhIssue): ExternalIssue {
  const labels = (g.labels ?? []).map((l) => (typeof l === 'string' ? l : String(l?.name ?? ''))).filter(Boolean);
  const ours = isOurs(g);
  const [owner, name] = repo.split('/');
  return {
    repo,
    number: g.number,
    externalId: String(g.id),
    title: String(g.title ?? ''),
    body: typeof g.body === 'string' ? g.body : null,
    state: g.state === 'closed' ? 'closed' : 'open',
    stateReason: typeof g.state_reason === 'string' ? g.state_reason : null,
    labels,
    author: { login: String(g.user?.login ?? 'ghost'), association: typeof g.author_association === 'string' ? g.author_association : null },
    plusOnes: Math.max(0, Number(g.reactions?.['+1']) || 0),
    // Built from the checked names, never copied from GitHub's answer.
    url: `https://github.com/${owner}/${name}/issues/${g.number}`,
    updatedAt: String(g.updated_at ?? new Date().toISOString()),
    closedBy: typeof g.closed_by?.login === 'string' ? g.closed_by.login : null,
    ours,
    // Only Upfund's own issue can name an item: a stranger can type the marker, but not be the App.
    marker: ours ? (MARKER.exec(g.body ?? '')?.[1] ?? null) : null,
  };
}

/** A content-creating call: counted against the pace, and a refusal GitHub won't change is final. */
async function write<T>(path: string, call: Omit<GitHubCall, 'kind' | 'auth'>, w: Spend) {
  w.spend();
  try {
    return await asInstallation<T>(path, call);
  } catch (e) {
    // 403 (locked, not allowed), 410 (issues off), 422 (invalid): retrying won't help.
    const s = e instanceof CoreError ? Number(e.extra?.githubStatus) : 0;
    if ([403, 410, 422].includes(s)) throw new CoreError(409, 'github_refused', { githubStatus: s });
    throw e;
  }
}

/** For a clock that is off: look back an hour further than when a write was first asked for. */
const hourBefore = (at: string) => new Date(Date.parse(at) - 3_600_000).toISOString();

export const github: TrackerPlug = {
  kind: 'github',

  async *list(repo, { label, since }) {
    // First sync: the labelled issues. After that: everything updated since, so an issue whose
    // label came off is seen too.
    // An issue that changes meanwhile (Upfund's own status comments do it) leaves its place in that
    // order and shifts the later pages, so each page starts from the last time seen, not a page number.
    let from = since;
    let page = 1;
    const seen = new Set<string>();
    for (let calls = 0; calls < 10; calls++) {
      const query = from ? q({ state: 'all', sort: 'updated', direction: 'asc', since: from, per_page: 100, page }) : q({ labels: label, state: 'all', per_page: 100, page });
      const r = await asInstallation<GhIssue[]>(`${repoPath(repo)}/issues?${query}`);
      const list = Array.isArray(r.json) ? r.json : [];
      for (const g of list) {
        const version = `${g.number}@${g.updated_at}`;
        if (g.pull_request || !Number.isInteger(g.number) || seen.has(version)) continue;
        seen.add(version);
        yield toExternal(repo, g);
      }
      if (list.length < 100) break;
      const last = list[list.length - 1].updated_at;
      // A whole page changed in one second: only its page number moves on.
      if (from && last && last > from) ((from = last), (page = 1));
      else page++;
    }
  },

  async get(repo, number) {
    const r = await asInstallation<GhIssue>(`${repoPath(repo)}/issues/${num(number)}`);
    return r.status === 404 || r.json?.pull_request ? null : toExternal(repo, r.json);
  },

  async create(repo, text, o, w) {
    // Idempotent: before creating, look for the issue Upfund already made for this item (by its
    // hidden marker, on an issue made by this App), so a retry never opens a second one.
    for (let page = 1; page <= 10; page++) {
      const r = await asInstallation<GhIssue[]>(`${repoPath(repo)}/issues?${q({ labels: o.labels[0], state: 'all', per_page: 100, page })}`);
      const list = Array.isArray(r.json) ? r.json : [];
      const hit = list.map((g) => toExternal(repo, g)).find((x) => x.marker === o.itemId);
      if (hit) return { number: hit.number, url: hit.url, externalId: hit.externalId, reused: true };
      if (list.length < 100) break;
    }
    // Someone may have taken the label off it meanwhile: look at everything updated since the write
    // was first asked for (an hour earlier, for a clock that is off), whatever its labels.
    if (o.askedAt) {
      for await (const x of github.list(repo, { label: o.labels[0], since: hourBefore(o.askedAt) })) if (x.marker === o.itemId) return { number: x.number, url: x.url, externalId: x.externalId, reused: true };
    }
    if (!text.title) throw new CoreError(400, 'title_required');
    const made = await write<GhIssue>(`${repoPath(repo)}/issues`, { method: 'POST', body: { title: text.title, body: `${text.body}\n\n${ITEM_MARKER(o.itemId)}`, labels: o.labels } }, w);
    const x = toExternal(repo, made.json);
    return { number: x.number, url: x.url, externalId: x.externalId, reused: false };
  },

  async publish(repo, number, text, o, w) {
    // Edit in place; never a second comment. A comment the maintainer deleted stays deleted.
    let id = o.commentId;
    if (!id) {
      for (let page = 1; page <= 20 && !id; page++) {
        const r = await asInstallation<{ id: number; body?: string; user?: { login?: string; type?: string }; performed_via_github_app?: { id?: number } }[]>(`${repoPath(repo)}/issues/${num(number)}/comments?${q({ per_page: 100, page })}`);
        if (r.status === 404) return { commentId: null, gone: true };
        const list = Array.isArray(r.json) ? r.json : [];
        const mine = list.find((c) => isOurs(c) && (c.body ?? '').includes(`<!-- upfund:status item=${o.itemId} -->`));
        if (mine) id = String(mine.id);
        if (list.length < 100) break;
      }
    }
    if (id) {
      if (!/^\d{1,15}$/.test(id)) throw new CoreError(400, 'bad_comment_id');
      const r = await write(`${repoPath(repo)}/issues/comments/${id}`, { method: 'PATCH', body: { body: text.body } }, w);
      return r.status === 404 ? { commentId: id, gone: true } : { commentId: id, gone: false };
    }
    const r = await write<{ id: number }>(`${repoPath(repo)}/issues/${num(number)}/comments`, { method: 'POST', body: { body: text.body } }, w);
    if (r.status === 404) return { commentId: null, gone: true };
    return { commentId: String(r.json.id), gone: false };
  },

  async canWrite(repo, login) {
    if (!/^[A-Za-z0-9-]{1,39}(\[bot\])?$/.test(login)) return { ok: false, permission: 'none' };
    const r = await asInstallation<{ permission?: string }>(`${repoPath(repo)}/collaborators/${encodeURIComponent(login)}/permission`);
    const permission = r.status === 404 ? 'none' : String(r.json?.permission ?? 'none');
    // GitHub maps maintain → write and triage → read here: write or admin is "write access or more".
    return { ok: permission === 'admin' || permission === 'write', permission };
  },
};

/** Say one thing once on an issue: a retry after a lost answer finds the comment it already made. */
export async function postNote(repo: string, number: number, text: GitHubText, key: string, w: Spend) {
  for (let page = 1; page <= 20; page++) {
    const r = await asInstallation<Parameters<typeof isOurs>[0][]>(`${repoPath(repo)}/issues/${num(number)}/comments?${q({ per_page: 100, page })}`);
    const list = (Array.isArray(r.json) ? r.json : []) as (Parameters<typeof isOurs>[0] & { id: number; body?: string })[];
    const mine = list.find((c) => isOurs(c) && (c.body ?? '').includes(claimMarker(key)));
    if (mine) return { commentId: String(mine.id), reused: true };
    if (list.length < 100) break;
  }
  const r = await write<{ id: number }>(`${repoPath(repo)}/issues/${num(number)}/comments`, { method: 'POST', body: { body: text.body } }, w);
  return { commentId: r.status === 404 ? null : String(r.json.id), reused: false };
}

export async function upsertRoadmapIssue(repo: string, number: number | null, text: GitHubText, marker: string, o: { askedAt?: string | null }, w: Spend) {
  if (number) {
    const r = await write<GhIssue>(`${repoPath(repo)}/issues/${num(number)}`, { method: 'PATCH', body: { body: text.body } }, w);
    if (r.status !== 404) return { number, created: false };
  }
  const find = async () => {
    for (let page = 1; page <= 5; page++) {
      const r = await asInstallation<GhIssue[]>(`${repoPath(repo)}/issues?${q({ labels: 'upfund:roadmap', state: 'all', per_page: 100, page })}`);
      const list = Array.isArray(r.json) ? r.json : [];
      const hit = list.find((g) => isOurs(g) && (g.body ?? '').includes(marker));
      if (hit) return hit.number;
      if (list.length < 100) break;
    }
    // Its label may have been taken off before a retry: the same second look as create().
    if (o.askedAt) for await (const x of github.list(repo, { label: 'upfund:roadmap', since: hourBefore(o.askedAt) })) if (x.ours && x.body?.includes(marker)) return x.number;
    return null;
  };
  const found = await find();
  if (found) {
    await write(`${repoPath(repo)}/issues/${num(found)}`, { method: 'PATCH', body: { body: text.body } }, w);
    return { number: found, created: false };
  }
  const made = await write<GhIssue>(`${repoPath(repo)}/issues`, { method: 'POST', body: { title: text.title, body: text.body, labels: ['upfund:roadmap'] } }, w);
  // Comments locked: people vote and pledge on the board, not in a thread that notifies everyone.
  await write(`${repoPath(repo)}/issues/${num(made.json.number)}/lock`, { method: 'PUT', body: { lock_reason: 'resolved' } }, w).catch(() => null);
  return { number: made.json.number, created: true };
}

/** A label name Upfund may send: one line, 50 characters at most, nothing that reads as markup (labels/index.ts). */
const sendable = (label: string) => labelName(label) === label;

/** Add a label to an issue or pull request (GitHub creates the label if the repo lacks it). */
export async function addLabel(repo: string, number: number, label: string, w: Spend) {
  if (!sendable(label)) throw new CoreError(400, 'bad_label');
  await write(`${repoPath(repo)}/issues/${num(number)}/labels`, { method: 'POST', body: { labels: [label] } }, w);
}

/** Take a label off an issue or pull request (already gone is fine: GitHub's 404 is an answer). */
export async function removeLabel(repo: string, number: number, label: string, w: Spend) {
  // One path segment: the name percent-encoded (a space, a slash in area/docs), and never `..`.
  if (!sendable(label) || label.includes('..')) throw new CoreError(400, 'bad_label');
  await write(`${repoPath(repo)}/issues/${num(number)}/labels/${encodeURIComponent(label).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`, { method: 'DELETE' }, w);
}
