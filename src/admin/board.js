import { $, agentHint, asciiBar, btn, count, covered, day, el, empty, labelChip, mount, op, panel, plainText, report, result, textOf, usd } from './lib.js';
import { renderWindowControl, windowLabel } from './window.js';
import { verdictBox } from './verdicts.js';
import { trustBadge, vouchBox } from './trust.js';

// ─── The view: what's in the address, and the items.search input it stands for ───────────────
const TABS = [
  ['all', 'all', {}],
  ['community', 'community', { list: 'community' }],
  ['roadmap', 'roadmap', { status: ['roadmap'] }],
  ['funding', 'open for pledges', { status: ['accepted', 'shipping'] }],
  ['done', 'done', { status: ['shipped', 'declined', 'expired'] }],
  ['hidden', 'hidden', { visibility: 'hidden' }],
];
const SORTS = [
  ['votes', 'Most votes'],
  ['interest', 'Most interest'],
  ['funded', 'Most funded'],
  ['newest', 'Newest'],
  ['trending', 'Trending'],
  ['trusted', 'Trusted first'],
];
/** The phone's sort select: short, since there is no room for "Most …". */
const SHORT_SORT = { votes: 'by votes', interest: 'by interest', funded: 'by money', newest: 'newest', trending: 'trending', trusted: 'trusted first' };
const TOGGLES = [
  ['needsReview', 'needs review'],
  ['hasMoney', 'has money'],
  ['openForPledges', 'open for pledges'],
  ['heldVotes', 'held votes'],
  ['possibleDuplicate', 'possible duplicate'],
  ['awaitingPayment', 'awaiting payment'],
];
const CHOICES = [
  ['deadlineWithin', 'deadline within', [7, 14, 30, 90], (n) => n + 'd'],
  ['fundedAtLeast', 'funded at least', [50, 75, 100], (n) => n + '%'],
  ['quietFor', 'quiet for', [30, 90, 180, 365], (n) => n + 'd'],
];
/** The named views; the same six the briefing and the prompts point at (items.search VIEWS). */
const PRESETS = [
  ['Needs review', { needsReview: true }],
  ['Most wanted this week', { sort: 'trending', window: '7d' }],
  ['Most funded', { sort: 'funded', hasMoney: true }],
  ['New today', { sort: 'newest', since: '24h' }],
  ['Deadline soon', { deadlineWithin: 14, sort: 'funded' }],
  ['Almost funded', { fundedAtLeast: 75, openForPledges: true, sort: 'funded' }],
];
const DEFAULTS = { t: 'all', q: '', sort: 'votes', since: 'any', window: '7d', origin: '', project: '', includeArchived: false, cal: '', label: '', labelMatch: '' };
/** Which sliders have their calendar view open (the address remembers it like everything else). */
const CAL = ['since', 'window'];
const FILTER_KEYS = [...TOGGLES.map(([k]) => k), ...CHOICES.map(([k]) => k), 'origin', 'label'];
const PAGE = 50;

function stateFrom(query) {
  const s = { ...DEFAULTS };
  const get = (k) => query.get(k);
  if (TABS.some(([k]) => k === get('t'))) s.t = get('t');
  if (get('q')) s.q = get('q').slice(0, 200);
  if (SORTS.some(([k]) => k === get('sort'))) s.sort = get('sort');
  for (const k of ['since', 'window']) if (get(k) && /^[\w.]{1,40}$/.test(get(k))) s[k] = get(k);
  if (['board', 'github'].includes(get('origin'))) s.origin = get('origin');
  // Labels by name, comma-separated (a name never holds a comma); any of them, or all with labelMatch=all.
  if (get('label')) s.label = [...new Set(get('label').split(',').map((x) => x.trim()).filter((x) => x && x.length <= 50))].slice(0, 20).join(',');
  s.labelMatch = s.label && get('labelMatch') === 'all' ? 'all' : '';
  if (get('project') && /^[a-z0-9][a-z0-9-]{0,62}$/.test(get('project'))) s.project = get('project');
  s.includeArchived = get('includeArchived') === '1';
  s.cal = CAL.filter((k) => (get('cal') || '').split(',').includes(k)).join(',');
  for (const [k] of TOGGLES) s[k] = get(k) === '1';
  for (const [k] of CHOICES) s[k] = Number(get(k)) > 0 ? Number(get(k)) : 0;
  return s;
}
/** The address's query: only what differs from the defaults, in a stable order. */
function queryOf(s) {
  const q = new URLSearchParams();
  for (const k of ['t', 'q', 'sort', 'since', 'window', 'project', 'cal']) if (s[k] && s[k] !== DEFAULTS[k]) q.set(k, s[k]);
  if (s.includeArchived) q.set('includeArchived', '1');
  for (const [k] of TOGGLES) if (s[k]) q.set(k, '1');
  for (const [k] of CHOICES) if (s[k]) q.set(k, String(s[k]));
  if (s.origin) q.set('origin', s.origin);
  if (s.label) q.set('label', s.label);
  if (s.label && s.labelMatch === 'all') q.set('labelMatch', 'all');
  return q.toString();
}
/** The items.search input for a view: exactly what the board sends, and what the CLI line shows. */
function inputOf(s, scope) {
  const i = {};
  if (scope === 'all') {
    if (s.project) i.project = s.project;
    else i.all = true;
    if (s.includeArchived) i.includeArchived = true;
  } else i.project = scope;
  if (s.q.trim()) i.q = s.q.trim();
  if (s.sort !== DEFAULTS.sort) i.sort = s.sort;
  if (s.since !== DEFAULTS.since) i.since = s.since;
  if (s.window !== DEFAULTS.window) i.window = s.window;
  Object.assign(i, TABS.find(([k]) => k === s.t)[2]);
  for (const [k] of TOGGLES) if (s[k]) i[k] = true;
  for (const [k] of CHOICES) if (s[k]) i[k] = s[k];
  if (s.origin) i.origin = s.origin;
  if (s.label) {
    i.label = s.label.split(',');
    if (s.labelMatch === 'all') i.labelMatch = 'all';
  }
  return i;
}
/** Every filter off. */
const CLEARED = { ...Object.fromEntries(FILTER_KEYS.map((k) => [k, k === 'origin' || k === 'label' ? '' : TOGGLES.some(([t]) => t === k) ? false : 0])), labelMatch: '' };
const filtersOn = (s) => FILTER_KEYS.filter((k) => s[k]).length;
/** A preset is on when the sort, windows and filters are exactly its own (search words and project aside). */
const presetOn = (s, p) => {
  const want = { ...DEFAULTS, ...CLEARED, ...p };
  return ['sort', 'since', 'window', 'labelMatch', ...FILTER_KEYS].every((k) => s[k] === want[k]);
};

let S = { scope: null, key: null, root: null, state: { ...DEFAULTS }, items: [], total: 0, facets: {}, next: null, terms: [], sel: -1, ctx: null, seq: 0, lastR: null, parts: {}, labels: null };

const base = () => '#/' + encodeURIComponent(S.scope) + '/board';
const listHash = () => base() + (queryOf(S.state) ? '?' + queryOf(S.state) : '');
function itemHash(id, r) {
  const q = queryOf(S.state);
  const extra = r ? (q ? '&' : '') + 'r=' + r : '';
  return base() + '/' + encodeURIComponent(id) + (q || extra ? '?' + q + extra : '');
}
/** Set by the shell (s, Ctrl/Cmd+K from another section): focus the search once the board is up. */
export const pending = { focusSearch: false, focusTitle: false };

export async function render(main, ctx) {
  const scope = ctx.all ? 'all' : ctx.project.slug;
  const state = stateFrom(ctx.query);
  const target = ctx.rest[0];
  const key = scope + (target === 'new' ? '/new' : '') + '?' + queryOf(state);
  const r = ctx.query.get('r');
  const fresh = r && r !== S.lastR;
  S.lastR = r || S.lastR;
  // Same view, already on screen: only the drawer changes (no refetch, the scroll stays).
  if (!fresh && S.root && main.contains(S.root) && S.key === key) {
    S.ctx = ctx;
    if (target && target !== 'new') openDrawer(target);
    else closeDrawer(true);
    if (pending.focusSearch) {
      pending.focusSearch = false;
      focusSearch();
    }
    return;
  }
  S = { ...S, scope, key, state, ctx, items: [], total: 0, facets: {}, next: null, terms: [], sel: -1, parts: {}, labels: null };
  build(main, ctx, target);
  await Promise.all([load(false), loadLabels()]);
  if (!ctx.live()) return;
  paintLabelFilter();
  if (target && target !== 'new') openDrawer(target);
  else closeDrawer(true);
  if (pending.focusSearch) {
    pending.focusSearch = false;
    focusSearch();
  }
}

export function focusSearch() {
  const q = $('board-q');
  if (!q) return false;
  q.focus();
  q.select();
  return true;
}

/**
 * A view change from the toolbar: into the address (replaceState: no new history entry, so a drag
 * never floods Back), then fetch. `noLoad` for what doesn't change the list (a calendar toggle).
 */
function setState(patch, opts = {}) {
  S.state = { ...S.state, ...patch };
  if (!S.state.label) S.state.labelMatch = '';
  S.key = S.scope + '?' + queryOf(S.state);
  history.replaceState(history.state, '', location.pathname + location.search + listHash());
  if (!opts.quiet) paintControls();
  // All projects, one picked: its labels become the filter's choices.
  if ('project' in patch && S.scope === 'all') loadLabels().then(paintLabelFilter);
  return opts.noLoad ? Promise.resolve() : load(false);
}

/** The project's labels, for the filter (on all projects, the picked project's; with none picked, the ones on screen). */
async function loadLabels() {
  const slug = S.scope === 'all' ? S.state.project : S.scope;
  S.labels = slug ? result(await op('labels.list', { project: slug }), { labels: [] }).labels : null;
}
function labelPool() {
  const pool = [];
  const seen = new Set();
  const add = (l) => {
    const k = plainText(l.name).toLowerCase();
    if (!seen.has(k)) (seen.add(k), pool.push(l));
  };
  for (const l of S.labels || S.items.flatMap((it) => it.labels || [])) add(l);
  // A label in the address that isn't here (another project's, or deleted) stays visible so it can be turned off.
  for (const name of S.state.label ? S.state.label.split(',') : []) add({ name, color: 'gray' });
  return pool;
}
function toggleLabel(name) {
  const on = S.state.label ? S.state.label.split(',') : [];
  const has = on.some((x) => x.toLowerCase() === name.toLowerCase());
  setState({ label: (has ? on.filter((x) => x.toLowerCase() !== name.toLowerCase()) : [...on, name]).join(',') });
}
/** The filters menu's label row: a chip per label (pressed = filtering by it), and any/all once two are picked. */
function paintLabelFilter() {
  const box = S.parts.labels;
  if (!box) return;
  const s = S.state;
  const picked = s.label ? s.label.split(',').map((x) => x.toLowerCase()) : [];
  const pool = labelPool();
  if (!pool.length) return box.replaceChildren();
  const match = el('select', { id: 'bf-labelmatch', class: 'mini' }, [el('option', { value: '', text: 'any of them' }), el('option', { value: 'all', text: 'all of them' })]);
  match.value = s.labelMatch;
  match.addEventListener('change', () => setState({ labelMatch: match.value }));
  mount(
    box,
    el('span', { class: 'chips-label', 'aria-hidden': 'true', text: 'labels' }),
    ...pool.map((l) => {
      const name = plainText(l.name);
      return el('button', { type: 'button', class: 'lbl lbl-toggle', 'data-c': l.color, 'data-label': name, 'aria-pressed': String(picked.includes(name.toLowerCase())), title: l.description || undefined, on: { click: () => toggleLabel(name) } }, [name]);
    }),
    picked.length > 1 ? el('label', { class: 'mini-field', for: 'bf-labelmatch' }, [el('span', { text: 'match' }), match]) : null,
  );
}
/** The sliders while dragging: the list follows live, about ten times a second at most. */
let dragging;
function liveWindow(patch) {
  clearTimeout(dragging);
  dragging = setTimeout(() => setState(patch, { quiet: true }).then(paintFilterCount), 100);
}
function commitWindow(patch) {
  clearTimeout(dragging);
  const same = Object.entries(patch).every(([k, v]) => S.state[k] === v);
  if (same) paintControls(); // the live drag already loaded it: only the views, sort and count catch up
  return same ? Promise.resolve() : setState(patch);
}
function toggleCal(which, open) {
  const on = new Set(S.state.cal ? S.state.cal.split(',') : []);
  if (open) on.add(which);
  else on.delete(which);
  setState({ cal: CAL.filter((k) => on.has(k)).join(',') }, { quiet: true, noLoad: true });
}

let typing;
function build(main, ctx, target) {
  const slug = ctx.all ? null : ctx.project.slug;
  const s = S.state;
  const q = el('input', { id: 'board-q', type: 'search', maxlength: '200', autocomplete: 'off', spellcheck: 'false', placeholder: 'Search titles and descriptions', 'aria-keyshortcuts': 's Control+K Meta+K', 'aria-describedby': 'board-count' });
  q.value = s.q;
  q.addEventListener('input', () => {
    clearTimeout(typing);
    typing = setTimeout(() => setState({ q: q.value }, { quiet: true }).then(() => paintPresets()), 100);
  });
  q.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (q.value) {
        q.value = '';
        clearTimeout(typing);
        setState({ q: '' }, { quiet: true });
      } else q.blur();
    } else if (e.key === 'ArrowDown' || (e.key === 'Enter' && S.items.length)) {
      e.preventDefault();
      moveTo(0);
      if (e.key === 'Enter') openAt(0);
    }
  });
  const searchRow = el('div', { class: 'search-row' }, [
    el('label', { class: 'sr', for: 'board-q', text: 'Search' }),
    el('span', { class: 'prompt', 'aria-hidden': 'true', text: '>' }),
    q,
    el('span', { class: 'kbd-hint hide-m', 'aria-hidden': 'true' }, [el('kbd', { text: 's' })]),
  ]);
  const count = el('p', { class: 'count-line', id: 'board-count', 'aria-live': 'polite' });
  const presets = el('div', { class: 'chips presets', role: 'group', 'aria-label': 'Views' });
  const sorts = el('div', { class: 'chips sorts', role: 'group', 'aria-label': 'Sort' });
  const calOn = (k) => (s.cal || '').split(',').includes(k);
  const since = renderWindowControl(s.since, (v) => commitWindow({ since: v }), { label: 'created', name: 'Created within', id: 'board-since', calendar: calOn('since'), onInput: (v) => liveWindow({ since: v }), onCalendar: (o) => toggleCal('since', o) });
  const gained = renderWindowControl(s.window, (v) => commitWindow({ window: v }), { label: 'Δ votes over', name: 'Votes gained over', any: false, id: 'board-window', calendar: calOn('window'), onInput: (v) => liveWindow({ window: v }), onCalendar: (o) => toggleCal('window', o) });
  // Phones: views and sort fold into two selects, and the sliders move into the filters menu (CSS).
  const viewSel = el('select', { id: 'board-view', class: 'mini' });
  viewSel.addEventListener('change', () => applyPreset(viewSel.value ? PRESETS[Number(viewSel.value)][1] : {}));
  const sortSel = el('select', { id: 'board-sort', class: 'mini' }, SORTS.map(([k]) => el('option', { value: k, text: SHORT_SORT[k] })));
  sortSel.addEventListener('change', () => setState({ sort: sortSel.value }));
  const filters = el('div', { class: 'filters', id: 'board-filters' });
  const filterBtn = el('button', { type: 'button', class: 'btn small filters-toggle', 'aria-expanded': 'false', 'aria-controls': 'board-filters', on: { click: () => toggleFilters() } });
  const tabs = el('div', { class: 'tabs', role: 'group', 'aria-label': 'Show' });
  const results = el('div', { class: 'results', id: 'board-results' });
  const hint = el('div', { id: 'board-agent' });
  S.parts = { q, count, presets, sorts, since, gained, filters, filterBtn, tabs, results, hint, viewSel, sortSel };

  const head = el('div', { class: 'page-head' }, [
    el('h1', { text: slug ? 'Board' : 'Board: all projects' }),
    slug ? el('a', { class: 'btn primary', href: '#/' + encodeURIComponent(slug) + '/board/new', 'aria-keyshortcuts': 'n', text: '+ New roadmap item' }) : null,
    slug ? btn('Refresh public numbers', () => op('tally.run', { project: slug }).then((r) => report(r, 'Public numbers refreshed.')).then(() => ctx.go(itemHashless(Date.now().toString(36))))) : null,
  ]);
  S.root = el('div', { class: 'board' }, [
    head,
    el('p', { class: 'lede' }, [
      slug ? 'Community requests come from your public board. Promoting one adopts it: you give it a title and summary in your own words, and only those reach your README, GitHub and contributor briefs. Text marked ' : 'Every project’s requests and roadmap in one list. Text marked ',
      el('span', { class: 'pub', text: 'public' }),
      ' was written by a stranger.',
    ]),
    target === 'new' && slug ? newItemForm(ctx) : null,
    el('section', { class: 'panel toolbar', id: 'board-toolbar', 'aria-label': 'Search and sort' }, [
      searchRow,
      presets,
      el('div', { class: 'toolbar-row sorts-row' }, [sorts]),
      el('div', { class: 'toolbar-row compact' }, [
        el('label', { class: 'sr', for: 'board-view', text: 'View' }),
        viewSel,
        el('label', { class: 'sr', for: 'board-sort', text: 'Sort' }),
        sortSel,
        filterBtn,
      ]),
      el('div', { class: 'toolbar-row windows' }, [since, gained]),
      filters,
    ]),
    el('section', { class: 'panel', 'aria-label': 'Items' }, [tabs, count, results]),
    hint,
  ]);
  mount(main, S.root);
  paintControls();
}
const itemHashless = (r) => listHash() + (queryOf(S.state) ? '&' : '?') + 'r=' + r;

function toggleFilters(force) {
  const f = S.parts.filters;
  const open = force !== undefined ? force : !f.classList.contains('open');
  f.classList.toggle('open', open);
  $('board-toolbar').classList.toggle('filters-open', open);
  S.parts.filterBtn.setAttribute('aria-expanded', String(open));
}

function paintPresets() {
  const s = S.state;
  const on = PRESETS.findIndex(([, p]) => presetOn(s, p));
  S.parts.viewSel.replaceChildren(el('option', { value: '', text: on < 0 && !presetOn(s, {}) ? 'custom view' : 'all items' }), ...PRESETS.map(([name], i) => el('option', { value: String(i), text: name })));
  S.parts.viewSel.value = on < 0 ? '' : String(on);
  S.parts.presets.replaceChildren(
    el('span', { class: 'chips-label', 'aria-hidden': 'true', text: 'views' }),
    ...PRESETS.map(([name, p]) => {
      const on = presetOn(s, p);
      return el('button', { type: 'button', class: 'chip preset', 'aria-pressed': String(on), on: { click: () => applyPreset(on ? {} : p) } }, [name]);
    }),
  );
}
function applyPreset(p) {
  const keep = { q: S.state.q, project: S.state.project, includeArchived: S.state.includeArchived, cal: S.state.cal };
  S.state = { ...DEFAULTS, ...CLEARED, ...keep };
  setState(p);
}

function paintControls() {
  const s = S.state;
  const P = S.parts;
  paintPresets();
  P.sorts.replaceChildren(
    el('span', { class: 'chips-label', 'aria-hidden': 'true', text: 'sort' }),
    ...SORTS.map(([k, label]) => el('button', { type: 'button', class: 'chip', 'data-sort': k, 'aria-pressed': String(s.sort === k), on: { click: () => setState({ sort: k }) } }, [label])),
  );
  P.sortSel.value = s.sort;
  P.since.setValue(s.since);
  P.gained.setValue(s.window);
  P.since.setCalendar((s.cal || '').split(',').includes('since'));
  P.gained.setCalendar((s.cal || '').split(',').includes('window'));
  const n = paintFilterCount();
  const toggles = TOGGLES.map(([k, label]) => el('button', { type: 'button', class: 'chip', 'data-filter': k, 'aria-pressed': String(Boolean(s[k])), on: { click: () => setState({ [k]: !s[k] }) } }, [label]));
  const select = (id, label, value, options, onChange) => {
    const sel = el('select', { id, class: 'mini' }, options.map(([v, text]) => el('option', { value: String(v), text })));
    sel.value = String(value);
    sel.addEventListener('change', () => onChange(sel.value));
    return el('label', { class: 'mini-field', for: id }, [el('span', { text: label }), sel]);
  };
  const choices = CHOICES.map(([k, label, opts, fmt]) => select('bf-' + k, label, s[k] || '', [['', 'any'], ...opts.map((o) => [o, fmt(o)])], (v) => setState({ [k]: v ? Number(v) : 0 })));
  const origin = select('bf-origin', 'from', s.origin, [['', 'anywhere'], ['board', 'the board'], ['github', 'GitHub']], (v) => setState({ origin: v }));
  const scoped = [];
  if (S.scope === 'all') {
    const projects = S.ctx.projects.filter((p) => s.includeArchived || !p.archived_at);
    scoped.push(select('bf-project', 'project', s.project, [['', 'every project'], ...projects.map((p) => [p.slug, p.name])], (v) => setState({ project: v })));
    const arch = el('input', { type: 'checkbox', id: 'bf-archived' });
    arch.checked = s.includeArchived;
    arch.addEventListener('change', () => setState({ includeArchived: arch.checked }));
    scoped.push(el('label', { class: 'mini-field check', for: 'bf-archived' }, [arch, el('span', { text: 'include archived projects' })]));
  }
  const clear = n ? btn('clear filters', () => setState({ ...CLEARED, project: '', since: DEFAULTS.since, window: DEFAULTS.window }), 'ghost small') : null;
  P.labels = el('div', { class: 'chips', id: 'bf-labels', role: 'group', 'aria-label': 'Labels' });
  P.filters.replaceChildren(el('div', { class: 'chips' }, [el('span', { class: 'chips-label', 'aria-hidden': 'true', text: 'only' }), ...toggles]), P.labels, el('div', { class: 'row selects' }, [...choices, origin, ...scoped, clear]));
  paintLabelFilter();
}

/** The count on the phone's "filters" button, which includes the sliders it hides. */
function paintFilterCount() {
  const s = S.state;
  const n = filtersOn(s) + (s.project ? 1 : 0) + (s.since !== DEFAULTS.since ? 1 : 0) + (s.window !== DEFAULTS.window ? 1 : 0);
  S.parts.filterBtn.textContent = 'filters' + (n ? ' (' + n + ')' : '') + ' ▾';
  return n;
}

function paintTabs() {
  const f = S.facets || {};
  S.parts.tabs.replaceChildren(
    ...TABS.map(([k, label]) =>
      el('button', { type: 'button', class: 'tab', 'data-tab': k, 'aria-pressed': String(k === S.state.t), on: { click: () => setState({ t: k }) } }, [label, ' ', el('span', { class: 'n', text: String(f[k] ?? 0) })]),
    ),
  );
}

let inflight = null;
async function load(append) {
  const seq = ++S.seq;
  const input = inputOf(S.state, S.scope);
  // A newer search cancels the one in flight, so a stale answer never lands over a newer one.
  if (inflight) inflight.abort();
  const ctl = (inflight = new AbortController());
  // The histogram (the sliders' data): only with a fresh first page.
  const j = await op('items.search', { ...input, limit: PAGE, ...(append && S.next ? { cursor: S.next } : { histogram: true }) }, { signal: ctl.signal });
  if (inflight === ctl) inflight = null;
  if (j.status === 'aborted' || seq !== S.seq || !S.ctx.live()) return;
  if (j.status !== 'done') {
    S.parts.results.replaceChildren(el('p', { class: 'error-text', text: 'Could not search: ' + (j.error === 'invalid_input' ? 'that search is not valid.' : j.error) }));
    return;
  }
  const r = j.result;
  if (r.histogram) {
    S.parts.since.setData(r.histogram, 'created');
    S.parts.gained.setData(r.histogram, 'votes');
  }
  S.items = append ? S.items.concat(r.items) : r.items;
  Object.assign(S, { total: r.total, facets: r.facets, next: r.next, terms: r.terms });
  if (!append) S.sel = -1;
  paintTabs();
  paintCount();
  paintResults(append);
  if (!S.labels) paintLabelFilter();
  S.parts.hint.replaceChildren(agentHint(['items.search', 'items.get'], input) || '');
}

function paintCount() {
  const s = S.state;
  const n = S.total;
  const named = s.project && S.ctx.projects.find((p) => p.slug === s.project);
  const where = S.scope === 'all' ? (s.project ? ' on ' + (named ? named.name : s.project) : ' across every project') : '';
  const words = s.q.trim() ? n + (n === 1 ? ' match' : ' matches') + ' for “' + s.q.trim() + '”' : n + (n === 1 ? ' item' : ' items');
  S.parts.count.textContent = words + where + (S.items.length < n ? ' · showing ' + S.items.length : '');
}

// ─── The list: dense rows, sortable by the columns that are sorts ────────────────────────────
const COLS = [
  ['project', 'project', null],
  ['num', '#', null],
  ['title', 'title', null],
  ['votes', 'votes', 'votes'],
  ['interest', 'interest', 'interest'],
  ['gained', 'Δ', 'trending'],
  ['money', '$ pledged / goal', 'funded'],
  ['backers', 'backers', null],
  ['age', 'age', 'newest'],
  ['status', 'status', null],
];
const NUMERIC = new Set(['votes', 'interest', 'gained', 'money', 'backers', 'age']);

function paintResults(append) {
  const box = S.parts.results;
  if (!S.items.length) {
    box.replaceChildren(emptyView());
    return;
  }
  const cols = COLS.filter(([k]) => k !== 'project' || S.scope === 'all');
  const head = el(
    'tr',
    {},
    cols.map(([k, label, sort]) => {
      const cls = (NUMERIC.has(k) ? 'n ' : '') + (k === 'title' ? '' : 'col-m');
      if (!sort) return el('th', { class: cls, scope: 'col', text: label });
      const on = S.state.sort === sort;
      return el('th', { class: cls, scope: 'col', 'aria-sort': on ? 'descending' : 'none' }, [
        el('button', { type: 'button', class: 'th-sort', title: 'Sort by ' + SORTS.find(([x]) => x === sort)[1].toLowerCase(), on: { click: () => setState({ sort }) } }, [(k === 'gained' ? 'Δ' + windowLabel(S.state.window) : label) + (on ? ' ▾' : '')]),
      ]);
    }),
  );
  const rowsFrom = (from) => S.items.slice(from).map((it, i) => row(it, from + i, cols));
  const body = append && box.querySelector('tbody');
  if (body) body.append(...rowsFrom(body.children.length));
  else box.replaceChildren(el('div', { class: 'table-wrap' }, [el('table', { class: 'grid dense' }, [el('thead', {}, [head]), el('tbody', {}, rowsFrom(0))])]));
  const old = box.querySelector('.more');
  if (old) old.remove();
  if (S.next) box.appendChild(el('div', { class: 'more' }, [btn('Load more (' + S.items.length + ' of ' + S.total + ')', () => load(true))]));
}

function row(it, i, cols) {
  const { cents: money, note } = covered(it);
  const moneyText = it.goal_cents ? usd(money) + ' / ' + usd(it.goal_cents) : money ? usd(money) : '';
  const cells = {
    project: () => el('td', { class: 'col-m proj-cell', text: it.project_name }),
    num: () => el('td', { class: 'n num-id col-m', text: it.number ? '#' + it.number : '' }),
    title: () =>
      el('td', { class: 'title-cell' }, [
        el('button', { type: 'button', class: 'rowlink', on: { click: () => openAt(i) } }, [titleNode(it.title, S.terms)]),
        rowFlags(it),
        it.labels && it.labels.length ? el('div', { class: 'lbls' }, it.labels.map((l) => labelChip(l))) : null,
        // Why it matched, when the title doesn't show it: an excerpt of the description.
        it.match && it.match.snippet && !it.match.in.includes('title') ? el('div', { class: 'snippet' }, [titleNode(it.match.snippet, S.terms)]) : null,
        el('div', { class: 'meta-m' }, [metaLine(it, moneyText)]),
      ]),
    votes: () =>
      el('td', { class: 'n col-m' }, [
        String(it.votes),
        it.held_votes ? el('span', { class: 'dim small', text: ' +' + it.held_votes + ' held', title: it.held_votes + ' held for review: not counted' }) : null,
        it.agent_votes ? el('span', { class: 'dim small', text: ' +' + it.agent_votes + ' agents', title: it.agent_votes + ' from agents that declared themselves: counted apart (Settings, Voting)' }) : null,
      ]),
    interest: () => el('td', { class: 'n col-m', text: String(it.interest) }),
    gained: () => el('td', { class: 'n col-m' + (it.gained ? ' up' : ' dim'), text: it.gained ? '+' + it.gained : '·' }),
    money: () =>
      el('td', { class: 'n col-m' }, [
        moneyText ? el('span', { class: 'money-t', text: moneyText }) : el('span', { class: 'dim', text: '—' }),
        it.goal_cents ? el('div', { class: 'dim small' }, [asciiBar(money, it.goal_cents, 8), ' ' + it.percent + '%' + (note && ' incl. promises')]) : null,
      ]),
    backers: () => el('td', { class: 'n col-m', text: it.backers ? String(it.backers) : '·' }),
    age: () => el('td', { class: 'n col-m', title: day(it.created_at), text: short(it.created_at) }),
    status: () => el('td', { class: 'col-m' }, [el('span', { class: 'st', 'data-s': it.merged_into ? 'merged' : it.status, text: statusWord(it) })]),
  };
  const tr = el('tr', { class: 'clickable' + (it.hidden || it.merged_into ? ' dim' : ''), 'data-id': it.id }, cols.map(([k]) => cells[k]()));
  tr.addEventListener('click', (e) => {
    if (!e.target.closest('button, a')) openAt(i);
  });
  return tr;
}

/** '3 h ago' → '3h'; days → '12d'; months → '4mo'. The title attribute has the date. */
function short(iso) {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (!Number.isFinite(s)) return '';
  if (s < 3600) return Math.max(1, Math.floor(s / 60)) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  if (s < 86400 * 60) return Math.floor(s / 86400) + 'd';
  return Math.floor(s / (86400 * 30)) + 'mo';
}

/** The phone's second line: everything the hidden columns say. */
function metaLine(it, moneyText) {
  return [
    it.number ? '#' + it.number : null,
    S.scope === 'all' ? it.project_name : null,
    count(it.votes, 'vote'),
    it.gained ? '+' + it.gained + ' Δ' + windowLabel(S.state.window) : null,
    moneyText ? moneyText + (it.goal_cents ? ' (' + it.percent + '%)' : '') : null,
    short(it.created_at),
    statusWord(it),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Text with the search terms marked: each piece is a text node or a <mark> with textContent. */
function marked(text, terms) {
  const t = String(text);
  if (!terms || !terms.length) return [t];
  const re = new RegExp('(' + terms.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'gi');
  const out = [];
  let at = 0;
  for (const m of t.matchAll(re)) {
    if (!m[0]) continue;
    if (m.index > at) out.push(t.slice(at, m.index));
    out.push(el('mark', { text: m[0] }));
    at = m.index + m[0].length;
  }
  if (at < t.length) out.push(t.slice(at));
  return out;
}
/** A title or excerpt: the maintainer's words, a stranger's (marked public), or withheld. */
function titleNode(v, terms) {
  if (v == null) return el('span');
  if (typeof v === 'string') return el('span', {}, marked(v, terms));
  if (v.untrusted) return el('span', {}, [el('span', { class: 'pub', title: 'Written by the public', text: 'public' }), el('span', { class: 'stranger' }, marked(v.untrusted.text, terms))]);
  return textOf(v);
}

function rowFlags(it) {
  const f = it.flags || {};
  const b = [];
  if (f.suspect && f.suspect.length && !(it.title && it.title.withheld)) b.push(el('span', { class: 'pub suspect', text: 'suspect: ' + f.suspect.join(', ') }));
  if (f.held && f.held.length) b.push(el('span', { class: 'flag hot', text: 'held: ' + f.held.join(', ') }));
  if (f.flagged) b.push(el('span', { class: 'flag hot', text: 'reached the vote threshold' }));
  if (f.unadopted) b.push(el('span', { class: 'flag hot', text: 'not yet in your words' }));
  if (f.possibleDuplicate) b.push(el('span', { class: 'flag', text: 'possible duplicate' }));
  if (f.awaitingPayment) b.push(el('span', { class: 'flag hot', text: count(it.awaiting_payment, 'charge') + ' failed' }));
  if (it.origin === 'github') b.push(el('span', { class: 'flag', text: 'from GitHub' + (it.author ? ' · @' + plainText(it.author) : '') }));
  if (it.trust) b.push(trustBadge(it.trust));
  return b.length ? el('div', { class: 'flags' }, b.filter(Boolean)) : null;
}

function emptyView() {
  const s = S.state;
  if (s.q.trim() || filtersOn(s) || s.since !== 'any' || s.project) {
    return el('div', { class: 'empty' }, [
      el('p', { text: 'Nothing matches this view.' }),
      el('div', { class: 'row' }, [
        s.q.trim() ? btn('Clear the search', () => ((S.parts.q.value = ''), setState({ q: '' }))) : null,
        filtersOn(s) || s.since !== 'any' || s.project ? btn('Clear the filters', () => applyPreset({})) : null,
      ]),
    ]);
  }
  if (S.scope === 'all') return el('div', { class: 'empty' }, [el('p', { text: s.t === 'all' ? 'No requests or roadmap items on any project yet.' : 'Nothing here on any project.' })]);
  return emptyTab(s.t === 'all' ? 'community' : s.t, S.scope);
}

const statusWord = (it) => (it.merged_into ? 'merged' : it.archived_at ? 'archived' : it.hidden ? 'hidden' : it.status === 'staged' ? 'community' : it.status);

// ─── Moving through the list: j/k, Enter, and the drawer ──────────────────────────────────────
function moveTo(i) {
  if (!S.items.length) return;
  S.sel = Math.max(0, Math.min(S.items.length - 1, i));
  const id = S.items[S.sel].id;
  for (const tr of document.querySelectorAll('#board-results tr[data-id]')) tr.classList.toggle('selected', tr.dataset.id === id);
  const b = document.querySelector('#board-results tr[data-id="' + CSS.escape(id) + '"] .rowlink');
  if (b) b.focus();
}
function openAt(i) {
  const it = S.items[i];
  if (!it) return;
  S.sel = i;
  S.ctx.go(itemHash(it.id));
}

export function key(e) {
  if (!S.ctx) return;
  if ((e.key === 'j' || e.key === 'k') && S.items.length && $('drawer').hidden) {
    e.preventDefault();
    moveTo(S.sel < 0 ? 0 : S.sel + (e.key === 'j' ? 1 : -1));
  } else if (e.key === 's' && $('drawer').hidden && focusSearch()) e.preventDefault();
}

let returnFocus = null;
export function closeDrawer(silent) {
  const d = $('drawer');
  const wasOpen = !d.hidden;
  d.hidden = true;
  $('scrim').hidden = true;
  d.textContent = '';
  if (silent || !wasOpen || !S.ctx) return;
  S.ctx.go(listHash());
  const id = returnFocus;
  setTimeout(() => {
    const row = id && document.querySelector('tr[data-id="' + CSS.escape(id) + '"] .rowlink');
    // Back to the row it was opened from, unless the person is somewhere else already (the search, the switcher).
    if (row && document.activeElement === document.body) row.focus();
  }, 60);
}

/** Lane C's state: cleaning flags, quiet holds, the vote threshold, and whether the words are vetted. */
function flags(it) {
  const b = [];
  if (it.suspect && it.suspect.length && !(it.title && it.title.withheld)) b.push(el('span', { class: 'pub suspect', text: 'suspect: ' + it.suspect.join(', ') }));
  if (it.held_reasons && it.held_reasons.length) b.push(el('span', { class: 'flag hot', text: 'held: ' + it.held_reasons.join(', ') }));
  if (it.flagged_at && it.status === 'staged') b.push(el('span', { class: 'flag hot', text: 'reached the vote threshold' }));
  if (it.source === 'visitor' && it.status === 'roadmap' && !it.vetted) b.push(el('span', { class: 'flag hot', text: 'not yet in your words' }));
  if (it.source === 'visitor' && it.vetted) b.push(el('span', { class: 'flag', text: 'adopted' }));
  if (it.related && it.related.some((r) => r.kind === 'duplicate')) b.push(el('span', { class: 'flag', text: 'possible duplicate' }));
  if (Number(it.awaiting_payment)) b.push(el('span', { class: 'flag hot', text: count(it.awaiting_payment, 'charge') + ' failed' }));
  return b.length ? el('div', {}, b) : null;
}

/**
 * The item's labels, editable: × takes one off, "+ label" puts one on (or makes a new one first),
 * and a suggestion (Jev with the maintainer's key, else shared words) waits for a click to apply.
 */
function labelsBox(it) {
  const id = it.id;
  const on = it.labels || [];
  const done = (text) => (j) => refresh(id)(report(j, text));
  const chips = on.map((l) =>
    labelChip(l, [el('button', { type: 'button', class: 'x', 'aria-label': 'Take the label ' + plainText(l.name) + ' off', title: 'Take it off', on: { click: () => op('items.unlabel', { id, label: [plainText(l.name)] }).then(done('Label taken off.')) } }, ['×'])]),
  );
  const form = el('div');
  const suggestion = el('div', { class: 'suggest-line', id: 'drawer-label-suggestion' });
  const add = btn('+ label', () => openAdd(), 'ghost small', { id: 'drawer-add-label', 'aria-expanded': 'false' });
  async function openAdd() {
    if (form.childElementCount) return (form.replaceChildren(), add.setAttribute('aria-expanded', 'false'));
    add.setAttribute('aria-expanded', 'true');
    const all = result(await op('labels.list', { project: it.project }), { labels: [], palette: [] });
    const have = new Set(on.map((l) => plainText(l.name).toLowerCase()));
    const free = all.labels.filter((l) => !have.has(plainText(l.name).toLowerCase()));
    const pick = el('select', { id: 'f-label', class: 'mini' }, free.map((l) => el('option', { value: plainText(l.name), text: plainText(l.name) })));
    const name = el('input', { id: 'f-label-name', maxlength: '50', autocomplete: 'off', placeholder: 'docs' });
    const colour = el('select', { id: 'f-label-colour', class: 'mini' }, all.palette.map((c) => el('option', { value: c, text: c })));
    colour.value = 'blue';
    const make = el('form', { class: 'inline-form' }, [
      el('div', { class: 'row' }, [
        el('label', { class: 'mini-field', for: 'f-label-name' }, [el('span', { text: 'new label' }), name]),
        el('label', { class: 'mini-field', for: 'f-label-colour' }, [el('span', { text: 'colour' }), colour]),
        el('button', { type: 'submit', class: 'btn small', text: 'Make it and add' }),
      ]),
    ]);
    make.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!name.value.trim()) return name.focus();
      const j = await op('labels.create', { project: it.project, name: name.value.trim(), color: colour.value });
      if (j.status !== 'done') return report(j);
      op('items.label', { id, label: [j.result.label.name] }).then(done('Label made and added.'));
    });
    form.replaceChildren(
      free.length
        ? el('div', { class: 'row inline-form' }, [el('label', { class: 'mini-field', for: 'f-label' }, [el('span', { text: 'label' }), pick]), btn('Add', () => op('items.label', { id, label: [pick.value] }).then(done('Label added.')), 'small primary', { id: 'f-label-add' })])
        : el('p', { class: 'dim small', text: all.labels.length ? 'It has every label already.' : 'No labels on this project yet: make the first one below.' }),
      make,
    );
  }
  // Only for an item with no labels yet: that's when a suggestion helps.
  if (!on.length)
    op('labels.suggest', { id }).then((j) => {
      const s = result(j, { suggestion: null }).suggestion;
      if (!s) return;
      suggestion.replaceChildren(
        'Suggested: ',
        labelChip(s.label),
        el('span', { class: 'dim', text: ' ' + (s.via === 'jev' ? 'Jev, ' + Number(s.confidence).toFixed(2) : s.why) + ' ' }),
        btn('apply', () => op('items.label', { id, label: [plainText(s.label.name)] }).then(done('Label applied.')), 'ghost small', { id: 'drawer-apply-suggestion' }),
      );
    });
  return el('div', { class: 'drawer-labels' }, [el('div', { class: 'lbls' }, [el('span', { class: 'dim small', text: 'labels: ' }), ...chips, add]), form, suggestion]);
}

function emptyTab(tab, slug) {
  const pub = el('a', { href: '/p/' + encodeURIComponent(slug), target: '_blank', rel: 'noopener', text: '/p/' + slug });
  const add = el('a', { href: '#/' + encodeURIComponent(slug) + '/board/new?t=roadmap', text: 'Add a roadmap item' });
  const lines = {
    community: [el('p', {}, ['No community requests yet. Visitors suggest features on your public board, ', pub, ', and they land here.'])],
    roadmap: [el('p', {}, ['Nothing on the roadmap yet. ', add, ', or promote a community request.'])],
    funding: ['Nothing is open for pledges. Open a roadmap item and choose “Accept and set a price” to take pledges for it.'],
    done: ['Shipped, declined and expired items land here.'],
    hidden: ['Hidden, merged and archived items land here. Open one to bring it back.'],
  }[tab];
  const ops = { community: ['requests.submit'], roadmap: ['items.create'], funding: ['items.accept'], done: ['items.ship'], hidden: ['items.unhide'] }[tab];
  return empty(lines, ops, { project: slug });
}

function newItemForm(ctx) {
  const slug = ctx.project.slug;
  const back = '#/' + encodeURIComponent(slug) + '/board?t=roadmap';
  const title = el('input', { id: 'ni-title', name: 'title', maxlength: '140', required: true, autocomplete: 'off', placeholder: 'Export to EPUB' });
  const body = el('textarea', { id: 'ni-body', name: 'body', rows: '4', maxlength: '4000', placeholder: 'What it is and why. Public, in your words.' });
  const form = el('form', { class: 'form', autocomplete: 'off' }, [
    el('div', { class: 'field' }, [el('label', { class: 'label', for: 'ni-title', text: 'Title' }), title]),
    el('div', { class: 'field' }, [el('label', { class: 'label', for: 'ni-body', text: 'Description (optional)' }), body]),
    el('div', { class: 'row' }, [el('button', { type: 'submit', class: 'btn primary', text: 'Add to the roadmap' }), el('a', { class: 'btn ghost', href: back, text: 'Cancel' })]),
  ]);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!title.value.trim()) return title.focus();
    const j = await op('items.create', { project: slug, title: title.value.trim(), body: body.value.trim() || undefined });
    report(j, 'Added to the roadmap. It is public now; price it when you are ready.');
    if (j.status !== 'failed') ctx.go(back);
  });
  if (pending.focusTitle) queueMicrotask(() => title.focus()); // the n key asks to type; a click doesn't
  pending.focusTitle = false;
  return panel('New roadmap item', [form, agentHint(['items.create'], { project: slug })], { id: 'new-item' });
}

// ─── The drawer ───────────────────────────────────────────────────────────────────────────────
async function openDrawer(id) {
  const d = $('drawer');
  S.sel = S.items.findIndex((x) => x.id === id);
  for (const tr of document.querySelectorAll('tr[data-id]')) tr.classList.toggle('selected', tr.dataset.id === id);
  returnFocus = id;
  d.style.top = $('top').getBoundingClientRect().bottom + 'px'; // under the bar, wherever a banner above has put it
  d.hidden = false;
  $('scrim').hidden = false;
  d.replaceChildren(el('p', { class: 'muted', text: 'Loading…' }));
  const j = await op('items.get', { id });
  if (d.hidden || returnFocus !== id) return;
  if (j.status !== 'done') {
    d.replaceChildren(drawerTop(), el('p', { class: 'error-text', text: j.error === 'feature_not_found' ? 'That item does not exist (any more).' : 'Could not load it: ' + j.error }));
    return;
  }
  const it = j.result.item;
  const moneyLine = it.goal_cents
    ? el('p', {}, [asciiBar(covered(it).cents, it.goal_cents, 20), ' ', el('span', { class: 'money-t', text: usd(covered(it).cents) + ' of ' + usd(it.goal_cents) + covered(it).note }), el('span', { class: 'dim', text: (it.backers ? ' from ' + count(it.backers, 'backer') : '') + (it.deadline_at ? ', closes ' + day(it.deadline_at) : '') })])
    : null;
  const h = el('h2', { class: 'title', id: 'drawer-h', tabindex: '-1' }, [it.number ? el('span', { class: 'dim', text: '#' + it.number + ' ' }) : null, textOf(it.title)]);
  d.setAttribute('aria-labelledby', 'drawer-h');
  mount(
    d,
    drawerTop(),
    el('div', { class: 'row' }, [el('span', { class: 'st', 'data-s': it.merged_into ? 'merged' : it.status, text: statusWord(it) }), el('span', { class: 'dim small', text: (it.source === 'visitor' ? 'requested by a visitor' : 'yours') + ', ' + day(it.created_at) + ' · ' + count(it.votes_now, 'vote') + (it.held_now ? ' (+' + it.held_now + ' held)' : '') + (it.agent_votes ? ' · +' + it.agent_votes + ' from agents' : '') + (it.agent_name ? ' · asked by an agent' : '') + ' · ' + count((it.comments || []).length, 'comment') })]),
    h,
    flags(it),
    labelsBox(it),
    it.body ? el('div', { class: 'body' }, [textOf(it.body)]) : el('p', { class: 'dim', text: 'No description.' }),
    moneyLine,
    it.ship_url ? el('p', { class: 'small' }, ['Released: ', el('a', { href: it.ship_url, rel: 'noopener nofollow', target: '_blank', text: it.ship_url })]) : null,
    it.thanks_url ? el('p', { class: 'small', id: 'drawer-thanks' }, ['Thank the builder: ', el('a', { href: it.thanks_url, rel: 'noopener noreferrer nofollow', target: '_blank', text: it.thanks_url }), el('span', { class: 'dim', text: it.status === 'shipped' ? ' · on the public board' : ' · shown once the undo window ends' })]) : null,
    it.builder_share ? el('p', { class: 'small', id: 'drawer-share', text: shareText(it) }) : null,
    it.github && it.github.issue
      ? el('p', { class: 'small', id: 'drawer-github' }, [
          'On GitHub: ',
          el('a', { href: it.github.issue.url, rel: 'noopener', target: '_blank', text: it.github.repo + '#' + it.github.issue.number + ' ↗' }),
          el('span', { class: 'dim', text: ' · ' + (it.github.issue.direction === 'published' ? 'opened from the board' : 'labelled on GitHub') + ' · ' + it.github.issue.state + (it.github.issue.labelled ? '' : ' · unlabelled') + (it.github.issue.plusOnes ? ' · 👍 ' + it.github.issue.plusOnes + ' on GitHub' : '') }),
          it.github.issue.author ? el('span', { class: 'dim', text: ' · opened by @' + plainText(it.github.issue.author) + ' ' }) : null,
          trustBadge(it.github.trust),
        ])
      : null,
    it.github && it.github.trust && it.github.trust.why ? el('p', { class: 'small muted', id: 'drawer-trust-why', text: it.github.trust.denounced ? 'Denounced in your VOUCHED.td' + (it.github.trust.denounced.reason ? ': ' + it.github.trust.denounced.reason : '') + '. Held in triage; nothing else changes.' : it.github.trust.why }) : null,
    it.github && it.github.issue && it.github.issue.author ? el('details', { class: 'agent vouch-details' }, [el('summary', { text: 'vouch or denounce @' + plainText(it.github.issue.author) }), vouchBox(it.project, plainText(it.github.issue.author))]) : null,
    it.original
      ? el('details', {}, [el('summary', { text: 'The requester’s own words' }), el('p', { class: 'muted small', text: 'Kept for reference; never shown on your README, GitHub or briefs.' }), el('p', {}, [textOf(it.original.title || it.original)]), it.original.body ? el('div', { class: 'body' }, [textOf(it.original.body)]) : null])
      : null,
    panel('Actions', [actionsFor(it)]),
    related(it),
    it.github && it.github.sync ? linkedPulls(it) : null,
    ['roadmap', 'accepted', 'shipping', 'shipped'].includes(it.status) && !it.merged_into ? claimsPanel(it) : null,
    comments(it),
    it.decisions && it.decisions.length ? el('details', { class: 'agent' }, [el('summary', { text: 'History (' + it.decisions.length + ')' }), el('ul', { class: 'list small' }, it.decisions.map((x) => el('li', { text: day(x.created_at) + '  ' + x.action.replace(/_/g, ' ') + ' by ' + (x.actor === 'triage' ? 'your agent' : x.actor === 'maintainer' ? 'you' : x.actor) })))]) : null,
    agentHint(['items.get', 'items.update', 'items.promote', 'items.accept', 'items.ship', 'items.label', 'labels.suggest', ...(it.github && it.github.sync ? ['items.publishIssue', 'github.confirmPublish'] : [])], { id: it.id }),
  );
  h.focus();
}

/** The builder's share in one line: what is promised, owed and paid, and any question waiting. */
function shareText(it) {
  const s = it.builder_share;
  const waiting = s.questions.filter((q) => !q.decision).map((q) => '@' + q.by);
  return [
    'Builder’s share: ' + s.percent + '%, reviewer @' + s.reviewer,
    s.owed_to ? '@' + s.owed_to + (s.owed_cents === null ? ' is owed it when this ships' : ' is owed ' + usd(s.owed_cents) + ' before card fees') : null,
    s.paid ? 'you recorded ' + usd(s.paid.cents) + ' paid' + (s.paid.confirmed ? ', confirmed' : '') : null,
    waiting.length ? waiting.join(', ') + ' asked the reviewer to decide' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

function drawerTop() {
  return el('div', { class: 'drawer-top' }, [el('span', { class: 'grow small', text: 'item' }), el('button', { type: 'button', class: 'btn ghost small', 'aria-label': 'Close the item panel', on: { click: () => closeDrawer() } }, ['esc ✕'])]);
}

const refresh = (id) => (j) => {
  if (j.status !== 'failed') S.ctx.go(itemHash(id, Date.now().toString(36))); // a new address: the badge is read again with it
  return j;
};

/** A small form under the actions, for an action that needs input. */
function inlineForm(anchor, fields, submitLabel, onSubmit, cls) {
  const old = anchor.querySelector('.inline-form');
  if (old) old.remove();
  const inputs = fields.map((f) => {
    const i = f.area ? el('textarea', { name: f.name, rows: '3', maxlength: f.max, required: f.required, id: 'f-' + f.name }) : el('input', { name: f.name, id: 'f-' + f.name, type: f.type || 'text', maxlength: f.max, required: f.required, min: f.min, step: f.step, inputmode: f.type === 'number' ? 'numeric' : undefined });
    if (f.prefill) i.value = f.prefill;
    return i;
  });
  const form = el('form', { class: 'inline-form' }, [
    ...fields.map((f, n) => el('div', { class: 'field' }, [el('label', { class: 'label', for: 'f-' + f.name, text: f.label }), inputs[n], f.help ? el('span', { class: 'help', text: f.help }) : null])),
    el('div', { class: 'row' }, [el('button', { type: 'submit', class: 'btn ' + (cls || 'primary'), text: submitLabel }), btn('Cancel', () => form.remove(), 'ghost')]),
  ]);
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    onSubmit(Object.fromEntries(inputs.map((i) => [i.name, i.value.trim()])));
  });
  anchor.appendChild(form);
}

function actionsFor(it) {
  const id = it.id;
  const box = el('div');
  const row = el('div', { class: 'actions' });
  const add = (label, fn, cls) => row.appendChild(btn(label, fn, cls));
  const done = (text) => (j) => refresh(id)(report(j, text));
  const adopt = [
    { name: 'title', label: 'Title, in your words', max: '140', required: true, prefill: it.vetted ? plainText(it.title) : '' },
    { name: 'summary', label: 'Summary, in your words', max: '600', required: true, area: true, help: 'Only your words reach the README card, GitHub and briefs.' },
  ];
  const decline = () => inlineForm(box, [{ name: 'reason', label: 'Reason (shown publicly)', max: '1000' }], 'Decline (passkey)', (v) => op('items.decline', { id, reason: v.reason || undefined }).then(done()), 'danger');
  const pledged = Number(it.pledged_cents) > 0;

  if (it.archived_at) add('Restore', () => op('items.restore', { id }).then(done('Restored.')));
  if (it.status === 'staged') add('Promote to the roadmap…', () => inlineForm(box, adopt, 'Promote', (v) => op('items.promote', { id, title: v.title, summary: v.summary }).then(done('Promoted, in your words.'))), 'primary');
  if (it.status === 'roadmap' && !it.vetted) add('Adopt…', () => inlineForm(box, adopt, 'Adopt', (v) => op('items.adopt', { id, title: v.title, summary: v.summary }).then(done('Adopted.'))), 'primary');
  if (it.status === 'roadmap') {
    if (it.vetted) {
      add(
        'Accept and set a price…',
        () =>
          inlineForm(
            box,
            [
              { name: 'goal', label: 'Price in dollars', type: 'number', min: '1', step: '1', required: true, help: 'Funders pledge toward it; nobody is charged until you ship.' },
              { name: 'days', label: 'Days until the deadline (optional)', type: 'number', min: '1', step: '1' },
            ],
            'Propose (passkey)',
            (v) => op('items.accept', { id, goalUsd: Number(v.goal), days: v.days ? Number(v.days) : undefined }).then(done()),
          ),
        'primary',
      );
      add('Edit…', () => inlineForm(box, [{ name: 'title', label: 'Title', max: '140', prefill: plainText(it.title), required: true }, { name: 'body', label: 'Description', area: true, max: '4000', prefill: plainText(it.body) }], 'Save', (v) => op('items.update', { id, title: v.title, body: v.body || undefined }).then(done('Saved.'))));
    }
    if (it.source === 'visitor') add('Back to community', () => op('items.unpromote', { id }).then(done('Moved back to the community list.')));
    add('Decline…', decline, 'danger');
  }
  if (it.status === 'accepted') {
    add('Mark shipped…', () => inlineForm(box, [{ name: 'url', label: 'Public release link (https)', type: 'url', required: true, help: 'Pledges are charged after the undo window.' }], 'Propose ship (passkey)', (v) => op('items.ship', { id, url: v.url }).then(done())), 'primary');
    add('Extend the deadline…', () => inlineForm(box, [{ name: 'days', label: 'Extra days', type: 'number', min: '1', step: '1', required: true }], 'Propose (passkey)', (v) => op('items.extend', { id, days: Number(v.days) }).then(done())));
    add('Edit terms…', () => inlineForm(box, [{ name: 'title', label: 'Title', max: '140', prefill: plainText(it.title), required: true }, { name: 'body', label: 'Description', area: true, max: '4000', prefill: plainText(it.body) }], 'Propose (passkey)', (v) => op('items.editAccepted', { id, title: v.title, body: v.body || undefined }).then(done())));
    add('Decline…', decline, 'danger');
  }
  const share = it.builder_share;
  if (['roadmap', 'accepted'].includes(it.status) && it.vetted) {
    add(share ? 'Change the builder’s share…' : 'Offer a builder’s share…', () =>
      inlineForm(
        box,
        [
          { name: 'percent', label: 'Percent of what is collected', type: 'number', min: '0', step: '1', required: true, prefill: share ? String(share.percent) : '', help: 'Owed to whoever claims it and gets their pull request merged, after card fees and refunds. You pay them yourself. 0 takes it off. It can’t change once someone claims it.' },
          { name: 'reviewer', label: 'Outside reviewer (GitHub username)', max: '40', prefill: share ? share.reviewer : '', help: 'They decide, in public, if a builder says you shipped without them. Someone outside the project; ask them first.' },
        ],
        'Propose (passkey)',
        (v) => op('items.builderShare', { id, percent: Number(v.percent), reviewer: v.reviewer || undefined }).then(done()),
      ),
    );
  }
  if (it.status === 'shipped' && share && share.owed_to) {
    add('Record paying the builder…', () =>
      inlineForm(box, [{ name: 'paid', label: 'Total paid to @' + share.owed_to + ', in dollars', type: 'number', min: '0.01', step: '0.01', required: true, help: 'Send the money first: Upfund only records it, and shows it in public beside what is owed.' }], 'Propose (passkey)', (v) => op('items.builderPaid', { id, paidUsd: Number(v.paid) }).then(done())),
    );
  }
  if (it.status === 'shipping') add('Undo ship', () => op('items.undoShip', { id }).then(done('Ship taken back; nobody is charged.')), 'danger');
  if (it.status === 'shipped' || Number(it.awaiting_payment)) add('Retry charges', () => op('items.retryCharges', { id }).then(done()));
  if (it.status === 'shipping' || it.status === 'shipped') {
    // The contributor's own Sponsors or Ko-fi page. A link out only; it waits for the passkey because it sends people with money in mind.
    add(it.thanks_url ? 'Change the thank-the-builder link…' : 'Add a thank-the-builder link…', () =>
      inlineForm(
        box,
        [{ name: 'url', label: 'The builder’s own page (https)', type: 'url', max: '300', prefill: it.thanks_url || '', help: 'Their GitHub Sponsors, Ko-fi, Open Collective or similar page. Upfund only links out; it never touches that money. Leave empty to take the link off.' }],
        'Propose (passkey)',
        (v) => op('items.thankLink', { id, url: v.url }).then(done()),
      ),
    );
  }
  if (['staged', 'roadmap'].includes(it.status) && !it.merged_into) {
    // Merge targets: every open item on this item's project, read when asked (the list may be one page of a search).
    const merge = btn('Merge into…', async () => {
      const old = box.querySelector('.inline-form');
      if (old) old.remove();
      const all = result(await op('items.list', { project: it.project, limit: 500 }), { items: [] }).items;
      const targets = all.filter((x) => x.id !== id && ['staged', 'roadmap', 'accepted'].includes(x.status) && !x.hidden && !x.merged_into);
      if (!targets.length) return box.appendChild(el('p', { class: 'inline-form dim small', text: 'Nothing else on this project to merge it into.' }));
      const sel = el('select', { id: 'f-merge' }, targets.map((x) => el('option', { value: x.id, text: (x.number ? '#' + x.number + ' ' : '') + (plainText(x.title) || x.id) })));
      const form = el('form', { class: 'inline-form' }, [
        el('div', { class: 'field' }, [el('label', { class: 'label', for: 'f-merge', text: 'Merge this duplicate into' }), sel, el('span', { class: 'help', text: 'Its votes carry over; this one closes.' })]),
        el('div', { class: 'row' }, [el('button', { type: 'submit', class: 'btn primary', text: 'Merge' }), btn('Cancel', () => form.remove(), 'ghost')]),
      ]);
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        op('items.merge', { id, into: sel.value }).then(done('Merged.'));
      });
      box.appendChild(form);
      sel.focus();
    });
    if (pledged) {
      merge.disabled = true;
      merge.title = 'Priced items with pledges are never merged: decline instead.';
    }
    row.appendChild(merge);
  }
  // GitHub (issue sync): a private repo's issue waits for the maintainer's confirm (L8); an adopted
  // item can become an issue, in the maintainer's words only.
  const gh = it.github || {};
  if ((it.held_reasons || []).includes('private_repo'))
    add('Publish on the board…', () => {
      const old = box.querySelector('.inline-form');
      if (old) old.remove();
      const form = el('div', { class: 'inline-form note alert' }, [
        el('p', { text: 'This issue is from the PRIVATE repo ' + (gh.repo || '') + '. Publishing it puts its title and text on your public board.' }),
        el('div', { class: 'row' }, [btn('Publish it', () => op('github.confirmPublish', { id }).then(done('On the board.')), 'primary'), btn('Cancel', () => form.remove(), 'ghost')]),
      ]);
      box.appendChild(form);
    }, 'primary');
  if (gh.sync && !gh.issue && it.vetted && !it.hidden && !(it.held_reasons || []).length && ['staged', 'roadmap', 'accepted'].includes(it.status))
    add('Open a GitHub issue', () => op('items.publishIssue', { id }).then(done('Opened on GitHub.')));
  row.appendChild(it.hidden ? btn('Unhide', () => op('items.unhide', { id }).then(done('Visible again.'))) : btn('Hide', () => op('items.hide', { id }).then(done('Hidden from the public board.')), 'ghost'));
  box.prepend(row);
  box.appendChild(el('p', { class: 'muted small', text: 'Actions marked passkey wait for your approval with your passkey; money never moves without it.' }));
  return box;
}

function related(it) {
  const links = it.related || [];
  const box = el('div');
  const open = ['staged', 'roadmap'].includes(it.status) && !Number(it.pledged_cents);
  const list = el(
    'ul',
    { class: 'list' },
    links.map((r) => {
      const shown = { score: Number(r.score), tier: String(r.tier) };
      return el('li', {}, [
        el('div', {}, [
          el('span', { class: 'dim small', text: r.kind === 'duplicate' ? 'possible duplicate: ' : 'possibly related: ' }),
          el('a', { href: itemHash(r.id) }, [r.number ? '#' + r.number + ' ' : '', textOf(r.title)]),
          el('span', { class: 'dim small', text: '  ' + r.tier + ' ' + shown.score.toFixed(2) }),
        ]),
        el('div', { class: 'actions' }, [
          r.kind === 'duplicate' && open ? btn('Merge into it', () => op('items.merge', { id: it.id, into: r.id, shown }).then((j) => refresh(it.id)(report(j, 'Merged.'))), 'small') : null,
          btn('Not the same', () => op('items.keepSeparate', { id: it.id, other: r.id, shown }).then((j) => refresh(it.id)(report(j, 'Kept separate.'))), 'ghost small'),
        ]),
      ]);
    }),
  );
  const judged = el('div');
  box.append(
    links.length ? list : el('p', { class: 'dim small', text: 'No related requests found.' }),
    el('div', { class: 'actions' }, [
      btn(
        'Ask the judge for duplicates',
        () =>
          op('items.related', { id: it.id, judge: true }).then((r) => {
            const found = result(r, { related: [] }).related;
            judged.replaceChildren(found.length ? el('ul', { class: 'list small' }, found.map((l) => el('li', {}, [l.kind + ': ', textOf(l.title), el('span', { class: 'dim', text: '  ' + l.tier + ' ' + Number(l.score).toFixed(2) })]))) : el('p', { class: 'dim small', text: 'The judge found nothing.' }));
          }),
        'small',
      ),
    ]),
    judged,
  );
  return panel('Related requests', [box], { count: links.length || undefined });
}

/** Pull requests that close this item's issue, with your verdict on each (filled in once read). */
function linkedPulls(it) {
  const box = el('div', {}, [el('p', { class: 'dim small', text: 'Looking for pull requests…' })]);
  op('github.pulls', { project: it.project }).then((j) => {
    const all = result(j, { pulls: [] }).pulls;
    const mine = all.filter((p) => p.linkedItemId === it.id);
    box.replaceChildren(
      mine.length
        ? el(
            'ul',
            { class: 'list' },
            mine.map((p) =>
              el('li', { 'data-pull': String(p.number) }, [
                el('div', {}, [
                  el('a', { href: p.url, target: '_blank', rel: 'noopener', text: '#' + p.number + ' ↗ ' }),
                  textOf(p.title),
                  el('span', { class: 'dim small', text: (p.duplicates.length ? ' · possible duplicate of ' + p.duplicates.map((d) => '#' + d.number).join(', ') : '') + (p.held.length ? ' · held: ' + p.held.join(', ') : '') }),
                ]),
                p.flagged ? verdictBox(it.project, p, all, () => S.ctx.go(itemHash(it.id, Date.now().toString(36)))) : null,
              ]),
            ),
          )
        : el('p', { class: 'dim small', text: 'No open pull request closes this item’s issue.' }),
    );
  });
  return panel('Pull requests', [box]);
}

/** Who is building it: assign, give more time, release; and a vouch to consider once their work is merged. */
function claimsPanel(it) {
  const box = el('div', { id: 'drawer-claims' }, [el('p', { class: 'dim small', text: 'Looking for claims…' })]);
  const again = refresh(it.id);
  op('claims.list', { project: it.project, item: it.id }).then((j) => {
    const { claims: live, room } = result(j, { claims: [], room: false });
    const row = (c) =>
      el('li', { 'data-claim': c.login }, [
        el('div', {}, [
          el('a', { href: 'https://github.com/' + encodeURIComponent(c.login), target: '_blank', rel: 'noopener', text: '@' + c.login }),
          el('span', { class: 'dim', text: c.state === 'built' ? ' built it' : ' is building it, until ' + day(c.expiresAt) }),
          c.pull && c.pull.url ? el('span', {}, [' · ', el('a', { href: c.pull.url, target: '_blank', rel: 'noopener', text: (c.pull.draft ? 'draft ' : '') + '#' + c.pull.number + ' ↗' })]) : null,
        ]),
        el('div', { class: 'row' }, [
          c.state === 'active' ? btn('+7 days', async () => again(report(await op('claims.extend', { id: c.id, days: 7 }), 'Extended.')), 'small') : null,
          btn(c.state === 'built' ? 'Take the credit off' : 'Release', async () => again(report(await op('claims.release', { id: c.id }), 'Released.')), 'ghost small'),
        ]),
        c.suggestVouch ? el('details', { class: 'agent vouch-details' }, [el('summary', { text: 'their work was merged: vouch for @' + c.login + '?' }), vouchBox(it.project, c.login, { reason: c.suggestVouch.reason })]) : null,
      ]);
    const assign = () => inlineForm(box, [{ name: 'login', label: 'GitHub username', max: '40', required: true, help: 'The board shows them as building it. If its issue is synced, Upfund says so there.' }], 'Assign', async (v) => again(report(await op('claims.create', { id: it.id, login: v.login }), 'Assigned.')));
    mount(box, live.length ? el('ul', { class: 'list' }, live.map(row)) : el('p', { class: 'dim small', text: 'Nobody has claimed this.' }), room ? el('div', { class: 'row' }, [btn('Assign someone', assign, 'small', { id: 'claim-assign' })]) : null);
  });
  return panel('Being built', [box]);
}

function comments(it) {
  const cs = it.comments || [];
  if (!cs.length) return panel('Comments', [el('p', { class: 'dim small', text: 'No comments yet. Visitors comment on the item’s public page.' })]);
  return panel(
    'Comments',
    [
      el(
        'ul',
        { class: 'list' },
        cs.map((c) =>
          el('li', {}, [
            el('div', { class: 'meta' }, [el('span', {}, [textOf(c.author)]), el('span', { text: day(c.created_at) }), el('span', { text: c.status })]),
            el('div', { class: 'body' }, [textOf(c.body)]),
            c.status === 'hidden'
              ? btn('Unhide', () => op('comments.unhide', { id: c.id }).then((r) => refresh(it.id)(report(r, 'Comment visible.'))), 'small')
              : c.status === 'visible'
                ? btn('Hide', () => op('comments.hide', { id: c.id }).then((r) => refresh(it.id)(report(r, 'Comment hidden.'))), 'ghost small')
                : null,
          ]),
        ),
      ),
    ],
    { count: cs.length },
  );
}

