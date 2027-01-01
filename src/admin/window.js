// A time-window control for the board: the vendored <time-window-slider> (a log-scaled drag from
// 1 hour to all time), speaking the dialect items.search understands (any, hours, 24h, 7d, 2w, or
// ISO 8601 such as PT3H, P11D, P5M). One contract, renderWindowControl(value, onChange, opts) →
// element with setValue(v), so the board never sees the slider's own vocabulary.
//
// Both sides count a month as 730 hours and a year as 8,760, so the window the server applies is
// exactly the one the slider shows. The address stays the one source of truth: a value the slider
// can't rest on (a bookmarked `1.5`, or the old `90d` chip) is sent as it is, the slider shows the
// nearest stop, and a small note says what is really applied until the maintainer drags it.
import { parseWindow, hoursOf, toISO } from './time-window-slider.js'; // importing it also registers the element
import { el } from './lib.js';

/** '7d' → '7d', 'PT3H' → '3h', 'P11D' → '11d', '36' → '36h', 'P1M' → '1mo'. For labels only. */
export function windowLabel(v) {
  const s = String(v || 'any');
  if (/^any$/i.test(s)) return 'any';
  if (/^\d+(\.\d+)?$/.test(s)) return s + 'h';
  if (/^\d+(\.\d+)?[hdw]$/i.test(s)) return s.toLowerCase();
  const m = /^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/i.exec(s);
  if (!m) return s;
  const parts = [[m[1], 'y'], [m[2], 'mo'], [m[3], 'w'], [m[4], 'd'], [m[5], 'h'], [m[6], 'min']].filter(([n]) => n);
  return parts.map(([n, u]) => n + u).join(' ') || s;
}

/** Hours of an items.search window as the server reads it (null for any), or NaN when it can't read it. */
export function sinceHours(value) {
  const v = String(value == null ? 'any' : value).trim();
  if (v === '' || /^any$/i.test(v)) return null;
  const short = /^(\d+(?:\.\d+)?)([hdw]?)$/i.exec(v);
  if (short) return Number(short[1]) * { '': 1, h: 1, d: 24, w: 168 }[short[2].toLowerCase()];
  const iso = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(v);
  if (!iso || v.length < 2 || /T$/i.test(v)) return NaN;
  const [y, mo, w, d, h, mi, s] = iso.slice(1).map((x) => Number(x || 0));
  return y * 8760 + mo * 730 + w * 168 + d * 24 + h + mi / 60 + s / 3600;
}

/** An items.search window ('any', '36', '36h', '7D', '2w', 'PT3H', 'p11d', 'P5M') → a slider value. */
export function toSlider(value) {
  if (value == null) return 'all';
  const v = String(value).trim();
  if (v === '' || /^any$/i.test(v)) return 'all';
  if (parseWindow(v)) return v;
  const fixed = /^\d+[hdw]$/i.test(v) ? v.toLowerCase() : v.replace(/^p/i, 'P').toUpperCase();
  if (parseWindow(fixed)) return fixed;
  const n = sinceHours(v); // decimal hours, or anything else the server reads
  return Number.isFinite(n) && n > 0 ? String(Math.max(1, Math.round(n))) : 'all';
}

/** A slider value or event detail → an items.search window. Hours, days and weeks keep their token
 *  (7d); months and years go as ISO (P5M, P1Y), which the server reads at the slider's lengths. */
export function toSince(detail) {
  const w = parseWindow(detail && detail.token);
  if (!w || w.unit === 'all') return 'any';
  return w.unit === 'mo' || w.unit === 'y' ? toISO(w) : detail.token;
}

/**
 * @param {string} value      the current window, as the address holds it
 * @param {(v: string) => void} onChange   when a gesture ends (release, a key, a notch click)
 * @param {{ label: string, name?: string, any?: boolean, id?: string, calendar?: boolean,
 *           onInput?: (v: string) => void, onCalendar?: (open: boolean) => void }} opts
 *   any: offer "all time" (default true); onInput: every change while dragging (for a live list);
 *   onCalendar: the viewer opened or closed the calendar view.
 * @returns {HTMLElement & { setValue(v: string): void, setData(h: object | null, which: 'created' | 'votes'): void, setCalendar(open: boolean): void }}
 */
export function renderWindowControl(value, onChange, opts = {}) {
  const any = opts.any !== false;
  const fallback = any ? 'any' : '7d';
  const slider = el('time-window-slider', { class: 'window-slider', 'aria-label': opts.name || opts.label || 'Time window', ...(any ? {} : { max: '1y' }), ...(opts.calendar ? { calendar: true } : {}) });
  const note = el('span', { class: 'window-exact', hidden: true });
  const box = el('div', { class: 'window-field', role: 'group', 'aria-label': opts.name || opts.label || 'Window', id: opts.id }, [
    el('span', { class: 'window-caption', 'aria-hidden': 'true' }, [opts.label || 'window', note]),
    slider,
  ]);
  let current = value || fallback;
  const noteFor = () => {
    // The slider rounds to a stop it can rest on; if that isn't the window being applied, say so.
    const shown = hoursOf(slider.timeWindow);
    const real = sinceHours(current);
    const same = real === null ? shown === null : Math.abs((shown ?? Infinity) - real) < 1e-6;
    note.hidden = same;
    note.textContent = same ? '' : ' (applied: ' + windowLabel(current) + ')';
  };
  const paint = () => {
    slider.value = toSlider(current);
    noteFor();
  };
  // While dragging: the host filters live; the value is only committed when the gesture ends.
  slider.addEventListener('input', (e) => {
    const next = toSince(e.detail);
    if (next === current) return;
    current = next;
    noteFor();
    if (opts.onInput) opts.onInput(next);
  });
  slider.addEventListener('change', (e) => {
    current = toSince(e.detail);
    noteFor();
    onChange(current);
  });
  slider.addEventListener('calendar-toggle', (e) => opts.onCalendar && opts.onCalendar(Boolean(e.detail && e.detail.open)));
  box.setValue = (v) => {
    const next = v || fallback;
    if (next === current && slider.value === toSlider(next)) return; // never yank the thumb mid-drag
    current = next;
    paint();
  };
  let dataKey = '';
  /** items.search's histogram: `created` (the sort's measure) or `votes` (votes cast), in the data's format. */
  box.setData = (h, which) => {
    const buckets = h ? h[which] || [] : null;
    const format = !h ? 'count' : which === 'votes' ? 'votes' : h.unit;
    const key = buckets ? format + JSON.stringify(buckets) : '';
    if (key === dataKey) return;
    dataKey = key;
    if (format === 'count') slider.setAttribute('noun', (h && h.noun ? h.noun : ['request', 'requests']).join(','));
    else slider.removeAttribute('noun');
    if (h && h.currency) slider.setAttribute('currency', h.currency);
    slider.format = format;
    slider.data = buckets ? buckets.map((b) => ({ at: b.at, value: b.value })) : null;
  };
  box.setCalendar = (open) => {
    if (slider.calendar !== Boolean(open)) slider.calendar = Boolean(open);
  };
  box.slider = slider;
  paint();
  return box;
}
