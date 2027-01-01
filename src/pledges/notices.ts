import { db, uid } from '../db';
import { longDate, type Notifier, type PledgeNotice } from '../core';

const usd = (c: number) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`;

/** A match's sponsor as the board names it: the maintainer's approved name, or null ("a sponsor"). */
const sponsorName = (poolId: string) =>
  (db.prepare('SELECT recognition_approved FROM match_pools WHERE id = ?').get(poolId) as { recognition_approved: string | null } | undefined)?.recognition_approved ?? null;

function render(n: PledgeNotice) {
  if (n.kind === 'match_withdrawn') {
    // True in every case: it is THIS sponsor's match that no longer applies; any other live match on the
    // item still does, and the notice says which (named as the board names it).
    const name = sponsorName(n.poolId);
    const others = n.otherPoolIds.map(sponsorName);
    const named = others.filter((x): x is string => Boolean(x));
    const unnamed = others.length - named.length;
    const list = [...named, ...(unnamed === 1 ? ['another sponsor'] : unnamed > 1 ? [`${unnamed} other sponsors`] : [])];
    const still = list.length
      ? `Your pledge is still matched by ${list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list[0]}.`
      : 'No other match applies to your pledge now.';
    return {
      subject: `${name ?? 'A sponsor'}'s match on "${n.featureTitle}" was withdrawn`,
      body: [
        `You pledged ${usd(n.amountCents)} toward "${n.featureTitle}". The match ${name ?? 'a sponsor'} offered on it has been withdrawn, so it no longer applies to your pledge. ${still}`,
        `Your pledge is unchanged: still charged only if it ships. If that match was your reason, cancel it, with nothing ever charged: ${n.manageUrl}`,
      ].join('\n\n'),
    };
  }
  const subject = `The deadline for "${n.featureTitle}" moved to ${longDate(n.newDeadline)}`;
  const body = n.company
    ? [
        `You promised ${usd(n.amountCents)} toward "${n.featureTitle}", to be invoiced only if it shipped by ${longDate(n.oldDeadline)}.`,
        `The deadline has been extended to ${longDate(n.newDeadline)}. Your promise stays in place under the new date unless you withdraw it.`,
        `Nothing has been invoiced. To withdraw it, with nothing ever owed, open: ${n.manageUrl}`,
      ].join('\n\n')
    : [
        `You pledged ${usd(n.amountCents)} toward "${n.featureTitle}", to be charged only if it shipped by ${longDate(n.oldDeadline)}.`,
        `The deadline has been extended to ${longDate(n.newDeadline)}. Your pledge stays in place under the new date unless you cancel it.`,
        `Nothing has been charged. To cancel, with nothing ever charged, open: ${n.manageUrl}`,
      ].join('\n\n');
  return { subject, body };
}

/**
 * Deliver a funder notice. Every notice is written to the `notices` outbox first. If an email
 * provider is configured (RESEND_API_KEY + PLEDGE_EMAIL_FROM), it is also emailed; otherwise
 * /admin lists it for the maintainer to send by hand. A notice to a match offer's sponsor (its
 * `pledgeId` is "pool:<id>") has no pledge to refer to: it is written to `pool_notices`.
 */
async function deliver(n: { pledgeId: string; kind: string; email: string | null; subject: string; body: string; oldDeadline?: string; newDeadline?: string }) {
  const id = uid();
  const table = n.pledgeId.startsWith('pool:') ? 'pool_notices' : 'notices';
  if (table === 'pool_notices') db.prepare('INSERT INTO pool_notices (id, pool_id, kind, email, subject, body) VALUES (?, ?, ?, ?, ?, ?)').run(id, n.pledgeId.slice(5), n.kind, n.email, n.subject, n.body);
  else db.prepare('INSERT INTO notices (id, pledge_id, kind, email, subject, body, old_deadline, new_deadline) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id,
    n.pledgeId,
    n.kind,
    n.email,
    n.subject,
    n.body,
    n.oldDeadline ?? null,
    n.newDeadline ?? null,
  );
  const key = process.env.RESEND_API_KEY?.trim();
  const from = process.env.PLEDGE_EMAIL_FROM?.trim();
  if (!key || !from || !n.email) return { delivered: false };
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [n.email], subject: n.subject, text: n.body }),
    });
    if (!res.ok) throw new Error(`resend ${res.status}`);
    db.prepare(`UPDATE ${table} SET sent_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`).run(id);
    return { delivered: true };
  } catch (e) {
    db.prepare(`UPDATE ${table} SET error = ? WHERE id = ?`).run(String(e).slice(0, 300), id);
    return { delivered: false };
  }
}

export const outboxNotifier: Notifier = {
  send: (n) => deliver({ ...render(n), pledgeId: n.pledgeId, kind: n.kind, email: n.email, ...(n.kind === 'deadline_extended' ? { oldDeadline: n.oldDeadline, newDeadline: n.newDeadline } : {}) }),
};

/** Is an email provider configured (so a company's billing email can be confirmed by a link)? */
export const emailConfigured = () => Boolean(process.env.RESEND_API_KEY?.trim() && process.env.PLEDGE_EMAIL_FROM?.trim());

/** A company promised to pay by invoice: confirm the billing email. Sent only when email is configured. */
export function noticeCompanyConfirm(p: { pledgeId: string; email: string; amountCents: number; featureTitle: string; confirmUrl: string; manageUrl: string }) {
  return deliver({
    pledgeId: p.pledgeId,
    kind: 'company_confirm',
    email: p.email,
    subject: `Confirm your promise toward "${p.featureTitle}"`,
    body: [
      `Someone used this address to promise ${usd(p.amountCents)} toward "${p.featureTitle}", to be paid by invoice only if it ships.`,
      `If that was you, confirm it here: ${p.confirmUrl}`,
      `If it wasn't, ignore this email, or withdraw the promise: ${p.manageUrl}`,
    ].join('\n\n'),
  });
}

/** A pledged request's text changed after funders agreed to it: each is told, with a cancel link. */
export function noticeItemEdited(p: { pledgeId: string; email: string | null; company?: boolean; amountCents: number; agreedTitle: string; newTitle: string; manageUrl: string }) {
  return deliver({
    pledgeId: p.pledgeId,
    kind: 'item_edited',
    email: p.email,
    subject: `"${p.agreedTitle}" was edited after you ${p.company ? 'promised' : 'pledged'}`,
    body: p.company
      ? [
          `You promised ${usd(p.amountCents)} toward "${p.agreedTitle}", to be paid by invoice if it ships. The maintainer has since edited its description${p.newTitle !== p.agreedTitle ? ` (it is now "${p.newTitle}")` : ''}.`,
          `The version you promised for is kept and shown on your page. If the change isn't what you promised for, withdraw it before the invoice is sent, with nothing ever owed: ${p.manageUrl}`,
        ].join('\n\n')
      : [
          `You pledged ${usd(p.amountCents)} toward "${p.agreedTitle}". The maintainer has since edited its description${p.newTitle !== p.agreedTitle ? ` (it is now "${p.newTitle}")` : ''}.`,
          `The version you pledged for is kept and shown on your pledge page. If the change isn't what you pledged for, cancel with nothing ever charged: ${p.manageUrl}`,
        ].join('\n\n'),
  });
}

export function unsentNotices() {
  return db
    .prepare(
      `SELECT id, pledge_id, kind, email, subject, body, error, created_at FROM notices WHERE sent_at IS NULL
       UNION ALL SELECT id, 'pool:' || pool_id AS pledge_id, kind, email, subject, body, error, created_at FROM pool_notices WHERE sent_at IS NULL
       ORDER BY created_at DESC LIMIT 200`,
    )
    .all();
}

