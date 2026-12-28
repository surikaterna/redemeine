import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import type { ProjectionCompleteCommitRangeRequest, ProjectionGreenfieldWriteOutcome } from '@redemeine/projection-runtime-core';
import { MongoGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-mongodb';
import { type ChannelModel, connect } from 'amqplib';
import { type GreenfieldProjectionService, openGreenfieldProjectionService } from '../src/greenfield';
import { qualificationIngress } from '../src/leanIngress';
import type { RabbitSettlementEvent } from '../src/rabbitContracts';
import {
  Channel,
  confirmed,
  delivery,
  normalized,
  OTHER_SOURCE,
  PARTITION,
  RETRYABLE,
  SOURCE,
  tick,
  UNRESOLVED,
  wire,
  workerFixture
} from './leanRabbitFixture';

jest.mock('amqplib', () => ({ connect: jest.fn() }));
const interval = { sourceId: SOURCE, afterSequence: null, throughSequence: 2, maxCommits: 3, maxBytes: 300 };
const head = { streamId: SOURCE, commitSequence: 1, commitId: normalized(1).commitId };
const capability = { completeCommitBoundaries: true, unslicedCommitEvents: true } as const;
const terminal = { status: 'terminal', reason: 'definition failed' } as const;
const store = MongoGreenfieldProjectionStore.prototype;
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'projection-drain-'));
});
afterEach(async () => {
  jest.mocked(connect).mockReset();
  jest.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

function range(request: ProjectionCompleteCommitRangeRequest, substitute = false) {
  const commits = [0, 1, 2]
    .filter((n) => n > (request.afterSequence ?? -1))
    .map((n) => ({
      commit: { ...normalized(n), streamId: request.sourceId, ...(substitute && n === 1 && { commitId: OTHER_SOURCE }) },
      encodedByteLength: 100
    }));
  return { status: 'complete' as const, commits, continuationAfterSequence: 2, hasMore: false, encodedByteLength: commits.length * 100 };
}

function rabbit() {
  const channel = new Channel();
  const model = Object.assign(new EventEmitter(), { createChannel: async () => channel, close: async () => {} });
  jest.mocked(connect).mockResolvedValueOnce(model as unknown as ChannelModel);
  return channel;
}

function hostedOptions(parallel: boolean) {
  const readCompleteRange = jest.fn(async (request: ProjectionCompleteCommitRangeRequest) => range(request));
  const observeSettlement = jest.fn<(event: RabbitSettlementEvent) => void>();
  const open = () =>
    openGreenfieldProjectionService<[{ count: number }]>({
      ...(parallel && qualificationIngress({ deliveryWidth: 2, credit: 2, brokerBodyBytes: 1024, budgetBytes: 2048 })),
      ownerDirectory: directory,
      rabbitUrl: 'amqp://unused',
      mongoUri: 'mongodb://127.0.0.1:1/?replicaSet=greenfield',
      database: 'projection',
      queue: 'projection',
      partitionId: PARTITION,
      deadLetterExchange: 'errors',
      maxMessageBytes: 1024,
      recoveryReader: { capability, readCompleteRange },
      observeSettlement,
      definitions: [
        {
          viewCollection: 'orders',
          generation: 'v1',
          definition: {
            name: 'orders',
            initialState: () => ({ count: 0 }),
            identity: (event) => event.aggregateId,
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
      ]
    });
  return { open, readCompleteRange, observeSettlement };
}

async function hosted(parallel = false, first = delivery(1)) {
  const channel = rabbit();
  const entered = Promise.withResolvers<void>();
  const mutation = Promise.withResolvers<ProjectionGreenfieldWriteOutcome>();
  const sibling = Promise.withResolvers<ProjectionGreenfieldWriteOutcome>();
  jest.spyOn(store, 'loadProjectionSourceCommitSnapshot').mockResolvedValue({});
  const write = jest
    .spyOn(store, 'commitProjectionSourceCommit')
    .mockResolvedValue({ status: 'committed' })
    .mockImplementationOnce(() => {
      entered.resolve();
      return mutation.promise;
    });
  if (parallel) {
    jest.spyOn(store, 'existingDirectContext').mockImplementation(async function (this: MongoGreenfieldProjectionStore) {
      return this;
    });
    write.mockReturnValueOnce(sibling.promise);
  }
  const { open, readCompleteRange, observeSettlement } = hostedOptions(parallel);
  const service = await open();
  await service.start();
  channel.deliver(first);
  await entered.promise;
  if (parallel) {
    const body = wire(2);
    body.events[0]!.aggregateId = '43';
    channel.deliver({ ...delivery(2, 2), content: Buffer.from(JSON.stringify({ ...body, streamId: OTHER_SOURCE })) });
    await tick();
    expect(write).toHaveBeenCalledTimes(2);
  }
  const failed = expect(service.recover(interval)).rejects.toThrow('paused');
  return { channel, service, open, mutation, sibling, failed, write, readCompleteRange, observeSettlement };
}

async function finish(service: GreenfieldProjectionService) {
  await expect(service.start()).rejects.toThrow('resolve');
  await expect(service.resumeRecovered()).rejects.toThrow('No completed');
  await service.recover(interval);
  await expect(service.start()).rejects.toThrow('resolve');
  await service.resumeRecovered();
  const live = rabbit();
  await service.start();
  expect(live.consume).toHaveBeenCalledTimes(1);
  await service.shutdown();
  expect(await readdir(directory)).toEqual([]);
}

it('retains the live uncertainty through failed proof; original proof exposes only recovery', async () => {
  const f = await hosted();
  f.mutation.resolve(UNRESOLVED);
  await f.failed;
  expect(f.readCompleteRange).not.toHaveBeenCalled();
  const resolve = jest.spyOn(store, 'resolvePendingCommit').mockResolvedValueOnce(UNRESOLVED).mockResolvedValueOnce({ status: 'committed' });
  await expect(f.service.resolvePendingCommit()).rejects.toThrow('not established');
  expect(f.service.paused).toMatchObject({ kind: 'unresolved', recoveryRequired: true, reason: UNRESOLVED.reason });
  await expect(f.service.recover(interval)).rejects.toThrow('unresolved');
  await f.service.resolvePendingCommit();
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(f.service.paused?.kind).toBe('recovery');
  expect(f.write).toHaveBeenCalledTimes(1);
  expect(f.observeSettlement).not.toHaveBeenCalled();
  await finish(f.service);
});

it('cannot transfer unresolved live work even on shutdown during drain', async () => {
  const f = await hosted();
  const shutdown = expect(f.service.shutdown()).rejects.toThrow('owner remains held');
  f.mutation.resolve(UNRESOLVED);
  await Promise.all([shutdown, f.failed]);
  expect(f.service.paused).toMatchObject({ kind: 'unresolved', recoveryRequired: true });
  await expect(f.open()).rejects.toThrow('active or unclean');
  expect(f.readCompleteRange).not.toHaveBeenCalled();
});

it.each([RETRYABLE, UNRESOLVED, terminal])('hands off the FIFO retry constraint after a faster $status sibling', async (outcome) => {
  const f = await hosted(true);
  const fence = jest.spyOn(store, 'unresolved', 'get');
  if (outcome === UNRESOLVED) fence.mockReturnValue({ ...UNRESOLVED, reason: 'follower failed' });
  f.sibling.resolve({ ...outcome, reason: 'follower failed' });
  await tick();
  const shutdown = outcome === UNRESOLVED ? undefined : f.service.shutdown();
  f.mutation.resolve(RETRYABLE);
  await f.failed;
  const kind = outcome === RETRYABLE ? 'retry_exhausted' : outcome.status;
  expect(f.service.paused).toMatchObject({ kind, reason: outcome === RETRYABLE ? RETRYABLE.reason : 'follower failed', retryHead: head });
  if (outcome === UNRESOLVED) {
    jest.spyOn(store, 'resolvePendingCommit').mockResolvedValueOnce(UNRESOLVED).mockResolvedValueOnce({ status: 'committed' });
    await expect(f.service.resolvePendingCommit()).rejects.toThrow('not established');
    await expect(f.open()).rejects.toThrow('active or unclean');
    await f.service.resolvePendingCommit();
    fence.mockReturnValue(undefined);
    expect(f.service.paused).toMatchObject({ kind: 'recovery', retryHead: head });
  }
  await (shutdown ?? f.service.shutdown());
  expect(f.readCompleteRange).not.toHaveBeenCalled();
  expect(f.observeSettlement).not.toHaveBeenCalled();
  const owner = await f.open();
  expect(owner.paused?.retryHead).toEqual(head);
  if (kind === 'retry_exhausted') await owner.resumeDelivery();
  await expect(owner.recover({ ...interval, sourceId: OTHER_SOURCE, afterSequence: 1 })).rejects.toThrow('exact retry head');
  await expect(owner.recover({ ...interval, afterSequence: 1 })).rejects.toThrow('exact retry head');
  expect(f.write).toHaveBeenCalledTimes(2);
  await finish(owner);
});

it.each(['0', '-0'])('canonicalizes admitted JSON sequence %s only at retry capture and hands off a clean marker', async (token) => {
  const first = delivery(0);
  const content = Buffer.from(first.content.toString().replace('"commitSequence":0', `"commitSequence":${token}`));
  expect(JSON.parse(content.toString()).commitSequence).toBe(Number(token));
  const f = await hosted(false, { ...first, content });
  f.mutation.resolve(RETRYABLE);
  await f.failed;
  expect(f.service.paused?.retryHead?.commitSequence).toBe(0);
  await f.service.shutdown();
  expect(await readFile(join(directory, 'projection-owner.paused'), 'utf8')).toBe(`v1:retry_exhausted:${SOURCE}:0:${wire(0).id}:recovery`);
  const successor = await f.open();
  await successor.resumeDelivery();
  await expect(successor.recover({ ...interval, afterSequence: 0 })).rejects.toThrow('exact retry head');
  expect(f.write).toHaveBeenCalledTimes(1);
  expect(f.observeSettlement).not.toHaveBeenCalled();
  await finish(successor);
});

it.each([false, true])('retains a bounded retry head through stop and explicit delivery resume (handoff: %s)', async (handoff) => {
  const f = await hosted();
  const stopped = f.service.stop();
  f.mutation.resolve(RETRYABLE);
  await Promise.all([stopped, f.failed]);
  expect(f.readCompleteRange).not.toHaveBeenCalled();
  expect(f.observeSettlement).not.toHaveBeenCalled();
  let owner = f.service;
  if (handoff) {
    await owner.shutdown();
    const marker = await readFile(join(directory, 'projection-owner.paused'), 'utf8');
    expect(marker).not.toContain(RETRYABLE.reason);
    owner = await f.open();
  }
  expect(owner.paused).toMatchObject({ kind: 'retry_exhausted', recoveryRequired: true, retryHead: head });
  await expect(owner.recover(interval)).rejects.toThrow('retry_exhausted');
  await owner.resumeDelivery();
  if (handoff) {
    await owner.shutdown();
    owner = await f.open();
  }
  expect(owner.paused).toMatchObject({ kind: 'recovery', retryHead: head });
  await expect(owner.recover({ ...interval, afterSequence: 1 })).rejects.toThrow('exact retry head');
  await expect(owner.recover({ ...interval, sourceId: OTHER_SOURCE })).rejects.toThrow('exact retry head');
  f.readCompleteRange.mockResolvedValueOnce(range(interval, true));
  await expect(owner.recover(interval)).rejects.toThrow('exact retry head');
  expect(f.write).toHaveBeenCalledTimes(1);
  f.write.mockResolvedValueOnce(UNRESOLVED);
  await expect(owner.recover(interval)).rejects.toThrow('original attempt');
  jest.spyOn(store, 'resolvePendingCommit').mockResolvedValueOnce({ status: 'committed' });
  await owner.resolvePendingCommit();
  await expect(owner.recover({ ...interval, afterSequence: 1 })).rejects.toThrow('exact retry head');
  expect(f.write).toHaveBeenCalledTimes(2);
  await finish(owner);
  expect(f.write).toHaveBeenCalledTimes(5);
});

it.each(['ack', 'nack'] as const)('hands off the dominant pause after one throwing %s, before any read', async (method) => {
  const f = await hosted();
  f.channel[method].mockImplementationOnce(() => {
    throw new Error('uncertain');
  });
  f.mutation.resolve(method === 'ack' ? { status: 'committed' } : terminal);
  await f.failed;
  expect(f.readCompleteRange).not.toHaveBeenCalled();
  const kind = method === 'ack' ? 'settlement_uncertain' : 'terminal';
  expect(f.service.paused).toMatchObject({ kind, recoveryRequired: true });
  if (method === 'nack') expect(f.service.paused?.reason).toBe(terminal.reason);
  await f.service.shutdown();
  const successor = await f.open();
  expect(successor.paused).toMatchObject({ kind, recoveryRequired: true });
  if (method === 'ack') await successor.resumeDelivery();
  else await expect(successor.resumeDelivery()).rejects.toThrow('not established');
  await finish(successor);
  expect(f.channel[method]).toHaveBeenCalledTimes(1);
  expect(f.observeSettlement).toHaveBeenCalledTimes(1);
});

it.each([UNRESOLVED, RETRYABLE, terminal])('standalone drain seals recovery before a live $status', async (outcome) => {
  const readCompleteRange = jest.fn(async () => range(interval));
  const { worker, channel, process } = workerFixture({ recoveryReader: { capability, readCompleteRange } });
  await worker.resume(confirmed);
  await worker.start(channel);
  process.mockResolvedValueOnce(outcome);
  channel.deliver(delivery(1));
  await expect(worker.recover(interval)).rejects.toThrow('paused');
  expect(worker.paused).toMatchObject({ reason: outcome.reason, recoveryRequired: true });
  expect(readCompleteRange).not.toHaveBeenCalled();
  await expect(worker.resume(async () => false)).rejects.toThrow('not established');
  await worker.resume(confirmed);
  await expect(worker.resume(confirmed)).rejects.toThrow('No completed');
  await expect(worker.start(channel)).rejects.toThrow('recovery');
  await worker.recover(interval);
  await worker.resume(confirmed);
  await worker.start(new Channel());
  await worker.stop();
});

it('captures a standalone retry handoff before yielding, without trusting the original object or its aliases', async () => {
  const source = { kind: 'retry_exhausted', recoveryRequired: true, retryHead: { ...head } } as const;
  const readCompleteRange = jest.fn(async (request: ProjectionCompleteCommitRangeRequest) => range(request));
  const { worker, process, channel } = workerFixture({ recoveryReader: { capability, readCompleteRange } });
  const confirmation = Promise.withResolvers<boolean>();
  const pending = worker.resume(() => confirmation.promise, source);
  Object.assign(source, { kind: 'terminal' });
  Object.assign(source.retryHead, { commitSequence: 2, commitId: normalized(2).commitId });
  confirmation.resolve(true);
  await pending;
  expect(worker.paused).toMatchObject({ kind: 'retry_exhausted', recoveryRequired: true, retryHead: head });
  expect(worker.paused?.retryHead).not.toBe(source.retryHead);
  expect(Object.isFrozen(worker.paused?.retryHead)).toBe(true);
  await worker.resume(confirmed);
  Object.assign(source.retryHead, { streamId: OTHER_SOURCE });
  await expect(worker.recover({ ...interval, afterSequence: 1 })).rejects.toThrow('exact retry head');
  expect(process).not.toHaveBeenCalled();
  await expect(worker.resume(confirmed)).rejects.toThrow('No completed');
  await expect(worker.start(channel)).rejects.toThrow('recovery');
  await worker.recover(interval);
  await worker.resume(confirmed);
  await worker.start(channel);
  await worker.stop();
});

const combined = { kind: 'retry_exhausted', recoveryRequired: true };
it.each([
  null,
  false,
  '',
  'unresolved',
  combined,
  { ...combined, kind: 'recovery' },
  { ...combined, retryHead: undefined },
  { ...combined, retryHead: head, recoveryRequired: false },
  { ...combined, retryHead: head, kind: 'unresolved' },
  { ...combined, retryHead: head, unexpected: true },
  { ...combined, retryHead: { ...head, streamId: 'invalid' } },
  { ...combined, retryHead: { ...head, commitId: 'invalid' } },
  ...[-1, -0, 0.5, '1', 2 ** 53].map((commitSequence) => ({ ...combined, retryHead: { ...head, commitSequence } })),
  Object.defineProperty({ ...combined }, 'retryHead', { get: () => head }),
  Object.assign(Object.create({ retryHead: head }), { kind: 'terminal', recoveryRequired: true })
])('fails closed before confirmation on invalid standalone handoff %#', async (bad) => {
  const { worker, channel } = workerFixture();
  const confirm = jest.fn(confirmed);
  await expect(worker.resume(confirm, bad as never)).rejects.toThrow('Invalid greenfield owner pause');
  expect(confirm).not.toHaveBeenCalled();
  expect(worker.paused?.kind).toBe('ownership_unconfirmed');
  await expect(worker.start(channel)).rejects.toThrow('ownership_unconfirmed');
});
