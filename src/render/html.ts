/**
 * Escaping for every surface that shows text written by strangers. Request titles, bodies,
 * comments, author names and difference notes are all attacker-controlled; they only ever pass
 * through here. Nothing is inserted as markup.
 */

// C0 controls (except tab and newline), DEL, and the bidirectional overrides and isolates that can
// make text display in a misleading order.
const UNSAFE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]/g;
// What XML 1.0 forbids outright (lone surrogates, U+FFFE/U+FFFF): one of these breaks an SVG.
const NOT_XML = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uFFFE\uFFFF]/g;

/** Stranger text made safe to show anywhere: controls, bidi tricks and non-XML characters removed. */
export const clean = (v: unknown) => String(v ?? '').replace(UNSAFE, '').replace(NOT_XML, '');

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** Text (or an attribute value) for HTML and XML alike. */
export const esc = (v: unknown) => clean(v).replace(/[&<>"']/g, (c) => ESC[c]);

/** Markup this module built itself. The only way to put markup into a template. */
export class Raw {
  constructor(readonly value: string) {}
  toString() {
    return this.value;
  }
}
export const raw = (s: string) => new Raw(s);

type Part = Raw | string | number | boolean | null | undefined | Part[];
const part = (v: Part): string => (v instanceof Raw ? v.value : Array.isArray(v) ? v.map(part).join('') : v === null || v === undefined || v === false ? '' : esc(v));

/** A template whose every interpolation is escaped unless it is Raw (or a list of Raw). */
export function html(strings: TemplateStringsArray, ...values: Part[]): Raw {
  return new Raw(strings.reduce((out, s, i) => out + s + (i < values.length ? part(values[i]) : ''), ''));
}

/** Only http(s) links, never javascript: or data:. Returns null for anything else. */
export function safeUrl(v: unknown): string | null {
  try {
    const u = new URL(String(v ?? ''));
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/** Plain text with its web links made clickable, and nothing else: `rel` marks them as the public's. */
export function linkify(text: unknown): Raw {
  const s = clean(text);
  const out: string[] = [];
  let at = 0;
  for (const m of s.matchAll(/\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]]/g)) {
    const href = safeUrl(m[0]);
    out.push(esc(s.slice(at, m.index)));
    out.push(href ? `<a href="${esc(href)}" rel="nofollow ugc noopener noreferrer">${esc(m[0])}</a>` : esc(m[0]));
    at = m.index! + m[0].length;
  }
  out.push(esc(s.slice(at)));
  return raw(out.join(''));
}

/** JSON inside a `<script type="application/json">` data block: `<` can't close the element. */
export const jsonData = (v: unknown) => raw(JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029'));
