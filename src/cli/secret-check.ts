/**
 * `.upfund/` is often in a public repo, so nothing secret may ever be written there (architecture
 * §6d privacy rule). Every file `upfund init` and `upfund config pull` write goes through this
 * check first, and `upfund doctor` runs it over the whole folder.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Env vars whose values must never appear in `.upfund/`. */
export const SECRET_ENV = [
  'UPFUND_TOKEN',
  'UPFUND_TRIAGE_TOKEN',
  'UPFUND_BOOTSTRAP_TOKEN',
  'UPFUND_SECRET',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'PAYPAL_CLIENT_ID',
  'PAYPAL_SECRET',
  'PAYPAL_WEBHOOK_ID',
  'RESEND_API_KEY',
  'JEV_API_KEY',
];

const PATTERNS: [string, RegExp][] = [
  ['a Stripe secret or restricted key', /\b(sk|rk)_(live|test)_[A-Za-z0-9]{8,}/],
  ['a Stripe webhook secret', /\bwhsec_[A-Za-z0-9]{8,}/],
  ['a bearer credential', /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/],
  ['a GitHub token', /\b(ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{16,}/],
  ['an Upfund agent key', /\bupf_agent_[A-Za-z0-9_-]{16,}/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['a secret-looking assignment', /(secret|token|api[_-]?key|password|passphrase)["']?\s*[:=]\s*["']?[A-Za-z0-9_\-+/=]{16,}/i],
];

/** The reasons `text` looks like it holds a secret (empty when it doesn't). */
export function secretFindings(text: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const name of SECRET_ENV) {
    const v = env[name]?.trim();
    if (v && v.length >= 8 && text.includes(v)) out.push(`the value of ${name}`);
  }
  for (const [what, re] of PATTERNS) if (re.test(text)) out.push(what);
  return out;
}

/** Refuse to write a file into `.upfund/` that holds a secret. */
export function assertNoSecret(file: string, text: string) {
  const found = secretFindings(text);
  if (found.length) throw new Error(`Refusing to write ${file}: it would contain ${found.join(' and ')}. .upfund/ may be public; secrets stay in the environment.`);
}

/** Every file under `.upfund/` that holds a secret, with why. */
export function scanDir(dir: string): { file: string; findings: string[] }[] {
  if (!existsSync(dir)) return [];
  const out: { file: string; findings: string[] }[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else {
        const findings = secretFindings(readFileSync(p, 'utf8'));
        if (findings.length) out.push({ file: relative(dir, p), findings });
      }
    }
  };
  walk(dir);
  return out;
}
