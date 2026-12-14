import { randomUUID } from 'node:crypto';
import { expect, jest, test } from '@jest/globals';
import type { ProjectionEvent, ProjectionJsonValue } from '@redemeine/projection-runtime-core';
import { createInMemoryJoinedSourceCommitStore } from '../../projection-runtime-store-inmemory/src';
import { orderId } from '../../projection-transport/integration/joinMembershipFixture';
import { evidence, fixtureRuntime, generation, read, type Backend, type State, viewFixture } from '../../projection-transport/integration/joinSeedFixture';
import { order } from '../../projection-transport/integration/joinSeedScenarios';

function indexedFixture(source: string, compatibility: boolean) {
  const { store, readChanges } = createInMemoryJoinedSourceCommitStore<State>({
    projectionName: 'boards',
    projectionGeneration: generation,
    joinSeedVersion: 1
  });
  if (compatibility) Object.defineProperty(store, 'sourceCommitSnapshotCapability', { value: undefined });
  const backend: Backend = { store: () => store, history: async () => readChanges() };
  const seed = { booking: { total: 25 } };
  const provider = jest.fn(async () => ({
    state: seed,
    provenance: evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 })
  }));
  const { definition, reader } = viewFixture(provider);
  const registration = definition.joinInitializers![0]!;
  const initialized = jest.fn(registration.initialize);
  const stream = definition.joinStreams![0]!;
  const visit = jest.fn((_event: ProjectionEvent) => {});
  const selector = jest.fn(function (this: unknown, _event: ProjectionEvent) {
    if (this !== undefined) throw new Error('Selector must be detached');
    return ['A', 'B'];
  });
  const runtime = fixtureRuntime(backend, {
    reader,
    definition: {
      ...definition,
      joinInitializers: [{ ...registration, initialize: initialized }],
      joinStreams: [
        {
          ...stream,
          candidateSelectors: { assign: selector },
          handlers: {
            ...stream.handlers,
            assign(draft, event, ctx) {
              visit(event);
              stream.handlers.assign!(draft, event, ctx);
            }
          }
        }
      ]
    }
  });
  return { ...runtime, backend, initialized, provider, visit, selector, seed, store };
}

test.each([false, true])('indexed seed reuses the transferred event for discovery and authoritative draft visits (compatibility=%s)', async (compatibility) => {
  const source = randomUUID();
  const { backend, start, provider, initialized, seed, visit, selector } = indexedFixture(source, compatibility);
  const coordinator = start();
  const input = order(source, 0, [['assign', { to: 'A', amount: 5 }]]);
  const nested = JSON.parse(`${'['.repeat(4_000)}7${']'.repeat(4_000)}`) as ProjectionJsonValue[];
  input.events[0].payload.nested = nested;
  input.events[0].metadata = { alias: nested };
  const result = await coordinator.process(input);
  if (result.status !== 'completed') throw new Error(result.reason);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(initialized).toHaveBeenCalledTimes(2);
  const callback = initialized.mock.calls[0]?.[2].event;
  expect(initialized.mock.calls[1]?.[2].event).toBe(callback);
  expect(visit.mock.calls.length).toBeGreaterThan(2);
  expect(visit.mock.calls.every(([event]) => event === callback)).toBe(true);
  expect(selector.mock.lastCall?.[0]).toBe(callback);
  expect(selector.mock.contexts).toEqual([undefined]);
  expect(callback?.payload).toBe(input.events[0].payload);
  expect(callback?.metadata?.alias).toBe(nested);
  expect(Reflect.set(input.events[0], 'type', 'changed')).toBe(false);
  expect(Reflect.set(nested, '0', 0)).toBe(false);
  expect(Object.isFrozen(seed.booking)).toBe(false);
  expect((await read(backend, source, 'A', 'B')).states.map((state) => state?.total)).toEqual([25, 25]);
});

test('indexed seed rejects a nested accessor before any read or state change', async () => {
  const source = randomUUID();
  const { start, provider, initialized, store } = indexedFixture(source, false);
  const load = jest.spyOn(store, 'loadProjectionSourceCommitSnapshot');
  const get = jest.fn(() => 'late');
  const input = order(source, 0, [['assign', { to: 'A', amount: 5 }]]);
  Object.defineProperty(input.events[0].payload, 'nested', { enumerable: true, get });
  expect(await start().process(input)).toMatchObject({ status: 'terminal', reason: expect.stringContaining('plain JSON') });
  expect(get).not.toHaveBeenCalled();
  expect(provider).not.toHaveBeenCalled();
  expect(initialized).not.toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();
  expect(Object.isFrozen(input)).toBe(false);
});
