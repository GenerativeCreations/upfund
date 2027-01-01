/**
 * For a test that loads server modules without createTestApp: some of them open the database as they
 * load. Import this file FIRST and they open a throwaway one, never the developer's own data/hub.sqlite.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'upfund-temp-db-'));
process.env.UPFUND_DB_PATH = join(dir, 'hub.sqlite');
after(async () => {
  const { db } = await import('../src/db');
  // Once every other hook has run: this one is registered first, so a server the test started may still
  // be using the file, and Windows refuses to delete an open one.
  process.on('exit', () => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});
