/**
 * A project's money settings: `funding` (pledges) and `support` (link-out in v1). Every key here is
 * money-tier: changing one goes through a passkey approval (src/approvals). The money rules among
 * them are frozen onto a request when it is accepted, so a change only affects later acceptances.
 */
import { merchantName } from '../payments/store';
import { db } from '../db';
import { LIMITS } from '../config';
import { DEFAULT_SETTINGS, MERCHANT_NAME_MAX, type EngineSettings, type FundingMode, type Terms } from '../core';

export interface FundingConfig {
  mode: FundingMode;
  defaultDeadlineDays: number; // 14–365
  allowPerItemDeadline: boolean;
  payLinkDays: number; // 3–30
  /** Charges wait this long after "shipped", so a wrong ship can be undone. 0–1440. */
  shipUndoMinutes: number;
  funderCancel: Terms['funderCancel'];
  deadlineExtension: Terms['deadlineExtension'];
  lateShipCharges: boolean;
  goalAllOrNothing: boolean;
  minimumPledgeCents: number;
  maximumPledgeCents: number;
  /**
   * The one-click amounts on the pledge form. `null` (the default) means Upfund's suggestions
   * (`SUGGESTED_PRESETS_CENTS`, keeping only those inside the bounds); `[]` shows none. A list the
   * maintainer sets must sit inside the bounds: a preset can never take a pledge outside them.
   */
  pledgePresetsCents: number[] | null;
  /**
   * Companies may promise to pay by invoice if it ships (Stripe only; each accepted with the passkey).
   * Off by default: a maintainer turns it on in Settings › Funding, with the passkey.
   */
  companyPledges: boolean;
  companyMinimumCents: number;
  companyMaximumCents: number;
  /** A company invoice is due this many days after it is sent (7–90; frozen onto each promise when made). */
  invoiceDueDays: number;
  /** Days after the due date before an unpaid invoice shows as unpaid (0–180; the invoice stays open). */
  invoiceGraceDays: number;
  /** Sponsors may offer to match small pledges (off by default; turned on with the passkey). */
  matching: boolean;
  /** One match offer's total cap (default $100 to $50,000; at most $100,000). */
  matchMinimumCents: number;
  matchMaximumCents: number;
}

/**
 * Support in v1 is a link out (GitHub Sponsors, Open Collective, or a page of the maintainer's).
 * Native support (Stripe, one-time and monthly) comes later on its own rail and tables, under one
 * rule fixed now (security H4): a supporter's manage link may only LOWER an amount, CANCEL a plan,
 * HIDE their name or resend receipts. Raising an amount always starts a new Checkout, with fresh
 * consent. The same holds for pledges today: their manage link can only cancel.
 */
export interface SupportConfig {
  /** v1 links out; `native` (Stripe, one-time and monthly) comes later on its own rail. */
  provider: 'none' | 'github-sponsors' | 'open-collective' | 'url';
  url: string | null;
}

export const DEFAULT_FUNDING: FundingConfig = {
  mode: DEFAULT_SETTINGS.fundingMode,
  defaultDeadlineDays: DEFAULT_SETTINGS.defaultDeadlineDays,
  allowPerItemDeadline: DEFAULT_SETTINGS.allowPerItemDeadline,
  payLinkDays: DEFAULT_SETTINGS.payLinkDays,
  shipUndoMinutes: DEFAULT_SETTINGS.shipUndoMs / 60_000,
  funderCancel: DEFAULT_SETTINGS.funderCancel,
  deadlineExtension: DEFAULT_SETTINGS.deadlineExtension,
  lateShipCharges: DEFAULT_SETTINGS.lateShipCharges,
  goalAllOrNothing: DEFAULT_SETTINGS.goalAllOrNothing,
  minimumPledgeCents: DEFAULT_SETTINGS.pledgeMinCents,
  maximumPledgeCents: DEFAULT_SETTINGS.pledgeMaxCents,
  pledgePresetsCents: null,
  companyPledges: DEFAULT_SETTINGS.companyPledges,
  companyMinimumCents: DEFAULT_SETTINGS.companyMinCents,
  companyMaximumCents: DEFAULT_SETTINGS.companyMaxCents,
  invoiceDueDays: DEFAULT_SETTINGS.invoiceDueDays,
  invoiceGraceDays: DEFAULT_SETTINGS.invoiceGraceDays,
  matching: DEFAULT_SETTINGS.matching,
  matchMinimumCents: DEFAULT_SETTINGS.poolMinCents,
  matchMaximumCents: DEFAULT_SETTINGS.poolMaxCents,
};

/** The largest company promise any project may allow: $100,000. */
export const COMPANY_MAX_CENTS = 10_000_000;

/** Upfund's suggested one-click amounts: small, because most offers are small. */
export const SUGGESTED_PRESETS_CENTS = [1000, 2500, 5000] as const;
/** At most this many one-click amounts, so the form stays one glance. */
export const MAX_PRESETS = 4;

/** A maintainer's preset list is whole dollars, distinct, ascending, at most four, inside the bounds. */
const presetsOk = (v: unknown, min: number, max: number) =>
  v === null ||
  (Array.isArray(v) &&
    v.length <= MAX_PRESETS &&
    v.every((c, n) => Number.isInteger(c) && c % 100 === 0 && c >= min && c <= max && (n === 0 || c > (v[n - 1] as number))));
export const DEFAULT_SUPPORT: SupportConfig = { provider: 'none', url: null };

const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const oneOf = <T>(v: unknown, xs: readonly T[]) => xs.includes(v as T);

/** Merge a partial config over the defaults and check it; throws `funding.<field>` on the first bad one. */
export function fundingConfig(raw: unknown): FundingConfig {
  const c = { ...DEFAULT_FUNDING, ...(raw && typeof raw === 'object' ? raw : {}) } as FundingConfig;
  const checks: [keyof FundingConfig, boolean][] = [
    ['mode', oneOf(c.mode, ['none', 'support', 'pledges', 'both'])],
    ['defaultDeadlineDays', int(c.defaultDeadlineDays, 14, 365)],
    ['allowPerItemDeadline', typeof c.allowPerItemDeadline === 'boolean'],
    ['payLinkDays', int(c.payLinkDays, 3, 30)],
    ['shipUndoMinutes', int(c.shipUndoMinutes, 0, 1440)],
    ['funderCancel', oneOf(c.funderCancel, ['before_charge', 'never'])],
    ['deadlineExtension', oneOf(c.deadlineExtension, ['keep_and_notify', 'release_all', 'forbid'])],
    ['lateShipCharges', typeof c.lateShipCharges === 'boolean'],
    ['goalAllOrNothing', typeof c.goalAllOrNothing === 'boolean'],
    ['minimumPledgeCents', int(c.minimumPledgeCents, 100, 1_000_000)],
    ['maximumPledgeCents', int(c.maximumPledgeCents, c.minimumPledgeCents, 10_000_000)],
    ['pledgePresetsCents', presetsOk(c.pledgePresetsCents, c.minimumPledgeCents, c.maximumPledgeCents)],
    ['companyPledges', typeof c.companyPledges === 'boolean'],
    // At most $100,000 per promise: one invoice, so a typo can't put a seven-figure promise on a board.
    ['companyMinimumCents', int(c.companyMinimumCents, 100, COMPANY_MAX_CENTS)],
    ['companyMaximumCents', int(c.companyMaximumCents, c.companyMinimumCents, COMPANY_MAX_CENTS)],
    ['invoiceDueDays', int(c.invoiceDueDays, 7, 90)],
    ['invoiceGraceDays', int(c.invoiceGraceDays, 0, 180)],
    ['matching', typeof c.matching === 'boolean'],
    // A match offer's cap is at most $100,000 too: one card or invoice, charged per item.
    ['matchMinimumCents', int(c.matchMinimumCents, 100, COMPANY_MAX_CENTS)],
    ['matchMaximumCents', int(c.matchMaximumCents, c.matchMinimumCents, COMPANY_MAX_CENTS)],
  ];
  const bad = checks.find(([, ok]) => !ok);
  if (bad) throw new Error(`funding.${bad[0]}`);
  // Late-ship charging needs consent wording that says so; until terms.ts has it, it stays off.
  if (c.lateShipCharges) throw new Error('funding.lateShipCharges (needs new consent wording first)');
  return c;
}

const LINK_HOSTS: Record<string, RegExp> = {
  'github-sponsors': /^https:\/\/github\.com\/sponsors\/[\w-]+\/?$/,
  'open-collective': /^https:\/\/opencollective\.com\/[\w-]+\/?$/,
  url: /^https:\/\/[^\s/]+\.[^\s/]+(\/\S*)?$/,
};

export function supportConfig(raw: unknown): SupportConfig {
  const c = { ...DEFAULT_SUPPORT, ...(raw && typeof raw === 'object' ? raw : {}) } as SupportConfig;
  if (!oneOf(c.provider, ['none', 'github-sponsors', 'open-collective', 'url'])) throw new Error('support.provider');
  if (c.provider === 'none') return { provider: 'none', url: null };
  if (typeof c.url !== 'string' || c.url.length > 500 || !LINK_HOSTS[c.provider].test(c.url)) throw new Error('support.url');
  return { provider: c.provider, url: c.url };
}

const stored = (projectId: string, column: 'funding' | 'support') => {
  const raw = (db.prepare(`SELECT ${column} AS v FROM projects WHERE id = ?`).get(projectId) as { v: string | null } | undefined)?.v;
  return raw ? JSON.parse(raw) : {};
};

/** Never throws: a stored config that no longer validates falls back to the defaults. */
export function fundingOf(projectId: string): FundingConfig {
  try {
    return fundingConfig(stored(projectId, 'funding'));
  } catch {
    return DEFAULT_FUNDING;
  }
}
export function supportOf(projectId: string): SupportConfig {
  try {
    return supportConfig(stored(projectId, 'support'));
  } catch {
    return DEFAULT_SUPPORT;
  }
}

/**
 * The amounts a pledge form offers: the board's bounds and its one-click presets. Presets are
 * filtered through the bounds once more here, so even a stored list that predates a bounds change
 * can't put an out-of-range button on a page (promise 6). The server still checks every amount.
 */
export interface PledgeChoices {
  minCents: number;
  maxCents: number;
  presetsCents: number[];
}
export function pledgeChoices(f: Pick<FundingConfig, 'minimumPledgeCents' | 'maximumPledgeCents' | 'pledgePresetsCents'>): PledgeChoices {
  const minCents = f.minimumPledgeCents;
  const maxCents = f.maximumPledgeCents;
  const wanted = f.pledgePresetsCents ?? [...SUGGESTED_PRESETS_CENTS];
  const presetsCents = wanted.filter((c) => Number.isInteger(c) && c >= minCents && c <= maxCents).slice(0, MAX_PRESETS);
  return { minCents, maxCents, presetsCents };
}
/** The amount a pledge form starts on: the middle preset, else the smallest pledge (whole dollars). */
export function startingAmountCents(c: PledgeChoices): number {
  if (c.presetsCents.length) return c.presetsCents[Math.floor((c.presetsCents.length - 1) / 2)];
  return Math.ceil(c.minCents / 100) * 100;
}

/** What the public board needs: whether pledges are on, where "Support" goes, and the amounts. */
export function publicFunding(projectId: string) {
  const f = fundingOf(projectId);
  const support = f.mode === 'support' || f.mode === 'both' ? supportOf(projectId) : DEFAULT_SUPPORT;
  const c = pledgeChoices(f);
  return {
    mode: f.mode,
    pledges: f.mode === 'pledges' || f.mode === 'both',
    support: support.provider === 'none' ? null : support,
    amounts: { min_cents: c.minCents, max_cents: c.maxCents, presets_cents: c.presetsCents },
  };
}

/**
 * A "thank the builder" link on a shipped item: the contributor's own Sponsors, Ko-fi or similar
 * page. Upfund only links out; it never touches that money. The rule is the support link's "another
 * https page" (any public https address, its host shown plainly), tightened: no credentials, no
 * local or private hosts, no IP literals. Well-known hosts get a friendly name; any other host is
 * shown as itself, so a visitor always sees where the link goes before they click.
 */
export const THANKS_URL_MAX = 300;
const THANKS_HOSTS: [RegExp, string][] = [
  [/^github\.com$/, 'GitHub Sponsors'],
  [/^(www\.)?ko-fi\.com$/, 'Ko-fi'],
  [/^(www\.)?opencollective\.com$/, 'Open Collective'],
  [/^(www\.)?liberapay\.com$/, 'Liberapay'],
  [/^(www\.)?buymeacoffee\.com$/, 'Buy Me a Coffee'],
  [/^(www\.)?patreon\.com$/, 'Patreon'],
  [/^(www\.)?polar\.sh$/, 'Polar'],
  [/^(www\.)?paypal\.me$/, 'PayPal.Me'],
];
export function thanksUrl(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) throw new Error('thanks_url_required');
  if (s.length > THANKS_URL_MAX) throw new Error('thanks_url_too_long');
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error('thanks_url_invalid');
  }
  const host = u.hostname.toLowerCase();
  const local =
    /(^|\.)(localhost|local|internal|test|example|invalid)$/.test(host) ||
    /^\d+\.\d+\.\d+\.\d+$/.test(host) ||
    host.startsWith('[') ||
    !host.includes('.');
  if (u.protocol !== 'https:' || local || u.username || u.password || u.port) throw new Error('thanks_url_must_be_public_https');
  // GitHub only for Sponsors pages: a repo or issue link isn't a way to thank anyone.
  if (host === 'github.com' && !/^\/sponsors\/[\w-]+\/?$/.test(u.pathname)) throw new Error('thanks_url_github_sponsors_only');
  return u.href;
}
/** How a thank link is named on a public page: a known service's name, else its host, always with the host. */
export function thanksLabel(url: string): { service: string | null; host: string } {
  const host = new URL(url).hostname.toLowerCase();
  const known = THANKS_HOSTS.find(([re]) => re.test(host));
  return { service: known ? known[1] : null, host: host.replace(/^www\./, '') };
}

/**
 * What is wrong with PLEDGE_MERCHANT_NAME, if anything: it is written into every consent, and a card
 * consent must fit the provider's 1,200 characters whole. The server refuses to start on it.
 */
export function merchantNameProblem(raw = process.env.PLEDGE_MERCHANT_NAME): string | null {
  const name = raw?.trim() ?? '';
  return name.length > MERCHANT_NAME_MAX ? `PLEDGE_MERCHANT_NAME is ${name.length} characters; at most ${MERCHANT_NAME_MAX} fit the consent text people agree to. Use a shorter legal name.` : null;
}

/** The engine's settings for a project: its funding config over the server's environment. */
export function settingsFor(projectId?: string | null): EngineSettings {
  const f = projectId ? fundingOf(projectId) : DEFAULT_FUNDING;
  return {
    ...DEFAULT_SETTINGS,
    merchant: merchantName() || DEFAULT_SETTINGS.merchant, // longer than MERCHANT_NAME_MAX is refused at start-up
    fundingMode: f.mode,
    defaultDeadlineDays: f.defaultDeadlineDays,
    allowPerItemDeadline: f.allowPerItemDeadline,
    payLinkDays: f.payLinkDays,
    shipUndoMs: f.shipUndoMinutes * 60_000,
    funderCancel: f.funderCancel,
    deadlineExtension: f.deadlineExtension,
    lateShipCharges: f.lateShipCharges,
    goalAllOrNothing: f.goalAllOrNothing,
    pledgeMinCents: f.minimumPledgeCents,
    pledgeMaxCents: f.maximumPledgeCents,
    companyPledges: f.companyPledges,
    companyMinCents: f.companyMinimumCents,
    companyMaxCents: f.companyMaximumCents,
    invoiceDueDays: f.invoiceDueDays,
    invoiceGraceDays: f.invoiceGraceDays,
    matching: f.matching,
    poolMinCents: f.matchMinimumCents,
    poolMaxCents: f.matchMaximumCents,
    maxShipUrl: LIMITS.shipUrl,
    maxCloseReason: LIMITS.declineReason,
  };
}
