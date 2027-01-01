// Where the approval page may send the maintainer back to: a path on this same site, under
// /admin, and nothing else. An agent's link can carry a `return`, so it is never trusted as-is.
/**
 * @param {unknown} raw  the `return` query value
 * @param {string} origin  this page's origin (location.origin)
 * @returns {string | null}  a same-origin path + query + hash under /admin, or null
 */
export function safeReturn(raw, origin) {
  if (typeof raw !== 'string' || !raw || raw.length > 500) return null;
  // Only a path: no scheme, no protocol-relative //host, no backslash tricks, no control characters.
  if (raw[0] !== '/' || raw[1] === '/' || raw.includes('\\') || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  let u;
  try {
    u = new URL(raw, origin);
  } catch (e) {
    return null;
  }
  if (u.origin !== new URL(origin).origin) return null;
  if (u.pathname !== '/admin' && !u.pathname.startsWith('/admin/')) return null;
  return u.pathname + u.search + u.hash;
}
