import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const example = new URL('../../examples/greenfield/main.ts', import.meta.url);
const ownerFiles = { active: 'projection-owner.active', paused: 'projection-owner.paused' };
const secret = 'never-log-this-secret';

async function setup(t) {
  const ownerDirectory = await mkdtemp(join(process.env.TMPDIR ?? '/tmp', 'greenfield-runner-'));
  t.after(() => rm(ownerDirectory, { recursive: true, force: true }));
  const broker = createServer((socket) => {
    connections++;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const sockets = new Set();
  let connections = 0;
  await listen(broker);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await close(broker);
  });
  const health = createServer();
  await listen(health);
  const port = health.address().port;
  await close(health);
  const env = {
    REDEMEINE_OWNER_DIRECTORY: ownerDirectory,
    REDEMEINE_MONGO_URI: `mongodb://user:${secret}@127.0.0.1:1/?replicaSet=greenfield`,
    REDEMEINE_MONGO_DATABASE: 'runner',
    REDEMEINE_RABBIT_URI: `amqp://user:${secret}@127.0.0.1:${broker.address().port}`,
    REDEMEINE_RABBIT_QUEUE: 'runner',
    REDEMEINE_PARTITION_ID: 'orders',
    REDEMEINE_DEAD_LETTER_EXCHANGE: 'runner.dlx',
    REDEMEINE_DEAD_LETTER_ROUTING_KEY: 'runner.dead',
    REDEMEINE_HEALTH_PORT: String(port),
    REDEMEINE_STARTUP_MS: '5000'
  };
  return {
    ownerDirectory,
    port,
    env,
    get connections() {
      return connections;
    }
  };
}

function listen(server) {
  server.listen(0, '127.0.0.1');
  return once(server, 'listening');
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function run(t, env, args = [fileURLToPath(example)]) {
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'close');
  let logs = '';
  child.stdout.on('data', (data) => {
    logs += String(data);
  });
  child.stderr.on('data', (data) => {
    logs += String(data);
  });
  t.after(async () => {
    child.kill('SIGKILL');
    await exit;
  });
  return {
    child,
    async expectExit(code, diagnostic) {
      assert.deepEqual(await exit, [code, null]);
      assert.equal(logs, `projection-runner: ${diagnostic}\n`);
    }
  };
}

function health(port, route, method = 'GET') {
  return fetch(`http://127.0.0.1:${port}${route}`, { method, signal: AbortSignal.timeout(1000) });
}

async function until(check) {
  for (let n = 0; n < 200; n++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for executable evidence.');
}

test('invalid config and definitions refuse before broker admission or leave no active epoch', { timeout: 10_000 }, async (t) => {
  const f = await setup(t);
  await run(t, { ...f.env, REDEMEINE_RABBIT_URI: `http://user:${secret}@127.0.0.1` }).expectExit(2, 'invalid_config (REDEMEINE_RABBIT_URI)');
  await run(t, { ...f.env, MONGODB_LOG_COMMAND: 'debug' }).expectExit(2, 'invalid_config (MONGODB_LOG_*)');
  await run(t, { ...f.env, REDEMEINE_MONGO_URI: `${f.env.REDEMEINE_MONGO_URI}&directConnection=true` }).expectExit(1, 'startup_failed');
  const alternateApp = (expression) => [
    '--input-type=module',
    '--eval',
    `
    import { runGreenfieldProjectionRunner as run } from '@redemeine/projection-transport/runner';
    import { definitions } from '${new URL('definitions.ts', example)}';
    process.exitCode = await run(${expression});
  `
  ];
  await run(t, f.env, alternateApp('[definitions[0], definitions[0]]')).expectExit(1, 'startup_failed');
  await run(t, f.env, alternateApp('[]')).expectExit(2, 'invalid_registry');
  const invalidCallback = `[{ ...definitions[0], definition: { ...definitions[0].definition, identity: '${secret}' } }]`;
  await run(t, f.env, alternateApp(invalidCallback)).expectExit(2, 'invalid_registry');
  await run(t, f.env, alternateApp(invalidCallback.replace(`'${secret}'`, 'async () => "not synchronous"'))).expectExit(2, 'invalid_registry');
  assert.equal(f.connections, 0);
  assert.deepEqual(await readdir(f.ownerDirectory), []);
});

test('invalid Mongo database names fail locally before opening Rabbit or acquiring the epoch', { timeout: 10_000 }, async (t) => {
  const f = await setup(t);
  const invalid = ['', 'a'.repeat(64), 'é'.repeat(32), ...Array.from(' /\\."$*<>:|?\t', (character) => `${secret}${character}db`)];
  for (const database of invalid) {
    await run(t, { ...f.env, REDEMEINE_MONGO_DATABASE: database, REDEMEINE_STARTUP_MS: '1000' }).expectExit(2, 'invalid_config (REDEMEINE_MONGO_DATABASE)');
    assert.equal(f.connections, 0);
    assert.deepEqual(await readdir(f.ownerDirectory), []);
  }
});

test('clean paused handoff stays offline; an existing active marker is never removed', { timeout: 10_000 }, async (t) => {
  const f = await setup(t);
  await writeFile(join(f.ownerDirectory, ownerFiles.paused), 'recovery');
  await run(t, f.env).expectExit(3, 'paused (recovery)');
  assert.deepEqual(await readdir(f.ownerDirectory), [ownerFiles.paused]);
  await writeFile(join(f.ownerDirectory, ownerFiles.active), '');
  await run(t, f.env).expectExit(1, 'startup_failed');
  assert.deepEqual((await readdir(f.ownerDirectory)).sort(), [ownerFiles.active, ownerFiles.paused]);
  assert.equal(f.connections, 0);
});

test('health does not make startup ready; SIGTERM is bounded even during a stuck handshake', { timeout: 10_000 }, async (t) => {
  const f = await setup(t);
  const runner = run(t, { ...f.env, REDEMEINE_DRAIN_MS: '500' });
  await until(() => f.connections === 1);
  const live = await health(f.port, '/live');
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { phase: 'starting' });
  const ready = await health(f.port, '/ready');
  assert.equal(ready.status, 503);
  assert.equal((await health(f.port, '/ready', 'POST')).status, 405);
  assert.equal((await health(f.port, '/metrics')).status, 404);
  runner.child.kill('SIGTERM');
  await until(async () => (await (await health(f.port, '/ready')).json()).phase === 'draining');
  await runner.expectExit(5, 'drain_timeout');
  assert.deepEqual(await readdir(f.ownerDirectory), [ownerFiles.active]);
  assert.equal(f.connections, 1);
});

test('startup deadline fails closed when the broker accepts TCP but never completes handshake', { timeout: 10_000 }, async (t) => {
  const f = await setup(t);
  await run(t, { ...f.env, REDEMEINE_STARTUP_MS: '1000' }).expectExit(5, 'startup_timeout');
  assert.deepEqual(await readdir(f.ownerDirectory), [ownerFiles.active]);
  assert.equal(f.connections, 1);
});
