// The maintainer's dashboard: one shell (wordmark, project switcher, account menu, then the
// command bar), and one section at a time, chosen by the hash: #/<project>/<section>[/<item>].
// #/all/board is the board across every project (the only section that has an "all" view).
// Back, forward and deep links work; the chosen project persists. Signing in and deciding
// approvals are the approval page's (/admin/approve), never an operation here.
import { $, discover, el, toast, whoami } from './lib.js';
import { active, closeMenus, current, home, loadProjects, onGo, paintShell, projects, recalled, refreshBadge, remember, setBadge, setCurrent } from './shell.js';
import * as inbox from './inbox.js';
import * as board from './board.js';
import * as money from './money.js';
import * as settings from './settings.js';
import * as activity from './activity.js';
import * as start from './start.js';

const SECTIONS = { inbox, board, money, settings, activity };
let renderSeq = 0;
let leaveGuard = null; // a section with unsaved edits holds the page: (hash, how) => false to stay
let stamp = 0; // this history entry's stamp, so a held navigation is undone the way it came

function parse() {
  const [path, qs] = (location.hash.replace(/^#/, '') || '/').split('?');
  const parts = path.split('/').filter(Boolean).map((p) => {
    try {
      return decodeURIComponent(p);
    } catch (e) {
      return p;
    }
  });
  return { slug: parts[0] || null, section: parts[1] || null, rest: parts.slice(2), query: new URLSearchParams(qs || '') };
}
function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}
onGo(go);

$('toast-close').addEventListener('click', () => ($('toast').hidden = true));
$('scrim').addEventListener('click', () => board.closeDrawer());

// ─── Keyboard: the board's own keys (the bar's, on every page, are in shell.js) ───────────────
document.addEventListener('keydown', (e) => {
  const t = e.target;
  const typing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  if (e.key === 'Escape') {
    if (!$('drawer').hidden) board.closeDrawer();
    return;
  }
  // Ctrl/Cmd+K: the board's search, from anywhere (even from inside another field).
  if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k' && current && !$('top').hidden && !$('help').open) {
    e.preventDefault();
    closeMenus();
    board.pending.focusSearch = true;
    if (parse().section !== 'board') return go('#/' + encodeURIComponent(current) + '/board');
    if (!$('drawer').hidden) return board.closeDrawer(); // back to the same list, then the search
    board.pending.focusSearch = false;
    return board.focusSearch();
  }
  if (e.defaultPrevented || typing || e.metaKey || e.ctrlKey || e.altKey || $('help').open || $('top').hidden) return;
  if (e.key === 'n' && current && current !== 'all' && parse().section === 'board') {
    e.preventDefault();
    board.pending.focusTitle = true;
    go('#/' + encodeURIComponent(current) + '/board/new' + (parse().query.get('t') ? '?t=' + parse().query.get('t') : ''));
  } else if (parse().section === 'board') board.key(e);
});

// ─── Routing ──────────────────────────────────────────────────────────────────────────────────
async function route() {
  const at = history.state && typeof history.state.upfundAt === 'number' ? history.state.upfundAt : null;
  if (leaveGuard && !leaveGuard(location.hash, at === null ? 'push' : at < stamp ? 'back' : at > stamp ? 'forward' : 'same')) return;
  leaveGuard = null;
  if (at === null) history.replaceState(Object.assign({}, history.state, { upfundAt: (stamp = Math.max(Date.now(), stamp + 1)) }), '');
  else stamp = at;
  const seq = ++renderSeq;
  const live = () => seq === renderSeq;
  const r = parse();
  const main = $('main');
  if (r.slug === 'new') {
    setCurrent(null);
    paintShell(null);
    refreshBadge();
    board.closeDrawer(true);
    if (!projects.length && SECTIONS[r.section]) {
      paintShell(r.section);
      return start.noProject(main, r.section);
    }
    return start.render(main, { projects, first: !projects.length, done: onCreated, live });
  }
  if (r.slug === 'all' && projects.length) {
    if (r.section !== 'board') return go('#/' + encodeURIComponent(home()) + '/' + (SECTIONS[r.section] ? r.section : 'inbox'));
    setCurrent('all');
    paintShell('board');
    const ctx = { project: null, all: true, projects, rest: r.rest, query: r.query, go, live, refreshBadge, reloadProjects: loadProjects, repaint: () => paintShell('board') };
    refreshBadge();
    try {
      await board.render(main, ctx);
    } catch (e) {
      if (live()) main.replaceChildren(el('p', { class: 'error-text', text: 'This section could not load: ' + e.message }));
    }
    return;
  }
  if (!r.slug || !projects.some((p) => p.slug === r.slug)) {
    if (!projects.length) return go('#/new');
    const pick = active().length ? active() : projects;
    const fallback = pick.some((p) => p.slug === recalled()) ? recalled() : pick[0].slug;
    if (r.slug) toast('There is no project "' + r.slug + '". Showing ' + fallback + ' instead.', true);
    return go('#/' + encodeURIComponent(fallback) + '/inbox');
  }
  setCurrent(r.slug);
  remember(current);
  const section = SECTIONS[r.section] ? r.section : null;
  if (!section) return go('#/' + encodeURIComponent(current) + '/inbox');
  paintShell(section);
  const ctx = { project: projects.find((p) => p.slug === current), projects, rest: r.rest, query: r.query, go, live, refreshBadge, setBadge, reloadProjects: loadProjects, repaint: () => paintShell(section) };
  ctx.holdLeave = (fn) => (leaveGuard = fn);
  if (section !== 'board') board.closeDrawer(true);
  if (section !== 'inbox') refreshBadge();
  try {
    await SECTIONS[section].render(main, ctx);
  } catch (e) {
    if (live()) main.replaceChildren(el('p', { class: 'error-text', text: 'This section could not load: ' + e.message }));
  }
}

async function onCreated(slug) {
  await loadProjects();
  go('#/' + encodeURIComponent(slug) + '/inbox');
}

function signedOut() {
  $('top').hidden = true;
  const back = encodeURIComponent('/admin' + (location.hash || ''));
  $('main').replaceChildren(
    el('div', { class: 'solo' }, [
      el('pre', { class: 'wordmark', 'aria-hidden': 'true', text: start.WORDMARK }),
      el('section', { class: 'panel', 'aria-labelledby': 'si-h' }, [
        el('h1', { class: 'panel-h', id: 'si-h', text: 'Sign in' }),
        el('p', { text: 'Your Upfund dashboard: the roadmap, requests, approvals and pledges for your projects.' }),
        el('p', { class: 'muted', text: 'You sign in with a passkey. The first time, the same page sets it up with the one-time setup code the server printed when it started.' }),
        el('p', {}, [el('a', { class: 'btn primary big', href: '/admin/approve?return=' + back, text: 'Sign in with your passkey' })]),
      ]),
    ]),
  );
}

async function boot() {
  await discover();
  const me = await whoami();
  if (me.principal !== 'owner') return signedOut();
  await loadProjects();
  window.addEventListener('hashchange', route);
  await route();
}
boot().catch((e) => toast('Could not start: ' + e.message, true));
