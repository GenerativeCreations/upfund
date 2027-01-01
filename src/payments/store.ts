/**
 * What the maintainer set on the Payments page: a Stripe key and its webhook, the name on people's
 * receipts, and a contact address. The key and the webhook's secret are sealed with UPFUND_SECRET
 * before they touch the database (src/github/sealing.ts) and are never sent to a browser again.
 * Settings from the host's environment always win: then this page only shows what they are.
 */
import { db } from '../db';
import { open, seal } from '../github/sealing';
import { iso } from '../core';

db.exec(`CREATE TABLE IF NOT EXISTS payment_setup (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  sealed TEXT NOT NULL,
  account TEXT,
  account_name TEXT,
  livemode INTEGER NOT NULL,
  webhook_id TEXT,
  webhook_url TEXT,
  merchant TEXT,
  contact TEXT,
  created_at TEXT NOT NULL
)`);
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_active ON payment_setup(state) WHERE state = 'active'");

export interface SetupRow {
  id: string;
  account: string | null;
  account_name: string | null;
  livemode: number;
  webhook_id: string | null;
  webhook_url: string | null;
  merchant: string | null;
  contact: string | null;
  sealed: string;
  created_at: string;
}
export interface Secrets {
  key: string;
  webhookSecret?: string;
}

const PURPOSE = { info: 'stripe-credentials v1', unreadable: 'payment_secrets_unreadable', hint: 'UPFUND_SECRET changed since Stripe was connected. Paste the key again on the Payments page.' };
const CHECK_MS = 60 * 60_000; // a checked key waits this long for the passkey, then is forgotten

export const activeSetup = () => db.prepare("SELECT * FROM payment_setup WHERE state = 'active'").get() as SetupRow | undefined;
export const secretsOf = (r: SetupRow) => open<Secrets>(r.sealed, PURPOSE);

export const forgetStale = (now = new Date()) => void db.prepare("DELETE FROM payment_setup WHERE state = 'checked' AND created_at < ?").run(iso(new Date(now.getTime() - CHECK_MS)));

/** Keep a key that passed its checks until the maintainer's passkey turns it on. Only the newest waits. */
export function keepChecked(o: { id: string; key: string; account: string | null; accountName: string | null; live: boolean }) {
  const sealed = seal({ key: o.key }, PURPOSE);
  db.prepare("DELETE FROM payment_setup WHERE state = 'checked'").run();
  db.prepare("INSERT INTO payment_setup (id, state, sealed, account, account_name, livemode, created_at) VALUES (?, 'checked', ?, ?, ?, ?, ?)").run(o.id, sealed, o.account, o.accountName, o.live ? 1 : 0, iso(new Date()));
}
export const checkedSetup = (id: string) => {
  forgetStale();
  return db.prepare("SELECT * FROM payment_setup WHERE state = 'checked' AND id = ?").get(id) as SetupRow | undefined;
};

/** The checked key becomes the one in use, in place of any before it. */
export function activate(id: string, o: { secrets: Secrets; webhookId: string; webhookUrl: string; merchant: string | null; contact: string | null }) {
  const sealed = seal(o.secrets, PURPOSE);
  db.exec('BEGIN');
  try {
    db.prepare("DELETE FROM payment_setup WHERE state = 'active'").run();
    db.prepare("UPDATE payment_setup SET state = 'active', sealed = ?, webhook_id = ?, webhook_url = ?, merchant = ?, contact = ? WHERE id = ?").run(sealed, o.webhookId, o.webhookUrl, o.merchant, o.contact, id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
export const forgetActive = () => void db.prepare("DELETE FROM payment_setup WHERE state = 'active'").run();

/** The name on receipts and in the terms people agree to: the host's setting, else the page's. */
export const merchantName = () => process.env.PLEDGE_MERCHANT_NAME?.trim() || activeSetup()?.merchant || null;
export const contactEmail = () => process.env.UPFUND_CONTACT_EMAIL?.trim() || activeSetup()?.contact || null;
