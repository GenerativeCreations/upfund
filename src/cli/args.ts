/**
 * Turning a command line into an operation's input, from the operation's own JSON Schema:
 *   upfund items accept <id> --goal-usd 250 --days 30
 * Path parameters (other than `project`) are positional, in path order; `project` comes from
 * `--project` or the default. Everything else is a flag, typed by the schema. `--input` takes
 * the whole input as JSON (or `@file.json`), which agents may prefer.
 */
import { readFileSync } from 'node:fs';
import type { JsonSchema, OpDescription } from './http';

export const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
const camel = (s: string) => s.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());

export interface Parsed {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

/** Generic argv split: `--k v`, `--k=v`, `--flag`, `--no-flag`; repeated keys collect. */
export function splitArgs(argv: string[], booleans: Set<string> = new Set()): Parsed {
  const positionals: string[] = [];
  const flags: Parsed['flags'] = {};
  const put = (k: string, v: string | boolean) => {
    const prev = flags[k];
    flags[k] = prev === undefined || typeof prev === 'boolean' || typeof v === 'boolean' ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!a.startsWith('--')) {
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const key = camel(eq > 0 ? a.slice(2, eq) : a.slice(2));
    if (eq > 0) put(key, a.slice(eq + 1));
    else if (key.startsWith('no') && /^no[A-Z]/.test(key) && booleans.has(key[2].toLowerCase() + key.slice(3))) put(key[2].toLowerCase() + key.slice(3), false);
    else if (booleans.has(key) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) put(key, true);
    else put(key, argv[++i]);
  }
  return { positionals, flags };
}

/** The schema a nullable field has when it isn't null (`X | null` → X), or undefined when it isn't nullable. */
const unlessNull = (s: JsonSchema | undefined): JsonSchema | undefined => {
  const rest = s?.anyOf?.filter((x) => x.type !== 'null');
  return rest && rest.length === 1 && rest.length < s!.anyOf!.length ? rest[0] : undefined;
};
const typeOf = (s: JsonSchema | undefined): string | undefined => s?.type ?? unlessNull(s)?.type ?? (s?.anyOf?.every((x) => 'const' in x) ? typeof s.anyOf[0].const : undefined);
/** The allowed values of an enum-like field (`anyOf` of consts), or of each element of a list of them. */
const choicesOf = (s: JsonSchema | undefined): unknown[] | undefined => (s?.anyOf?.length && s.anyOf.every((x) => 'const' in x) ? s.anyOf.map((x) => x.const) : undefined);

function coerce(name: string, raw: string | boolean | string[], schema: JsonSchema | undefined): unknown {
  const t = typeOf(schema);
  const one = (v: string | boolean) => {
    if (v === 'null' && unlessNull(schema)) return null;
    if (t === 'integer' || t === 'number') {
      const n = Number(v);
      if (typeof v === 'boolean' || !Number.isFinite(n)) throw new Error(`--${kebab(name)} needs a number`);
      return n;
    }
    if (t === 'boolean') return v === true || v === 'true' || v === '1' ? true : v === false || v === 'false' || v === '0' ? false : Boolean(v);
    if (t === 'object' || t === undefined) {
      if (typeof v !== 'string') return v;
      try {
        return JSON.parse(v);
      } catch {
        return v;
      }
    }
    if (typeof v === 'boolean') throw new Error(`--${kebab(name)} needs a value`);
    return v;
  };
  if (t === 'array') {
    const list = (Array.isArray(raw) ? raw : [raw]).flatMap((v) => (typeof v === 'string' ? v.split(',') : [String(v)])).filter(Boolean);
    return list.map((v) => coerce(name, v, schema?.items));
  }
  return one(Array.isArray(raw) ? raw[raw.length - 1] : raw);
}

/** The op's input from a command line (after the command words). */
export function inputFor(op: OpDescription, argv: string[], project: string | undefined): Record<string, unknown> {
  const props = op.input.properties ?? {};
  const booleans = new Set(Object.entries(props).filter(([, s]) => typeOf(s) === 'boolean').map(([k]) => k));
  const { positionals, flags } = splitArgs(argv, booleans);
  let input: Record<string, unknown> = {};
  if (typeof flags.input === 'string') {
    const src = flags.input.startsWith('@') ? readFileSync(flags.input.slice(1), 'utf8') : flags.input;
    input = JSON.parse(src);
  }
  const positional = op.pathParams.filter((p) => p !== 'project');
  if (positionals.length > positional.length) throw new Error(`Too many arguments. Usage: ${usage(op)}`);
  positional.forEach((p, i) => positionals[i] !== undefined && (input[p] = positionals[i]));
  for (const [k, v] of Object.entries(flags)) {
    if (['input', 'json', 'pretty', 'help'].includes(k)) continue;
    if (!(k in props)) throw new Error(`Unknown option --${kebab(k)}. Usage: ${usage(op)}`);
    input[k] = coerce(k, v, props[k]);
  }
  // `--all` (items.search) means every project: the repo's default project doesn't apply.
  if ('project' in props && input.project === undefined && input.all !== true && project) input.project = project;
  return input;
}

export function usage(op: OpDescription) {
  const props = op.input.properties ?? {};
  const required = new Set(op.input.required ?? []);
  const pos = op.pathParams.filter((p) => p !== 'project').map((p) => `<${p}>`);
  const opts = Object.entries(props)
    .filter(([k]) => !op.pathParams.includes(k) || k === 'project')
    .map(([k, s]) => {
      const t = typeOf(s);
      const choices = choicesOf(s);
      const val = t === 'boolean' ? '' : choices ? ` <${choices.join('|')}>` : ` <${t === 'array' ? 'a,b' : (t ?? 'json')}>`;
      return required.has(k) && k !== 'project' ? `--${kebab(k)}${val}` : `[--${kebab(k)}${val}]`;
    });
  return ['upfund', ...op.cli, ...pos, ...opts].join(' ');
}

const t = typeOf;
export function help(op: OpDescription) {
  const tier =
    op.approval === 'none'
      ? 'runs when called'
      : op.approvalDependsOnInput
        ? `may need approval (${op.approval}), depending on the input`
        : op.approval === 'passkey'
          ? 'PROPOSE ONLY: parks an approval the maintainer approves with a passkey'
          : "an agent's call parks for the maintainer's one-click confirm";
  const props = op.input.properties ?? {};
  const lines = Object.entries(props).map(([k, s]) => {
    const each = t(s) === 'array' ? choicesOf(s.items) : undefined;
    return `  --${kebab(k)}  ${[typeOf(s), s.description].filter(Boolean).join(': ')}${each ? ` One or more of ${each.join(', ')}, comma-separated.` : ''}${s.default !== undefined ? ` (default ${JSON.stringify(s.default)})` : ''}`;
  });
  return [`${usage(op)}`, '', op.summary, '', `Scope: ${op.scope}. Tier: ${tier}.`, ...(lines.length ? ['', ...lines] : []), '', '--input <json|@file>  the whole input as JSON'].join('\n');
}
