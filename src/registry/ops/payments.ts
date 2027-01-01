/**
 * Connecting Stripe from the Payments page (src/payments). The key is typed by the maintainer, in
 * their passkey session, and goes nowhere but `payments.checkStripe`: an agent can read whether
 * payments are on, and never handles a key.
 */
import { Type as T } from '@sinclair/typebox';
import { checkConnect, checkDisconnect, checkKey, connectStripe, disconnectStripe, paymentStatus, setupLabel } from '../../payments/stripe-setup';
import { defineOp } from '../op';
import { Loose, Strict } from './common';

const connectInput = T.Object(
  {
    id: T.String({ minLength: 1, maxLength: 64, description: 'The checked key, by the id payments.checkStripe answered.' }),
    merchant: T.String({ minLength: 2, maxLength: 200, pattern: '\\S', description: 'The legal name that charges people, shown in the terms they agree to.' }),
    contact: T.Optional(T.String({ maxLength: 200, pattern: '^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$', description: 'Where people can reach you, shown publicly on /privacy.' })),
  },
  Strict,
);

export const paymentOps = [
  defineOp({
    name: 'payments.status',
    summary: 'Whether this Upfund can take pledges: Stripe on or off, test or real money, the account it pays into, and what is still missing. Never a key.',
    entity: 'payments',
    verb: 'read',
    input: T.Object({}, Strict),
    output: Loose,
    scope: 'triage',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    http: { method: 'GET', path: '/v1/payments' },
    run: () => paymentStatus(),
  }),
  defineOp({
    name: 'payments.checkStripe',
    summary: 'Check a Stripe key: whose it is, test or real money, and whether it has every permission Upfund needs. Changes nothing in Stripe; a good key is kept, encrypted, for an hour until the passkey turns it on.',
    entity: 'payments',
    verb: 'create',
    input: T.Object({ key: T.String({ minLength: 8, maxLength: 400 }) }, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'low',
    reversible: true,
    approval: 'none',
    ownerOnly: true,
    http: { method: 'POST', path: '/v1/payments/stripe/check' },
    run: (i) => checkKey(i.key),
  }),
  defineOp({
    name: 'payments.connectStripe',
    summary: 'Take pledges with a checked Stripe key: makes the webhook in Stripe and turns pledges on, with no restart.',
    entity: 'payments',
    verb: 'update',
    input: connectInput,
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: true,
    approval: 'passkey',
    ownerOnly: true,
    http: { method: 'POST', path: '/v1/payments/stripe' },
    precheck: (i) => void checkConnect(i),
    effect: (i) => {
      const row = checkConnect(i);
      return `Take pledges through Stripe, paid into ${setupLabel(row)}. People will see the name "${i.merchant.trim()}". Upfund makes its webhook in that account${i.contact ? `, and shows ${i.contact} on the privacy page` : ''}.${row.livemode ? ' Cards are charged for real when you ship.' : ''}`;
    },
    run: (i) => connectStripe(i),
  }),
  defineOp({
    name: 'payments.disconnectStripe',
    summary: 'Stop taking pledges through Stripe: forgets the key and removes the webhook. Refused while any pledge is open.',
    entity: 'payments',
    verb: 'delete',
    input: T.Object({}, Strict),
    output: Loose,
    scope: 'money',
    stakes: 'high',
    reversible: true,
    approval: 'passkey',
    ownerOnly: true,
    http: { method: 'POST', path: '/v1/payments/stripe/disconnect' },
    precheck: () => void checkDisconnect(),
    effect: () => `Stop taking pledges through Stripe (${setupLabel(checkDisconnect())}). Upfund forgets the key and removes its webhook. Money already collected stays where it is, but later refunds and disputes no longer show here.`,
    run: () => disconnectStripe(),
  }),
];
