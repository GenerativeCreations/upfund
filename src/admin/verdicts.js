// Your verdict on a pull request Upfund triaged: real duplicate (of which one), spam, or fine. Each
// is pulls.verdict, a label in the decision log with you as the labeller; undo is pulls.undoVerdict.
// Nothing is closed: fine takes Upfund's label off on GitHub, spam keeps it held, duplicate links
// the two. Used in the inbox's pull request list and in the item drawer.
import { btn, el, op, report } from './lib.js';

const WORDS = { duplicate: 'a real duplicate', spam: 'spam', fine: 'fine' };

/**
 * @param {string} slug
 * @param {object} p        one pull from github.pulls
 * @param {object[]} all    every triaged pull on the project (the duplicate choices)
 * @param {() => void} after
 */
export function verdictBox(slug, p, all, after) {
  const box = el('div', { class: 'verdict', 'data-verdict-for': String(p.number) });
  const done = (text) => (j) => {
    report(j, text);
    if (j.status !== 'failed') after();
  };
  if (p.verdict) {
    const v = p.verdict;
    box.append(
      el('span', { class: 'verdict-said', text: 'Your verdict: ' + WORDS[v.verdict] + (v.verdict === 'duplicate' && v.of ? ' of #' + v.of : '') + (v.via === 'confirmed_agent_proposal' ? ' (your agent asked; you confirmed)' : '') }),
      btn('undo', () => op('pulls.undoVerdict', { project: slug, number: p.number }).then(done('Verdict undone.')), 'ghost small', { 'data-verdict': 'undo' }),
    );
    return box;
  }
  const choose = el('div', { class: 'verdict-choose', role: 'group', 'aria-label': 'Your verdict on #' + p.number }, [
    el('span', { class: 'dim small', 'aria-hidden': 'true', text: 'your verdict:' }),
    btn('real duplicate…', () => pickDuplicate(), 'small', { 'data-verdict': 'duplicate' }),
    btn('spam', () => op('pulls.verdict', { project: slug, number: p.number, verdict: 'spam' }).then(done('Marked spam: it stays held.')), 'small', { 'data-verdict': 'spam' }),
    btn('fine', () => op('pulls.verdict', { project: slug, number: p.number, verdict: 'fine' }).then(done(p.label ? 'Marked fine: Upfund’s label comes off on GitHub.' : 'Marked fine.')), 'small', { 'data-verdict': 'fine' }),
  ]);
  box.append(choose);
  function pickDuplicate() {
    const old = box.querySelector('.inline-form');
    if (old) return old.querySelector('select').focus();
    // Triage's own suggestions first, then every other triaged pull request.
    const suggested = p.duplicates.map((d) => d.number);
    const others = all.map((x) => x.number).filter((n) => n !== p.number && !suggested.includes(n));
    const options = [...suggested, ...others];
    if (!options.length) return box.append(el('p', { class: 'inline-form dim small', text: 'No other triaged pull request to call it a duplicate of.' }));
    const id = 'dup-of-' + p.number;
    const sel = el('select', { id, class: 'mini' }, options.map((n) => el('option', { value: String(n), text: '#' + n + (suggested.includes(n) ? ' (suggested)' : '') })));
    const form = el('form', { class: 'inline-form' }, [
      el('label', { class: 'mini-field', for: id }, [el('span', { text: 'a duplicate of' }), sel]),
      el('div', { class: 'row' }, [el('button', { type: 'submit', class: 'btn small primary', text: 'Mark duplicate' }), btn('Cancel', () => form.remove(), 'ghost small')]),
    ]);
    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      op('pulls.verdict', { project: slug, number: p.number, verdict: 'duplicate', of: Number(sel.value) }).then(done('Marked a duplicate of #' + sel.value + '.'));
    });
    box.append(form);
    sel.focus();
  }
  return box;
}
