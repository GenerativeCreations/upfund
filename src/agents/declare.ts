/**
 * Agents that say they are agents (the model: "agents that identify themselves are counted
 * separately, never toward promotion"). A declaration is the body field `agent: { name, operator? }`
 * or the `Upfund-Agent: <name>` header; either one is enough.
 *
 * It is self-asserted. That is fine for what it does: declaring only ever *lowers* a vote's weight,
 * so an honest agent declares and a dishonest one simply doesn't (the guards still apply to both).
 * Signed declarations (Web Bot Auth, still an IETF draft) would plug in here later.
 *
 * Only the name is kept. `operator` is accepted so a client can send it, but not stored: it is the
 * likeliest place for a person's handle or email, and nothing reads it yet.
 */
import { cleanText } from '../votes/text';

export const AGENT_HEADER = 'upfund-agent';
export const AGENT_NAME_MAX = 40;
/** The longest note an agent's pledge link carries ("why your human might fund it"). */
export const NOTE_MAX = 280;

export interface DeclaredAgent {
  name: string;
}

/** A declared name, reduced to plain, short, printable text. Empty after cleaning → a stand-in. */
export function agentName(raw: unknown): string {
  const t = cleanText(typeof raw === 'string' ? raw : '', { max: 200 }).text;
  const name = t
    .replace(/[^\p{L}\p{N} ._@/+:()-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(name).slice(0, AGENT_NAME_MAX).join('') || 'unnamed agent';
}

/** The declaration on a request, if any: the body's `agent` first, then the header. */
export function declaredAgent(body: unknown, header: unknown): DeclaredAgent | null {
  const a = body && typeof body === 'object' ? (body as { agent?: unknown }).agent : undefined;
  if (a && typeof a === 'object') return { name: agentName((a as { name?: unknown }).name) };
  if (typeof a === 'string' && a.trim()) return { name: agentName(a) };
  const h = Array.isArray(header) ? header[0] : header;
  if (typeof h === 'string' && h.trim()) return { name: agentName(h) };
  return null;
}
