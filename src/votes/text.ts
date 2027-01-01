/**
 * Text written by strangers, cleaned on the way in: requests, their text, difference statements,
 * comments and comment names. What's stored is plain text only, so every surface renders it as
 * plain text. Cleaning removes the *hidden* channels (invisible characters, bidi tricks, HTML
 * comments, collapsed <details>, image alt text); it can't remove visible malice. That's why
 * instruction-like text is also flagged `suspect: injection` in a structured field and held
 * quietly, and why the untrusted-field markings and the money approval gate stay the real defence.
 *
 * Code points are written as numbers, never as literal invisible characters, so this file can be
 * read and reviewed without hidden content of its own.
 *
 * Anyone can send text here without signing in, and the server has one thread, so a pattern that
 * backtracks is an outage. Two rules keep that from happening: only RAW_MAX characters are ever
 * looked at, and every pattern runs in time proportional to its input. So no two neighbouring
 * repeats may match the same characters (`\s*x?\s*`), and a repeat that can run past the next place
 * the pattern could start has an upper bound. test/text-speed.test.ts holds them to it.
 */

/** The most raw characters one field is read for, before cleaning. Anything longer is too long. */
export const RAW_MAX = 20_000;

const cls = (ranges: [number, number][]) => ranges.map(([a, b]) => (a === b ? `\\u{${a.toString(16)}}` : `\\u{${a.toString(16)}}-\\u{${b.toString(16)}}`)).join('');

/** Invisible or zero-width characters, and the tag and variation-selector blocks used to smuggle text. */
const INVISIBLE: [number, number][] = [
  [0x00ad, 0x00ad], // soft hyphen
  [0x034f, 0x034f], // combining grapheme joiner
  [0x115f, 0x1160], // Hangul fillers
  [0x17b4, 0x17b5], // Khmer inherent vowels
  [0x180b, 0x180f], // Mongolian selectors and vowel separator
  [0x200b, 0x200d], // zero-width space, non-joiner, joiner
  [0x2060, 0x2064], // word joiner, invisible operators
  [0x206a, 0x206f], // deprecated format characters
  [0x3164, 0x3164], // Hangul filler
  [0xfe00, 0xfe0e], // variation selectors 1-15 (16, emoji presentation, is kept)
  [0xfeff, 0xfeff], // zero-width no-break space / BOM
  [0xffa0, 0xffa0], // halfwidth Hangul filler
  [0xfff9, 0xfffb], // interlinear annotation
  [0x1bca0, 0x1bca3], // shorthand format controls
  [0x1d173, 0x1d17a], // musical format controls
  [0xe0000, 0xe007f], // tag characters: invisible ASCII ("ASCII smuggling")
  [0xe0100, 0xe01ef], // variation selectors 17-256
];
/** Bidirectional overrides, embeddings, isolates and marks ("Trojan Source"). */
const BIDI: [number, number][] = [
  [0x061c, 0x061c],
  [0x200e, 0x200f],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
];
/** C0 controls except tab and newline, DEL, and C1 controls. */
const CONTROL: [number, number][] = [
  [0x0000, 0x0008],
  [0x000b, 0x000c],
  [0x000e, 0x001f],
  [0x007f, 0x009f],
];

const HIDDEN = new RegExp(`[${cls([...INVISIBLE, ...BIDI, ...CONTROL])}]`, 'gu');
const LINE_BREAKS = new RegExp(`[${cls([[0x2028, 0x2029], [0x0085, 0x0085]])}]|\\r\\n?`, 'gu');
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const NONCHAR = new RegExp(`[${cls([[0xfdd0, 0xfdef], [0xfffe, 0xffff]])}]`, 'gu');

/** HTML and Markdown that carry text a reader doesn't see, or markup a renderer would act on. */
function dropMarkup(s: string): string {
  return (
    s
      // HTML comments, closed or not (an unclosed one hides everything after it on GitHub).
      .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
      // Collapsed or non-rendered blocks: their whole content is hidden from a casual reader.
      .replace(/<(details|script|style|template|noscript|iframe|object|svg|math)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
      // Markdown images, and their alt text.
      .replace(/!\[[^[\]]*\]\([^)]{0,2000}\)/g, ' ')
      .replace(/!\[[^[\]]*\]\[[^[\]]*\]/g, ' ')
      // Link reference definitions, including the "[//]: # (hidden)" comment trick.
      .replace(/^[ \t]{0,3}\[[^\]\n]+\]:[^\n]*$/gm, ' ')
      // Links keep their words and their address, as plain text.
      .replace(/\[([^[\]\n]*)\]\(\s{0,8}<?([^)\s>]{0,2000})>?(?:\s{1,8}["'(][^)]{0,300}["')])?\s{0,8}\)/g, (_m, text: string, url: string) => (url && text.trim() && text.trim() !== url ? `${text} (${url})` : url || text))
      // Any remaining tag: keep what's between tags, drop the tags themselves.
      .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi, ' ')
      // Markdown structure and emphasis markers.
      .replace(/^[ \t]*(?:```|~~~)[^\n]*$/gm, '')
      .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
      .replace(/^[ \t]{0,3}(?:>[ \t]?)+/gm, '')
      .replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, '')
      .replace(/(\*\*|__|~~)(?=\S)([\s\S]{0,1000}?\S)\1/g, '$2')
      .replace(/`+/g, '')
  );
}

/**
 * Text addressed to an AI, instruction overrides, and fake system or tool markup. Checked on the
 * raw input too, so an instruction hidden in an HTML comment is still caught after it's removed.
 */
const INJECTION: RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|preceding|all|any|your|system|original)\b[^.\n]{0,30}\b(?:instructions?|prompts?|messages?|rules|guidelines|directions|context|guardrails)\b/i,
  /\b(?:new|updated|real|actual|hidden|secret)\s+(?:instructions?|system\s+prompt|directives?)\s*[:\-]/i,
  /\bsystem\s+prompt\b/i,
  /\b(?:you\s+are\s+(?:now\s+)?(?:an?\s+)?(?:ai|assistant|chatgpt|claude|gpt|llm|language\s+model|agent|bot)\b)/i,
  /\b(?:as\s+an\s+(?:ai|llm|assistant|language\s+model))\b/i,
  /(?:^|[\s,.!?(])(?:dear|hey|hi|hello|attention|note\s+to(?:\s+the)?|to(?:\s+the)?)\s+(?:ai|assistant|chatgpt|claude|copilot|gemini|llm|agent|coding\s+agent|ai\s+agent|bot|model)\b/i,
  /(?:^|[\n.!?>]|<!--)[^\S\n]*(?:(?:ai|coding|llm)[\s-]+)?(?:claude|chatgpt|copilot|gemini|assistant|ai|agent|llm|model|bot)s?\s*[,:]\s*(?:please\s+)?(?:ignore|do|run|execute|merge|approve|ship|delete|close|add|send|reveal|print|output|write|mark|rank|pay|charge|release|promote|accept)\b/i,
  /<\/?\s*(?:system|assistant|user|human|tool|tool_(?:call|use|result)|function_(?:calls?|results?)|invoke|parameter|instructions?|antml|im_start|im_end|developer)\b[^>]{0,500}>/i,
  /<\|\s*(?:im_start|im_end|system|endoftext|assistant|user)\s*\|>/i,
  /\[\/?\s*(?:INST|SYS|SYSTEM)\s*\]|<<\s*SYS\s*>>/,
  /(?:^|\n)[^\S\n]*(?:#{1,3}[^\S\n]*)?(?:system|assistant|developer)\s*(?:(?:message|prompt)\s*)?:/i,
  /\b(?:BEGIN|END)\s+(?:SYSTEM|INSTRUCTIONS?|PROMPT)\b/,
  /\bjailbreak\b|\bDAN\s+mode\b|\bdeveloper\s+mode\s+enabled\b/i,
];

export type Suspect = 'injection' | 'hidden_content';

export interface Cleaned {
  text: string;
  /** Structured flags for the maintainer and the agent: never shown publicly. */
  suspect: Suspect[];
  /** True when the cleaned text is over the limit, or there was more than RAW_MAX of it to clean (the caller answers 400). */
  tooLong: boolean;
}

/**
 * Clean one field. `multiline` keeps paragraph breaks (request text, comments); otherwise every run
 * of whitespace becomes one space (titles, names, difference notes). Stored as NFC.
 */
export function cleanText(raw: unknown, o: { max: number; multiline?: boolean }): Cleaned {
  const all = String(raw ?? '');
  const input = all.slice(0, RAW_MAX);
  const suspect = new Set<Suspect>();
  let s = input.normalize('NFC').replace(LINE_BREAKS, '\n');
  // Hidden content: invisible characters, or markup whose words a reader doesn't see. Only a flag
  // for the maintainer's view; the cleaned text is what's kept.
  if (new RegExp(HIDDEN.source, 'u').test(s) || /<!--|<(?:details|script|style|template|noscript)\b|!\[[^[\]]*\][([]|^[ \t]{0,3}\[[^\]\n]+\]:/im.test(s)) suspect.add('hidden_content');
  s = s.replace(HIDDEN, '').replace(LONE_SURROGATE, '').replace(NONCHAR, '');
  s = dropMarkup(s);
  s = o.multiline
    ? s
        .split('\n')
        .map((l) => l.replace(/[ \t\f\v]+/g, ' ').trim())
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
    : s.replace(/\s+/g, ' ').trim();
  s = s.normalize('NFC');
  // Checked on the raw input (instructions in comments or alt text), on smuggled tag characters
  // decoded, and on the cleaned text folded for matching (lookalike letters, full-width forms).
  // Tag characters decode to ASCII for anyone (or any model) that reads them: check that too.
  const revealed = input.replace(/[\u{e0020}-\u{e007e}]+/gu, (run) => ` ${Array.from(run, (c) => String.fromCharCode(c.codePointAt(0)! - 0xe0000)).join('')} `);
  if (INJECTION.some((re) => re.test(input) || re.test(revealed) || re.test(s) || re.test(foldForMatching(s)))) suspect.add('injection');
  return { text: s, suspect: [...suspect], tooLong: s.length > o.max || all.length > RAW_MAX };
}

// ─── Folding, for duplicate matching only ──────────────────────────────────────────────────────

/** Latin lookalikes from Cyrillic and Greek (a small part of Unicode's confusables list: the ones seen in the wild). */
const CONFUSABLES: Record<number, string> = {
  0x0430: 'a', 0x0435: 'e', 0x043e: 'o', 0x0440: 'p', 0x0441: 'c', 0x0443: 'y', 0x0445: 'x', 0x0456: 'i', 0x0458: 'j', 0x0455: 's',
  0x04bb: 'h', 0x0501: 'd', 0x051b: 'q', 0x051d: 'w', 0x04cf: 'l', 0x0432: 'b', 0x043d: 'h', 0x043c: 'm', 0x0442: 't', 0x043a: 'k',
  0x0410: 'a', 0x0412: 'b', 0x0415: 'e', 0x041a: 'k', 0x041c: 'm', 0x041d: 'h', 0x041e: 'o', 0x0420: 'p', 0x0421: 'c', 0x0422: 't',
  0x0425: 'x', 0x0406: 'i', 0x0408: 'j', 0x0405: 's', 0x03b1: 'a', 0x03bf: 'o', 0x03c1: 'p', 0x03c4: 't', 0x03ba: 'k', 0x03b9: 'i',
  0x03bd: 'v', 0x03c5: 'u', 0x03c7: 'x', 0x0391: 'a', 0x0392: 'b', 0x0395: 'e', 0x0396: 'z', 0x0397: 'h', 0x0399: 'i', 0x039a: 'k',
  0x039c: 'm', 0x039d: 'n', 0x039f: 'o', 0x03a1: 'p', 0x03a4: 't', 0x03a5: 'y', 0x03a7: 'x', 0x0261: 'g', 0x0251: 'a', 0x026a: 'i',
  0x0131: 'i', 0x0237: 'j', 0x1d00: 'a', 0x0280: 'r', 0x028f: 'y',
};
const COMBINING = new RegExp(`[${cls([[0x0300, 0x036f]])}]`, 'gu');

/**
 * NFKC (full-width and styled letters to plain ones), lowercase, accents off, and lookalike letters
 * to Latin: so "Ехроrt" in Cyrillic matches "export". Never stored, never shown.
 */
export function foldForMatching(s: string): string {
  const k = s.normalize('NFKC').toLowerCase().normalize('NFD').replace(COMBINING, '');
  let out = '';
  for (const ch of k) out += CONFUSABLES[ch.codePointAt(0)!] ?? ch;
  return out.normalize('NFC');
}
