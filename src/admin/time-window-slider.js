/* Vendored from time-window-slider 0.1.0 (commit 5af3e80). Do not edit: change ~/time-window, then run scripts/vendor-time-window.sh. */
/*! time-window-slider 0.1.0 — <time-window-slider> web component and scale. Zero dependencies. */

// src/scale.ts
var UNIT_HOURS = { h: 1, d: 24, w: 168, mo: 730, y: 8760 };
var ALL = Object.freeze({ unit: "all" });
var win = (n, unit) => Object.freeze({ unit, n });
var MAX_HOURS = 1e3 * UNIT_HOURS.y;
function hoursOf(w) {
  return w.unit === "all" ? null : w.n * UNIT_HOURS[w.unit];
}
var sortHours = (w) => hoursOf(w) ?? Number.POSITIVE_INFINITY;
function sameWindow(a, b) {
  if (a.unit === "all" || b.unit === "all") return a.unit === b.unit;
  return a.unit === b.unit && a.n === b.n;
}
function toToken(w) {
  return w.unit === "all" ? "all" : `${w.n}${w.unit}`;
}
var TOKEN = /^(?:(all)|([1-9]\d{0,6})(h|d|w|mo|y))$/;
function parseToken(s) {
  if (typeof s !== "string") return null;
  const m = TOKEN.exec(s);
  if (!m) return null;
  if (m[1]) return ALL;
  const w = win(Number(m[2]), m[3]);
  return hoursOf(w) <= MAX_HOURS ? w : null;
}
function toISO(w) {
  switch (w.unit) {
    case "all":
      return null;
    case "h":
      return `PT${w.n}H`;
    case "d":
      return `P${w.n}D`;
    case "w":
      return `P${w.n}W`;
    case "mo":
      return `P${w.n}M`;
    case "y":
      return `P${w.n}Y`;
  }
}
var ISO = /^P(?:(\d{1,7})Y)?(?:(\d{1,7})M)?(?:(\d{1,7})W)?(?:(\d{1,7})D)?(?:T(\d{1,7})H)?$/;
function parseISO(s) {
  if (typeof s !== "string") return null;
  const m = ISO.exec(s);
  if (!m) return null;
  const [y, mo, wk, d, h2] = m.slice(1).map((x) => x === void 0 ? void 0 : Number(x));
  const present = [y, mo, wk, d, h2].filter((x) => x !== void 0).length;
  if (present === 0) return null;
  let w;
  if (present === 1) {
    if (y !== void 0) w = win(y, "y");
    else if (mo !== void 0) w = win(mo, "mo");
    else if (wk !== void 0) w = win(wk, "w");
    else if (d !== void 0) w = win(d, "d");
    else w = win(h2, "h");
  } else if (y === void 0 && mo === void 0 && h2 === void 0) {
    w = win((wk ?? 0) * 7 + (d ?? 0), "d");
  } else if (wk === void 0 && d === void 0 && h2 === void 0) {
    w = win((y ?? 0) * 12 + (mo ?? 0), "mo");
  } else {
    const total = (y ?? 0) * UNIT_HOURS.y + (mo ?? 0) * UNIT_HOURS.mo + (wk ?? 0) * UNIT_HOURS.w + (d ?? 0) * UNIT_HOURS.d + (h2 ?? 0);
    w = win(total, "h");
  }
  if (w.unit === "all" || w.n < 1) return null;
  return hoursOf(w) <= MAX_HOURS ? w : null;
}
function parseWindow(s) {
  if (typeof s === "number") return fromHours(s);
  if (typeof s !== "string") return null;
  if (/^[1-9]\d{0,6}$/.test(s)) return fromHours(Number(s));
  return parseToken(s) ?? parseISO(s);
}
function fromHours(h2) {
  return Number.isInteger(h2) && h2 >= 1 && h2 <= MAX_HOURS ? win(h2, "h") : null;
}
var NOUN = { h: "hour", d: "day", w: "week", mo: "month", y: "year" };
function label(w) {
  if (w.unit === "all") return "all time";
  return w.n === 1 ? `last ${NOUN[w.unit]}` : `last ${w.n} ${NOUN[w.unit]}s`;
}
function shortLabel(w) {
  return toToken(w);
}
var HUMANE_STOPS = Object.freeze([
  ...range(1, 47).map((n) => win(n, "h")),
  ...range(2, 30).map((n) => win(n, "d")),
  ...range(5, 8).map((n) => win(n, "w")),
  ...range(2, 11).map((n) => win(n, "mo")),
  win(1, "y")
]);
var KEY_STEPS = Object.freeze(
  ["1h", "2h", "3h", "4h", "6h", "8h", "12h", "18h", "24h", "36h", "2d", "3d", "4d", "5d", "6d", "7d", "10d", "14d", "21d", "30d", "6w", "2mo", "3mo", "4mo", "6mo", "9mo", "1y"].map(
    (t) => parseToken(t)
  )
);
var DEFAULT_NOTCHES = Object.freeze(["1h", "24h", "7d", "30d", "1y", "all"].map((t) => parseToken(t)));
function range(a, b) {
  const out = [];
  for (let i = a; i <= b; i++) out.push(i);
  return out;
}
function roundHours(h2) {
  return nearestByLog(HUMANE_STOPS, h2);
}
function nearestByLog(stops, h2) {
  const target = Math.log(Math.max(h2, 1e-9));
  let best = stops[0];
  let bestD = Number.POSITIVE_INFINITY;
  for (const s of stops) {
    const d = Math.abs(Math.log(hoursOf(s)) - target);
    if (d < bestD - 1e-12) {
      best = s;
      bestD = d;
    }
  }
  return best;
}
var ONE_YEAR = win(1, "y");
function createScale(opts = {}) {
  const min = opts.min && opts.min.unit !== "all" ? opts.min : win(1, "h");
  const max = opts.max ?? ALL;
  const allTime = max.unit === "all";
  const minH = hoursOf(min);
  const rawNotches = opts.notches ?? DEFAULT_NOTCHES;
  const finiteNotchTop = rawNotches.reduce((acc, n) => Math.max(acc, hoursOf(n) ?? 0), 0);
  let top;
  if (!allTime) top = max;
  else top = finiteNotchTop > UNIT_HOURS.y ? rawNotches.find((n) => hoursOf(n) === finiteNotchTop) : ONE_YEAR;
  let topH = hoursOf(top);
  if (topH < minH) {
    top = min;
    topH = minH;
  }
  const inRange = (w) => w.unit === "all" ? allTime : hoursOf(w) >= minH && hoursOf(w) <= topH;
  const notches = sortUnique(rawNotches.filter(inRange));
  const finite = sortUnique([...notches.filter((n) => n.unit !== "all"), min, top, ...HUMANE_STOPS.filter(inRange)]);
  const stops = Object.freeze(allTime ? [...finite, ALL] : finite);
  const keySteps = Object.freeze(sortUnique([...notches, min, top, ...KEY_STEPS.filter(inRange), ...allTime ? [ALL] : []]));
  const snap = clampNum(opts.snap ?? 0.025, 0, 0.25);
  const allGap = allTime ? clampNum(opts.allGap ?? 0.1, 0.02, 0.5) : 0;
  const span = 1 - allGap;
  const logSpan = Math.log(topH / minH);
  const toPosition = (w) => {
    if (w.unit === "all") return allTime ? 1 : span;
    if (logSpan === 0) return 0;
    const h2 = clampNum(hoursOf(w), minH, topH);
    return Math.log(h2 / minH) / logSpan * span;
  };
  const positionOfHours = (h2) => {
    if (h2 === null || !Number.isFinite(h2)) return allTime ? 1 : span;
    if (h2 > topH) return allTime ? span + allGap / 2 : Number.POSITIVE_INFINITY;
    if (logSpan === 0) return 0;
    return Math.log(clampNum(h2, minH, topH) / minH) / logSpan * span;
  };
  const normalize = (w) => {
    if (w.unit === "all") return allTime ? ALL : top;
    return nearestByLog(finite, hoursOf(w));
  };
  const fromPosition = (p, o = {}) => {
    const q = clampNum(Number.isFinite(p) ? p : 0, 0, 1);
    if (o.snap !== false && snap > 0) {
      let best = null;
      let bestD = Number.POSITIVE_INFINITY;
      for (const n of notches) {
        const d = Math.abs(toPosition(n) - q);
        if (d <= snap && d < bestD) {
          best = n;
          bestD = d;
        }
      }
      if (best) return best;
    }
    if (allTime && q > span) return q >= span + allGap / 2 ? ALL : top;
    if (logSpan === 0) return min;
    return nearestByLog(finite, minH * Math.exp(q / span * logSpan));
  };
  const neighbour = (list, w, dir) => {
    const h2 = sortHours(normalize(w));
    if (dir > 0) return list.find((s) => sortHours(s) > h2 + 1e-9) ?? list[list.length - 1];
    for (let i = list.length - 1; i >= 0; i--) if (sortHours(list[i]) < h2 - 1e-9) return list[i];
    return list[0];
  };
  return Object.freeze({
    min,
    max: allTime ? ALL : top,
    top,
    allTime,
    notches,
    stops,
    keySteps,
    snap,
    toPosition,
    positionOfHours,
    fromPosition,
    normalize,
    step: (w, dir) => neighbour(keySteps, w, dir),
    jump: (w, dir) => {
      const ends = sortUnique([...notches, min, allTime ? ALL : top]);
      return neighbour(ends, w, dir);
    },
    indexOf: (w) => {
      const n = normalize(w);
      return stops.findIndex((s) => sameWindow(s, n));
    }
  });
}
function sortUnique(list) {
  const out = [];
  for (const w of list) if (!out.some((o) => sortHours(o) === sortHours(w))) out.push(w);
  return out.sort((a, b) => sortHours(a) - sortHours(b));
}
function clampNum(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}
function parseNotches(s) {
  return s.split(/[\s,]+/).filter(Boolean).map(parseWindow).filter((w) => w !== null);
}
function windowBounds(w, opts = {}) {
  const to = new Date(opts.now === void 0 ? Date.now() : +opts.now);
  if (w.unit === "all") return { from: null, to };
  if (w.unit === "h") return { from: new Date(+to - w.n * 36e5), to };
  const tz = opts.timeZone;
  const p = zonedParts(to, tz);
  let y = p.year;
  let mIdx = p.month - 1;
  let day = p.day;
  if (w.unit === "d" || w.unit === "w") {
    const back = w.unit === "d" ? w.n : w.n * 7;
    const shifted = new Date(Date.UTC(y, mIdx, day - back));
    y = shifted.getUTCFullYear();
    mIdx = shifted.getUTCMonth();
    day = shifted.getUTCDate();
  } else {
    const months = w.unit === "mo" ? w.n : w.n * 12;
    const total = y * 12 + mIdx - months;
    y = Math.floor(total / 12);
    mIdx = total - y * 12;
    day = Math.min(day, daysInMonth(y, mIdx));
  }
  const from = zonedToInstant({ year: y, month: mIdx + 1, day, hour: p.hour, minute: p.minute, second: p.second }, tz);
  return { from: new Date(from + (+to % 1e3 + 1e3) % 1e3), to };
}
function formatRange(w, opts = {}) {
  const h2 = hoursOf(w);
  if (h2 === null || h2 <= 24) return null;
  const { from, to } = windowBounds(w, opts);
  if (!from) return null;
  const base = { month: "short", day: "numeric", ...opts.timeZone ? { timeZone: opts.timeZone } : {} };
  const withYear = new Intl.DateTimeFormat(opts.locale, { ...base, year: "numeric" });
  const yearOf = (d) => zonedParts(d, opts.timeZone).year;
  const start = yearOf(from) === yearOf(to) ? new Intl.DateTimeFormat(opts.locale, base).format(from) : withYear.format(from);
  return `${start} \u2013 ${withYear.format(to)}`;
}
function isTimeZone(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
var partFormatters = /* @__PURE__ */ new Map();
function wallClock(d, timeZone) {
  return zonedParts(d, timeZone);
}
function zonedParts(d, timeZone) {
  const key = timeZone ?? "";
  let f = partFormatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      ...timeZone ? { timeZone } : {},
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric"
    });
    partFormatters.set(key, f);
  }
  const out = {};
  for (const part of f.formatToParts(d)) if (part.type !== "literal") out[part.type] = Number(part.value);
  return { year: out.year, month: out.month, day: out.day, hour: out.hour, minute: out.minute, second: out.second };
}
function offsetAt(ms, timeZone) {
  const p = zonedParts(new Date(ms), timeZone);
  const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUTC - Math.floor(ms / 1e3) * 1e3;
}
function zonedToInstant(wall, timeZone) {
  const utc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  const before = offsetAt(utc - 864e5, timeZone);
  const after = offsetAt(utc + 864e5, timeZone);
  const matches = (t) => {
    const p = zonedParts(new Date(t), timeZone);
    return p.year === wall.year && p.month === wall.month && p.day === wall.day && p.hour === wall.hour && p.minute === wall.minute && p.second === wall.second;
  };
  const candidates = [utc - before, utc - after].filter(matches).sort((a, b) => a - b);
  return candidates[0] ?? utc - before;
}
function daysInMonth(year, monthIdx) {
  return new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
}
function describe(w, opts = {}) {
  const now = opts.now === void 0 ? Date.now() : +opts.now;
  const o = { ...opts, now };
  const { from, to } = windowBounds(w, o);
  return { token: toToken(w), hours: hoursOf(w), iso: toISO(w), from: from ? from.toISOString() : null, to: to.toISOString(), label: label(w), range: formatRange(w, o) };
}

// src/data.ts
var aggregateOf = (o) => o.preset === "percent" ? "mean" : "sum";
var numberFormats = /* @__PURE__ */ new Map();
function nf(locale, opts) {
  const key = `${locale ?? ""}|${JSON.stringify(opts)}`;
  let f = numberFormats.get(key);
  if (!f) {
    try {
      f = new Intl.NumberFormat(locale, opts);
    } catch {
      f = new Intl.NumberFormat(void 0, opts.style === "currency" ? { ...opts, currency: "USD" } : opts);
    }
    numberFormats.set(key, f);
  }
  return f;
}
function formatValue(value, o = {}) {
  if (o.format) return o.format(value);
  const v = Number.isFinite(value) ? value : 0;
  switch (o.preset) {
    case "currency": {
      const whole = Math.abs(v - Math.round(v)) < 5e-3;
      return nf(o.locale, { style: "currency", currency: (o.currency ?? "USD").toUpperCase(), ...whole ? { maximumFractionDigits: 0, minimumFractionDigits: 0 } : {} }).format(v);
    }
    case "percent":
      return nf(o.locale, { style: "percent", maximumFractionDigits: 1 }).format(v / 100);
    default: {
      const [one, many] = o.noun ?? (o.preset === "votes" ? ["vote", "votes"] : ["item", "items"]);
      return `${nf(o.locale, { maximumFractionDigits: 2 }).format(v)} ${v === 1 ? one : many}`;
    }
  }
}
function parseNoun(s) {
  const parts = String(s ?? "").split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  return [parts[0], parts[1] ?? `${parts[0]}s`];
}
var atOf = (p) => p.at instanceof Date ? p.at.getTime() : typeof p.at === "number" ? p.at : Date.parse(p.at);
function indexData(points, now = Date.now()) {
  const rows = [];
  let earliest = null;
  for (const p of points ?? []) {
    const t = atOf(p);
    if (!Number.isFinite(t)) continue;
    const v = p.value === void 0 ? 1 : Number(p.value);
    if (!Number.isFinite(v)) continue;
    rows.push([Math.max(0, (now - t) / 36e5), v]);
    if (earliest === null || t < earliest) earliest = t;
  }
  rows.sort((a, b) => a[0] - b[0]);
  const ages = new Float64Array(rows.length);
  const cum = new Float64Array(rows.length + 1);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    ages[i] = r[0];
    cum[i + 1] = cum[i] + r[1];
  }
  const upper = (h2) => {
    let lo = 0;
    let hi = ages.length;
    while (lo < hi) {
      const mid = lo + hi >>> 1;
      if (ages[mid] <= h2 + 1e-9) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return {
    now,
    size: ages.length,
    ages,
    cum,
    earliest,
    within(hours) {
      const k = hours === null ? ages.length : upper(hours);
      return { value: cum[k], count: k };
    }
  };
}
function totalText(s, hours, o = {}) {
  const { value, count } = s.within(hours);
  if (aggregateOf(o) === "mean") {
    const mean = count ? value / count : 0;
    return { value: mean, count, text: count ? formatValue(mean, o) : "\u2014" };
  }
  return { value, count, text: formatValue(value, o) };
}
function histogram(s, scale, bins = 48) {
  const top = scale.allTime ? scale.toPosition(scale.top) : 1;
  const out = [];
  for (let i = 0; i < bins; i++) out.push({ p0: top * i / bins, p1: top * (i + 1) / bins, value: 0, count: 0 });
  if (scale.allTime) out.push({ p0: top, p1: 1, value: 0, count: 0 });
  for (let i = 0; i < s.size; i++) {
    const p = scale.positionOfHours(s.ages[i]);
    if (!(p <= 1)) continue;
    const k = p >= top ? scale.allTime ? bins : bins - 1 : Math.min(bins - 1, Math.floor(p / top * bins));
    const b = out[k];
    b.value += s.cum[i + 1] - s.cum[i];
    b.count++;
  }
  return out;
}
var dayKey = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
function calendarSums(points, timeZone) {
  const days = /* @__PURE__ */ new Map();
  const years = /* @__PURE__ */ new Map();
  for (const p of points ?? []) {
    const t = atOf(p);
    const v = p.value === void 0 ? 1 : Number(p.value);
    if (!Number.isFinite(t) || !Number.isFinite(v)) continue;
    const w = wallClock(new Date(t), timeZone);
    const k = dayKey(w.year, w.month, w.day);
    const d = days.get(k) ?? { value: 0, count: 0 };
    d.value += v;
    d.count++;
    days.set(k, d);
    const y = years.get(w.year) ?? { value: 0, count: 0 };
    y.value += v;
    y.count++;
    years.set(w.year, y);
  }
  let maxDay = 0;
  for (const d of days.values()) maxDay = Math.max(maxDay, Math.abs(d.value));
  let maxYear = 0;
  for (const y of years.values()) maxYear = Math.max(maxYear, Math.abs(y.value));
  return { days, years, maxDay, maxYear };
}

// src/calendar.ts
var MONTH_FORM_MAX_HOURS = 3 * UNIT_HOURS.mo;
function formOf(w) {
  const h2 = hoursOf(w);
  if (h2 === null) return "all";
  if (h2 <= 24) return "clock";
  return h2 <= MONTH_FORM_MAX_HOURS ? "month" : "year";
}
var SUNDAY_REGIONS = /* @__PURE__ */ new Set(["US", "CA", "MX", "BR", "JP", "KR", "TW", "HK", "MO", "PH", "IL", "SA", "IN", "ZA", "KE", "PE", "CO", "VE", "GT", "HN", "NI", "PA", "DO", "PR", "SV", "TH", "ID", "PK", "BD", "ET", "ZW", "BS", "BZ", "JM", "TT", "AS", "GU", "UM", "VI", "WS", "MH", "LA", "KH", "MM", "NP", "BT", "MT", "AR", "PY", "BO", "EC", "CL"]);
function weekStart(locale) {
  try {
    const loc = new Intl.Locale(locale ?? new Intl.DateTimeFormat().resolvedOptions().locale);
    const info = loc.getWeekInfo?.() ?? loc.weekInfo;
    if (info && Number.isInteger(info.firstDay)) return info.firstDay % 7;
    const region = loc.maximize().region ?? "";
    if (region === "AE" || region === "EG" || region === "IR" || region === "AF") return 6;
    return SUNDAY_REGIONS.has(region) ? 0 : 1;
  } catch {
    return 1;
  }
}
var SVG = "http://www.w3.org/2000/svg";
var svg = (tag, attrs = {}, part) => {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  if (part) e.setAttribute("part", part);
  return e;
};
var div = (cls, part, text) => {
  const e = document.createElement("div");
  e.className = cls;
  if (part) e.setAttribute("part", part);
  if (text !== void 0) e.textContent = text;
  return e;
};
var utcDay = (y, m, d) => Date.UTC(y, m - 1, d) / 864e5;
var fromUtcDay = (n) => {
  const d = new Date(n * 864e5);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), dow: d.getUTCDay() };
};
var CalendarView = class {
  root;
  #form = null;
  #key = "";
  #body = null;
  #cells = [];
  #years = [];
  #clock = null;
  constructor() {
    this.root = document.createElement("div");
    this.root.className = "calendar";
    this.root.setAttribute("part", "calendar");
    this.root.setAttribute("aria-hidden", "true");
  }
  update(w, ctx) {
    const form = formOf(w);
    const key = this.#keyFor(form, ctx);
    if (form !== this.#form || key !== this.#key) {
      const animate = this.#form !== null && form !== this.#form;
      this.#form = form;
      this.#key = key;
      this.#build(form, ctx);
      if (animate && this.#body) this.#body.classList.add("enter");
    }
    this.#paint(w, ctx);
  }
  /** What the built structure depends on (beyond the window's exact length). */
  #keyFor(form, ctx) {
    const base = `${ctx.locale ?? ""}|${ctx.timeZone ?? ""}|${ctx.version}`;
    const today = wallClock(new Date(ctx.now), ctx.timeZone);
    if (form === "clock") return `${base}|clock`;
    if (form === "year") return `${base}|year|${dayKey(today.year, today.month, today.day)}`;
    if (form === "all") return `${base}|all|${today.year}|${ctx.earliest ?? ""}`;
    const from = wallClock(new Date(ctx.from ?? ctx.now), ctx.timeZone);
    return `${base}|month|${from.year}-${from.month}|${today.year}-${today.month}`;
  }
  #build(form, ctx) {
    this.#cells = [];
    this.#years = [];
    this.#clock = null;
    const body = div(`form form-${form}`);
    if (form === "clock") this.#buildClock(body);
    else if (form === "month") this.#buildMonths(body, ctx);
    else if (form === "year") this.#buildYear(body, ctx);
    else this.#buildAll(body, ctx);
    this.root.replaceChildren(body);
    this.#body = body;
  }
  // ─── The clock ─────────────────────────────────────────────────────────────────────────────
  #buildClock(body) {
    const s = svg("svg", { viewBox: "0 0 140 140", class: "clock", role: "presentation", focusable: "false" }, "clock");
    s.append(svg("circle", { cx: 70, cy: 70, r: 48, class: "dial" }));
    const ring = svg("circle", { cx: 70, cy: 70, r: 48, class: "arc full" }, "arc");
    const arc = svg("path", { class: "arc", d: "" }, "arc");
    for (let h2 = 0; h2 < 24; h2++) {
      const a = h2 / 24 * Math.PI * 2 - Math.PI / 2;
      const long = h2 % 6 === 0;
      const r1 = 54;
      const r2 = long ? 60 : 57;
      s.append(svg("line", { x1: 70 + r1 * Math.cos(a), y1: 70 + r1 * Math.sin(a), x2: 70 + r2 * Math.cos(a), y2: 70 + r2 * Math.sin(a), class: long ? "hour major" : "hour" }));
      if (long) {
        const t = svg("text", { x: 70 + 66.5 * Math.cos(a), y: 70 + 66.5 * Math.sin(a) + 2.6, class: "hour-label", "text-anchor": "middle" });
        t.textContent = String(h2).padStart(2, "0");
        s.append(t);
      }
    }
    const start = svg("circle", { r: 4, class: "mark start" });
    const end = svg("circle", { r: 4.5, class: "mark end" });
    const times = svg("text", { x: 70, y: 68, class: "times", "text-anchor": "middle" });
    const span = svg("text", { x: 70, y: 81, class: "span", "text-anchor": "middle" });
    s.append(ring, arc, start, end, times, span);
    body.append(s);
    this.#clock = { arc, ring, start, end, times, span };
  }
  #paintClock(w, ctx) {
    const c = this.#clock;
    if (!c) return;
    const hours = Math.min(24, hoursOf(w) ?? 24);
    const now = new Date(ctx.now);
    const wc = wallClock(now, ctx.timeZone);
    const endFrac = (wc.hour + wc.minute / 60 + wc.second / 3600) / 24;
    const startFrac = endFrac - hours / 24;
    const pt = (frac, r = 48) => {
      const a = frac * Math.PI * 2 - Math.PI / 2;
      return [70 + r * Math.cos(a), 70 + r * Math.sin(a)];
    };
    const full = hours >= 24;
    c.ring.classList.toggle("on", full);
    const [sx, sy] = pt(startFrac);
    const [ex, ey] = pt(endFrac);
    c.arc.setAttribute("d", full ? "" : `M ${sx.toFixed(2)} ${sy.toFixed(2)} A 48 48 0 ${hours > 12 ? 1 : 0} 1 ${ex.toFixed(2)} ${ey.toFixed(2)}`);
    c.start.setAttribute("cx", sx.toFixed(2));
    c.start.setAttribute("cy", sy.toFixed(2));
    c.end.setAttribute("cx", ex.toFixed(2));
    c.end.setAttribute("cy", ey.toFixed(2));
    const hm = new Intl.DateTimeFormat(ctx.locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...ctx.timeZone ? { timeZone: ctx.timeZone } : {} });
    c.times.textContent = `${hm.format(new Date(ctx.now - hours * 36e5))} \u2013 ${hm.format(now)}`;
    c.span.textContent = full ? "24 h" : `${hours} h to now`;
  }
  // ─── Month grids ───────────────────────────────────────────────────────────────────────────
  #buildMonths(body, ctx) {
    const first = weekStart(ctx.locale);
    const from = wallClock(new Date(ctx.from ?? ctx.now), ctx.timeZone);
    const to = wallClock(new Date(ctx.now), ctx.timeZone);
    const title = new Intl.DateTimeFormat(ctx.locale, { month: "long", year: "numeric", timeZone: "UTC" });
    const wd = new Intl.DateTimeFormat(ctx.locale, { weekday: "narrow", timeZone: "UTC" });
    const long = new Intl.DateTimeFormat(ctx.locale, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    const wrap = div("months");
    let y = from.year;
    let m = from.month;
    for (let guard = 0; guard < 6 && (y < to.year || y === to.year && m <= to.month); guard++) {
      const block = div("month", "month");
      block.append(div("month-title", "month-title", title.format(new Date(Date.UTC(y, m - 1, 15)))));
      const grid = div("days");
      for (let i = 0; i < 7; i++) grid.append(div("wd", void 0, wd.format(new Date(Date.UTC(2023, 0, 1 + (first + i) % 7)))));
      const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
      for (let i = 0; i < (firstDow - first + 7) % 7; i++) grid.append(div("blank"));
      const n = new Date(Date.UTC(y, m, 0)).getUTCDate();
      for (let d = 1; d <= n; d++) {
        const key = dayKey(y, m, d);
        const cell = div("day", "day", String(d));
        this.#tint(cell, ctx, key, long.format(new Date(Date.UTC(y, m - 1, d))));
        grid.append(cell);
        this.#cells.push({ el: cell, key });
      }
      block.append(grid);
      wrap.append(block);
      m++;
      if (m > 12) {
        m = 1;
        y++;
      }
    }
    body.append(wrap);
  }
  // ─── The 53-week strip ─────────────────────────────────────────────────────────────────────
  #buildYear(body, ctx) {
    const first = weekStart(ctx.locale);
    const to = wallClock(new Date(ctx.now), ctx.timeZone);
    const today = utcDay(to.year, to.month, to.day);
    const back = today - 52 * 7;
    const startDow = fromUtcDay(back).dow;
    const start = back - (startDow - first + 7) % 7;
    const weeks = Math.ceil((today - start + 1) / 7);
    const monthFmt = new Intl.DateTimeFormat(ctx.locale, { month: "short", timeZone: "UTC" });
    const long = new Intl.DateTimeFormat(ctx.locale, { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
    const labels = div("strip-months");
    labels.style.setProperty("--cols", String(weeks));
    const grid = div("strip", "year-strip");
    grid.style.setProperty("--cols", String(weeks));
    let lastMonth = -1;
    for (let wk = 0; wk < weeks; wk++) {
      const lab = div("strip-month");
      const days = Array.from({ length: 7 }, (_, i) => fromUtcDay(start + wk * 7 + i)).filter((_, i) => start + wk * 7 + i <= today);
      const first1 = days.find((d) => d.d === 1) ?? (wk === 0 ? days[0] : void 0);
      if (first1 && first1.m !== lastMonth) {
        lab.textContent = monthFmt.format(new Date(Date.UTC(first1.y, first1.m - 1, 1)));
        lastMonth = first1.m;
      }
      labels.append(lab);
      for (let i = 0; i < 7; i++) {
        const n = start + wk * 7 + i;
        const d = fromUtcDay(n);
        const cell = div(n > today ? "sq future" : "sq", "day");
        const key = dayKey(d.y, d.m, d.d);
        if (n <= today) {
          this.#tint(cell, ctx, key, long.format(new Date(Date.UTC(d.y, d.m - 1, d.d))));
          this.#cells.push({ el: cell, key });
        }
        grid.append(cell);
      }
    }
    body.append(labels, grid);
  }
  // ─── All time: year by year ────────────────────────────────────────────────────────────────
  #buildAll(body, ctx) {
    const to = wallClock(new Date(ctx.now), ctx.timeZone).year;
    const fromYear = ctx.earliest !== null ? wallClock(new Date(ctx.earliest), ctx.timeZone).year : to - 9;
    const firstYear = Math.max(fromYear, to - 29);
    const strip = div("years", "year-strip");
    if (firstYear > fromYear) strip.append(div("year more", void 0, "\u2026"));
    for (let y = firstYear; y <= to; y++) {
      const cell = div("year", "year", String(y));
      const sum = ctx.sums?.years.get(y);
      if (ctx.sums) {
        const max = ctx.sums.maxYear || 1;
        cell.classList.add("heat");
        cell.style.setProperty("--heat", String(sum ? Math.max(0.12, Math.sqrt(Math.abs(sum.value) / max)) : 0));
        cell.title = `${y}: ${formatValue(sum ? sum.value : 0, ctx.format)}`;
      }
      strip.append(cell);
      this.#years.push({ el: cell, year: y });
    }
    body.append(strip);
  }
  /** A day's heat and title, from the data's per-day sums. */
  #tint(cell, ctx, key, label2) {
    if (!ctx.sums) return;
    const sum = ctx.sums.days.get(key);
    const max = ctx.sums.maxDay || 1;
    cell.classList.add("heat");
    cell.style.setProperty("--heat", String(sum ? Math.max(0.15, Math.sqrt(Math.abs(sum.value) / max)) : 0));
    cell.title = `${label2}: ${formatValue(sum ? sum.value : 0, ctx.format)}`;
  }
  #paint(w, ctx) {
    if (this.#form === "clock") return this.#paintClock(w, ctx);
    if (this.#form === "all") {
      for (const y of this.#years) y.el.classList.add("in");
      return;
    }
    const to = wallClock(new Date(ctx.now), ctx.timeZone);
    const from = wallClock(new Date(ctx.from ?? ctx.now), ctx.timeZone);
    const toKey = dayKey(to.year, to.month, to.day);
    const fromKey = dayKey(from.year, from.month, from.day);
    for (const c of this.#cells) {
      const inRange = c.key >= fromKey && c.key <= toKey;
      c.el.classList.toggle("in", inRange);
      c.el.classList.toggle("start", c.key === fromKey);
      c.el.classList.toggle("end", c.key === toKey);
      c.el.classList.toggle("today", c.key === toKey);
    }
  }
};

// src/time-window-slider.ts
var CSS = (
  /* css */
  `
:host {
  --_track: var(--tws-track-color, color-mix(in srgb, currentColor 18%, transparent));
  --_fill: var(--tws-fill-color, color-mix(in srgb, currentColor 70%, transparent));
  --_thumb: var(--tws-thumb-color, Canvas);
  --_thumb-border: var(--tws-thumb-border-color, currentColor);
  --_notch: var(--tws-notch-color, color-mix(in srgb, currentColor 40%, transparent));
  /* A passed notch sits on the fill, so it takes the fill's colour: a contrasting dot cut a gap in it. */
  --_notch-passed: var(--tws-notch-passed-color, var(--_fill));
  --_tick: var(--tws-tick-color, color-mix(in srgb, currentColor 70%, transparent));
  --_tick-current: var(--tws-tick-current-color, currentColor);
  --_text: var(--tws-text-color, currentColor);
  --_muted: var(--tws-muted-color, color-mix(in srgb, currentColor 65%, transparent));
  --_focus: var(--tws-focus-color, currentColor);
  --_bar: var(--tws-histogram-color, color-mix(in srgb, currentColor 16%, transparent));
  --_bar-in: var(--tws-histogram-in-color, color-mix(in srgb, var(--_fill) 55%, transparent));
  --_total: var(--tws-total-color, var(--_text));
  --_heat: var(--tws-heat-color, var(--_fill));
  --_cal-in: var(--tws-calendar-in-color, color-mix(in srgb, var(--_fill) 30%, transparent));
  --_cal-edge-text: var(--tws-calendar-edge-text-color, Canvas);
  --_track-h: var(--tws-track-height, 4px);
  --_thumb-size: var(--tws-thumb-size, 18px);
  --_notch-size: var(--tws-notch-size, 6px);
  --_speed: var(--tws-transition, 120ms);
  display: block;
  min-width: 160px;
  color: var(--_text);
  font-family: var(--tws-font);
  font-size: var(--tws-font-size, 14px);
  line-height: 1.4;
  -webkit-tap-highlight-color: transparent;
}
:host([hidden]) { display: none; }
* { box-sizing: border-box; }
.control {
  padding: 0 calc(var(--_thumb-size) / 2);
  touch-action: pan-y;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
}
.rail { position: relative; height: max(32px, calc(var(--_thumb-size) + 14px)); }
.track {
  position: absolute; left: 0; right: 0; top: 50%;
  height: var(--_track-h); transform: translateY(-50%);
  border-radius: 999px; background: var(--_track); overflow: hidden;
}
.fill {
  position: absolute; left: 0; top: 0; bottom: 0;
  width: calc(var(--p, 0) * 100%);
  background: var(--_fill);
}
.notch {
  position: absolute; top: 50%;
  left: calc(var(--np, 0) * 100%);
  width: var(--_notch-size); height: var(--_notch-size);
  transform: translate(-50%, -50%);
  border-radius: 50%; background: var(--_notch);
}
.notch::before { /* a bigger, invisible hit area */
  content: ""; position: absolute; inset: -9px;
}
.notch.passed { background: var(--_notch-passed); }
.thumb {
  position: absolute; top: 50%;
  left: calc(var(--p, 0) * 100%);
  width: var(--_thumb-size); height: var(--_thumb-size);
  transform: translate(-50%, -50%);
  border-radius: 50%;
  background: var(--_thumb);
  border: 2px solid var(--_thumb-border);
  box-shadow: var(--tws-thumb-shadow, 0 1px 3px rgba(0, 0, 0, .3));
  cursor: grab;
  outline: none;
}
.thumb:focus-visible {
  outline: 2px solid var(--_focus);
  outline-offset: 3px;
}
.dragging, .dragging .thumb { cursor: grabbing; }
.fill, .thumb { transition: left var(--_speed) ease-out, width var(--_speed) ease-out; }
.dragging .fill, .dragging .thumb { transition: none; }
.ticks { position: relative; height: 1.5em; font-size: .8em; }
.tick {
  position: absolute; top: 0;
  left: calc(var(--np, 0) * 100%);
  transform: translateX(calc(var(--np, 0) * -100%));
  color: var(--_tick);
  white-space: nowrap;
  padding: 0 2px;
  font-variant-numeric: tabular-nums;
}
.tick.current { color: var(--_tick-current); font-weight: 700; }
.hist {
  position: relative; height: var(--tws-histogram-height, 26px); margin-bottom: -6px;
}
.hist[hidden] { display: none; }
.bar {
  position: absolute; bottom: 0;
  left: calc(var(--x, 0) * 100%); width: max(1px, calc(var(--w, 0) * 100% - 1px));
  height: calc(var(--h, 0) * 100%);
  background: var(--_bar);
  border-radius: 1px 1px 0 0;
  transition: background-color var(--_speed) ease-out;
}
.bar.in { background: var(--_bar-in); }
.readout {
  padding: 0 calc(var(--_thumb-size) / 2); margin-top: .35em; min-height: 1.6em;
  display: flex; flex-wrap: wrap; align-items: baseline; column-gap: .45em; row-gap: .2em;
}
.summary { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: .45em; min-width: 0; flex: 1 1 auto; }
.total { font-weight: 700; color: var(--_total); font-variant-numeric: tabular-nums; }
.total:empty { display: none; }
.label { font-weight: 600; color: var(--_text); }
.range { color: var(--_muted); font-size: .9em; font-variant-numeric: tabular-nums; }
.range:empty { display: none; }
/* The separators hang off the end of the previous part, so a wrapped line never starts with one. */
.total:not(:empty)::after, .label:has(+ .range:not(:empty))::after { content: " \xB7"; color: var(--_muted); font-weight: 400; }
.toggle {
  font: inherit; font-size: .85em; color: var(--_muted); background: none;
  border: 1px solid var(--_track); border-radius: 4px; padding: 1px 8px; cursor: pointer; margin-left: auto;
}
.toggle:hover { color: var(--_text); }
.toggle:focus-visible { outline: 2px solid var(--_focus); outline-offset: 2px; }
.toggle[aria-expanded="true"] { color: var(--_text); border-color: var(--_fill); }
.calendar { padding: .6em calc(var(--_thumb-size) / 2) 0; }
.calendar[hidden] { display: none; }
.form.enter { animation: tws-in 220ms ease-out; }
@keyframes tws-in { from { opacity: 0; transform: translateY(4px) scale(.985); } to { opacity: 1; transform: none; } }
.clock { display: block; width: min(220px, 100%); margin: 0 auto; overflow: visible; font-family: inherit; }
.clock .dial { fill: none; stroke: var(--_track); stroke-width: 7; }
.clock .arc { fill: none; stroke: var(--_fill); stroke-width: 7; stroke-linecap: round; }
.clock .arc.full { opacity: 0; }
.clock .arc.full.on { opacity: 1; }
.clock .hour { stroke: var(--_tick); stroke-width: .8; }
.clock .hour.major { stroke-width: 1.4; }
.clock .hour-label { fill: var(--_tick); font-size: 7.5px; }
.clock .mark { fill: var(--_cal-edge-text); stroke: var(--_fill); stroke-width: 2; }
.clock .mark.end { fill: var(--_fill); }
.clock .times { fill: var(--_text); font-size: 9px; font-weight: 600; font-variant-numeric: tabular-nums; }
.clock .span { fill: var(--_muted); font-size: 7.5px; }
.months { display: flex; flex-wrap: wrap; gap: .8em 1.2em; }
.month { flex: 1 1 150px; max-width: 250px; min-width: 0; }
.month-title { font-size: .85em; font-weight: 600; margin-bottom: .3em; color: var(--_text); }
.days { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 2px; font-size: .74em; font-variant-numeric: tabular-nums; }
.wd { text-align: center; color: var(--_muted); padding-bottom: 2px; }
.day { text-align: center; padding: 3px 0; border-radius: 3px; color: var(--_muted); position: relative; }
.day.heat { background: color-mix(in srgb, var(--_heat) calc(var(--heat, 0) * 55%), transparent); }
.day.in { background: var(--_cal-in); color: var(--_text); }
.day.in.heat { background: color-mix(in srgb, var(--_heat) calc(12% + var(--heat, 0) * 88%), transparent); }
/* The fill may be built from currentColor, so the text colour of an end day is set with text-fill, not color. */
.days .day.start, .days .day.end { background: var(--_fill); -webkit-text-fill-color: var(--_cal-edge-text); font-weight: 700; }
.days .day.today { box-shadow: inset 0 0 0 1.5px var(--_tick-current); }
.strip-months, .strip { display: grid; grid-template-columns: repeat(var(--cols, 53), minmax(0, 1fr)); gap: 1px; }
.strip { grid-template-rows: repeat(7, auto); grid-auto-flow: column; }
.strip-month { font-size: .66em; color: var(--_muted); white-space: nowrap; overflow: visible; height: 1.3em; }
.sq { aspect-ratio: 1; border-radius: 1px; background: color-mix(in srgb, var(--_track) 70%, transparent); }
.sq.heat { background: color-mix(in srgb, var(--_heat) calc(var(--heat, 0) * 45%), var(--_track)); }
.sq.in { background: var(--_cal-in); }
.sq.in.heat { background: color-mix(in srgb, var(--_heat) calc(15% + var(--heat, 0) * 85%), transparent); }
.strip .sq.start, .strip .sq.end { background: var(--_fill); }
.strip .sq.today { outline: 1.5px solid var(--_tick-current); outline-offset: 0; }
.sq.future { visibility: hidden; }
.sq:not(.in), .day.heat:not(.in), .year:not(.in) { opacity: .5; }
.years { display: flex; flex-wrap: wrap; gap: 3px; font-size: .74em; font-variant-numeric: tabular-nums; }
.year { flex: 1 0 3.2em; text-align: center; padding: 4px 2px; border-radius: 3px; color: var(--_muted); background: color-mix(in srgb, var(--_track) 70%, transparent); }
.year.in { background: var(--_cal-in); color: var(--_text); }
.year.in.heat { background: color-mix(in srgb, var(--_heat) calc(12% + var(--heat, 0) * 88%), transparent); }
.year.more { flex: 0 0 auto; background: none; }
@media (pointer: coarse) {
  :host { --_thumb-size: var(--tws-thumb-size, 24px); }
}
@media (prefers-reduced-motion: reduce) {
  .fill, .thumb, .bar { transition: none; }
  .form.enter { animation: none; }
}
@media (forced-colors: active) {
  .fill, .thumb, .notch.passed, .bar.in, .day.start, .day.end, .sq.start, .sq.end { background: Highlight; }
  .clock .arc { stroke: Highlight; }
  .track, .notch { background: GrayText; }
  .thumb { border-color: ButtonText; }
}
`
);
var sheet = null;
function stylesheet() {
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
  }
  return sheet;
}
var Base = globalThis.HTMLElement ?? class {
};
var h = (tag, cls, part) => {
  const e = document.createElement(tag);
  e.className = cls;
  if (part) e.setAttribute("part", part);
  return e;
};
var TimeWindowSlider = class extends Base {
  static observedAttributes = ["value", "min", "max", "notches", "locale", "time-zone", "snap", "aria-label", "format", "currency", "noun", "calendar"];
  #scale = createScale();
  #value = ALL;
  #control;
  #rail;
  #fill;
  #thumb;
  #ticks;
  #label;
  #range;
  #notchEls = [];
  #tickEls = [];
  #drag = null;
  #hist;
  #bars = [];
  #total;
  #toggle;
  #view;
  #points = null;
  #series = null;
  #sums = null;
  #formatFn = null;
  #version = 0;
  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    root.adoptedStyleSheets = [stylesheet()];
    this.#control = h("div", "control", "control");
    this.#rail = h("div", "rail");
    const track = h("div", "track", "track");
    this.#fill = h("div", "fill", "fill");
    track.append(this.#fill);
    this.#thumb = h("div", "thumb", "thumb");
    this.#thumb.tabIndex = 0;
    this.#thumb.setAttribute("role", "slider");
    this.#thumb.setAttribute("aria-orientation", "horizontal");
    this.#thumb.setAttribute("aria-valuemin", "0");
    this.#rail.append(track, this.#thumb);
    this.#ticks = h("div", "ticks");
    this.#ticks.setAttribute("aria-hidden", "true");
    this.#hist = h("div", "hist", "histogram");
    this.#hist.setAttribute("aria-hidden", "true");
    this.#hist.hidden = true;
    this.#control.append(this.#hist, this.#rail, this.#ticks);
    const readout = h("div", "readout");
    const summary = h("div", "summary");
    summary.setAttribute("aria-hidden", "true");
    this.#total = h("span", "total", "total");
    this.#label = h("span", "label", "label");
    this.#range = h("span", "range", "range");
    summary.append(this.#total, this.#label, this.#range);
    this.#toggle = h("button", "toggle", "calendar-toggle");
    this.#toggle.type = "button";
    this.#toggle.setAttribute("aria-expanded", "false");
    this.#toggle.addEventListener("click", () => this.#setCalendar(!this.calendar, true));
    readout.append(summary, this.#toggle);
    this.#view = new CalendarView();
    this.#view.root.hidden = true;
    root.append(this.#control, readout, this.#view.root);
    this.#control.addEventListener("pointerdown", this.#onPointerDown);
    this.#control.addEventListener("pointermove", this.#onPointerMove);
    this.#control.addEventListener("pointerup", this.#onPointerEnd);
    this.#control.addEventListener("pointercancel", this.#onPointerEnd);
    this.#control.addEventListener("lostpointercapture", this.#onPointerEnd);
    this.#thumb.addEventListener("keydown", this.#onKey);
    this.#rebuild();
  }
  connectedCallback() {
    this.#render();
  }
  attributeChangedCallback(name, _old, next) {
    if (name === "value") {
      const w = next === null ? null : parseWindow(next);
      this.#value = this.#scale.normalize(w ?? ALL);
      this.#render();
    } else if (name === "aria-label" || name === "format" || name === "currency" || name === "noun") {
      this.#version++;
      this.#render();
    } else if (name === "calendar") {
      this.#render();
    } else {
      this.#rebuild();
    }
  }
  // ─── Properties ─────────────────────────────────────────────────────────────────────────────
  /** The current window as a token (`3h`, `11d`, `5mo`, `all`). Accepts a token, ISO duration or hours. */
  get value() {
    return toToken(this.#value);
  }
  set value(v) {
    const w = parseWindow(v);
    if (w) {
      this.#value = this.#scale.normalize(w);
      this.#render();
    }
  }
  /** The current window as data. */
  get timeWindow() {
    return this.#value;
  }
  /** What an event would carry now. */
  get detail() {
    const t = this.#totalOf(this.#value);
    return { ...describe(this.#value, this.#calendar()), total: t ? t.value : null, count: t ? t.count : null, totalText: t ? t.text : null };
  }
  get min() {
    return this.getAttribute("min") ?? "1h";
  }
  set min(v) {
    this.setAttribute("min", v);
  }
  get max() {
    return this.getAttribute("max") ?? "all";
  }
  set max(v) {
    this.setAttribute("max", v);
  }
  get notches() {
    return this.getAttribute("notches") ?? this.#scale.notches.map(toToken).join(",");
  }
  set notches(v) {
    this.setAttribute("notches", v);
  }
  get locale() {
    return this.getAttribute("locale") ?? void 0;
  }
  set locale(v) {
    if (v) this.setAttribute("locale", v);
    else this.removeAttribute("locale");
  }
  get timeZone() {
    return this.getAttribute("time-zone") ?? void 0;
  }
  set timeZone(v) {
    if (v) this.setAttribute("time-zone", v);
    else this.removeAttribute("time-zone");
  }
  /** Half-width of each notch's magnetic zone, as a fraction of the track (default 0.025). */
  get snap() {
    return this.#scale.snap;
  }
  set snap(v) {
    this.setAttribute("snap", String(v));
  }
  /** The scale in use, for hosts that want positions or steps. */
  get scale() {
    return this.#scale;
  }
  /**
   * What the host is filtering, as `[{ at, value }]` (value defaults to 1). Optional: set it and
   * the slider draws a histogram and shows the window's total. `null` removes it.
   */
  get data() {
    return this.#points;
  }
  set data(points) {
    this.#points = Array.isArray(points) ? points : null;
    this.#series = null;
    this.#sums = null;
    this.#version++;
    this.#rebuildBars();
    this.#render();
  }
  /** `count` (default), `votes`, `currency`, `percent`, or your own `(value) => string`. */
  get format() {
    return this.#formatFn ?? this.getAttribute("format") ?? "count";
  }
  set format(v) {
    if (typeof v === "function") {
      this.#formatFn = v;
      this.#version++;
      this.#render();
    } else {
      this.#formatFn = null;
      this.setAttribute("format", String(v));
    }
  }
  /** Whether the calendar view is open (the `calendar` attribute; the viewer's toggle sets it too). */
  get calendar() {
    return this.hasAttribute("calendar");
  }
  set calendar(open) {
    this.#setCalendar(Boolean(open), false);
  }
  // ─── Internals ──────────────────────────────────────────────────────────────────────────────
  #calendar() {
    const tz = this.getAttribute("time-zone");
    let locale = this.getAttribute("locale") ?? void 0;
    try {
      if (locale) new Intl.DateTimeFormat(locale);
    } catch {
      locale = void 0;
    }
    return { locale, timeZone: tz && isTimeZone(tz) ? tz : void 0, now: Date.now() };
  }
  #formatOptions() {
    const preset = this.getAttribute("format");
    const noun = parseNoun(this.getAttribute("noun"));
    const locale = this.#calendar().locale;
    return {
      ...preset && ["count", "votes", "currency", "percent"].includes(preset) ? { preset } : {},
      ...this.getAttribute("currency") ? { currency: this.getAttribute("currency") } : {},
      ...noun ? { noun } : {},
      ...locale ? { locale } : {},
      ...this.#formatFn ? { format: this.#formatFn } : {}
    };
  }
  /** The indexed data, re-anchored to now when it has drifted more than a minute. */
  #indexed() {
    if (!this.#points) return null;
    const now = Date.now();
    if (!this.#series || now - this.#series.now > 6e4) {
      this.#series = indexData(this.#points, now);
      this.#layoutBars();
    }
    return this.#series;
  }
  #totalOf(w) {
    const s = this.#indexed();
    return s ? totalText(s, hoursOf(w), this.#formatOptions()) : null;
  }
  /** The histogram's bars: built when the data or the scale changes, then only their classes change. */
  #rebuildBars() {
    this.#hist.replaceChildren();
    this.#bars = [];
    this.#hist.hidden = !this.#points;
    if (!this.#points) return;
    this.#series = null;
    this.#indexed();
  }
  #layoutBars() {
    if (!this.#series) return;
    const bins = histogram(this.#series, this.#scale, 48);
    if (this.#bars.length !== bins.length) {
      this.#hist.replaceChildren();
      this.#bars = bins.map((bin) => {
        const el = h("span", "bar", "bar");
        this.#hist.append(el);
        return { el, bin };
      });
    }
    const max = bins.reduce((m, b) => Math.max(m, Math.abs(b.value)), 0) || 1;
    bins.forEach((bin, i) => {
      const bar = this.#bars[i];
      bar.bin = bin;
      const detent = this.#scale.allTime && i === bins.length - 1;
      bar.el.style.setProperty("--x", String(detent ? bin.p0 + (bin.p1 - bin.p0) * 0.3 : bin.p0));
      bar.el.style.setProperty("--w", String(detent ? (bin.p1 - bin.p0) * 0.4 : bin.p1 - bin.p0));
      bar.el.style.setProperty("--h", String(bin.value ? Math.max(0.08, Math.sqrt(Math.abs(bin.value) / max)) : 0));
    });
  }
  #setCalendar(open, byViewer) {
    if (open === this.calendar) return;
    if (open) this.setAttribute("calendar", "");
    else this.removeAttribute("calendar");
    if (byViewer) this.dispatchEvent(new CustomEvent("calendar-toggle", { bubbles: true, composed: true, detail: { open } }));
  }
  #calendarSums() {
    if (!this.#points) return null;
    const tz = this.#calendar().timeZone ?? "";
    if (!this.#sums || this.#sums.tz !== tz) this.#sums = { tz, sums: calendarSums(this.#points, tz || void 0) };
    return this.#sums.sums;
  }
  #rebuild() {
    const opts = {};
    const min = parseWindow(this.getAttribute("min") ?? "");
    const max = parseWindow(this.getAttribute("max") ?? "");
    const notches = this.getAttribute("notches");
    const snap = Number.parseFloat(this.getAttribute("snap") ?? "");
    if (min) opts.min = min;
    if (max) opts.max = max;
    if (notches !== null) opts.notches = parseNotches(notches);
    if (Number.isFinite(snap)) opts.snap = snap;
    this.#scale = createScale(opts);
    const attr = this.getAttribute("value");
    const w = attr === null ? null : parseWindow(attr);
    this.#value = this.#scale.normalize(w ?? this.#value);
    for (const e of this.#notchEls) e.remove();
    this.#ticks.replaceChildren();
    this.#notchEls = [];
    this.#tickEls = [];
    for (const n of this.#scale.notches) {
      const p = String(this.#scale.toPosition(n));
      const dot = h("span", "notch", "notch");
      dot.dataset.token = toToken(n);
      dot.setAttribute("aria-hidden", "true");
      dot.style.setProperty("--np", p);
      this.#rail.insertBefore(dot, this.#thumb);
      this.#notchEls.push(dot);
      const tick = h("span", "tick", "notch-label");
      tick.dataset.token = toToken(n);
      tick.textContent = shortLabel(n);
      tick.style.setProperty("--np", p);
      this.#ticks.append(tick);
      this.#tickEls.push(tick);
    }
    this.#thumb.setAttribute("aria-valuemax", String(this.#scale.stops.length - 1));
    if (this.#points) {
      this.#series = null;
      this.#indexed();
    }
    this.#render();
  }
  #render() {
    const w = this.#value;
    const p = this.#scale.toPosition(w);
    this.#control.style.setProperty("--p", String(p));
    const text = label(w);
    let range2 = null;
    try {
      range2 = formatRange(w, this.#calendar());
    } catch {
      range2 = null;
    }
    const total = this.#totalOf(w);
    this.#total.textContent = total ? total.text : "";
    this.#label.textContent = text;
    this.#range.textContent = range2 ?? "";
    this.#thumb.setAttribute("aria-valuenow", String(this.#scale.indexOf(w)));
    this.#thumb.setAttribute("aria-valuetext", [total?.text, text, range2].filter(Boolean).join(", "));
    for (const b of this.#bars) b.el.classList.toggle("in", b.bin.p0 < p - 1e-9 || p === 0 && b.bin.p0 === 0 || w.unit === "all");
    const open = this.calendar;
    this.#toggle.textContent = open ? "Hide calendar" : "Show calendar";
    this.#toggle.setAttribute("aria-expanded", String(open));
    this.#view.root.hidden = !open;
    if (open) {
      const cal = this.#calendar();
      const hrs = hoursOf(w);
      this.#view.update(w, {
        now: cal.now,
        timeZone: cal.timeZone,
        locale: cal.locale,
        from: hrs === null ? null : cal.now - hrs * 36e5,
        sums: this.#calendarSums(),
        format: this.#formatOptions(),
        earliest: this.#series?.earliest ?? (this.#points ? this.#indexed()?.earliest ?? null : null),
        version: this.#version
      });
    }
    this.#thumb.setAttribute("aria-label", this.getAttribute("aria-label") ?? "Time window");
    const hw = w.unit === "all" ? Infinity : this.#scale.toPosition(w);
    for (const [i, n] of this.#scale.notches.entries()) {
      const passed = (n.unit === "all" ? 1 : this.#scale.toPosition(n)) <= hw + 1e-9;
      const current = sameWindow(n, w);
      const dot = this.#notchEls[i];
      const tick = this.#tickEls[i];
      dot.classList.toggle("passed", passed);
      dot.setAttribute("part", passed ? "notch notch-passed" : "notch");
      tick.classList.toggle("current", current);
      tick.setAttribute("part", current ? "notch-label notch-label-current" : "notch-label");
    }
  }
  /** Set the value; fire `input` if it changed. Returns whether it changed. */
  #set(w) {
    const next = this.#scale.normalize(w);
    if (sameWindow(next, this.#value)) return false;
    this.#value = next;
    this.#render();
    this.#emit("input");
    return true;
  }
  #emit(type) {
    this.dispatchEvent(new CustomEvent(type, { bubbles: true, composed: true, detail: this.detail }));
  }
  #positionOf(e) {
    const r = this.#rail.getBoundingClientRect();
    return r.width > 0 ? (e.clientX - r.left) / r.width : 0;
  }
  #onPointerDown = (e) => {
    if (e.button !== 0 || this.#drag) return;
    const target = e.composedPath()[0];
    const notch = target instanceof HTMLElement ? target.closest("[data-token]") : null;
    this.#drag = { id: e.pointerId, start: this.#value };
    this.#control.setPointerCapture(e.pointerId);
    this.#control.classList.add("dragging");
    const w = notch ? parseWindow(notch.dataset.token ?? "") : null;
    this.#set(w ?? this.#scale.fromPosition(this.#positionOf(e)));
    this.#render();
    this.#thumb.focus({ preventScroll: true });
    e.preventDefault();
  };
  #onPointerMove = (e) => {
    if (!this.#drag || e.pointerId !== this.#drag.id) return;
    this.#set(this.#scale.fromPosition(this.#positionOf(e)));
  };
  #onPointerEnd = (e) => {
    if (!this.#drag || e.pointerId !== this.#drag.id) return;
    const { start } = this.#drag;
    this.#drag = null;
    this.#control.classList.remove("dragging");
    if (this.#control.hasPointerCapture(e.pointerId)) this.#control.releasePointerCapture(e.pointerId);
    if (!sameWindow(start, this.#value)) this.#emit("change");
  };
  #onKey = (e) => {
    const s = this.#scale;
    const v = this.#value;
    let next;
    switch (e.key) {
      case "ArrowRight":
      case "ArrowUp":
        next = s.step(v, 1);
        break;
      case "ArrowLeft":
      case "ArrowDown":
        next = s.step(v, -1);
        break;
      case "PageUp":
        next = s.jump(v, 1);
        break;
      case "PageDown":
        next = s.jump(v, -1);
        break;
      case "Home":
        next = s.min;
        break;
      case "End":
        next = s.max;
        break;
      default:
        return;
    }
    e.preventDefault();
    if (this.#set(next)) this.#emit("change");
  };
};
function defineTimeWindowSlider(tag = "time-window-slider") {
  if (typeof customElements === "undefined" || customElements.get(tag)) return;
  customElements.define(tag, tag === "time-window-slider" ? TimeWindowSlider : class extends TimeWindowSlider {
  });
}
defineTimeWindowSlider();
export {
  ALL,
  CalendarView,
  DEFAULT_NOTCHES,
  HUMANE_STOPS,
  KEY_STEPS,
  MONTH_FORM_MAX_HOURS,
  TimeWindowSlider,
  UNIT_HOURS,
  aggregateOf,
  calendarSums,
  createScale,
  dayKey,
  defineTimeWindowSlider,
  describe,
  formOf,
  formatRange,
  formatValue,
  fromHours,
  histogram,
  hoursOf,
  indexData,
  isTimeZone,
  label,
  parseISO,
  parseNotches,
  parseNoun,
  parseToken,
  parseWindow,
  roundHours,
  sameWindow,
  shortLabel,
  toISO,
  toToken,
  totalText,
  wallClock,
  weekStart,
  windowBounds
};
