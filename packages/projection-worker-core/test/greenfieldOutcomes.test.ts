import { describe, expect, jest, test } from '@jest/globals';
import type { ProjectionGreenfieldCommitPlan } from '@redemeine/projection-runtime-core';
import { direct, fixture, Order, orderBinding, orderSource, placements, register, sailingSource, scope, seed, turn } from './greenfieldFixture';

describe.each(placements)('atomic definition outcomes %s history=%s', (placement, history) => {
  test('faults after staged writes never publish a partial unit, including history append', async () => {
    let failAt = 'members';
    const staged: string[] = [];
    const registration = register(placement, history, [
      {
        aggregate: Order,
        handlers: {
          amended(draft, event, context) {
            if (draft) draft.count++;
            context.unsubscribeFrom(Order, event.aggregateId);
          }
        }
      }
    ]);
    const f = fixture(placement, registration, {
      views: seed('A'),
      memberships: [{ ...scope, ...orderBinding, targetDocumentIds: ['A'] }],
      beforeStage(stage) {
        staged.push(stage);
        if (stage === failAt) throw new Error(`Failed at ${stage}`);
      }
    });
    const before = f.target('A');
    const engine = f.store.inspectEngine();
    const input = turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['amended']);
    for (const stage of history ? ['members', 'changes'] : ['members']) {
      failAt = stage;
      expect(await f.process(input)).toMatchObject({ status: 'retryable', reason: `Failed at ${stage}` });
      expect(staged.at(0)).toBe('view');
      expect(staged.at(-1)).toBe(stage);
      staged.length = 0;
      expect(f.target('A')).toEqual(before);
      expect(f.store.inspectEngine()).toEqual(engine);
      expect(f.store.inspectHistory()).toEqual([]);
    }
    failAt = '';
    await f.completed(input);
    expect(f.target('A')).toMatchObject({ state: { count: 1 }, sequence: 0, version: { revision: 2 } });
    expect(f.members()).toEqual([]);
    expect(f.store.inspectHistory()).toHaveLength(Number(history));
    const applications = f.write.mock.calls.map(([plan]) => plan.applicationId);
    expect(new Set(applications).size).toBe(applications.length);
  });

  test('partial retry starts at the first definition and deduplicates only covered targets', async () => {
    const registration = register(placement, history);
    const f = fixture(placement, registration, { views: seed('A') }, [registration, { ...registration, generation: 'v2' }]);
    let failSecond = true;
    f.write.mockImplementation(async (plan) =>
      failSecond && plan.projectionGeneration === 'v2' ? { status: 'retryable', reason: 'Absence of write is known.' } : f.commit(plan)
    );
    const input = direct(0, 'A');
    expect(await f.process(input)).toMatchObject({
      status: 'retryable',
      processedSequences: [],
      definitions: [
        { projectionGeneration: 'v1', outcome: { status: 'committed' } },
        { projectionGeneration: 'v2', outcome: { status: 'transient' } }
      ]
    });
    expect(f.target('A', sailingSource)).toMatchObject({ state: { count: 1 }, sequence: 0 });
    expect(f.target('A', sailingSource, 'v2')).toBeNull();
    failSecond = false;
    await f.completed(input);
    expect(f.load.mock.calls.map(([request]) => request.projectionGeneration)).toEqual(['v1', 'v2', 'v1', 'v2']);
    expect(f.write.mock.calls.map(([plan]) => plan.projectionGeneration)).toEqual(['v1', 'v2', 'v2']);
    expect(f.store.inspectHistory()).toHaveLength(history ? 2 : 0);
    expect(f.target('A', sailingSource, 'v2')).toMatchObject({ state: { count: 1 }, sequence: 0 });
  });

  test.each(['explicit unresolved', 'thrown write'] as const)('propagates %s immediately without replan or later definitions', async (failure) => {
    const registration = register(placement, history);
    const f = fixture(placement, registration, { views: seed('A') }, [registration, { ...registration, generation: 'later' }]);
    let outstanding: ProjectionGreenfieldCommitPlan | undefined;
    f.write.mockImplementationOnce(async (plan) => {
      outstanding = plan;
      if (failure === 'thrown write') throw new Error('Ambiguous write');
      return { status: 'unresolved', reason: 'Ambiguous write' };
    });
    const input = direct(0, 'A');
    expect(await f.process(input)).toMatchObject({
      status: 'unresolved',
      reason: 'Ambiguous write',
      processedSequences: [],
      definitions: [{ projectionGeneration: 'v1', outcome: { status: 'unresolved' } }]
    });
    expect(f.load).toHaveBeenCalledTimes(1);
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.target('A', sailingSource)).not.toHaveProperty('sequence');
    // Simulate external proof that the original operation committed after the local await failed.
    expect(await f.commit(outstanding!)).toEqual({ status: 'committed' });
    await f.completed(input);
    expect(f.write.mock.calls.map(([plan]) => plan.projectionGeneration)).toEqual(['v1', 'later']);
    expect(f.target('A', sailingSource)).toMatchObject({ state: { count: 1 }, sequence: 0, version: { revision: 2 } });
    expect(f.store.inspectHistory()).toHaveLength(history ? 2 : 0);
  });

  test('a snapshot not proven durable yields retryable, even when the reducer found no work', async () => {
    const f = fixture(placement, register(placement, history), { views: seed('A') });
    const input = direct(0, 'A');
    await f.completed(input);
    f.load.mockImplementationOnce(async (request, read) => {
      await read({ targets: new Map([['A', f.target('A', request.sourceId)]]), memberships: new Map(), loadMemberships: async () => new Map() });
      throw new Error('No durable snapshot evidence');
    });
    expect(await f.process(input)).toMatchObject({ status: 'retryable', reason: 'No durable snapshot evidence' });
    expect(f.write).toHaveBeenCalledTimes(1);
  });

  test('nonportable state and asynchronous recipes are terminal without mutation', async () => {
    const registration = register(placement, history);
    const hooks = { afterEach: jest.fn() };
    registration.definition.hooks = hooks;
    registration.definition.fromStream.handlers.bump = (draft) => {
      if (draft) draft.count = Number.NaN;
    };
    let f = fixture(placement, registration, { views: seed('A') });
    expect(await f.process(direct(0, 'A'))).toMatchObject({ status: 'terminal', reason: expect.stringContaining('portable JSON') });
    expect(f.write).not.toHaveBeenCalled();
    hooks.afterEach.mockClear();
    registration.definition.fromStream.handlers.bump = async () => {
      throw new Error('A later rejection');
    };
    f = fixture(placement, registration, { views: seed('A') });
    expect(await f.process(direct(0, 'A'))).toMatchObject({ status: 'terminal', reason: expect.stringContaining('synchronous') });
    expect(f.write).not.toHaveBeenCalled();
    expect(hooks.afterEach).not.toHaveBeenCalled();
  });
});

test('rejects a thenable identity before loading targets and observes its rejection once', async () => {
  const registration = register('in_document', true);
  const rejectLater = jest.fn((_resolve: unknown, reject: (error: Error) => void) => reject(new Error('late identity rejection')));
  const readThen = jest.fn(() => rejectLater);
  registration.definition.identity = () => Object.defineProperty({}, 'then', { get: readThen }) as readonly string[];
  const f = fixture('in_document', registration);
  expect(await f.process(direct(0, 'A'))).toMatchObject({ status: 'terminal', reason: 'Projection identity must be synchronous.' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(readThen).toHaveBeenCalledTimes(1);
  expect(rejectLater).toHaveBeenCalledTimes(1);
  expect(f.load).not.toHaveBeenCalled();
  expect(f.write).not.toHaveBeenCalled();
});
