import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type {
  ProjectionCompleteCommitRangeRequest,
  ProjectionCompleteCommitRangeResult,
  ProjectionGreenfieldWriteOutcome
} from '@redemeine/projection-runtime-core';
import { MongoGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-mongodb';
import { type ChannelModel, connect } from 'amqplib';
import { MongoClient } from 'mongodb';
import { type GreenfieldProjectionServiceOptions, openGreenfieldProjectionService } from '../src/greenfield';
import { Channel, COMPLETED, confirmed, delivery, normalized, PARTITION, SOURCE, tick, workerFixture } from './leanRabbitFixture';

jest.mock('amqplib', () => ({ connect: jest.fn() }));

type Options = GreenfieldProjectionServiceOptions<[{ count: number }]>;
const interval: ProjectionCompleteCommitRangeRequest = {
  sourceId: SOURCE,
  afterSequence: null,
  throughSequence: 0,
  maxCommits: 1,
  maxBytes: 100
};
const capability = { completeCommitBoundaries: true, unslicedCommitEvents: true } as const;
const complete: ProjectionCompleteCommitRangeResult = {
  status: 'complete',
  commits: [{ commit: normalized(0), encodedByteLength: 100 }],
  continuationAfterSequence: 0,
  hasMore: false,
  encodedByteLength: 100
};
const activeMarker = 'projection-owner.active';
const pauseMarker = 'projection-owner.paused';

class Model extends EventEmitter {
  channel = new Channel();
  createChannel = jest.fn(async () => this.channel);
  close = jest.fn(async () => {
    this.emit('close');
  });
}

function mockRabbit() {
  const model = new Model();
  jest.mocked(connect).mockResolvedValueOnce(model as unknown as ChannelModel);
  return model;
}

function deferChannel(model: Model) {
  const entered = Promise.withResolvers<void>();
  const result = Promise.withResolvers<Channel>();
  model.createChannel.mockImplementationOnce(() => {
    entered.resolve();
    return result.promise;
  });
  return { entered: entered.promise, result };
}

function expectDetached(...peers: EventEmitter[]) {
  for (const peer of peers) {
    expect(peer.listenerCount('close')).toBe(0);
    expect(peer.listenerCount('error')).toBe(0);
  }
}

function deferredReader() {
  const entered = Promise.withResolvers<void>();
  const result = Promise.withResolvers<ProjectionCompleteCommitRangeResult>();
  const readCompleteRange = jest.fn(async () => {
    entered.resolve();
    return result.promise;
  });
  return { entered: entered.promise, result, reader: { capability, readCompleteRange } };
}

describe('hosted greenfield lifecycle', () => {
  let directory: string;

  function options(overrides: Partial<Options> = {}): Options {
    return {
      ownerDirectory: directory,
      rabbitUrl: 'amqp://unused',
      mongoUri: 'mongodb://127.0.0.1:1/?replicaSet=greenfield',
      database: 'projection',
      queue: 'projection',
      partitionId: PARTITION,
      deadLetterExchange: 'errors',
      maxMessageBytes: 1024,
      definitions: [
        {
          viewCollection: 'orders',
          generation: 'v1',
          definition: {
            name: 'orders',
            initialState: () => ({ count: 0 }),
            identity: () => '42',
            subscriptions: [],
            deduplication: { strategy: 'in_document' },
            fromStream: {
              aggregate: { aggregateType: 'Order' },
              handlers: {
                Updated: (state) => {
                  state.count++;
                }
              }
            }
          }
        }
      ],
      ...overrides
    };
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'projection-lifecycle-'));
  });
  afterEach(async () => {
    jest.mocked(connect).mockReset();
    jest.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('rejects an empty registry before touching owner or constructing Mongo', async () => {
    await expect(
      openGreenfieldProjectionService({
        ...options(),
        definitions: [],
        mongoUri: 'invalid URI',
        ownerDirectory: join(directory, 'missing')
      })
    ).rejects.toThrow('requires at least one definition');
    expect(await readdir(directory)).toEqual([]);
    expect(connect).not.toHaveBeenCalled();
  });

  it('ACKs a nonempty registry with zero targets without querying Mongo or history', async () => {
    const model = mockRabbit();
    const mongoConnect = jest.spyOn(MongoClient.prototype, 'connect');
    const readCompleteRange = jest.fn(async () => complete);
    const [registration] = options().definitions;
    const definition = { ...registration.definition, fromStream: { ...registration.definition.fromStream!, aggregate: { aggregateType: 'Other' } } };
    const service = await openGreenfieldProjectionService(
      options({
        definitions: [{ ...registration, definition }],
        recoveryReader: { capability, readCompleteRange }
      })
    );
    await service.start();
    const message = delivery();
    model.channel.deliver(message);
    await tick();
    expect(model.channel.ack.mock.calls).toEqual([[message]]);
    expect(model.channel.nack).not.toHaveBeenCalled();
    expect(mongoConnect).not.toHaveBeenCalled();
    expect(readCompleteRange).not.toHaveBeenCalled();
    await service.shutdown();
  });

  it.each(['channel', 'model'] as const)('reports idle %s loss once, with manual stop/start and no settlement', async (first) => {
    const model = mockRabbit();
    const observeRabbitLoss = jest.fn();
    const observeSettlement = jest.fn();
    const service = await openGreenfieldProjectionService(options({ observeRabbitLoss, observeSettlement }));
    await service.start();
    const peers = first === 'channel' ? [model.channel, model] : [model, model.channel];
    peers[0]!.emit('close');
    await tick();
    expect(observeRabbitLoss.mock.calls).toEqual([[{ kind: 'rabbit_lost' }]]);
    peers[1]!.emit('close');
    model.channel.deliver(delivery());
    await tick();
    expect(observeRabbitLoss).toHaveBeenCalledTimes(1);
    expect(observeSettlement).not.toHaveBeenCalled();
    expect(model.channel.ack).not.toHaveBeenCalled();
    expect(model.channel.nack).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);
    await expect(service.start()).rejects.toThrow('Stop and resolve');
    await service.stop();
    expectDetached(model, model.channel);
    const next = mockRabbit();
    await service.start();
    await service.stop();
    await service.shutdown();
    expect(next.channel.close).toHaveBeenCalledTimes(1);
    expect(next.close).toHaveBeenCalledTimes(1);
    expectDetached(next, next.channel);
    expect(observeRabbitLoss).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('reports model loss while creating a channel and detaches listeners on startup failure', async () => {
    const model = mockRabbit();
    const { entered, result } = deferChannel(model);
    const observeRabbitLoss = jest.fn();
    const service = await openGreenfieldProjectionService(options({ observeRabbitLoss }));
    const failed = expect(service.start()).rejects.toThrow('peer disappeared');
    await entered;
    model.emit('close');
    model.emit('close');
    result.reject(new Error('peer disappeared'));
    await failed;
    expect(model.close).not.toHaveBeenCalled();
    expectDetached(model, model.channel);
    expect(observeRabbitLoss.mock.calls).toEqual([[{ kind: 'rabbit_lost' }]]);
    const next = mockRabbit();
    await service.start();
    next.emit('close');
    await service.shutdown();
    expect(observeRabbitLoss).toHaveBeenCalledTimes(2);
    expectDetached(next, next.channel);
  });

  it('captures close after channel acquisition but before worker startup without declaring or consuming', async () => {
    const model = mockRabbit();
    const { entered, result } = deferChannel(model);
    const observeRabbitLoss = jest.fn();
    const service = await openGreenfieldProjectionService(options({ observeRabbitLoss }));
    const failed = expect(service.start()).rejects.toThrow('channel already closed');
    await entered;
    result.resolve(model.channel);
    queueMicrotask(() => model.channel.emit('close'));
    await failed;
    await service.shutdown();
    expect(model.channel.assertExchange).not.toHaveBeenCalled();
    expect(model.channel.consume).not.toHaveBeenCalled();
    expect(model.channel.close).not.toHaveBeenCalled();
    expect(model.close).toHaveBeenCalledTimes(1);
    expect(observeRabbitLoss.mock.calls).toEqual([[{ kind: 'rabbit_lost' }]]);
    expectDetached(model, model.channel);
  });

  it('cleans up a setup failure without treating its local closes as a loss', async () => {
    const model = mockRabbit();
    model.channel.assertExchange.mockRejectedValueOnce(new Error('setup failed'));
    const observeRabbitLoss = jest.fn();
    const service = await openGreenfieldProjectionService(options({ observeRabbitLoss }));
    await expect(service.start()).rejects.toThrow('setup failed');
    await service.shutdown();
    expect(model.channel.close).toHaveBeenCalledTimes(1);
    expect(model.close).toHaveBeenCalledTimes(1);
    expect(observeRabbitLoss).not.toHaveBeenCalled();
    expectDetached(model, model.channel);
  });

  it('reports hosted peer loss during stop drain before any local close, with one uncertain ACK', async () => {
    const model = mockRabbit();
    const entered = Promise.withResolvers<void>();
    const mutation = Promise.withResolvers<ProjectionGreenfieldWriteOutcome>();
    jest.spyOn(MongoGreenfieldProjectionStore.prototype, 'loadProjectionSourceCommitSnapshot').mockResolvedValue({});
    jest.spyOn(MongoGreenfieldProjectionStore.prototype, 'commitProjectionSourceCommit').mockImplementation(async () => {
      entered.resolve();
      return mutation.promise;
    });
    const observeRabbitLoss = jest.fn();
    const observeSettlement = jest.fn();
    const service = await openGreenfieldProjectionService(options({ observeRabbitLoss, observeSettlement }));
    await service.start();
    model.channel.deliver(delivery());
    await entered.promise;
    const stopped = service.stop();
    await tick();
    expect(model.channel.close).not.toHaveBeenCalled();
    expect(model.close).not.toHaveBeenCalled();
    model.channel.emit('close');
    model.emit('close');
    mutation.resolve({ status: 'committed' });
    await stopped;
    expect(observeRabbitLoss.mock.calls).toEqual([[{ kind: 'rabbit_lost' }]]);
    expect(observeSettlement.mock.calls).toEqual([[expect.objectContaining({ kind: 'ack_uncertain' })]]);
    expect(model.channel.ack).not.toHaveBeenCalled();
    expect(model.channel.nack).not.toHaveBeenCalled();
    expect(service.paused?.kind).toBe('settlement_uncertain');
    expectDetached(model, model.channel);
    await service.shutdown();
  });

  it('times out a never-settling reader, then retries explicitly without inspecting the late result', async () => {
    const { result, reader } = deferredReader();
    const service = await openGreenfieldProjectionService(options({ recoveryReadTimeoutMs: 20, recoveryReader: reader }));
    const load = jest.spyOn(MongoGreenfieldProjectionStore.prototype, 'loadProjectionSourceCommitSnapshot').mockResolvedValue(undefined);
    await expect(service.recover(interval)).rejects.toThrow('Recovery read timed out');
    expect(load).not.toHaveBeenCalled();
    await expect(service.resumeRecovered()).rejects.toThrow('No completed recovery');
    reader.readCompleteRange.mockResolvedValueOnce(complete);
    await service.recover(interval);
    const inspect = jest.fn(() => 'complete' as const);
    result.resolve(Object.defineProperty({ ...complete }, 'status', { get: inspect }));
    await tick();
    expect(load).toHaveBeenCalledTimes(1);
    expect(inspect).not.toHaveBeenCalled();
    await service.resumeRecovered();
    await service.shutdown();
  });

  it.each(['stop', 'shutdown'] as const)('cancels the stalled reader on %s and hands off a clean recovery pause', async (method) => {
    const { entered, result, reader } = deferredReader();
    const configured = options({ recoveryReader: reader });
    const service = await openGreenfieldProjectionService(configured);
    const load = jest.spyOn(MongoGreenfieldProjectionStore.prototype, 'loadProjectionSourceCommitSnapshot');
    const rejected = expect(service.recover(interval)).rejects.toThrow('Recovery read cancelled');
    await entered;
    await service[method]();
    await rejected;
    if (method === 'stop') {
      expect(await readdir(directory)).toEqual([activeMarker]);
      await service.shutdown();
    }
    expect(await readdir(directory)).toEqual([pauseMarker]);
    expect(await readFile(join(directory, pauseMarker), 'utf8')).toBe('recovery');
    const successor = await openGreenfieldProjectionService(configured);
    expect(successor.paused?.kind).toBe('recovery');
    await expect(successor.start()).rejects.toThrow('Stop and resolve');
    result.reject(new Error('late reader failure'));
    await tick();
    expect(load).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    await successor.shutdown();
  });

  it('does not start the reader when shutdown is requested before recovery reaches its fetch', async () => {
    const readCompleteRange = jest.fn(async () => complete);
    const service = await openGreenfieldProjectionService(options({ recoveryReader: { capability, readCompleteRange } }));
    const recovery = expect(service.recover(interval)).rejects.toThrow('Recovery read cancelled');
    await service.shutdown();
    await recovery;
    expect(readCompleteRange).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([pauseMarker]);
  });

  it('waits for a publishing recovery mutation and refuses to release an uncertain epoch', async () => {
    const entered = Promise.withResolvers<void>();
    const mutation = Promise.withResolvers<ProjectionGreenfieldWriteOutcome>();
    jest.spyOn(MongoGreenfieldProjectionStore.prototype, 'loadProjectionSourceCommitSnapshot').mockResolvedValue({});
    jest.spyOn(MongoGreenfieldProjectionStore.prototype, 'commitProjectionSourceCommit').mockImplementation(async () => {
      entered.resolve();
      return mutation.promise;
    });
    const close = jest.spyOn(MongoClient.prototype, 'close');
    const configured = options({ recoveryReader: { capability, readCompleteRange: async () => complete } });
    const service = await openGreenfieldProjectionService(configured);
    const recovery = expect(service.recover(interval)).rejects.toThrow('may still publish');
    await entered.promise;
    const shutdown = expect(service.shutdown()).rejects.toThrow('owner remains held');
    await tick();
    expect(close).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual([activeMarker]);
    await expect(openGreenfieldProjectionService(configured)).rejects.toThrow('active or unclean');
    mutation.resolve({ status: 'unresolved', reason: 'may still publish' });
    await recovery;
    await shutdown;
    expect(service.paused).toMatchObject({ kind: 'unresolved', recoveryRequired: true });
    expect(await readdir(directory)).toEqual([activeMarker]);
    await expect(openGreenfieldProjectionService(configured)).rejects.toThrow('active or unclean');
  });
});

it('reports standalone worker loss during stop drain without attempting broker settlement', async () => {
  const observeRabbitLoss = jest.fn();
  const { worker, channel, process, observeSettlement } = workerFixture({ observeRabbitLoss });
  const mutation = Promise.withResolvers<typeof COMPLETED>();
  process.mockReturnValueOnce(mutation.promise);
  await worker.resume(confirmed);
  await worker.start(channel);
  channel.deliver(delivery());
  await tick();
  const stopping = worker.stop();
  expect(channel.close).not.toHaveBeenCalled();
  channel.emit('close');
  channel.deliver(delivery(1, 2));
  mutation.resolve(COMPLETED);
  await stopping;
  expect(process).toHaveBeenCalledTimes(1);
  expect(observeRabbitLoss).toHaveBeenCalledTimes(1);
  expect(worker.paused?.kind).toBe('settlement_uncertain');
  expect(observeSettlement).toHaveBeenCalledTimes(1);
  expect(observeSettlement).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ack_uncertain' }));
  expect(channel.ack).not.toHaveBeenCalled();
  expect(channel.nack).not.toHaveBeenCalled();
});
