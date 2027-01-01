// Activity: one timeline of what happened on this project. The decision log (who hid, promoted,
// merged or flagged what) and the operation log (every write through Upfund, by you or your
// agent, and how it ended), merged and filterable by who acted.
import { agentHint, day, el, empty, mount, op, OPS, panel, result, time } from './lib.js';

const ACTIONS = {
  release: 'released held items',
  reject: 'rejected held items',
  hide: 'hid a request',
  unhide: 'unhid a request',
  promote: 'promoted a request to the roadmap',
  unpromote: 'moved a request back to the community list',
  review: 'adopted a request in their own words',
  flag: 'flagged a request for review (vote threshold)',
  merge: 'merged a duplicate',
  keep_separate: 'kept two requests separate',
  not_duplicate: 'said their request is different from a suggestion',
  archive: 'archived a quiet item',
  restore: 'restored an archived item',
};
const OUTCOMES = {
  done: '',
  'done (approved)': 'approved by you',
  proposed: 'asked; waits for you',
  failed: 'refused',
  // github.retry: one line per change of state, never one per failure.
  retrying: 'an update failed; retrying in a minute',
  gave_up: 'still failing; stopped retrying (Settings → GitHub → Sync now)',
  not_retried: 'an update failed (automatic retries are off)',
  recovered: 'working again',
};
const BAD = new Set(['failed', 'retrying', 'gave_up', 'not_retried']);

const whoOf = (actor) => (/triage/.test(actor) ? 'agent' : /maintainer|owner/.test(actor) ? 'you' : actor === 'auto' ? 'auto' : actor === 'public' ? 'public' : 'you');
const WHO_WORD = { you: 'you', agent: 'agent', auto: 'automatic', public: 'a visitor' };
/** How each write reads in the timeline; anything unlisted falls back to the op's own summary. */
const DID = {
  'items.create': 'added a roadmap item',
  'items.update': 'edited an item',
  'items.promote': 'promoted a request to the roadmap',
  'items.adopt': 'adopted a request in their own words',
  'items.unpromote': 'moved a request back to the community list',
  'items.hide': 'hid an item',
  'items.unhide': 'unhid an item',
  'items.merge': 'merged a duplicate',
  'items.restore': 'restored an archived item',
  'items.keepSeparate': 'kept two requests separate',
  'items.flag': 'flagged a request',
  'items.accept': 'priced an item and opened it for pledges',
  'items.ship': 'marked an item shipped',
  'items.undoShip': 'took back a ship',
  'items.decline': 'declined an item',
  'items.extend': 'extended a deadline',
  'items.editAccepted': 'edited a priced item',
  'items.retryCharges': 'retried charges',
  'items.thankLink': 'set a thank-the-builder link',
  'comments.hide': 'hid a comment',
  'comments.unhide': 'unhid a comment',
  'holds.release': 'released held items',
  'holds.reject': 'rejected held items',
  'voting.update': 'changed the voting settings',
  'funding.update': 'changed the funding settings',
  'support.update': 'changed the support link',
  'display.update': 'changed the public words or look',
  'tally.run': 'refreshed the public numbers',
  'approvals.withdraw': 'withdrew a request for approval',
  'projects.create': 'created the project',
  'projects.update': 'edited the project',
  'projects.archive': 'archived the project',
  'projects.restore': 'restored the project',
  'github.retry': 'GitHub sync',
};
const opWords = (name) => DID[name] || (OPS[name] ? OPS[name].annotations.title.replace(/^./, (c) => c.toLowerCase()) : name);

export async function render(main, ctx) {
  const slug = ctx.project.slug;
  const [d, a] = await Promise.all([op('decisions.list', { project: slug, limit: 200 }), op('activity.list', { project: slug, limit: 200 })]);
  if (!ctx.live()) return;
  const events = [
    ...result(d, { decisions: [] }).decisions.map((x) => ({ at: x.created_at, who: whoOf(x.actor), what: (ACTIONS[x.action] || x.action.replace(/_/g, ' ')) + (x.subject && x.subject !== 'request' ? ' (' + x.subject + 's)' : ''), out: '', src: 'decision' })),
    ...result(a, { activity: [] }).activity.map((x) => ({ at: x.created_at, who: whoOf(x.actor), what: opWords(x.op) + (x.client && !['admin', 'http'].includes(x.client) ? ' (via ' + x.client + ')' : ''), out: OUTCOMES[x.outcome] || x.outcome, bad: BAD.has(x.outcome), err: x.error, src: 'op' })),
  ].sort((p, q) => (p.at < q.at ? 1 : p.at > q.at ? -1 : 0));

  const filter = ['all', 'you', 'agent', 'auto', 'public'].includes(ctx.query.get('who')) ? ctx.query.get('who') : 'all';
  const count = (w) => (w === 'all' ? events.length : events.filter((e) => e.who === w).length);
  const base = '#/' + encodeURIComponent(slug) + '/activity';
  const tabs = el(
    'div',
    { class: 'tabs', role: 'group', 'aria-label': 'Who acted' },
    [['all', 'everything'], ['you', 'you'], ['agent', 'your agent'], ['auto', 'automatic'], ['public', 'visitors']].map(([k, label]) =>
      el('button', { type: 'button', class: 'tab', 'aria-pressed': String(k === filter), on: { click: () => ctx.go(base + (k === 'all' ? '' : '?who=' + k)) } }, [label, ' ', el('span', { class: 'n', text: String(count(k)) })]),
    ),
  );
  const shown = filter === 'all' ? events : events.filter((e) => e.who === filter);
  const list = el('ol', { class: 'timeline' });
  let lastDay = '';
  for (const e of shown) {
    const dd = day(e.at);
    if (dd !== lastDay) {
      list.appendChild(el('li', { class: 'day', text: dd }));
      lastDay = dd;
    }
    list.appendChild(
      el('li', { class: 'ev' }, [
        el('time', { class: 't', datetime: e.at, text: time(e.at) }),
        el('span', { class: 'who', 'data-who': e.who, text: WHO_WORD[e.who] || e.who }),
        el('span', { class: 'what' }, [e.what, e.out ? el('span', { class: 'out' + (e.bad ? ' bad' : ''), text: '  → ' + e.out + (e.err ? ' (' + e.err + ')' : '') }) : null]),
      ]),
    );
  }
  mount(
    main,
    el('div', { class: 'page-head' }, [el('h1', { text: 'Activity' })]),
    el('p', { class: 'lede', text: 'Everything done on ' + ctx.project.name + ', newest first: by you, by your agent, automatically by the vote guards, and by visitors.' }),
    panel('Timeline', [tabs, shown.length ? list : empty(filter === 'all' ? ['Nothing has happened here yet.', 'Every change you or your agent make, and every automatic decision, is recorded here.'] : ['Nothing by ' + (WHO_WORD[filter] || filter) + ' yet.'], filter === 'agent' || filter === 'all' ? ['activity.list'] : null, { project: slug })]),
    agentHint(['activity.list', 'decisions.list'], { project: slug }),
  );
}
