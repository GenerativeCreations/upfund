/**
 * Company promises on this server: the public form's checks, the private billing details, the
 * email confirmation and the maintainer's private list. The money rules live in the engine
 * (core/engine.ts: startCompanyPledge, acceptCompanyPledge, the settle that invoices).
 *
 * Privacy: billing details live in `billing_details`, read here only by the owner's passkey session
 * (pledges.companyList, web only) and by the engine at invoice time. Every field is the company's own
 * text (stranger text, promises 11 and 12): never on a public page, never to an agent. The one public
 * trace is the "funded by" name the maintainer approved, shown once the invoice is paid.
 */
import { db, inTransaction, uid } from '../db';
import { CoreError, iso, type Pledge } from '../core';
import { configuredRails } from '../rails';
import { cleanText } from '../votes/text';
import { confirmToken, engine, manageUrl, markPledgeStart, pledgeStartsLeft } from './index';
import { emailConfigured, noticeCompanyConfirm } from './notices';
import { sqliteStore } from './sqlite-store';
import { timingSafeEqual } from 'node:crypto';

/**
 * Tax ID types the form offers, each with a format check at intake. Stripe's table of supported
 * types gives one example per type, not a rule (https://docs.stripe.com/billing/customer/tax-ids,
 * "Supported Tax ID types": eu_vat "DE123456789", "ATU12345678", "NL123456789B12", "ESA1234567Z";
 * gb_vat "GB123456789"; us_ein "12-3456789"; au_abn "12345678912"; ca_bn "123456789"; ch_vat
 * "CHE-123.456.789 MWST"; no_vat "123456789MVA"). Each pattern is the shape of those examples,
 * normalised (spaces, dots and dashes dropped, then written as Stripe's example). Stripe still checks
 * the number itself ("Stripe only checks the format of tax ID types other than AU ABN, EU VAT, and GB
 * VAT"); if it refuses one anyway, the invoice goes out without it and the maintainer is told.
 */
const EU_PREFIXES = 'AT|BE|BG|CY|CZ|DE|DK|EE|ES|FI|FR|XI|EL|HR|HU|IE|IT|LT|LU|LV|MT|NL|PL|PT|RO|SE|SI|SK';
const TAX_FORMATS: Record<string, { re: RegExp; write: (m: RegExpExecArray) => string }> = {
  eu_vat: { re: new RegExp(`^(${EU_PREFIXES})([0-9A-Z]{8,12})$`), write: (m) => m[1] + m[2] },
  gb_vat: { re: /^GB(\d{9}|\d{12})$/, write: (m) => `GB${m[1]}` },
  us_ein: { re: /^(\d{2})(\d{7})$/, write: (m) => `${m[1]}-${m[2]}` },
  au_abn: { re: /^(\d{11})$/, write: (m) => m[1] },
  ca_bn: { re: /^(\d{9})$/, write: (m) => m[1] },
  ch_vat: { re: /^CHE(\d{3})(\d{3})(\d{3})(MWST|TVA|IVA)$/, write: (m) => `CHE-${m[1]}.${m[2]}.${m[3]} ${m[4]}` },
  no_vat: { re: /^(\d{9})MVA$/, write: (m) => `${m[1]}MVA` },
};
export const TAX_ID_TYPES = Object.keys(TAX_FORMATS) as readonly string[];

/** The tax ID in Stripe's written form, or a 400 naming the expected shape. */
export function taxId(type: string, raw: string): string {
  const f = TAX_FORMATS[type];
  if (!f) throw new CoreError(400, 'tax_id_type_unknown', { types: TAX_ID_TYPES });
  const m = f.re.exec(raw.toUpperCase().replace(/[\s.\-]/g, ''));
  if (!m) throw new CoreError(400, 'tax_id_format', { type });
  return f.write(m);
}

export interface CompanyForm {
  amount_cents?: unknown;
  name?: unknown;
  email?: unknown;
  po_number?: unknown;
  reference?: unknown;
  country?: unknown;
  tax_type?: unknown;
  tax_value?: unknown;
  recognize?: unknown;
  recognition?: unknown;
}

/** One stranger-written field: cleaned (invisible characters and markup off), within its limit. */
export function field(raw: unknown, name: string, max: number, required = false): string | null {
  if (raw === undefined || raw === null || raw === '') {
    if (required) throw new CoreError(400, `${name}_required`);
    return null;
  }
  if (typeof raw !== 'string') throw new CoreError(400, `${name}_invalid`);
  const c = cleanText(raw, { max });
  if (c.tooLong) throw new CoreError(400, `${name}_too_long`, { max });
  if (!c.text) {
    if (required) throw new CoreError(400, `${name}_required`);
    return null;
  }
  return c.text;
}

/** The rail that can send company invoices (Stripe today), or none. */
export const invoiceRail = () => configuredRails().find((r) => Boolean(r.collect.invoice))?.name ?? null;

/**
 * A company promises to pay by invoice if this ships. Recorded as a promise the maintainer hasn't
 * accepted: it shows nowhere until they do (passkey). Answers the company's manage link.
 */
export function startCompanyPromise(featureId: string, form: CompanyForm, ip: string, base: string) {
  if (pledgeStartsLeft(ip) <= 0) throw new CoreError(429, 'too_many_pledges_today');
  const rail = invoiceRail();
  if (!rail) throw new CoreError(503, 'company_pledges_not_available');
  const name = field(form.name, 'name', 256, true)!;
  const email = field(form.email, 'email', 320, true)!;
  const po = field(form.po_number, 'po_number', 140);
  const reference = field(form.reference, 'reference', 140);
  const country = field(form.country, 'country', 2);
  if (country && !/^[A-Za-z]{2}$/.test(country)) throw new CoreError(400, 'country_two_letters');
  const taxType = field(form.tax_type, 'tax_type', 20);
  const taxValue = field(form.tax_value, 'tax_value', 64);
  if ((taxType && !taxValue) || (!taxType && taxValue)) throw new CoreError(400, 'tax_id_type_and_number');
  const taxNumber = taxType && taxValue ? taxId(taxType, taxValue) : null;
  // One whole number of cents: not a string, an array or a fraction (promise 6: the amount is exact).
  if (typeof form.amount_cents !== 'number' || !Number.isSafeInteger(form.amount_cents)) throw new CoreError(400, 'amount_cents_integer');
  const recognize = form.recognize === true || form.recognize === 'on' || form.recognize === 'true';
  const recognition = recognize ? (field(form.recognition, 'recognition', 60) ?? name.slice(0, 60)) : null;

  // The promise and its billing details together: one without the other could never be invoiced.
  const r = inTransaction(() => {
    const started = engine.startCompanyPledge({ featureId, amountCents: form.amount_cents as number, email, rail });
    db.prepare(
      `INSERT INTO billing_details (pledge_id, legal_name, email, po_number, reference, address, tax_id_type, tax_id_value, recognition_requested, recognition_text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(started.pledgeId, name, email, po, reference, country ? JSON.stringify({ country: country.toUpperCase() }) : null, taxType, taxNumber, recognize ? 1 : 0, recognition);
    markPledgeStart(started.pledgeId, ip);
    return started;
  });
  const manage = manageUrl(base, r.pledgeId);
  if (emailConfigured()) {
    const p = sqliteStore.getPledge(r.pledgeId)!;
    const title = sqliteStore.getFeature(p.feature_id)?.title ?? 'a feature';
    void noticeCompanyConfirm({ pledgeId: p.id, email, amountCents: p.amount_cents, featureTitle: title, confirmUrl: `${base}/pledge/company/confirm?pledge=${encodeURIComponent(p.id)}&t=${encodeURIComponent(confirmToken(p.id, email))}`, manageUrl: manage }).catch(() => {});
  }
  return { pledge_id: r.pledgeId, manage_url: manage, email_confirmation: emailConfigured() ? 'sent' : 'not_configured' };
}

/** The company clicked the link in its inbox. True if this confirmed it now (or already had). */
export function confirmCompanyEmail(pledgeId: string, token: string, now = new Date()) {
  // A sponsor's invoice-funded match offer ("pool:<id>") is confirmed the same way.
  if (pledgeId.startsWith('pool:')) {
    const id = pledgeId.slice(5);
    const email = (db.prepare("SELECT email FROM match_pools WHERE id = ? AND collect_by = 'invoice'").get(id) as { email: string | null } | undefined)?.email;
    if (!email) return false;
    const want = Buffer.from(confirmToken(pledgeId, email));
    const got = Buffer.from(String(token ?? ''));
    if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
    db.prepare('UPDATE match_pools SET email_confirmed_at = COALESCE(email_confirmed_at, ?) WHERE id = ?').run(iso(now), id);
    return true;
  }
  // Checked against the address on file now: a link sent to an earlier address no longer works.
  const current = (db.prepare('SELECT email FROM billing_details WHERE pledge_id = ?').get(pledgeId) as { email: string } | undefined)?.email;
  if (!current) return false;
  const a = Buffer.from(confirmToken(pledgeId, current));
  const b = Buffer.from(String(token ?? ''));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  db.prepare('UPDATE billing_details SET email_confirmed_at = COALESCE(email_confirmed_at, ?), email_change_pending = 0 WHERE pledge_id = ?').run(iso(now), pledgeId);
  return Boolean(db.prepare('SELECT 1 AS x FROM billing_details WHERE pledge_id = ? AND email_confirmed_at IS NOT NULL').get(pledgeId));
}

export interface CompanyRow {
  id: string;
  feature_id: string;
  amount_cents: number;
  status: Pledge['status'];
  accepted_at: string | null;
  livemode: number;
  created_at: string;
  last_error: string | null;
  pay_link_url: string | null;
  pay_link_due_at: string | null;
  pay_link_ref: string | null;
  invoice_attempts: number | null;
  /** Set on a sponsor's invoiced match: never a company promise (the company ops refuse it). */
  pool_id: string | null;
  legal_name: string;
  email: string;
  email_confirmed_at: string | null;
  po_number: string | null;
  reference: string | null;
  tax_id_type: string | null;
  tax_id_value: string | null;
  recognition_requested: number;
  recognition_text: string | null;
  recognition_approved: string | null;
}

/** One promise with its billing details: the owner's eyes only. */
export const companyRow = (pledgeId: string) =>
  db
    .prepare(
      `SELECT p.id, p.feature_id, p.amount_cents, p.status, p.accepted_at, p.livemode, p.created_at, p.last_error, p.pay_link_url, p.pay_link_due_at,
              p.pay_link_ref, p.invoice_attempts, p.pool_id, b.legal_name, b.email, b.email_confirmed_at, b.po_number, b.reference, b.tax_id_type, b.tax_id_value,
              b.recognition_requested, b.recognition_text, b.recognition_approved
         FROM pledges p JOIN billing_details b ON b.pledge_id = p.id WHERE p.id = ? AND p.collect_by = 'invoice'`,
    )
    .get(pledgeId) as unknown as CompanyRow | undefined;

/** Every company promise on a project, newest first, with each company's unpaid history (owner only). */
export function companyList(projectId: string) {
  const rows = db
    .prepare(
      `SELECT f.status AS feature_status, lower(b.email) AS email_key, p.id, p.feature_id, f.number AS feature_number, f.title AS feature_title, p.amount_cents, p.status, p.accepted_at, p.livemode, p.created_at, p.last_error,
              p.pay_link_url, p.pay_link_due_at, p.pay_link_ref, p.invoice_attempts, b.legal_name, b.email, b.email_confirmed_at, b.po_number, b.reference, b.tax_id_type, b.tax_id_value,
              b.recognition_requested, b.recognition_text, b.recognition_approved
         FROM pledges p JOIN billing_details b ON b.pledge_id = p.id JOIN features f ON f.id = p.feature_id
        WHERE f.project_id = ? AND p.collect_by = 'invoice' AND p.pool_id IS NULL ORDER BY p.created_at DESC, p.id LIMIT 500`,
    )
    .all(projectId) as unknown as (CompanyRow & { feature_status: string; email_key: string; feature_number: number | null; feature_title: string })[];
  // History by billing email, on this project only: one project's maintainer never learns what a
  // company did on another board of the same server.
  const history = new Map<string, { paid: number; unpaid: number }>();
  for (const h of db
    .prepare(
      `SELECT lower(b.email) AS email_key, SUM(CASE WHEN p.status = 'collected' THEN 1 ELSE 0 END) AS paid, SUM(CASE WHEN p.status = 'unpaid' THEN 1 ELSE 0 END) AS unpaid
         FROM pledges p JOIN billing_details b ON b.pledge_id = p.id JOIN features f ON f.id = p.feature_id
        WHERE f.project_id = ? AND p.pool_id IS NULL AND p.status IN ('collected', 'unpaid') GROUP BY lower(b.email)`,
    )
    .all(projectId) as { email_key: string; paid: number; unpaid: number }[])
    history.set(h.email_key, { paid: Number(h.paid), unpaid: Number(h.unpaid) });
  const corrected = new Set(
    (db.prepare('SELECT DISTINCT c.pledge_id FROM billing_changes c JOIN pledges p ON p.id = c.pledge_id JOIN features f ON f.id = p.feature_id WHERE f.project_id = ?').all(projectId) as { pledge_id: string }[]).map((r) => r.pledge_id),
  );
  return rows.map(({ feature_status, email_key, ...r }) => {
    const stuck = (r.status === 'invoicing' && engine.settled(sqliteStore.getPledge(r.id)!, new Date())) || (r.status === 'promised' && feature_status === 'shipped');
    return { ...r, stuck, correctable: stuck && r.status === 'invoicing' && !r.pay_link_ref, changes: corrected.has(r.id) ? billingChanges(r.id) : [], history: history.get(email_key) ?? { paid: 0, unpaid: 0 }, email_check: r.email_confirmed_at ? 'confirmed' : emailConfigured() ? 'not_confirmed' : 'no_email_provider' };
  });
}

/**
 * The maintainer corrects a STUCK promise's billing email or tax ID: one in `invoicing` with no
 * invoice recorded and no attempt running (engine.prepareCorrection withdraws any unrecorded invoice
 * and drops the old customer, so the next attempt, whoever starts it, makes a fresh one).
 * A new email must be confirmed by the company at that address before anything is invoiced there
 * (its stored consent names where the invoice goes); with no email provider it can't be, so an
 * email change is refused then. Old and new values go to `billing_changes`, the owner's eyes only.
 */
export async function correctBilling(pledgeId: string, fix: { email?: string; taxType?: string | null; taxValue?: string | null }, base: string, now = new Date()) {
  const before = companyRow(pledgeId);
  if (!before) throw new CoreError(404, 'pledge_not_found');
  if (before.pool_id) throw new CoreError(409, 'match_billing_not_correctable', { hint: "A sponsor's match takes its billing details from the match offer. Release or retry the match instead." });
  const email = fix.email !== undefined ? field(fix.email, 'email', 320, true)! : undefined;
  if (email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new CoreError(400, 'email_required');
  if (email !== undefined && !emailConfigured()) throw new CoreError(409, 'email_provider_needed', { hint: 'The new address must confirm before an invoice goes there, and no email provider is set up. Release the promise and ask the company to promise again.' });
  const taxing = fix.taxType !== undefined || fix.taxValue !== undefined;
  const type = fix.taxType || null;
  const value = fix.taxValue || null;
  if (taxing && ((type && !value) || (!type && value))) throw new CoreError(400, 'tax_id_type_and_number');
  const taxNumber = taxing && type && value ? taxId(type, value) : null;
  if (email === undefined && !taxing) throw new CoreError(400, 'nothing_to_correct');
  await engine.prepareCorrection(pledgeId, now); // refuses unless stuck with no invoice and no attempt running
  const log = db.prepare('INSERT INTO billing_changes (id, pledge_id, field, old_value, new_value) VALUES (?, ?, ?, ?, ?)');
  const sets: string[] = [];
  const args: (string | null)[] = [];
  if (email !== undefined) {
    sets.push('email = ?', 'email_confirmed_at = NULL', 'email_change_pending = 1');
    args.push(email);
    db.prepare('UPDATE pledges SET email = ? WHERE id = ?').run(email, pledgeId);
    log.run(uid(), pledgeId, 'email', before.email, email);
  }
  if (taxing) {
    sets.push('tax_id_type = ?', 'tax_id_value = ?');
    args.push(type, taxNumber);
    log.run(uid(), pledgeId, 'tax_id', before.tax_id_type ? `${before.tax_id_type} ${before.tax_id_value}` : null, type ? `${type} ${taxNumber}` : null);
  }
  db.prepare(`UPDATE billing_details SET ${sets.join(', ')}, revision = revision + 1 WHERE pledge_id = ?`).run(...args, pledgeId);
  if (email !== undefined) {
    const p = sqliteStore.getPledge(pledgeId)!;
    const title = sqliteStore.getFeature(p.feature_id)?.title ?? 'a feature';
    await noticeCompanyConfirm({ pledgeId, email, amountCents: p.amount_cents, featureTitle: title, confirmUrl: `${base}/pledge/company/confirm?pledge=${encodeURIComponent(pledgeId)}&t=${encodeURIComponent(confirmToken(pledgeId, email))}`, manageUrl: manageUrl(base, pledgeId) }).catch(() => undefined);
  }
  return { fields: [...(email !== undefined ? ['email'] : []), ...(taxing ? ['tax_id'] : [])], waiting_for_confirmation: email !== undefined };
}

/** The corrections made to one promise's billing details, oldest first (owner only). */
export const billingChanges = (pledgeId: string) =>
  db.prepare('SELECT field, old_value, new_value, created_at FROM billing_changes WHERE pledge_id = ? ORDER BY created_at, id').all(pledgeId) as { field: string; old_value: string | null; new_value: string | null; created_at: string }[];
