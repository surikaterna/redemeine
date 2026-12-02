import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Document, MongoClient } from 'mongodb';
import { pauseReplication, topologyClient } from './topology';

type RunCommand = (command: Document) => Promise<Document>;
type Intercept = (address: string, command: Document, run: RunCommand) => Promise<Document>;

function trackClients(intercept?: Intercept) {
  const clients: MongoClient[] = [];
  const connected = new Set<MongoClient>();
  const closed = new Set<MongoClient>();
  return {
    open(address: string) {
      const client = topologyClient(address);
      clients.push(client);
      client.on('connectionReady', () => connected.add(client));
      const close = client.close.bind(client);
      client.close = async (...args) => { await close(...args); closed.add(client); };
      if (intercept) {
        const db = client.db.bind(client);
        client.db = (...args) => {
          const handle = db(...args);
          const command = handle.command.bind(handle);
          handle.command = (request, options) => intercept(address, request, (value) => command(value, options));
          return handle;
        };
      }
      return client;
    },
    assertClosed() {
      assert(connected.size > 0, 'test must include a client that connected');
      assert.equal(clients.length, 3);
      assert.equal(closed.size, clients.length, 'all allocated topology clients must be closed');
    },
    async cleanUp() { await Promise.all(clients.map((client) => client.close())); }
  };
}

export async function initialRollbackIdCleanup(control: MongoClient) {
  const admin = control.db('admin');
  const tracked = trackClients();
  try {
    await admin.command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: {
      appName: 'redemeine-greenfield-topology', failCommands: ['replSetGetRBID'], errorCode: 50
    } });
    await assert.rejects(pauseReplication(control, tracked.open), /Server reported a timeout error/);
    tracked.assertClosed();
  } finally {
    await admin.command({ configureFailPoint: 'failCommand', mode: 'off' }).catch(() => undefined);
    await tracked.cleanUp();
  }
}

export async function partialPauseCleanup(control: MongoClient) {
  const { hosts, primary } = await control.db('admin').command({ hello: 1 });
  const [failing, delayed] = (hosts as string[]).filter((address) => address !== primary);
  const steps: string[] = [];
  const error = new Error('injected failed pause on one follower');
  const tracked = trackClients(async (address, command, run) => {
    if (address === failing && command.mode === 'alwaysOn') throw error;
    if (address === delayed && command.mode === 'alwaysOn') await delay(30);
    if (command.mode === 'off') steps.push(`off:${address}`);
    const result = await run(command);
    if (address === delayed && command.waitForFailPoint === 'stopReplProducer') steps.push('pause-settled');
    return result;
  });
  try {
    await assert.rejects(pauseReplication(control, tracked.open), (actual) => actual === error);
    assert.equal(steps[0], 'pause-settled', 'restoration must not race the other follower pause');
    assert.deepEqual(steps.slice(1).sort(), [`off:${failing}`, `off:${delayed}`].sort());
    tracked.assertClosed();
  } finally {
    await tracked.cleanUp();
  }
}
