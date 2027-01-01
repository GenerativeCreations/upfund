// Served only by the demo process (src/demo/routes.ts). The demo maintainer's passkey lives in
// that process, so the approval page's passkey prompt is answered by asking it to sign the
// challenge the server just issued. The approval page and the server's verification are the real
// ones; only the person's fingerprint is skipped. On a normal server this file does not exist.
const toBuf = (s) => {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const b = atob(s);
  const a = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) a[i] = b.charCodeAt(i);
  return a.buffer;
};
const fromBuf = (buf) => {
  const a = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

if (navigator.credentials && /^\/admin\/(approve|account)$/.test(location.pathname)) {
  const real = navigator.credentials.get.bind(navigator.credentials);
  navigator.credentials.get = async (opts) => {
    const pk = opts && opts.publicKey;
    if (!pk || !pk.challenge) return real(opts);
    const r = await fetch('/api/demo/assert', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ challenge: fromBuf(pk.challenge) }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(r.status === 401 ? 'the demo’s sign-in link works once: stop the demo and start it again for a new one' : j.error || 'demo_' + r.status);
    const a = j.assertion;
    return {
      id: a.id,
      rawId: toBuf(a.rawId),
      type: 'public-key',
      response: { clientDataJSON: toBuf(a.response.clientDataJSON), authenticatorData: toBuf(a.response.authenticatorData), signature: toBuf(a.response.signature), userHandle: null },
      getClientExtensionResults: () => ({}),
    };
  };
  // Say what the button does here: the demo confirms it, no passkey is asked for.
  const relabel = () => {
    for (const b of document.querySelectorAll('button')) if (b.textContent === 'Approve with passkey') b.textContent = 'Approve (demo: no passkey)';
  };
  new MutationObserver(relabel).observe(document.documentElement, { childList: true, subtree: true });
  relabel();
}
