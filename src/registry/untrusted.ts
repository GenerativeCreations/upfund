/**
 * Stranger text is always data (security H3). Every string an op declares as stranger-written is
 * returned in a structured field, `{ untrusted: { text, author: 'public' } }`, never inside an
 * inline wrapper such as `<untrusted>…</untrusted>` (content could close that and escape it).
 * JSON escaping keeps the text inside its string; the field name tells an agent what it is.
 */
export interface UntrustedText {
  untrusted: { text: string; author: 'public' };
}

export const untrusted = (text: string): UntrustedText => ({ untrusted: { text, author: 'public' } });

export const isUntrusted = (v: unknown): v is UntrustedText =>
  Boolean(v && typeof v === 'object' && 'untrusted' in v && typeof (v as UntrustedText).untrusted?.text === 'string');

/**
 * Wrap the strings at each path. Paths are dotted, with `[]` for "every element":
 * `items[].title`, `item.comments[].body`, `features[].title`; a path ending in `[]` wraps each string
 * of a list. A string whose object is vetted (`source: 'maintainer'`, or `reviewed_at` set: the
 * maintainer adopted or reviewed it) stays plain. `accepted_at` alone vets every field but the
 * `body`: pricing an item decides its title, not words nobody reviewed (as vettedText in vetted.ts).
 * Everything else is wrapped.
 * Returns a new value; the input is not modified.
 */
export function markUntrusted<T>(value: T, paths: string[] | undefined): T {
  if (!paths?.length || value === null || typeof value !== 'object') return value;
  let out: unknown = structuredClone(value);
  for (const path of paths) out = wrapAt(out, path.split('.'));
  return out as T;
}

function wrapAt(node: unknown, parts: string[]): unknown {
  if (node === null || typeof node !== 'object' || !parts.length) return node;
  const [head, ...rest] = parts;
  const many = head.endsWith('[]');
  const key = many ? head.slice(0, -2) : head;
  const obj = node as Record<string, unknown>;
  if (!(key in obj)) return node;
  if (many) {
    if (Array.isArray(obj[key])) obj[key] = (obj[key] as unknown[]).map((el) => (rest.length ? wrapAt(el, rest) : typeof el === 'string' ? untrusted(el) : el));
    return node;
  }
  if (rest.length) {
    obj[key] = wrapAt(obj[key], rest);
    return node;
  }
  const vetted = obj.source === 'maintainer' || Boolean(obj.reviewed_at) || (Boolean(obj.accepted_at) && key !== 'body');
  if (typeof obj[key] === 'string' && !vetted) obj[key] = untrusted(obj[key] as string);
  return node;
}
