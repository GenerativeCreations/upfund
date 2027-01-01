// `pnpm dev`: the server, restarted when a file changes, with .env when there is one. The flag is only
// passed when the file is there: on Node 22, --watch with --env-file-if-exists stops at a missing file.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const env = existsSync('.env') ? ['--env-file=.env'] : [];
const child = spawn(process.execPath, [...env, '--experimental-sqlite', '--no-warnings', '--import', 'tsx', '--watch', 'src/server.ts'], { stdio: 'inherit' });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
child.on('exit', (code) => process.exit(code ?? 0));
