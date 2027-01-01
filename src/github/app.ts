/**
 * Connecting the maintainer's own GitHub App (architecture §1a, DX doc §4; security M8, L3, L8).
 *
 *   1. manifest     the owner, in their passkey session, gets a manifest and a single-use state;
 *                   their browser posts it to GitHub's pre-filled "Create GitHub App" screen.
 *   2. conversion   GitHub sends the browser back with a `code`; the server exchanges it (with the
 *                   state, spent) for the App's id, private key and webhook secret, and seals them.
 *   3. installation the owner picks repos on GitHub; the server records the installation only as
 *                   GitHub's API describes it to this App (never what the redirect claims).
 *
 * What the App asks GitHub for, and why, is PERMISSIONS below: metadata read, issues write, pull
 * requests read and checks write (the check run always ends neutral). No Contents permission, ever.
 */
import { createSign, randomBytes } from 'node:crypto';
import { CoreError } from '../core';
import { addColumns, db, uid } from '../db';
import { relyingParty } from '../approvals/passkey';
import { github, webOrigin, type GitHubCall } from './client';
import { isLogin } from './names';
import { toRepo, withChoices, type GitHubRepo, type Repo } from './repos';
import { canSeal, mintState, open, seal, spendState } from './sealing';

db.exec(`
  CREATE TABLE IF NOT EXISTS github_app (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    owner_login TEXT NOT NULL,
    owner_type TEXT NOT NULL,
    html_url TEXT NOT NULL,
    client_id TEXT,
    secrets TEXT NOT NULL,
    webhook_url TEXT,
    permissions TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS github_installations (
    id TEXT PRIMARY KEY,
    account_login TEXT NOT NULL,
    account_type TEXT NOT NULL,
    repository_selection TEXT,
    repos TEXT,
    suspended_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS github_connect_requests (
    id TEXT PRIMARY KEY,
    account TEXT,
    repo TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`);

// Columns added by part 2 (an older database gets them here).
addColumns('github_installations', ['permissions TEXT', 'events TEXT']);
addColumns('github_app', ['events TEXT', 'permissions_checked_at TEXT']);

/**
 * What the App asks GitHub for, and why (shown before connecting, and in Settings → GitHub).
 * Nothing that touches code: no Contents permission, ever. The check run always ends neutral
 * (security M9), so Checks: write can't make a pull request look green.
 */
export const PERMISSIONS = {
  needed: { metadata: 'read', issues: 'write', pull_requests: 'read', checks: 'write' } as Record<string, 'read' | 'write'>,
  events: ['issues', 'issue_comment', 'pull_request'],
  why: {
    metadata: 'Repo names, descriptions, homepages and whether each is private. GitHub requires it of every App.',
    issues: 'Read issues labelled upfund as community requests; open an issue for a request you adopt; post and edit one status comment per synced issue, and the "Roadmap & funding" issue; add the upfund labels; read `/upfund claim` comments and answer them.',
    pull_requests: 'Read pull requests (titles, descriptions and the names of changed files, never the code) to suggest links, duplicates and holds.',
    checks: 'One check run named "Upfund / triage" that always ends neutral: it never passes, fails or blocks a pull request.',
  } as Record<string, string>,
  never: 'No Contents permission: Upfund can never read or push your code.',
};
const LEVEL = { none: 0, read: 1, write: 2, admin: 3 } as Record<string, number>;
const covers = (have: string | undefined, want: string) => (LEVEL[have ?? 'none'] ?? 0) >= (LEVEL[want] ?? 0);

// ─── Where GitHub reaches this server ───────────────────────────────────────────────────────────

/**
 * Webhooks need a public https address. UPFUND_WEBHOOK_URL is one that reaches this server (a
 * tunnel in development); otherwise the deployment's own origin, if it is public.
 */
export function webhookTarget(provider: 'github' | 'stripe' = 'github') {
  const base = (process.env.UPFUND_WEBHOOK_URL?.trim() || relyingParty().origin).replace(/\/+$/, '');
  let publicHttps = false;
  try {
    const u = new URL(base);
    publicHttps = u.protocol === 'https:' && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]|\[f[cd])/i.test(u.hostname) && !u.hostname.endsWith('.localhost');
  } catch {
    publicHttps = false;
  }
  return { url: `${base}/api/webhooks/${provider}`, public: publicHttps };
}

// ─── The stored App ────────────────────────────────────────────────────────────────────────────

interface AppRow {
  app_id: string;
  slug: string;
  name: string;
  owner_login: string;
  owner_type: string;
  html_url: string;
  client_id: string | null;
  secrets: string;
  webhook_url: string | null;
  permissions: string;
  events: string | null;
  permissions_checked_at: string | null;
  created_at: string;
}
interface Secrets {
  pem: string;
  webhookSecret: string | null;
}
const appRow = () => db.prepare('SELECT * FROM github_app LIMIT 1').get() as AppRow | undefined;
interface InstallationRow {
  id: string;
  account_login: string;
  account_type: string;
  repository_selection: string | null;
  repos: string | null;
  suspended_at: string | null;
  permissions: string | null;
  events: string | null;
  created_at: string;
  updated_at: string;
}
const installationRow = () => db.prepare('SELECT * FROM github_installations ORDER BY created_at LIMIT 1').get() as InstallationRow | undefined;

/** The App's webhook secret, for checking a delivery. Null when not connected (or no webhook). */
export function webhookSecret(): { appId: string; secret: string } | null {
  const a = appRow();
  if (!a) return null;
  const s = open<Secrets>(a.secrets).webhookSecret;
  return s ? { appId: a.app_id, secret: s } : null;
}
export const connectedAppId = () => appRow()?.app_id ?? null;
/**
 * Who Upfund is on GitHub: the App's id, and its bot user's login (`<slug>[bot]`: GitHub reserves
 * the suffix, so no person can hold it). How Upfund recognises its own writes (security L3).
 */
export function appIdentity() {
  const a = appRow();
  return a ? { appId: Number(a.app_id), slug: a.slug, bot: `${a.slug}[bot]`, webhooks: Boolean(a.webhook_url) } : null;
}

/** The GitHub pages where the maintainer manages (or deletes) the App. */
function settingsUrl(a: Pick<AppRow, 'slug' | 'owner_login' | 'owner_type'>) {
  return a.owner_type === 'Organization' ? `${webOrigin()}/organizations/${a.owner_login}/settings/apps/${a.slug}` : `${webOrigin()}/settings/apps/${a.slug}`;
}

// ─── Signing in as the App ─────────────────────────────────────────────────────────────────────

/** A short-lived RS256 JWT (the App's own identity), made with node:crypto. */
export function appJwt(appId: string, pem: string, now = Date.now()) {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const iat = Math.floor(now / 1000) - 60; // GitHub's advice: allow for clock drift
  const head = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iat, exp: iat + 540, iss: appId })}`;
  return `${head}.${createSign('RSA-SHA256').update(head).sign(pem, 'base64url')}`;
}
const jwtNow = () => {
  const a = appRow();
  if (!a) throw new CoreError(409, 'github_not_connected');
  return { app: a, jwt: appJwt(a.app_id, open<Secrets>(a.secrets).pem) };
};

/** Installation tokens last an hour; kept in memory only, and renewed five minutes early. */
const tokens = new Map<string, { token: string; expires: number }>();
async function installationToken(installationId: string) {
  const hit = tokens.get(installationId);
  if (hit && hit.expires - Date.now() > 5 * 60_000) return hit.token;
  const { jwt } = jwtNow();
  const r = await github<{ token: string; expires_at: string }>(`/app/installations/${installationId}/access_tokens`, { kind: 'app', auth: jwt, method: 'POST' });
  if (r.status === 404 || typeof r.json?.token !== 'string') throw new CoreError(409, 'github_installation_gone', { hint: 'The App is no longer installed. Install it again from Settings → GitHub.' });
  tokens.set(installationId, { token: r.json.token, expires: Date.parse(r.json.expires_at) || Date.now() + 3_000_000 });
  return r.json.token;
}

/** The installation Upfund acts through (the first one: an App made from the manifest is private to its owner's account). */
export function installedOn() {
  const i = installationRow();
  return i && appRow() ? { id: i.id, account: i.account_login, suspended: Boolean(i.suspended_at) } : null;
}

/** Call GitHub as the installation: the maintainer's own App, on the repos they picked. */
export async function asInstallation<T>(path: string, call: Omit<GitHubCall, 'kind' | 'auth'> = {}) {
  const inst = installedOn();
  if (!inst) throw new CoreError(409, 'github_not_connected', { hint: 'Connect GitHub in Settings first.' });
  if (inst.suspended) throw new CoreError(409, 'github_installation_suspended', { hint: 'The App is suspended on GitHub. Unsuspend it there.' });
  return github<T>(path, { ...call, kind: 'installation', auth: await installationToken(inst.id) });
}

// ─── 0. The agent's link (M8: it carries only an id and opens nothing by itself) ───────────────

export function connectRequest(input: { account?: string; repo?: string }, base: string) {
  const id = randomBytes(12).toString('base64url');
  const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
  db.prepare('DELETE FROM github_connect_requests WHERE expires_at < ?').run(new Date().toISOString());
  db.prepare('INSERT INTO github_connect_requests (id, account, repo, expires_at, created_at) VALUES (?, ?, ?, ?, ?)').run(id, input.account ?? null, input.repo ?? null, expiresAt, new Date().toISOString());
  return { url: `${base}/admin/connect/github?request=${id}`, expiresAt };
}
function connectRequestOf(id: string | undefined) {
  if (!id) return null;
  return (db.prepare('SELECT account, repo FROM github_connect_requests WHERE id = ? AND expires_at > ?').get(id, new Date().toISOString()) as { account: string | null; repo: string | null } | undefined) ?? null;
}

// ─── 1. The manifest ───────────────────────────────────────────────────────────────────────────

export function manifest(input: { account?: string; name?: string; request?: string }, session: string | undefined) {
  if (!session) throw new CoreError(403, 'owner_only');
  if (appRow()) throw new CoreError(409, 'github_already_connected', { hint: 'Disconnect first (Settings → GitHub) to connect a different App.' });
  if (!canSeal()) throw new CoreError(409, 'secret_required', { hint: 'Set UPFUND_SECRET (32+ random characters) in .env and restart: it encrypts the App’s private key.' });
  const asked = connectRequestOf(input.request);
  const account = input.account ?? null;
  const origin = relyingParty().origin;
  const hook = webhookTarget();
  const name = input.name?.trim() || `Upfund ${randomBytes(3).toString('hex')}`;
  const m = {
    name,
    url: origin,
    description: `Upfund (${new URL(origin).host}): the public roadmap and pledge-on-ship funding for this maintainer's projects. Created from their own Upfund.`,
    public: false,
    redirect_url: `${origin}/admin/connect/github/callback`,
    setup_url: `${origin}/admin/connect/github/installed`,
    setup_on_update: true,
    request_oauth_on_install: false,
    default_permissions: { ...PERMISSIONS.needed },
    // Events need somewhere to go: subscribed only when GitHub can reach this server. Without
    // webhooks, Upfund asks GitHub on a timer instead (polling).
    default_events: hook.public ? [...PERMISSIONS.events] : ([] as string[]),
    // installation and installation_repositories arrive without subscribing. Only a public https
    // address is given to GitHub; without one, connecting works and webhooks are simply off.
    ...(hook.public ? { hook_attributes: { url: hook.url, active: true } } : {}),
  };
  const { state, expiresAt } = mintState('manifest', session, { account, requestId: input.request ?? null });
  const path = account ? `/organizations/${account}/settings/apps/new` : '/settings/apps/new';
  return {
    action: `${webOrigin()}${path}?state=${encodeURIComponent(state)}`,
    manifest: m,
    expiresAt,
    webhook: { url: hook.public ? hook.url : null, public: hook.public },
    asked: asked ? { account: asked.account, repo: asked.repo } : null,
  };
}

// ─── 2. The conversion ─────────────────────────────────────────────────────────────────────────

interface Conversion {
  id: number;
  events?: string[];
  slug: string;
  name: string;
  owner: { login: string; type: string };
  html_url: string;
  client_id?: string;
  webhook_secret?: string | null;
  pem: string;
  permissions?: Record<string, string>;
}

export async function completeManifest(input: { code: string; state: string }, session: string | undefined) {
  const st = spendState(input.state, 'manifest', session);
  if (appRow()) throw new CoreError(409, 'github_already_connected');
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(input.code)) throw new CoreError(400, 'bad_code');
  const r = await github<Conversion>(`/app-manifests/${input.code}/conversions`, { kind: 'public', method: 'POST' });
  if (r.status === 404) throw new CoreError(409, 'code_used_or_expired', { hint: 'GitHub no longer accepts that code (it works once, for an hour). Start again from Settings → GitHub.' });
  const c = r.json;
  if (!c || !Number.isInteger(c.id) || !/^[a-z0-9-]{1,100}$/.test(String(c.slug)) || !isLogin(String(c.owner?.login)) || !/-----BEGIN (RSA )?PRIVATE KEY-----/.test(String(c.pem))) {
    throw new CoreError(502, 'github_bad_answer');
  }
  // The App must belong to the account the maintainer chose on the form (M8).
  if (st.account && st.account.toLowerCase() !== c.owner.login.toLowerCase()) {
    throw new CoreError(409, 'github_owner_mismatch', { expected: st.account, got: c.owner.login, hint: `GitHub made the App on ${c.owner.login}, not ${st.account}. Nothing was saved; delete that App on GitHub and start again.` });
  }
  const hook = webhookTarget();
  db.prepare(
    'INSERT INTO github_app (id, app_id, slug, name, owner_login, owner_type, html_url, client_id, secrets, webhook_url, permissions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    uid(),
    String(c.id),
    c.slug,
    String(c.name).slice(0, 100),
    c.owner.login,
    c.owner.type === 'Organization' ? 'Organization' : 'User',
    `https://github.com/apps/${c.slug}`,
    typeof c.client_id === 'string' ? c.client_id.slice(0, 100) : null,
    // Only what Upfund uses is kept, sealed. The OAuth client secret isn't used, so it isn't stored.
    seal({ pem: c.pem, webhookSecret: typeof c.webhook_secret === 'string' && c.webhook_secret ? c.webhook_secret : null } satisfies Secrets),
    hook.public ? hook.url : null,
    JSON.stringify(c.permissions ?? PERMISSIONS.needed),
    new Date().toISOString(),
  );
  db.prepare('UPDATE github_app SET events = ?').run(JSON.stringify(Array.isArray(c.events) ? c.events.filter((e) => typeof e === 'string') : []));
  const asked = connectRequestOf(st.request_id ?? undefined);
  const install = mintState('install', session!, { account: c.owner.login, requestId: st.request_id });
  return {
    app: { id: String(c.id), slug: c.slug, name: String(c.name), owner: c.owner.login, ownerType: c.owner.type },
    installUrl: `${webOrigin()}/apps/${c.slug}/installations/new?state=${encodeURIComponent(install.state)}`,
    warnings: asked?.account && asked.account.toLowerCase() !== c.owner.login.toLowerCase() ? [`Your agent asked to connect ${asked.account}; this App belongs to ${c.owner.login}.`] : [],
  };
}

// ─── 3. The installation ───────────────────────────────────────────────────────────────────────

interface Installation {
  id: number;
  app_id?: number;
  account: { login: string; type: string };
  repository_selection?: string;
  suspended_at?: string | null;
  /** What the account accepted (GitHub's answer; an App's new permissions wait until accepted). */
  permissions?: Record<string, string>;
  events?: string[];
}

/** Store an installation GitHub described to this App (from the API or a verified webhook). */
export function saveInstallation(i: Installation, repos?: { name: string; private: boolean }[]) {
  const a = appRow();
  if (!a) throw new CoreError(409, 'github_not_connected');
  if (i.account.login.toLowerCase() !== a.owner_login.toLowerCase()) {
    throw new CoreError(409, 'installation_account_mismatch', { hint: `This App is ${a.owner_login}'s; it was installed on ${i.account.login}.` });
  }
  const now = new Date().toISOString();
  const perms = i.permissions && typeof i.permissions === 'object' ? JSON.stringify(i.permissions) : null;
  const events = Array.isArray(i.events) ? JSON.stringify(i.events.filter((e) => typeof e === 'string')) : null;
  db.prepare(
    `INSERT INTO github_installations (id, account_login, account_type, repository_selection, repos, suspended_at, permissions, events, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET account_login = excluded.account_login, account_type = excluded.account_type, repository_selection = excluded.repository_selection,
       repos = COALESCE(excluded.repos, github_installations.repos), suspended_at = excluded.suspended_at,
       permissions = COALESCE(excluded.permissions, github_installations.permissions), events = COALESCE(excluded.events, github_installations.events), updated_at = excluded.updated_at`,
  ).run(String(i.id), i.account.login, i.account.type === 'Organization' ? 'Organization' : 'User', i.repository_selection ?? null, repos ? JSON.stringify(repos) : null, i.suspended_at ?? null, perms, events, now, now);
}

/**
 * Ask GitHub what the App and its installation have now: the App's permissions change when its
 * owner edits them on GitHub; the installation's when the account accepts them.
 */
export async function refreshPermissions() {
  const a = appRow();
  const inst = installationRow();
  if (!a) return null;
  const { jwt } = jwtNow();
  const app = await github<{ permissions?: Record<string, string>; events?: string[] }>('/app', { kind: 'app', auth: jwt });
  if (app.status === 200 && app.json?.permissions) {
    db.prepare('UPDATE github_app SET permissions = ?, events = ?, permissions_checked_at = ?').run(JSON.stringify(app.json.permissions), JSON.stringify(app.json.events ?? []), new Date().toISOString());
  }
  if (inst) {
    const r = await github<Installation>(`/app/installations/${inst.id}`, { kind: 'app', auth: jwt });
    if (r.status === 404) forgetInstallation(inst.id);
    else if (r.json?.id) saveInstallation(r.json);
  }
  return permissionState();
}

/** Does the installation have this permission now? (Features check before calling GitHub.) */
export function can(permission: string, level: 'read' | 'write') {
  const inst = installationRow();
  const perms = inst?.permissions ? (JSON.parse(inst.permissions) as Record<string, string>) : {};
  return covers(perms[permission], level);
}

/** Each permission Upfund needs: what it's for, whether the App has it, and whether the installation accepted it. */
export function permissionState() {
  const a = appRow();
  const inst = installationRow();
  if (!a) return null;
  const appPerms = JSON.parse(a.permissions) as Record<string, string>;
  const instPerms = inst?.permissions ? (JSON.parse(inst.permissions) as Record<string, string>) : null;
  const appEvents = a.events ? (JSON.parse(a.events) as string[]) : [];
  const list = Object.entries(PERMISSIONS.needed).map(([name, want]) => ({
    name,
    want,
    why: PERMISSIONS.why[name],
    app: appPerms[name] ?? null,
    installation: instPerms ? (instPerms[name] ?? null) : null,
    ok: covers(appPerms[name], want) && (instPerms ? covers(instPerms[name], want) : false),
  }));
  const appNeedsUpdate = list.some((p) => !covers(p.app ?? undefined, p.want));
  const hooked = Boolean(a.webhook_url);
  const eventsMissing = hooked ? PERMISSIONS.events.filter((e) => !appEvents.includes(e)) : [];
  return {
    list,
    ok: list.every((p) => p.ok) && eventsMissing.length === 0,
    appNeedsUpdate: appNeedsUpdate || eventsMissing.length > 0,
    installationNeedsAccept: !appNeedsUpdate && list.some((p) => !p.ok),
    eventsMissing,
    // Where the owner changes the App's permissions and events, then where the account accepts them.
    updateUrl: `${settingsUrl(a)}/permissions`,
    acceptUrl: inst ? installationSettingsUrl(inst) : null,
    checkedAt: a.permissions_checked_at,
    never: PERMISSIONS.never,
  };
}
function installationSettingsUrl(i: Pick<InstallationRow, 'id' | 'account_login' | 'account_type'>) {
  return i.account_type === 'Organization' ? `${webOrigin()}/organizations/${i.account_login}/settings/installations/${i.id}` : `${webOrigin()}/settings/installations/${i.id}`;
}

/** Change the stored repo list from a verified installation_repositories webhook. */
export function changeRepos(installationId: string, added: { name: string; private: boolean }[], removed: string[]) {
  const row = db.prepare('SELECT repos FROM github_installations WHERE id = ?').get(installationId) as { repos: string | null } | undefined;
  if (!row) return false;
  const now = (row.repos ? JSON.parse(row.repos) : []) as { name: string; private: boolean }[];
  const next = [...now.filter((r) => !removed.includes(r.name) && !added.some((a) => a.name === r.name)), ...added];
  db.prepare('UPDATE github_installations SET repos = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(next), new Date().toISOString(), installationId);
  return true;
}
export function forgetInstallation(installationId: string) {
  tokens.delete(installationId);
  return Number(db.prepare('DELETE FROM github_installations WHERE id = ?').run(installationId).changes) > 0;
}
export function suspendInstallation(installationId: string, suspended: boolean) {
  db.prepare('UPDATE github_installations SET suspended_at = ?, updated_at = ? WHERE id = ?').run(suspended ? new Date().toISOString() : null, new Date().toISOString(), installationId);
}

/** Every repo the installation can see, private ones included (paged, 100 at a time, up to 1,000). */
async function installationRepos(installationId: string): Promise<{ owner: string; repos: Repo[] }> {
  const token = await installationToken(installationId);
  const out: Repo[] = [];
  const owner = installationRow()?.account_login ?? appRow()!.owner_login;
  for (let page = 1; page <= 10; page++) {
    const r = await github<{ total_count: number; repositories: GitHubRepo[] }>(`/installation/repositories?per_page=100&page=${page}`, { kind: 'installation', auth: token });
    const list = Array.isArray(r.json?.repositories) ? r.json.repositories : [];
    for (const g of list) {
      const login = String(g.owner?.login ?? owner);
      const repo = isLogin(login) ? toRepo(g, login) : null;
      if (repo) out.push(repo);
    }
    if (list.length < 100 || out.length >= Number(r.json?.total_count)) break;
  }
  return { owner, repos: out };
}

export async function completeInstall(input: { installationId: string; state?: string }, session: string | undefined) {
  // The state proves this step followed ours; without one (GitHub's "configure" page sends none),
  // only what GitHub's API says is recorded, so a crafted link can't record anything false.
  const st = input.state ? spendState(input.state, 'install', session) : null;
  const { jwt } = jwtNow();
  const r = await github<Installation>(`/app/installations/${input.installationId}`, { kind: 'app', auth: jwt });
  if (r.status === 404) throw new CoreError(404, 'installation_not_found', { hint: 'That installation is not one of this App’s.' });
  saveInstallation(r.json);
  const { repos } = await installationRepos(String(r.json.id));
  db.prepare('UPDATE github_installations SET repos = ? WHERE id = ?').run(JSON.stringify(repos.map((x) => ({ name: x.name, private: x.private }))), String(r.json.id));
  const asked = connectRequestOf(st?.request_id ?? undefined);
  const warnings: string[] = [];
  if (asked?.repo && !repos.some((x) => x.name.toLowerCase() === asked.repo!.toLowerCase())) warnings.push(`Your agent asked for ${asked.repo}, which isn't among the repos you picked.`);
  return {
    installation: { id: String(r.json.id), account: r.json.account.login, repositorySelection: r.json.repository_selection ?? null },
    repos: repos.length,
    privateRepos: repos.filter((x) => x.private).length,
    warnings,
  };
}

/** The installed repos (private ones included), with the create input each suggests. */
export async function installedRepos() {
  const inst = installationRow();
  if (!appRow() || !inst) throw new CoreError(409, 'github_not_connected', { hint: 'Connect GitHub in Settings to list private repos.' });
  const { repos } = await installationRepos(inst.id);
  db.prepare('UPDATE github_installations SET repos = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(repos.map((x) => ({ name: x.name, private: x.private }))), new Date().toISOString(), inst.id);
  return { account: inst.account_login, repos: withChoices(repos) };
}

// ─── Status and disconnecting ──────────────────────────────────────────────────────────────────

export function status() {
  const a = appRow();
  const inst = installationRow();
  const hook = webhookTarget();
  const repos = inst?.repos ? (JSON.parse(inst.repos) as { private: boolean }[]) : null;
  return {
    connected: Boolean(a),
    installed: Boolean(a && inst),
    app: a ? { id: a.app_id, slug: a.slug, name: a.name, owner: a.owner_login, ownerType: a.owner_type, url: a.html_url, settingsUrl: settingsUrl(a), permissions: JSON.parse(a.permissions), webhookUrl: a.webhook_url, connectedAt: a.created_at } : null,
    installation: inst
      ? { id: inst.id, account: inst.account_login, repositorySelection: inst.repository_selection, repos: repos?.length ?? null, privateRepos: repos ? repos.filter((r) => r.private).length : null, suspended: Boolean(inst.suspended_at), updatedAt: inst.updated_at }
      : null,
    installUrl: a && !inst ? `${webOrigin()}/apps/${a.slug}/installations/new` : null,
    canConnect: { secret: canSeal(), webhook: { url: hook.public ? hook.url : null, public: hook.public } },
    // What GitHub last said about each project's repo link (security L8): public only if confirmed.
    projects: (db.prepare('SELECT slug, repo_url, repo_visibility, repo_checked_at FROM projects WHERE repo_url IS NOT NULL ORDER BY sort_order, created_at').all() as {
      slug: string;
      repo_url: string;
      repo_visibility: string | null;
      repo_checked_at: string | null;
    }[]).map((p) => ({ project: p.slug, repoUrl: p.repo_url, visibility: p.repo_visibility, checkedAt: p.repo_checked_at })),
    permissions: PERMISSIONS,
    access: permissionState(),
  };
}

/** Forget the App here. It stays on GitHub until the maintainer deletes it there (the link says where). */
export function disconnect() {
  const a = appRow();
  if (!a) throw new CoreError(409, 'github_not_connected');
  const manage = settingsUrl(a);
  db.exec('DELETE FROM github_installations; DELETE FROM github_app; DELETE FROM github_states;');
  tokens.clear();
  return { disconnected: true, deleteOnGitHub: manage, hint: 'Upfund forgot the App and its keys. To remove it from GitHub too, open this page, then Advanced → Delete GitHub App.' };
}
