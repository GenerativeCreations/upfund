// Circles of trust in the dashboard: a person's badge (with the path on hover), and "Vouch for @x" /
// "Denounce @x", which give the exact VOUCHED.td line and a ready-made commit for your agent
// (vouch.propose). Upfund never writes to the repo. Trust only ranks and holds in triage.
import { btn, el, op, plainText, report } from './lib.js';

/** "vouched · ring 1", with the path in words on hover; denounced ones in the alert colour. */
export function trustBadge(t) {
  if (!t) return null;
  const warn = (t.warnings || []).length
    ? el('span', { class: 'trust-warn', title: t.warnings.map((w) => 'denounced by ' + (w.by ? (w.by.includes('/') ? w.by : '@' + w.by) : 'a list') + (w.reason ? ': ' + plainText(w.reason) : '')).join('\n') }, ['⚠ denounced elsewhere'])
    : null;
  if (!t.badge && !warn) return null;
  return el('span', { class: 'trust' }, [
    t.badge ? el('span', { class: 'trust-badge' + (t.denounced ? ' hot' : ''), 'data-ring': t.ring == null ? '' : String(t.ring), title: t.denounced ? 'Denounced in your VOUCHED.td' + (t.denounced.reason ? ': ' + t.denounced.reason : '') + '. Held in triage.' : t.why || '' }, [t.badge]) : null,
    warn,
  ]);
}

/**
 * Vouch for or denounce a GitHub user: the proposal (line, diff, commit) appears under the buttons,
 * to copy into the repo or hand to your agent.
 */
export function vouchBox(slug, handle, opts = {}) {
  const out = el('div', { class: 'vouch-out' });
  const reason = el('input', { maxlength: '200', placeholder: 'reason (optional, one line)', 'aria-label': 'Reason for @' + handle, class: 'vouch-reason' });
  if (typeof opts.reason === 'string') reason.value = opts.reason;
  const ask = async (action) => {
    const j = await op('vouch.propose', { project: slug, handle, action, ...(reason.value.trim() ? { reason: reason.value.trim() } : {}) });
    if (j.status !== 'done') return report(j);
    const p = j.result;
    out.replaceChildren(
      el('div', { class: 'note vouch-proposal', 'data-vouch': p.action }, [
        p.outcome === 'unchanged'
          ? el('p', { text: p.next })
          : el('p', {}, [p.action === 'vouch' ? 'Add this line to ' : 'Change the line in ', el('code', { text: (p.repo ? p.repo + '/' : '') + p.path }), ': ', el('code', { class: 'vouch-line', text: p.line })]),
        p.diff ? el('pre', { class: 'diff', text: p.diff }) : null,
        p.outcome !== 'unchanged' ? el('p', { class: 'small' }, ['Commit message: ', el('code', { text: p.commit.message })]) : null,
        p.note ? el('p', { class: 'small error-text', text: p.note }) : null,
        el('p', { class: 'muted small', text: 'Upfund never writes to your repo: your agent (or you) commits it. Repos using Vouch’s manage-by-issue Action can instead comment “' + p.action + ' @' + p.handle + '” on an issue.' }),
      ]),
    );
  };
  return el('div', { class: 'vouch', 'data-vouch-for': handle }, [
    el('div', { class: 'row' }, [
      btn('Vouch for @' + handle, () => ask('vouch'), 'small', { 'data-vouch-action': 'vouch' }),
      btn('Denounce @' + handle, () => ask('denounce'), 'ghost small', { 'data-vouch-action': 'denounce' }),
      opts.reason === false ? null : reason,
    ]),
    out,
  ]);
}
