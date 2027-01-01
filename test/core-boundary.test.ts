import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// The core must stay portable: no web framework, no database, no environment, nothing from the
// server. (The Stripe SDK is allowed: it runs anywhere fetch does.)
const FORBIDDEN = [
  /from ['"]fastify/,
  /from ['"]@fastify\//,
  /from ['"]node:sqlite['"]/,
  /from ['"]\.\.\/(db|config|pledges|routes|app|server|votes|lib|rails)\b/,
  /process\.env/,
];

test('the core and the provider adapters import nothing from the server, the database or the environment', () => {
  const src = join(import.meta.dirname, '..', 'src');
  const files = [
    ...readdirSync(join(src, 'core')).map((f) => join('core', f)),
    join('rails', 'stripe.ts'),
    join('rails', 'paypal.ts'),
  ];
  assert.ok(files.length >= 7, 'core files present');
  for (const f of files) {
    const text = readFileSync(join(src, f), 'utf8');
    for (const rule of FORBIDDEN) assert.ok(!rule.test(text), `${f} matches forbidden ${rule}`);
  }
});
