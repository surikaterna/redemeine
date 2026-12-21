import { randomUUID } from 'node:crypto';
import { expect, jest, test } from '@jest/globals';
import { InMemoryGreenfieldProjectionStore } from '../../projection-runtime-store-inmemory/src';
import { orderId, turn } from '../../projection-transport/integration/joinMembershipFixture';
import { evidence, generation, viewFixture } from '../../projection-transport/integration/joinSeedFixture';
import { createGreenfieldProjectionCommitCoordinator } from '../src';

test.each(['handler', 'initializer'] as const)('rejects a staged seed with an asynchronous %s before hooks or writes', async (phase) => {
  const store = new InMemoryGreenfieldProjectionStore();
  const write = jest.spyOn(store, 'commitProjectionSourceCommit');
  const source = randomUUID();
  const read = jest.fn(async (id: string) => ({
    state: { booking: { total: 25 } },
    provenance: evidence(id, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 })
  }));
  const { definition, reader } = viewFixture(read);
  const afterEach = jest.fn();
  const resumed = jest.fn();
  const stream = definition.joinStreams![0]!;
  const registration = definition.joinInitializers![0]!;
  const then = jest.fn(() => (_resolve: unknown, reject: (error: Error) => void) => {
    resumed();
    reject(new Error('late initializer rejection'));
  });
  const initialize = jest.fn(() => Object.defineProperty({}, 'then', { get: then }));
  // @ts-expect-error An untyped initializer can return a thenable despite the public contract.
  const invalid: typeof registration = { ...registration, initialize };
  const handlers = { ...stream.handlers };
  if (phase === 'handler') {
    handlers.assign = async (draft, event, context) => {
      stream.handlers.assign!(draft, event, context);
      await Promise.resolve();
      resumed();
      draft.total = 999;
    };
  }
  const consumer = { ...definition, hooks: { afterEach }, joinStreams: [{ ...stream, handlers }], joinInitializers: [invalid] };
  const definitions = [{ generation, joinSeedReaders: [reader], projectionChanges: 'boards', definition: consumer }];
  const runtime = createGreenfieldProjectionCommitCoordinator({ store, definitions });
  const result = await runtime.process(turn(source, 0, orderId, [['assign', { to: 'A', amount: 5 }]]));
  expect(result).toMatchObject({ status: 'terminal', reason: expect.stringContaining('synchronous') });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(resumed).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(phase === 'handler' ? 0 : 1);
  expect(initialize).toHaveBeenCalledTimes(phase === 'handler' ? 0 : 1);
  expect(then).toHaveBeenCalledTimes(initialize.mock.calls.length);
  expect(afterEach).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});
