/** Field limits for anything a visitor or the maintainer can type. Enforced server-side on every write. */
export const LIMITS = {
  title: 140,
  body: 4000,
  shipUrl: 2000,
  declineReason: 1000,
} as const;

/**
 * Production means NODE_ENV=production, or a public https PUBLIC_URL (security L10): dev-only
 * conveniences (the fake Stripe, moving the sweep's clock) never run where real people are.
 */
export function isProduction() {
  if (process.env.NODE_ENV === 'production') return true;
  const url = process.env.PUBLIC_URL?.trim() ?? '';
  return /^https:\/\//.test(url) && !/^https:\/\/(localhost|127\.|\[::1\])/.test(url);
}

/** What a production deployment must have before it serves anyone (security L1, H4). */
export function productionProblems(): string[] {
  if (!isProduction()) return [];
  const out: string[] = [];
  if (!/^https:\/\//.test(process.env.PUBLIC_URL?.trim() ?? '')) out.push('PUBLIC_URL must be the https origin of this deployment');
  if ((process.env.UPFUND_SECRET?.trim() ?? '').length < 32) out.push('UPFUND_SECRET must be set (at least 32 characters): it signs manage links');
  return out;
}
