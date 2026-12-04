import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { BSON, type CommandFailedEvent, type CommandStartedEvent, type CommandSucceededEvent, type MongoClient } from 'mongodb';
import type { Fixture, Scenario } from './deliveryIoFixture';
import { summarizeLatency } from './sourceProgressBenchmarkSupport';

type Phase = 'notification' | 'admission' | 'snapshot' | 'commit' | 'coverage' | 'delivery';
type Observed = {
  start: CommandStartedEvent;
  phase: Phase;
  end?: CommandSucceededEvent | CommandFailedEvent;
};

function commandEvidence({ start, end, phase }: Observed) {
  const { databaseName, commandName, command } = start;
  assert(end && 'reply' in end, `${phase}: unmatched or failed ${databaseName}.${commandName}`);
  assert(end.reply && typeof end.reply === 'object', `${phase}: invalid reply for ${commandName}`);
  const collection = commandName === 'getMore' ? command.collection : command[commandName];
  return {
    phase,
    command: commandName,
    namespace: typeof collection === 'string' ? `${databaseName}.${collection}` : `${databaseName}.$cmd`,
    startsTransaction: command.startTransaction === true,
    inTransaction: command.autocommit === false,
    requestBsonBytes: BSON.calculateObjectSize(command),
    replyBsonBytes: BSON.calculateObjectSize(end.reply),
    writeItems: [command.updates, command.documents, command.deletes].reduce(
      (count: number, items: unknown) => count + (Array.isArray(items) ? items.length : 0),
      0
    )
  };
}

export class DeliveryTrace {
  private readonly scope = new AsyncLocalStorage<Phase>();
  private window: { received: number; commands: Map<number, Observed> } | undefined;

  constructor(private readonly client: MongoClient) {
    client.on('commandStarted', this.started);
    client.on('commandSucceeded', this.finished);
    client.on('commandFailed', this.finished);
  }

  private started = (start: CommandStartedEvent) => {
    this.window?.commands.set(start.requestId, { start, phase: this.scope.getStore() ?? 'delivery' });
  };

  private finished = (end: CommandSucceededEvent | CommandFailedEvent) => {
    const observed = this.window?.commands.get(end.requestId);
    if (observed) observed.end = end;
  };

  close() {
    this.client.off('commandStarted', this.started);
    this.client.off('commandSucceeded', this.finished);
    this.client.off('commandFailed', this.finished);
  }

  receive() {
    assert(!this.window, 'Overlapping Rabbit deliveries contaminate the command window');
    this.window = { received: performance.now(), commands: new Map() };
  }

  ackCall() {
    const now = performance.now();
    assert(this.window, 'ACK without delivery');
    const { received, commands } = this.window;
    this.window = undefined;
    return { ms: now - received, evidence: () => [...commands.values()].map(commandEvidence) };
  }

  wrap<Args extends unknown[], Result>(phase: Phase, operation: (...args: Args) => Result) {
    return (...args: Args): Result => this.scope.run(phase, operation, ...args);
  }
}

export function instrumentFixture(trace: DeliveryTrace, { transport, store }: Fixture) {
  transport.admitForDispatch = trace.wrap('admission', transport.admitForDispatch.bind(transport));
  transport.advanceCoverage = trace.wrap('coverage', transport.advanceCoverage.bind(transport));
  store.loadProjectionSourceCommitSnapshot = trace.wrap('snapshot', store.loadProjectionSourceCommitSnapshot.bind(store));
  store.commitProjectionSourceCommit = trace.wrap('commit', store.commitProjectionSourceCommit.bind(store));
}

type Command = ReturnType<typeof commandEvidence>;

export type DeliveryScenario = Scenario & { mode: 'default' | 'indexed' };

const indexedNotification = [
  'notification fixture.source find',
  'notification fixture.source find',
  'notification fixture.source find',
  'notification fixture.source getMore',
  'notification fixture.source listIndexes',
  'notification fixture.source listIndexes',
  'notification fixture.source listIndexes',
  'notification fixture.transport find',
  'notification fixture.transport find',
  'notification fixture.transport update'
];

function expectedAdmission({ mode, joined }: DeliveryScenario) {
  const reads = (mode === 'indexed' ? 4 : 3) + Number(joined);
  return [
    ...Array<string>(reads).fill('admission fixture.transport find'),
    ...(joined ? ['admission fixture.approvals find'] : []),
    ...(mode === 'indexed'
      ? [
          'admission fixture.source find',
          'admission fixture.source find',
          'admission fixture.source listIndexes',
          'admission fixture.source listIndexes',
          'admission fixture.transport update'
        ]
      : [])
  ];
}

function expectedProjection({ joined, recording }: DeliveryScenario) {
  return [
    'snapshot fixture.views find',
    'commit fixture.views update',
    ...(joined
      ? [
          'snapshot fixture.members find',
          'snapshot fixture.progress find',
          'snapshot admin.$cmd commitTransaction',
          'commit fixture.members update',
          'commit fixture.progress update'
        ]
      : []),
    ...(joined || recording ? ['commit admin.$cmd commitTransaction'] : []),
    ...(recording ? ['commit fixture.changes update'] : [])
  ];
}

function commandKey({ phase, namespace, command }: Command, db: string) {
  const normalized = namespace.startsWith(`${db}.`) ? `fixture.${namespace.slice(db.length + 1)}` : namespace;
  return `${phase} ${normalized} ${command}`;
}

export function checkCommands({ commands, sequence }: Sample, db: string, { joined, recording, mode }: DeliveryScenario) {
  const scenario = { joined, recording, mode };
  // Match command *multiplicities*, not order. Unlisted namespaces (including the presence sidecar) must be untouched.
  const expected = [
    ...(mode === 'indexed' ? indexedNotification : []),
    ...expectedAdmission(scenario),
    // The first warmup creates and rereads the initially missing coverage row.
    ...(sequence === 1 ? ['admission fixture.transport update', 'admission fixture.transport find'] : []),
    ...expectedProjection(scenario),
    'coverage fixture.transport update'
  ];
  assert.deepEqual(commands.map((command) => commandKey(command, db)).sort(), expected.sort(), `Unexpected Mongo I/O: ${JSON.stringify(scenario)}`);
  const transactionalPhases = [...(joined ? ['snapshot'] : []), ...(joined || recording ? ['commit'] : [])];
  assert.deepEqual(
    commands
      .filter(({ startsTransaction }) => startsTransaction)
      .map(({ phase }) => phase)
      .sort(),
    transactionalPhases.sort()
  );
  assert(
    commands.every(({ phase, inTransaction }) => inTransaction === transactionalPhases.includes(phase)),
    'Unexpected transaction scope'
  );
  const viewWrites = commands.filter(({ namespace }) => namespace === `${db}.views`).reduce((count, item) => count + item.writeItems, 0);
  assert.equal(viewWrites, joined ? 3 : 1, 'Expected one write item per touched view');
}

export type Sample = { sequence: number; ms: number; rabbitBodyBytes: number; commands: Command[] };

export function summarizeSamples(samples: readonly Sample[], db: string) {
  const mix = new Map<string, number>();
  const totals = new Map<number, number>();
  for (const { commands } of samples) {
    totals.set(commands.length, (totals.get(commands.length) ?? 0) + 1);
    for (const command of commands) {
      const key = commandKey(command, db);
      mix.set(key, (mix.get(key) ?? 0) + 1);
    }
  }
  return {
    receiveToAckCall: summarizeLatency(samples.map(({ ms }) => ms)),
    commandsPerDeliveryHistogram: Object.fromEntries(totals),
    commandsByPhaseNamespaceAndName: Object.fromEntries([...mix].sort(([a], [b]) => a.localeCompare(b))),
    rabbitBodyBytes: samples.reduce((sum, sample) => sum + sample.rabbitBodyBytes, 0),
    mongoRequestBsonBytes: samples.reduce((sum, sample) => sum + sample.commands.reduce((bytes, command) => bytes + command.requestBsonBytes, 0), 0),
    mongoReplyBsonBytes: samples.reduce((sum, sample) => sum + sample.commands.reduce((bytes, command) => bytes + command.replyBsonBytes, 0), 0)
  };
}
