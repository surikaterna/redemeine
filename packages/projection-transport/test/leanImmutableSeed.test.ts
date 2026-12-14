import { runInNewContext } from 'node:vm';
import { expect, jest, test } from '@jest/globals';
import { createProjection, joinInitializer } from '@redemeine/projection';
import {
  type ProjectionCompleteCommitRangeReader,
  type ProjectionEvent,
  type ProjectionJsonValue,
  type ProjectionSourceCommit
} from '@redemeine/projection-runtime-core';
import { bindJoinSeedReader, createGreenfieldProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { InMemoryGreenfieldProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { confirmed, normalized, SOURCE, tick, wire, workerFixture } from './leanRabbitFixture';

const depth = 4_000;
const nestedWire = `${'['.repeat(depth)}7${']'.repeat(depth)}`;
const primary = { aggregateType: 'Order', initialState: {}, pure: { eventProjectors: {} } };
const related = { aggregateType: 'Shipment', initialState: { count: 0 }, pure: { eventProjectors: {} } };
const binding = joinInitializer(related, { from: 'snapshot' });
const request = { sourceId: SOURCE, afterSequence: null, throughSequence: 0, maxCommits: 1, maxBytes: 16_384 };

function foreignArrays() {
  const get = jest.fn(() => {
    throw new Error('Provider array getter must not run');
  });
  const dense = runInNewContext(
    `
    for (const key of ['at', 'every', 'map', 'entries', Symbol.iterator]) {
      Object.defineProperty(Array.prototype, key, { get });
    }
    value => [value];
  `,
    { get }
  ) as <T>(value: T) => [T];
  return { dense, get };
}

function assertImmutable(event: ProjectionEvent): void {
  expect(Reflect.set(event, 'type', 'changed')).toBe(false);
  expect(Reflect.set(event.payload, 'nested', 0)).toBe(false);
  let node = event.payload.nested;
  for (let i = 0; i < depth; i++) {
    if (!Array.isArray(node) || !Object.isFrozen(node)) throw new Error(`Unowned payload array at depth ${i}.`);
    node = node[0];
  }
  expect(node).toBe(7);
}

function seededFixture(strategy: 'in_document' | 'own_record') {
  const initialized = jest.fn(assertImmutable);
  const handled = jest.fn((_event: ProjectionEvent) => {});
  const store = new InMemoryGreenfieldProjectionStore();
  const load = jest.spyOn(store, 'loadProjectionSourceCommitSnapshot');
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const definition = createProjection('summary', () => ({ count: 0 }))
    .from(primary, {
      Updated(_draft, event, context) {
        handled(event);
        context.subscribeTo(binding, 'shipment');
      }
    })
    .join(related, {})
    .deduplication({ strategy })
    .onJoinInitialize(binding, (draft, seed, { event }) => {
      initialized(event);
      draft.count += seed.count;
    })
    .build();
  const readOne = jest.fn(async () => ({
    state: { count: 9 },
    provenance: {
      aggregateType: 'Shipment',
      aggregateId: 'shipment',
      documentId: 'shipment',
      from: 'snapshot' as const,
      seedName: 'Shipment',
      seedGeneration: 'v1',
      position: { kind: 'unknown' as const }
    }
  }));
  const coordinator = createGreenfieldProjectionCommitCoordinator({
    store,
    definitions: [
      {
        definition,
        generation: 'v1',
        joinSeedReaders: [bindJoinSeedReader(binding, { seedGeneration: 'v1', policy: 'bestEffort', readOne })]
      }
    ]
  });
  const commits: ProjectionSourceCommit[] = [];
  const readCompleteRange = jest.fn<ProjectionCompleteCommitRangeReader['readCompleteRange']>();
  const worker = workerFixture({
    maxMessageBytes: request.maxBytes,
    coordinator: {
      process(commit) {
        commits.push(commit);
        return coordinator.process(commit);
      }
    },
    recoveryReader: { capability: { completeCommitBoundaries: true, unslicedCommitEvents: true }, readCompleteRange }
  });
  return { ...worker, initialized, handled, commits, readOne, readCompleteRange, store, load, write };
}

test.each(['in_document', 'own_record'] as const)('depth 4000 reaches the initializer live and during offline recovery (%s)', async (strategy) => {
  const live = seededFixture(strategy);
  const offline = seededFixture(strategy);
  const normalizedInput = normalized(0);
  const { dense, get } = foreignArrays();
  const normalizedCommit = { ...normalizedInput, events: dense(normalizedInput.events[0]) };
  const shared = { nested: JSON.parse(nestedWire) as ProjectionJsonValue };
  normalizedCommit.events[0].payload = shared;
  normalizedCommit.events[0].metadata = { alias: shared };
  const body = wire();
  const content = Buffer.from(JSON.stringify(body).replace('"payload":{}', `"payload":{"nested":${nestedWire}}`));
  const message = { content, properties: { messageId: body.id }, fields: { deliveryTag: 1, redelivered: false } };
  offline.readCompleteRange.mockResolvedValueOnce({
    status: 'complete',
    commits: dense({ commit: normalizedCommit, encodedByteLength: content.length }),
    hasMore: false,
    continuationAfterSequence: 0,
    encodedByteLength: content.length
  });
  await live.worker.resume(confirmed);
  await live.worker.start(live.channel);
  live.channel.deliver(message);
  await tick();
  expect(live.channel.ack).toHaveBeenCalledWith(message);
  expect(live.readCompleteRange).not.toHaveBeenCalled();
  await offline.worker.resume(confirmed);
  await offline.worker.recover(request);
  expect(offline.readCompleteRange).toHaveBeenCalledTimes(1);
  expect(offline.channel.consume).not.toHaveBeenCalled();
  expect(offline.channel.ack).not.toHaveBeenCalled();
  expect(offline.commits[0]).toBe(normalizedCommit);
  expect(get).not.toHaveBeenCalled();
  expect(offline.initialized.mock.calls[0]?.[0].metadata?.alias).toBe(shared);
  for (const f of [live, offline]) {
    expect(f.readOne).toHaveBeenCalledTimes(1);
    expect(f.load).toHaveBeenCalledTimes(2); // Initial planning, then one retry with the seed.
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.initialized).toHaveBeenCalledTimes(1);
    const initialized = f.initialized.mock.calls[0]?.[0];
    expect(initialized).toBe(f.handled.mock.lastCall?.[0]);
    expect(initialized?.payload).toBe(f.commits[0]?.events[0].payload);
    expect(f.store.inspectTarget({ projectionName: 'summary', projectionGeneration: 'v1', sourceId: SOURCE, progressPlacement: strategy }, '42')).toMatchObject(
      { state: { count: 9 }, sequence: 0 }
    );
  }
  await live.worker.stop();
});
