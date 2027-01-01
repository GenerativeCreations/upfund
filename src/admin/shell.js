// The bar at the top of every maintainer page: wordmark, project switcher, account menu, then the
// tabs (inbox, board, money, settings, activity, all approvals). Its markup is shell.html, which the
// server puts into each page (shell.ts), so it is one bar in one place whichever page you are on.
// The dashboard draws it as you move between sections; every other page calls startShell().
// It only navigates: nothing here decides or changes anything.
import { $, discover, el, OPS, op, result, typing } from './lib.js';
import { waitingCount } from './inbox.js';

const LAST = 'upfund_admin_project';
const LAST_NAME = 'upfund_admin_project_name';
const onDash = location.pathname === '/admin';
const DASH = onDash ? '' : '/admin';
const tabs = () => [...$('nav').querySelectorAll('a[data-section]')];

export let projects = [];
export let current = null; // the project's slug, 'all', or null while making a new one
export const setCurrent = (slug) => (current = slug);
let goTo = (href) => location.assign(href);
/** The dashboard moves between sections itself (its hash router). */
export const onGo = (fn) => (goTo = fn);

export const remember = (slug) => {
  try {
    localStorage.setItem(LAST, slug);
    const p = projects.find((x) => x.slug === slug);
    if (p) localStorage.setItem(LAST_NAME, p.name);
  } catch (e) {
    /* private mode */
  }
};
export const recalled = () => {
  try {
    return localStorage.getItem(LAST);
  } catch (e) {
    return null;
  }
};

export async function loadProjects() {
  // Archived ones too: their pages still open by link and from "show archived"; the switcher hides them.
  projects = result(await op('projects.list', { includeArchived: true }), { projects: [] }).projects;
  return projects;
}
export const active = () => projects.filter((p) => !p.archived_at);
/** The project a section opens on when the view is "all projects": the last one, else the first. */
export const home = () => {
  const pick = active().length ? active() : projects;
  return pick.some((p) => p.slug === recalled()) ? recalled() : pick[0] && pick[0].slug;
};
let showArchived = false;

// ─── The header ───────────────────────────────────────────────────────────────────────────────
/** Draw the bar for a section. It is the same bar on every page: only the marked tab and the project's name change. */
export function paintShell(section) {
  const all = current === 'all';
  const p = projects.find((x) => x.slug === current);
  $('top').hidden = false;
  $('switch-name').textContent = all ? 'All projects' : p ? p.name + (p.archived_at ? ' (archived)' : '') : projects.length ? 'new project' : 'none yet';
  for (const a of tabs()) {
    if (a.dataset.section !== 'approvals') {
      const slug = p || (all && a.dataset.section === 'board') ? current : home();
      a.href = DASH + '#/' + encodeURIComponent(slug || 'new') + '/' + a.dataset.section; // no project yet: the section says so
    }
    if (a.dataset.section === section) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  $('public-link').hidden = !p;
  if (p) $('public-link').href = '/p/' + encodeURIComponent(p.slug);
  if (onDash) document.title = (section ? section[0].toUpperCase() + section.slice(1) + ' · ' : '') + (all ? 'All projects · ' : p ? p.name + ' · ' : '') + 'Upfund';
}

/** The inbox count in the command bar: what is waiting for the maintainer on this project. */
let badgeSeq = 0;
export async function refreshBadge() {
  const slug = current === 'all' || !current ? home() : current;
  if (!slug) return;
  const seq = ++badgeSeq;
  const n = await waitingCount(slug).catch(() => 0);
  if (seq === badgeSeq) setBadge(n);
}
/** The inbox counts from what it has just read, so it sets the badge itself (inbox.js). */
export function setBadge(n) {
  badgeSeq++; // an older count still on its way is out of date
  const b = $('inbox-badge');
  b.textContent = String(n);
  b.classList.toggle('zero', !n);
  b.setAttribute('aria-label', n ? n + ' waiting' : 'nothing waiting');
}

function fillSwitcher(filter = '') {
  const ul = $('switch-list');
  ul.textContent = '';
  const f = filter.trim().toLowerCase();
  const pool = showArchived ? projects : projects.filter((p) => !p.archived_at || p.slug === current);
  const shown = pool.filter((p) => !f || p.name.toLowerCase().includes(f) || p.slug.includes(f));
  const tab = tabs().find((a) => a.hasAttribute('aria-current'));
  const section = tab && tab.dataset.section !== 'approvals' ? tab.dataset.section : 'inbox';
  // Every project at once: the board's cross-project view.
  if (!f || 'all projects'.includes(f))
    ul.appendChild(
      el('li', {}, [
        el('a', { class: 'opt', href: DASH + '#/all/board', 'aria-current': current === 'all' ? 'true' : 'false' }, [el('span', { text: 'All projects' }), el('span', { class: 'slug', text: 'board, every project' })]),
      ]),
    );
  for (const p of shown) {
    ul.appendChild(
      el('li', {}, [
        el('a', { class: 'opt', href: DASH + '#/' + encodeURIComponent(p.slug) + '/' + section, 'aria-current': p.slug === current ? 'true' : 'false' }, [
          el('span', { text: p.name }),
          el('span', { class: 'slug', text: p.archived_at ? 'archived · ' + p.slug : p.slug }),
        ]),
      ]),
    );
  }
  if (!ul.children.length) ul.appendChild(el('li', { class: 'muted small', text: 'No project matches.' }));
  const archived = projects.length - active().length;
  const toggle = $('switch-archived');
  toggle.hidden = !archived;
  $('switch-archived-label').textContent = 'show archived (' + archived + ')';
}

function menu(btnId, menuId, onOpen) {
  const b = $(btnId);
  const m = $(menuId);
  const close = (focus) => {
    if (m.hidden) return;
    m.hidden = true;
    b.setAttribute('aria-expanded', 'false');
    if (focus) b.focus();
  };
  const open = () => {
    m.hidden = false;
    b.setAttribute('aria-expanded', 'true');
    if (onOpen) onOpen();
  };
  b.addEventListener('click', () => (m.hidden ? open() : close()));
  b.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' || m.hidden) return;
    e.preventDefault();
    m.querySelector('.opt')?.focus();
  });
  m.addEventListener('click', (e) => e.target.closest('a') && close());
  m.addEventListener('keydown', (e) => {
    const opts = [...m.querySelectorAll('.opt')];
    const i = opts.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      (opts[i + 1] || opts[0]).focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const filter = m.querySelector('input');
      (i <= 0 ? filter || opts[opts.length - 1] : opts[i - 1]).focus();
    } else if (e.key === 'Escape') close(true);
  });
  document.addEventListener('click', (e) => !b.contains(e.target) && !m.contains(e.target) && close());
  return { open, close };
}

// A click opens the list and leaves the keyboard alone; the / key goes into its filter, to type a name.
const switcher = menu('switch-btn', 'switch-menu', () => {
  $('switch-filter').value = '';
  fillSwitcher();
});
const account = menu('account-btn', 'account-menu', () => $('account-menu').querySelector('.opt').focus());
$('switch-filter').addEventListener('input', (e) => fillSwitcher(e.target.value));
$('switch-archived-box').addEventListener('change', (e) => {
  showArchived = e.target.checked;
  fillSwitcher($('switch-filter').value);
});
$('switch-filter').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    const first = $('switch-list').querySelector('a');
    if (first) {
      e.preventDefault();
      first.click();
    }
  }
});

$('help-btn').addEventListener('click', () => $('help').showModal());
$('help-close').addEventListener('click', () => $('help').close());

/** Close whichever menu is open. */
export function closeMenus() {
  switcher.close();
  account.close();
}

// ─── Keyboard, on every page: 0 home and 1–6 the tabs (always, unless someone is typing), / switcher, ? help, Esc closes a menu ─────────────
document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (e.key === 'Escape') return closeMenus();
  if (typing(t) || e.metaKey || e.ctrlKey || e.altKey || $('top').hidden) return;
  if (/^[0-6]$/.test(e.key)) {
    const asking = document.querySelector('dialog[open]:not(#help)');
    if (asking) return; // a question (unsaved changes) is answered first
    const link = e.key === '0' ? $('brand') : tabs()[Number(e.key) - 1];
    const href = link.getAttribute('href');
    if (!href) return;
    e.preventDefault();
    closeMenus();
    $('help').close();
    // Home and all approvals are links like any other; the sections go through the dashboard's router.
    if (e.key === '0' || e.key === '6') link.click();
    else goTo(href);
  } else if ($('help').open || t.tagName === 'SELECT') {
    return;
  } else if (e.key === '/' && projects.length) {
    e.preventDefault();
    switcher.open();
    $('switch-filter').focus();
  } else if (e.key === '?') {
    e.preventDefault();
    $('help').showModal();
  }
});

// The last project's name and links, straight away: the real ones follow when the projects are read.
try {
  $('switch-name').textContent = localStorage.getItem(LAST_NAME) || '…';
  if (!onDash && recalled()) for (const a of tabs()) if (a.dataset.section !== 'approvals') a.href = DASH + '#/' + encodeURIComponent(recalled()) + '/' + a.dataset.section;
} catch (e) {
  /* private mode */
}

/** The bar on a page other than the dashboard, for a signed-in maintainer: the last project stays chosen. */
export async function startShell(section) {
  $('top').hidden = false;
  if (!Object.keys(OPS).length) await discover();
  await loadProjects();
  current = home() || null;
  paintShell(section);
  await refreshBadge();
}
