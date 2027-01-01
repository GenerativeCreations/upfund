/**
 * Vouch's file format (https://github.com/mitchellh/vouch): `VOUCHED.td` or `.github/VOUCHED.td`.
 *
 *   one handle per line, sorted, without `@`       someone
 *   an optional platform prefix                    github:someone
 *   a denounced handle is prefixed with `-`        -someone spam in three repos
 *   optional details follow a space                someone met at a conference
 *   `#` starts a comment                           # maintainers: add yourself below
 *
 * Parsing keeps every line exactly as written (its text and its own line ending), so writing an
 * untouched file gives back the same bytes: comments, blank lines, CRLF and lines this parser
 * doesn't understand ("junk") all survive. Only `github:` handles, or handles with no platform,
 * apply to GitHub. A `#` after a handle is part of the details (a reason may mention "#123").
 */

export type Line =
  | { kind: 'entry'; raw: string; eol: string; handle: string; platform: string | null; denounced: boolean; details: string | null }
  | { kind: 'comment' | 'blank' | 'junk'; raw: string; eol: string };

export interface VouchFile {
  lines: Line[];
}

/** A GitHub login (the same rule as names.ts), and a platform name. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const PLATFORM = /^[a-z][a-z0-9-]{0,31}$/;
const ENTRY = /^(-?)(?:([A-Za-z][A-Za-z0-9-]{0,31}):)?([^\s:#@]+)(?:[ \t]+(.*))?$/;

/** A handle is valid for its platform: a GitHub login for github (or none); any short token otherwise. */
const validHandle = (platform: string | null, handle: string) => (platform === null || platform === 'github' ? LOGIN.test(handle) : /^[A-Za-z0-9._-]{1,100}$/.test(handle));

function parseLine(raw: string, eol: string): Line {
  const text = raw.trim();
  if (!text) return { kind: 'blank', raw, eol };
  if (text.startsWith('#')) return { kind: 'comment', raw, eol };
  const m = ENTRY.exec(text);
  if (!m) return { kind: 'junk', raw, eol };
  const platform = m[2] ? m[2].toLowerCase() : null;
  if (platform !== null && !PLATFORM.test(platform)) return { kind: 'junk', raw, eol };
  if (!validHandle(platform, m[3])) return { kind: 'junk', raw, eol };
  const details = m[4]?.trim() || null;
  return { kind: 'entry', raw, eol, handle: m[3], platform, denounced: m[1] === '-', details };
}

/** Every line, with its own ending (`\n`, `\r\n`, or none on a last line without one). */
export function parseVouchFile(text: string): VouchFile {
  const lines: Line[] = [];
  const re = /([^\r\n]*)(\r\n|\n|\r|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m[0] === '' && m.index >= text.length) break;
    lines.push(parseLine(m[1], m[2]));
    if (m[2] === '') break;
  }
  return { lines };
}

/** The file as text: each line as it was, and new lines in the file's own line ending. */
export const writeVouchFile = (f: VouchFile) => f.lines.map((l) => l.raw + l.eol).join('');

/** Does this entry speak about a GitHub account? (`github:` or no platform.) */
export const onGitHub = (l: Line): l is Extract<Line, { kind: 'entry' }> => l.kind === 'entry' && (l.platform === null || l.platform === 'github');

export interface Entry {
  handle: string;
  denounced: boolean;
  details: string | null;
}
/**
 * The GitHub entries, by lowercase login. When a handle appears twice, a denouncement wins (the
 * safer reading of a contradictory file).
 */
export function githubEntries(f: VouchFile): Map<string, Entry> {
  const out = new Map<string, Entry>();
  for (const l of f.lines) {
    if (!onGitHub(l)) continue;
    const k = l.handle.toLowerCase();
    const prev = out.get(k);
    if (!prev || (l.denounced && !prev.denounced)) out.set(k, { handle: l.handle, denounced: l.denounced, details: l.details });
  }
  return out;
}

/** The file's line ending for new lines: the first one it uses, else `\n`. */
const eolOf = (f: VouchFile) => f.lines.find((l) => l.eol)?.eol ?? '\n';
/** Vouch keeps entries sorted by handle (case-insensitive), whatever their prefix. */
const sortKey = (l: Extract<Line, { kind: 'entry' }>) => `${l.handle.toLowerCase()}\u0000${l.platform ?? ''}`;

/** One entry's line as Vouch writes it. Details are one line, with no line breaks. */
export function entryLine(o: { handle: string; denounced?: boolean; details?: string | null; platform?: string | null }) {
  if (!LOGIN.test(o.handle)) throw new Error('bad_handle');
  const details = (o.details ?? '').replace(/[\r\n]+/g, ' ').trim();
  return `${o.denounced ? '-' : ''}${o.platform ? `${o.platform}:` : ''}${o.handle}${details ? ` ${details}` : ''}`;
}

export type Change = { action: 'vouch' | 'denounce'; handle: string; reason?: string | null };
export interface Applied {
  file: VouchFile;
  /** added: a new line; replaced: the handle's line changed; unchanged: it already says so. */
  outcome: 'added' | 'replaced' | 'unchanged';
  line: string;
  /** The line it replaced, if any. */
  was: string | null;
}

/**
 * The file with one person vouched for or denounced: their existing GitHub line is replaced in
 * place, or a new line goes in sorted order among the entries (after the last one when the file
 * has none sorted before it). A person listed twice is read as githubEntries reads them (a
 * denouncement wins); reversing that leaves them one line. Every other line is untouched.
 */
export function applyChange(f: VouchFile, c: Change): Applied {
  const denounced = c.action === 'denounce';
  const lines = f.lines.slice();
  const theirs = lines.filter((l) => onGitHub(l) && l.handle.toLowerCase() === c.handle.toLowerCase()) as Extract<Line, { kind: 'entry' }>[];
  if (theirs.length) {
    const at = lines.indexOf(theirs.find((l) => l.denounced) ?? theirs[0]);
    const old = lines[at] as Extract<Line, { kind: 'entry' }>;
    if (old.denounced === denounced && (!c.reason || (old.details ?? '') === c.reason.trim())) return { file: f, outcome: 'unchanged', line: old.raw.trim(), was: null };
    const line = entryLine({ handle: old.handle, platform: old.platform, denounced, details: c.reason ?? (denounced === old.denounced ? old.details : null) });
    lines[at] = { ...old, raw: line, denounced, details: c.reason?.trim() || null };
    const kept = old.denounced === denounced ? lines : lines.filter((l, i) => i === at || !(theirs as Line[]).includes(l));
    return { file: { lines: kept }, outcome: 'replaced', line, was: old.raw.trim() };
  }
  const line = entryLine({ handle: c.handle, denounced, details: c.reason ?? null });
  const eol = eolOf(f);
  const fresh = parseLine(line, eol) as Extract<Line, { kind: 'entry' }>;
  const entries = lines.map((l, i) => [l, i] as const).filter(([l]) => l.kind === 'entry') as [Extract<Line, { kind: 'entry' }>, number][];
  const after = entries.find(([l]) => sortKey(l) > sortKey(fresh));
  let pos: number;
  if (after) pos = after[1];
  else if (entries.length) pos = entries[entries.length - 1][1] + 1;
  else {
    // No entries yet: after the leading comments and blank lines.
    pos = lines.length;
    while (pos > 0 && lines[pos - 1].kind === 'blank') pos--;
  }
  // Going in after a last line with no line ending: that line gets one, and the new last line
  // keeps the file's "no newline at the end".
  let own = eol;
  if (pos === lines.length && pos > 0 && lines[pos - 1].eol === '') {
    lines[pos - 1] = { ...lines[pos - 1], eol };
    own = '';
  }
  lines.splice(pos, 0, { ...fresh, eol: own });
  return { file: { lines }, outcome: 'added', line, was: null };
}

/** A unified diff of one file's change, for a commit (3 lines of context, one hunk). */
export function unifiedDiff(path: string, before: string, after: string, o: { created?: boolean } = {}): string {
  const a = before === '' ? [] : before.replace(/\r?\n$/, '').split(/\r?\n/);
  const b = after.replace(/\r?\n$/, '').split(/\r?\n/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) (endA--, endB--);
  if (start === endA && start === endB) return '';
  const from = Math.max(0, start - 3);
  const toA = Math.min(a.length, endA + 3);
  const toB = Math.min(b.length, endB + 3);
  const body = [...a.slice(from, start).map((l) => ` ${l}`), ...a.slice(start, endA).map((l) => `-${l}`), ...b.slice(start, endB).map((l) => `+${l}`), ...a.slice(endA, toA).map((l) => ` ${l}`)];
  const range = (s: number, n: number) => (n === 0 ? `${s},0` : n === 1 ? `${s + 1}` : `${s + 1},${n}`);
  return [
    `--- ${o.created ? '/dev/null' : `a/${path}`}`,
    `+++ b/${path}`,
    `@@ -${range(from, toA - from)} +${range(from, toB - from)} @@`,
    ...body,
    '',
  ].join('\n');
}
