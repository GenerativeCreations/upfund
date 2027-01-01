import { createServer } from 'node:net';

/** True if nothing is listening on this port at this address (an address the OS lacks counts as free). */
function freeOn(port: number, host: string) {
  return new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'EADDRNOTAVAIL' || e.code === 'EAFNOSUPPORT'));
    probe.once('listening', () => probe.close(() => resolve(true)));
    probe.listen({ port, host, exclusive: true });
  });
}

/**
 * Free for a browser opening http://localhost:<port>: "localhost" may resolve to 127.0.0.1 or ::1,
 * so another app on either one would answer instead of this server.
 */
export async function portFree(port: number, host: string) {
  const hosts = host === '127.0.0.1' || host === 'localhost' ? ['127.0.0.1', '::1'] : [host];
  for (const h of hosts) if (!(await freeOn(port, h))) return false;
  return true;
}

/**
 * The port to listen on. Asked-for ports (PORT or PUBLIC_URL set) and production never move: a
 * clear refusal beats a server quietly answering somewhere its links don't point. Otherwise, as
 * Vite and Next do in development, the next free port up to +20 is used and PORT is set to it,
 * so every link and the passkey origin follow.
 */
export async function choosePort(opts: { host: string; production: boolean; log: (msg: string) => void; defaultPort?: number }): Promise<number> {
  const wanted = Number(process.env.PORT) || opts.defaultPort || 4000;
  if (await portFree(wanted, opts.host)) return wanted;
  const pinned = Boolean(process.env.PORT?.trim() || process.env.PUBLIC_URL?.trim()) || opts.production;
  if (!pinned) {
    for (let port = wanted + 1; port <= wanted + 20; port++) {
      if (await portFree(port, opts.host)) {
        process.env.PORT = String(port);
        opts.log(`upfund: port ${wanted} is in use, so this server runs on ${port}. (Set PORT in .env to choose one.)`);
        return port;
      }
    }
  }
  throw new Error(
    pinned
      ? `port ${wanted} is in use. Stop whatever is using it (lsof -nP -iTCP:${wanted} -sTCP:LISTEN), or set PORT (and PUBLIC_URL, if set) to a free port.`
      : `ports ${wanted}–${wanted + 20} are all in use. Set PORT in .env to a free port.`,
  );
}
