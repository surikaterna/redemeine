import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, jest, test } from '@jest/globals';
import { createProjection } from '@redemeine/projection';
import type { ProjectionCompleteCommitRangeRequest } from '@redemeine/projection-runtime-core';
import { MongoGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-mongodb';
import { type ChannelModel, connect } from 'amqplib';
import { InMemoryGreenfieldProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { ExecutionContext } from '../../projection-runtime-store-mongodb/src/greenfield/context';
import { type GreenfieldProjectionService, openGreenfieldProjectionService } from '../src/greenfield';
import { Channel, delivery, normalized, PARTITION, RETRYABLE, SOURCE, tick, UNRESOLVED } from './leanRabbitFixture';

jest.mock('amqplib', () => ({ connect: jest.fn() }));
afterEach(() => {
  jest.mocked(connect).mockReset();
  jest.restoreAllMocks();
});

const exact = { sourceId: SOURCE, afterSequence: null, throughSequence: 0, maxCommits: 1, maxBytes: 100 };
const later = { ...exact, afterSequence: 0, throughSequence: 1 };
const both = { ...later, afterSequence: null, maxCommits: 2, maxBytes: 200 };
const terminal = { status: 'terminal', reason: 'invalid plan' } as const;
const names = ['left', 'right'];

function broker() {
  const channel = new Channel();
  const model = Object.assign(new EventEmitter(), { createChannel: async () => channel, close: async () => {} });
  jest.mocked(connect).mockResolvedValueOnce(model as unknown as ChannelModel);
  return channel;
}

function range({ afterSequence, throughSequence }: ProjectionCompleteCommitRangeRequest, substitute = false) {
  const commits = [0, 1]
    .filter((n) => n > (afterSequence ?? -1) && n <= throughSequence)
    .map((n) => ({ commit: { ...normalized(n), ...(substitute && n === 0 && { commitId: normalized(2).commitId }) }, encodedByteLength: 100 }));
  return {
    status: 'complete' as const,
    commits,
    continuationAfterSequence: throughSequence,
    hasMore: false,
    encodedByteLength: commits.length * 100
  };
}

function fixture(ownerDirectory: string, registry = names, scheduling: { definitionWidth?: 1 | 2 } = { definitionWidth: 2 }) {
  const readCompleteRange = jest.fn(async (request: ProjectionCompleteCommitRangeRequest) => range(request));
  const definitions = registry.map((name) => ({
    generation: 'v1',
    viewCollection: name,
    definition: createProjection(name, () => ({ count: 0 }))
      .from(
        { aggregateType: 'Order', pure: { eventProjectors: { Updated() {} } } },
        {
          Updated: (state) => {
            state.count++;
          }
        }
      )
      .deduplication({ strategy: 'in_document' })
      .build()
  }));
  const open = () =>
    openGreenfieldProjectionService<{ count: number }[]>({
      definitions,
      ...scheduling,
      ownerDirectory,
      rabbitUrl: 'amqp://unused',
      mongoUri: 'mongodb://127.0.0.1:1/?replicaSet=greenfield',
      database: 'projection',
      queue: 'projection',
      partitionId: PARTITION,
      deadLetterExchange: 'errors',
      maxMessageBytes: 1024,
      recoveryReader: { capability: { completeCommitBoundaries: true, unslicedCommitEvents: true }, readCompleteRange }
    });
  return { open, readCompleteRange };
}

function serialWrites(position: number) {
  const rows = new InMemoryGreenfieldProjectionStore();
  const gate = Promise.withResolvers<void>();
  const store = ExecutionContext.prototype;
  jest.spyOn(store, 'loadProjectionSourceCommitSnapshot').mockImplementation(rows.loadProjectionSourceCommitSnapshot.bind(rows));
  let index = 0;
  const writes = jest.spyOn(store, 'commitProjectionSourceCommit').mockImplementation(async (plan) => {
    if (index++ !== position) return rows.commitProjectionSourceCommit(plan);
    await gate.promise;
    expect(await rows.commitProjectionSourceCommit(plan)).toEqual({ status: 'committed' });
    return UNRESOLVED;
  });
  jest.spyOn(MongoGreenfieldProjectionStore.prototype, 'resolvePendingCommit').mockResolvedValue({ status: 'committed' });
  return { rows, gate, writes };
}

const serial = [{}, { definitionWidth: 1 }] as const;
const positions = serial.flatMap((scheduling) => [0, 1, 2].flatMap((position) => [false, true].map((handoff) => ({ scheduling, position, handoff }))));

test.each(positions)('serial $scheduling uncertainty at $position handoff:$handoff', async ({ scheduling, position, handoff }) => {
  const directory = await mkdtemp(join(tmpdir(), 'serial-drain-'));
  try {
    const registry = ['first', 'middle', 'last'];
    const { open, readCompleteRange } = fixture(directory, registry, scheduling);
    const { rows, gate, writes } = serialWrites(position);
    const owner = await open();
    const channel = broker();
    await owner.start();
    channel.deliver(delivery(0));
    await tick();
    expect(writes).toHaveBeenCalledTimes(position + 1);
    const drain = expect(owner.recover(later)).rejects.toThrow('paused');
    gate.resolve();
    await drain;
    await expect(owner.recover(exact)).rejects.toThrow('unresolved');
    expect(readCompleteRange).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    await owner.resolvePendingCommit();
    if (handoff) await owner.shutdown();
    const successor = handoff ? await open() : owner;
    if (position < registry.length - 1) {
      await expect(successor.recover(later)).rejects.toThrow('exact retry head');
      expect(writes).toHaveBeenCalledTimes(position + 1);
      await successor.recover(exact);
    } else expect(successor.paused?.retryHead).toBeUndefined();
    expect(writes).toHaveBeenCalledTimes(3);
    await successor.recover(later);
    await successor.resumeRecovered();
    const next = broker();
    await successor.start();
    next.deliver(delivery(0));
    await tick();
    expect(next.ack).toHaveBeenCalledTimes(1);
    await successor.shutdown();
    expect(writes).toHaveBeenCalledTimes(6);
    for (const projectionName of registry) expect(rows.readView({ projectionName, projectionGeneration: 'v1' }, '42')).toEqual({ count: 2 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function pairedWrites(failed: string, outcome: typeof RETRYABLE | typeof terminal | typeof UNRESOLVED) {
  const rows = new InMemoryGreenfieldProjectionStore();
  const store = ExecutionContext.prototype;
  const abort = Promise.withResolvers<void>();
  const uncertain = Promise.withResolvers<void>();
  let live = true;
  jest.spyOn(store, 'loadProjectionSourceCommitSnapshot').mockImplementation(rows.loadProjectionSourceCommitSnapshot.bind(rows));
  const writes = jest.spyOn(store, 'commitProjectionSourceCommit').mockImplementation(async (plan) => {
    if (!live) return rows.commitProjectionSourceCommit(plan);
    if (plan.projectionName === failed) {
      await abort.promise;
      return outcome;
    }
    await uncertain.promise;
    expect(await rows.commitProjectionSourceCommit(plan)).toEqual({ status: 'committed' });
    return UNRESOLVED;
  });
  const proof = jest
    .spyOn(MongoGreenfieldProjectionStore.prototype, 'resolvePendingCommit')
    .mockResolvedValueOnce(UNRESOLVED)
    .mockResolvedValue({ status: 'committed' });
  async function release(abortFirst: boolean) {
    const [first, second] = abortFirst ? [abort, uncertain] : [uncertain, abort];
    first.resolve();
    await tick();
    second.resolve();
    await tick();
    live = false;
  }
  return { release, writes, proof, rows };
}

const cases = names.flatMap((failed) =>
  [RETRYABLE, terminal, UNRESOLVED].flatMap((outcome) =>
    [true, false].flatMap((abortFirst) => [true, false].map((handoff) => ({ failed, outcome, abortFirst, handoff })))
  )
);

async function exhaustLiveHead(owner: GreenfieldProjectionService, gate: PromiseWithResolvers<typeof RETRYABLE>) {
  const channel = broker();
  await owner.start();
  channel.deliver(delivery(1));
  await tick();
  const drain = expect(owner.recover(both)).rejects.toThrow('retry_exhausted');
  gate.resolve(RETRYABLE);
  await drain;
  expect(channel.ack).not.toHaveBeenCalled();
  expect(channel.nack).not.toHaveBeenCalled();
  await owner.resumeDelivery();
  expect(owner.paused?.retryHead?.commitSequence).toBe(1);
}

test.each(cases)('nested $failed $outcome.status first: $abortFirst, handoff: $handoff', async ({ failed, outcome, abortFirst, handoff }) => {
  const directory = await mkdtemp(join(tmpdir(), 'nested-drain-'));
  try {
    const { open, readCompleteRange } = fixture(directory);
    const { release, writes, rows } = pairedWrites(failed, outcome);
    const live = Promise.withResolvers<typeof RETRYABLE>();
    writes.mockReturnValueOnce(live.promise).mockReturnValueOnce(live.promise);
    const owner = await open();
    await exhaustLiveHead(owner, live);
    expect(readCompleteRange).not.toHaveBeenCalled();
    const interrupted = expect(owner.recover(both)).rejects.toThrow('Recovery did not complete');
    await tick();
    expect(writes).toHaveBeenCalledTimes(4);
    await release(abortFirst);
    await interrupted;
    await expect(owner.resolvePendingCommit()).rejects.toThrow('not established');
    await expect(owner.recover(both)).rejects.toThrow('unresolved');
    await owner.resolvePendingCommit();
    if (handoff) await owner.shutdown();
    const successor = handoff ? await open() : owner;
    expect(successor.paused).toMatchObject({ kind: 'recovery', retryHead: { commitSequence: 1 }, retryInterval: { firstSequence: 0, throughSequence: 1 } });
    expect(Object.isFrozen(successor.paused?.retryInterval)).toBe(true);
    await expect(successor.recover(exact)).rejects.toThrow('exact retry head');
    await expect(successor.recover(later)).rejects.toThrow('exact interrupted interval');
    readCompleteRange.mockResolvedValueOnce(range(both, true));
    await expect(successor.recover(both)).rejects.toThrow('exact interrupted interval');
    expect(writes).toHaveBeenCalledTimes(4);
    await successor.recover(both);
    await successor.resumeRecovered();
    const next = broker();
    await successor.start();
    next.deliver(delivery(1));
    await tick();
    expect(next.ack).toHaveBeenCalledTimes(1);
    await successor.shutdown();
    expect(writes).toHaveBeenCalledTimes(7);
    for (const projectionName of names) expect(rows.readView({ projectionName, projectionGeneration: 'v1' }, '42')).toEqual({ count: 2 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('without an armed recovery the broker redelivers the unsettled pair after proof', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'definition-redelivery-'));
  try {
    const { open, readCompleteRange } = fixture(directory);
    const { release, writes, rows } = pairedWrites('left', RETRYABLE);
    const owner = await open();
    const channel = broker();
    await owner.start();
    channel.deliver(delivery(0));
    await tick();
    const stop = owner.stop();
    await release(true);
    await stop;
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
    await expect(owner.resolvePendingCommit()).rejects.toThrow('not established');
    await owner.resolvePendingCommit();
    expect(owner.paused).toBeUndefined();
    const next = broker();
    await owner.start();
    next.deliver(delivery(0));
    await tick();
    expect(next.ack).toHaveBeenCalledTimes(1);
    await owner.shutdown();
    expect(readCompleteRange).not.toHaveBeenCalled();
    expect(writes).toHaveBeenCalledTimes(3);
    for (const projectionName of names) expect(rows.readView({ projectionName, projectionGeneration: 'v1' }, '42')).toEqual({ count: 1 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a mixed failure during offline dispatch also requires replay after proof', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'definition-offline-'));
  try {
    const { open } = fixture(directory);
    const { release, writes } = pairedWrites('right', RETRYABLE);
    const owner = await open();
    const failed = expect(owner.recover(exact)).rejects.toThrow('Recovery did not complete');
    await tick();
    expect(writes).toHaveBeenCalledTimes(2);
    await release(false);
    await failed;
    await expect(owner.resolvePendingCommit()).rejects.toThrow('not established');
    await owner.resolvePendingCommit();
    await expect(owner.recover(later)).rejects.toThrow('exact retry head');
    expect(writes).toHaveBeenCalledTimes(2);
    await owner.recover(exact);
    await owner.resumeRecovered();
    await owner.shutdown();
    expect(writes).toHaveBeenCalledTimes(3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(cases)('$failed $outcome.status before proof: $abortFirst, handoff: $handoff', async ({ failed, outcome, abortFirst, handoff }) => {
  const directory = await mkdtemp(join(tmpdir(), 'definition-drain-'));
  try {
    const { open, readCompleteRange } = fixture(directory);
    const { release, writes, proof, rows } = pairedWrites(failed, outcome);
    const owner = await open();
    const channel = broker();
    await owner.start();
    channel.deliver(delivery(0));
    await tick();
    expect(writes).toHaveBeenCalledTimes(2);
    const drain = expect(owner.recover(later)).rejects.toThrow('paused');
    await release(abortFirst);
    await drain;
    expect(readCompleteRange).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
    await expect(owner.resolvePendingCommit()).rejects.toThrow('not established');
    expect(owner.paused).toMatchObject({ kind: 'unresolved', recoveryRequired: true });
    await owner.resolvePendingCommit();
    expect(proof).toHaveBeenCalledTimes(2);
    if (handoff) await owner.shutdown();
    const successor = handoff ? await open() : owner;
    expect(successor.paused).toMatchObject({ kind: 'recovery', retryHead: { commitSequence: 0, commitId: normalized(0).commitId, streamId: SOURCE } });
    await expect(successor.recover(later)).rejects.toThrow('exact retry head');
    expect(writes).toHaveBeenCalledTimes(2);
    await successor.recover(exact);
    expect(writes).toHaveBeenCalledTimes(3);
    await successor.recover(later);
    await successor.resumeRecovered();
    const next = broker();
    await successor.start();
    next.deliver(delivery(0));
    await tick();
    expect(next.ack).toHaveBeenCalledTimes(1);
    await successor.shutdown();
    expect(writes).toHaveBeenCalledTimes(5);
    for (const projectionName of names) expect(rows.readView({ projectionName, projectionGeneration: 'v1' }, '42')).toEqual({ count: 2 });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
