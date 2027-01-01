/**
 * Why the demo would refuse to start here, or null. Checked before anything opens a database: the
 * demo is a throwaway sample on the maintainer's own machine, so anything that looks like a real
 * deployment or a real database is a reason to stop, not to work around.
 */
export function demoRefusal(env: Record<string, string | undefined>): string | null {
  if (env.NODE_ENV?.trim() === 'production') return 'NODE_ENV is production. The demo is a throwaway sample for your own machine and never runs where real people are.';
  if (/^https:\/\//i.test(env.PUBLIC_URL?.trim() ?? '')) return 'PUBLIC_URL is an https address, which looks like a real deployment. The demo runs only on this machine, at http://localhost.';
  if (env.UPFUND_DB_PATH?.trim()) return 'UPFUND_DB_PATH is set. The demo always makes its own throwaway database and never opens a configured one: unset UPFUND_DB_PATH to run it.';
  return null;
}

/** `upfund demo [--port <n>]`: the port to start looking from (default 4100). */
export function demoArgs(argv: string[]): { port: number } | { usage: string } {
  let port = 4100;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = /^--port(?:=(.*))?$/.exec(a);
    if (!m) return { usage: `Unknown option ${a}. Usage: upfund demo [--port <n>]` };
    const v = Number(m[1] ?? argv[++i]);
    if (!Number.isInteger(v) || v < 1024 || v > 65000) return { usage: 'The port is a whole number from 1024 to 65000.' };
    port = v;
  }
  return { port };
}
