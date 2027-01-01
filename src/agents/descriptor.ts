/**
 * The machine-readable descriptor an agent finds a board by (`/.well-known/upfund.json` for a
 * deployment, `/p/:slug/upfund.json` for one board). The standard pointers lead to it: a
 * `custom:` link in `.github/FUNDING.yml` and npm's `package.json` `funding`, both of which hold
 * the board's address, `/p/:slug`, and `/p/:slug` + `/upfund.json` is the descriptor.
 *
 * One schema serves both ends: the server builds descriptors from it, and `upfund discover`
 * accepts only JSON that validates against it, with every address on the descriptor's own origin
 * (a descriptor can't send an agent's vote, or a human's pledge, anywhere else).
 */
import { Type as T, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

export const DESCRIPTOR_VERSION = 1;
export const DESCRIPTOR_MAX_BYTES = 64 * 1024;

const Url = T.String({ maxLength: 2048, pattern: '^https?://[^\\s<>"\']+$' });
const Slug = T.String({ pattern: '^[a-z0-9][a-z0-9-]{0,62}$' });
const Name = T.String({ minLength: 1, maxLength: 200 });
const Endpoint = (method: 'GET' | 'POST') => T.Object({ method: T.Literal(method), url: Url });

export const BoardDescriptor = T.Object({
  upfund: T.Literal(DESCRIPTOR_VERSION),
  kind: T.Literal('board'),
  /** The deployment's origin. Everything below lives on it. */
  origin: Url,
  board: T.Object({ slug: Slug, name: Name, url: Url, descriptor: Url }),
  funding: T.Object({
    mode: T.Union([T.Literal('none'), T.Literal('support'), T.Literal('pledges'), T.Literal('both')]),
    pledges: T.Boolean(),
    /** Pledges save a card and are charged only when the item ships. */
    charged: T.Literal('on_ship'),
    currency: T.String({ pattern: '^[a-z]{3}$' }),
    min_cents: T.Integer({ minimum: 0 }),
    max_cents: T.Integer({ minimum: 0 }),
  }),
  /** What a vote, request or comment must carry. Empty when the maintainer turned proofs off. */
  proofs: T.Array(T.Object({ kind: T.Literal('altcha-pow'), algorithm: T.String({ maxLength: 20 }), max_number: T.Integer({ minimum: 1 }) }), { maxItems: 4 }),
  agents: T.Object({
    declare: T.Object({ header: T.Literal('Upfund-Agent'), field: T.Literal('agent') }),
    /** Whether declared agents' votes count toward the threshold on this board (off by default). */
    votes_count_toward_threshold: T.Boolean(),
    may: T.Array(T.String({ maxLength: 40 }), { maxItems: 10 }),
    never: T.Array(T.String({ maxLength: 40 }), { maxItems: 10 }),
  }),
  endpoints: T.Object({
    roadmap: Endpoint('GET'),
    /** The whole public board (community requests too: their text is strangers'). */
    board: Endpoint('GET'),
    challenge: Endpoint('GET'),
    similar: Endpoint('POST'),
    submit: Endpoint('POST'),
    vote: Endpoint('POST'),
    /** The human's review page: `{id}`, then `?amount=<usd>&note=<why>&agent=<name>`. Never pays. */
    pledge_link: Endpoint('GET'),
  }),
});
export type BoardDescriptor = Static<typeof BoardDescriptor>;

export const DeploymentDescriptor = T.Object({
  upfund: T.Literal(DESCRIPTOR_VERSION),
  kind: T.Literal('deployment'),
  origin: Url,
  boards: T.Array(T.Object({ slug: Slug, name: Name, url: Url, descriptor: Url }), { maxItems: 500 }),
});
export type DeploymentDescriptor = Static<typeof DeploymentDescriptor>;

export type Descriptor = BoardDescriptor | DeploymentDescriptor;

/** The origin of an address, or null when it isn't one. */
const originOf = (u: string) => {
  try {
    return new URL(u).origin;
  } catch {
    return null;
  }
};

/** Every address in a descriptor, for the same-origin check. */
function urlsOf(d: Descriptor): string[] {
  if (d.kind === 'deployment') return d.boards.flatMap((b) => [b.url, b.descriptor]);
  return [d.board.url, d.board.descriptor, ...Object.values(d.endpoints).map((e) => e.url)];
}

/**
 * Accept a descriptor only if it validates, says it lives on `fetchedFrom`'s origin, and keeps every
 * address on that origin. Throws a short reason otherwise. `fetchedFrom` is where the bytes really
 * came from (after any redirects), never what the document says about itself.
 */
export function validateDescriptor(raw: unknown, fetchedFrom: string): Descriptor {
  const kind = raw && typeof raw === 'object' ? (raw as { kind?: unknown }).kind : undefined;
  const schema = kind === 'deployment' ? DeploymentDescriptor : BoardDescriptor;
  if (!Value.Check(schema, raw)) {
    const first = [...Value.Errors(schema, raw)][0];
    throw new Error(`not an Upfund descriptor (${first ? `${first.path || '/'}: ${first.message}` : 'invalid'})`);
  }
  const d = raw as Descriptor;
  const origin = originOf(fetchedFrom);
  if (!origin || originOf(d.origin) !== origin || d.origin.replace(/\/+$/, '') !== origin) throw new Error(`descriptor says it is ${d.origin} but came from ${origin}`);
  for (const u of urlsOf(d)) if (originOf(u.replace(/\{id\}/g, 'x')) !== origin) throw new Error(`descriptor points off its own origin: ${u}`);
  return d;
}
