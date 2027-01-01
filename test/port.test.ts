import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:net';
import { choosePort, portFree } from '../src/port';

// A busy port in development moves to the next free one; an asked-for port refuses clearly.
let busy: Server;
let port = 0;
before(async () => {
  busy = createServer();
  await new Promise<void>((r) => busy.listen({ port: 0, host: '127.0.0.1' }, () => r()));
  port = (busy.address() as { port: number }).port;
  delete process.env.PORT;
  delete process.env.PUBLIC_URL;
});
after(() => busy.close());

const quiet = { host: '127.0.0.1', production: false, log: () => {} };

test('a port held on 127.0.0.1 counts as busy for localhost', async () => {
  assert.equal(await portFree(port, '127.0.0.1'), false);
});

test('development, no PORT asked for: the next free port, and PORT follows it', async () => {
  const got = await choosePort({ ...quiet, defaultPort: port });
  assert.ok(got > port && got <= port + 20);
  assert.equal(process.env.PORT, String(got));
  delete process.env.PORT;
});

test('an asked-for PORT never moves: a clear refusal', async () => {
  process.env.PORT = String(port);
  await assert.rejects(choosePort(quiet), /port \d+ is in use/);
  delete process.env.PORT;
});

test('production never moves', async () => {
  await assert.rejects(choosePort({ ...quiet, production: true, defaultPort: port }), /is in use/);
});
