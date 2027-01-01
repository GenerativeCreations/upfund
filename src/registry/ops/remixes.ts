/**
 * Remix sales (src/remixes). Test money only. Opening one fixes who is paid what, so it waits for
 * the maintainer's passkey. A creator's link decides where that creator's money goes: only the
 * owner ever sees it.
 */
import { Type as T } from '@sinclair/typebox';
import { relyingParty } from '../../approvals/passkey';
import { addPayee, checkOffer, closeOffer, offers, openOffer, OWNER, payees, retryPayouts, usd, type OfferInput } from '../../remixes';
import { splitSale } from '../../remixes/split';
import { defineOp } from '../op';
import { Loose, Slug, Strict } from './common';

const Work = T.String({ minLength: 1, maxLength: 80, pattern: '^[\\w.:-]+$' });
const Percent = T.Number({ minimum: 0, maximum: 100 });
const input = T.Object(
  {
    slug: Slug,
    price_cents: T.Integer({ minimum: 1, description: 'The price in US cents.' }),
    sheet: T.Object(
      {
        title: T.String({ minLength: 1, maxLength: 200 }),
        sold: Work,
        works: T.Array(
          T.Object({ work: Work, title: T.String({ minLength: 1, maxLength: 200 }), creator: T.String({ maxLength: 200 }), share: Percent, from: T.Array(T.Object({ work: Work, percent: Percent }, Strict), { maxItems: 100 }) }, Strict),
          { minItems: 1, maxItems: 100 },
        ),
      },
      { ...Strict, description: 'The sale sheet Story Studio writes: what was made from what, and what each source gets.' },
    ),
    payees: T.Record(T.String(), T.String({ maxLength: 64 }), { description: `Who is paid for each work: a creator's id, or "${OWNER}" for this account.` }),
    delivery_url: T.Optional(T.String({ maxLength: 500, pattern: '^https://[^\\s<>"]+$', description: 'What the buyer gets: an https link, shown once it is paid.' })),
  },
  Strict,
);
const offer = (i: { slug: string; price_cents: number; sheet: OfferInput['sheet']; payees: Record<string, string>; delivery_url?: string }): OfferInput => ({ slug: i.slug, priceCents: i.price_cents, sheet: i.sheet, payees: i.payees, deliveryUrl: i.delivery_url });

export const remixOps = [
  defineOp({
    name: 'remixes.list',
    summary: 'Remix sales: what is for sale, what was sold, and what each creator was paid. Test money only.',
    entity: 'remix',
    verb: 'read',
    input: T.Object({}, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/remixes' },
    run: () => ({ remixes: offers(), creators: payees() }),
  }),
  defineOp({
    name: 'remixes.addCreator',
    summary: 'Add a creator who can be paid. Answers a private link where they say where their money goes; it is shown once.',
    entity: 'remix',
    verb: 'create',
    input: T.Object({ name: T.String({ minLength: 1, maxLength: 100 }), email: T.String({ maxLength: 200, pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$' }), country: T.String({ pattern: '^[A-Za-z]{2}$', description: 'Two letters, such as us or gb.' }) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'POST', path: '/v1/remix-creators' },
    run: (i) => addPayee(i, relyingParty().origin),
  }),
  defineOp({
    name: 'remixes.open',
    summary: "Propose putting a remix up for sale, with every creator's part fixed from then on. Waits for the maintainer's passkey. Test money only.",
    entity: 'remix',
    verb: 'create',
    input,
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: true,
    approval: 'passkey',
    http: { method: 'POST', path: '/v1/remixes' },
    precheck: (i) => checkOffer(offer(i)),
    effect: (i) => {
      const names = new Map(payees().map((p) => [p.id, p.name]));
      const who = (work: string) => (i.payees[work] === OWNER ? 'you' : (names.get(i.payees[work]) ?? '?'));
      const parts = splitSale(i.price_cents, i.sheet).filter((p) => p.cents).map((p) => `${usd(p.cents)} to ${who(p.work)} for ${i.sheet.works.find((w) => w.work === p.work)!.title}`);
      return `Sell "${i.sheet.title}" for ${usd(i.price_cents)}, with test money. Before the card fee, which everyone shares: ${parts.join(', ')}.`;
    },
    run: (i) => openOffer(offer(i)),
  }),
  defineOp({
    name: 'remixes.close',
    summary: 'Take a remix off sale. What was sold stays sold, and everyone keeps what they were paid.',
    entity: 'remix',
    verb: 'delete',
    input: T.Object({ slug: Slug }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'low',
    reversible: false,
    approval: 'confirm',
    http: { method: 'POST', path: '/v1/remixes/{slug}/close' },
    run: (i) => closeOffer(i.slug),
  }),
  defineOp({
    name: 'remixes.retry',
    summary: 'Try again the payouts that did not go through. Never pays anyone twice.',
    entity: 'remix',
    verb: 'transition',
    input: T.Object({}, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'low',
    reversible: false,
    approval: 'confirm',
    http: { method: 'POST', path: '/v1/remix-payouts/retry' },
    run: () => retryPayouts(),
  }),
];
