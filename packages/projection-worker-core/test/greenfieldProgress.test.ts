import { describe, expect, jest, test } from '@jest/globals';
import { projectionGreenfieldCursorKey, projectionGreenfieldMemberKey } from '@redemeine/projection-runtime-core';
import { direct, fixture, Order, orderSource, placements, register, sailingSource, scope, seed, turn } from './greenfieldFixture';

describe.each(placements)('target progress %s history=%s', (placement, history) => {
  test('direct zero advances exactly once, including hooks and revisions', async () => {
    const registration = register(placement, history);
    registration.definition.hooks = { afterEach: jest.fn() };
    const f = fixture(placement, registration, { views: seed('Order42') });
    const input = direct(0, ['Order42', 'Order42']);
    const before = f.target('Order42', sailingSource);
    await f.completed(input);
    await f.completed(input);
    expect(f.target('Order42', sailingSource)).toEqual({
      state: { id: 'Order42', count: 1 }, sequence: 0,
      version: { revision: before!.version.revision + 1, incarnation: before!.version.incarnation }
    });
    expect(registration.definition.hooks.afterEach).toHaveBeenCalledTimes(1);
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.store.inspectEngine()).toEqual(placement === 'own_record'
      ? [{ _id: projectionGreenfieldCursorKey(scope, 'Order42', sailingSource), kind: 'cursor', sequence: 0 }] : []);
    expect(f.store.inspectHistory()).toHaveLength(Number(history));
    if (history) expect(f.store.inspectHistory()[0]?.targets).toEqual([{ targetDocumentId: 'Order42', previousRevision: 1, revision: 2,
      transitions: [{ eventId: input.events[0].eventId, eventIndex: 0, changeType: 'update',
        patch: [{ op: 'replace', path: '/count', value: 1 }] }] }]);
  });

  test('a sparse target can jump or hold MAX_SAFE_INTEGER without a range or fabricated cursor', async () => {
    const f = fixture(placement, register(placement, history), { views: seed('A') });
    const first = direct(0, 'A');
    await f.completed(first);
    for (let seq = 1; seq <= 8; seq++) await f.completed(direct(seq, []));
    expect(f.target('A', sailingSource)?.sequence).toBe(0);
    await f.completed(direct(9, 'A'));
    await f.completed(first);
    expect(f.target('A', sailingSource)).toMatchObject({ sequence: 9, state: { count: 2 }, version: { revision: 3 } });
    await f.completed(direct(Number.MAX_SAFE_INTEGER, 'A'));
    const writes = f.write.mock.calls.length;
    const reads = f.load.mock.calls.length;
    for (const seq of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await f.process(direct(seq, 'A'))).toMatchObject({ status: 'terminal' });
    }
    expect(f.load).toHaveBeenCalledTimes(reads);
    await f.completed(first);
    expect(f.write).toHaveBeenCalledTimes(writes);
    expect(f.target('A', sailingSource)).toMatchObject({ sequence: Number.MAX_SAFE_INTEGER, state: { count: 3 } });
    expect(f.store.inspectHistory()).toHaveLength(history ? 3 : 0);
  });

  test('source and generation isolate markers and member keys, and invalid Unicode does not alias', async () => {
    const registration = register(placement, history);
    const f = fixture(placement, registration, { views: seed('A') }, [registration, { ...registration, generation: 'v2' }]);
    await f.completed(direct(0, 'A', sailingSource));
    await f.completed(direct(0, 'A', orderSource));
    for (const generation of ['v1', 'v2']) {
      for (const source of [sailingSource, orderSource]) {
        expect(f.target('A', source, generation)).toMatchObject({
          sequence: 0, state: { id: 'A', count: 2 }, version: { revision: generation === 'v1' ? 3 : 2 }
        });
      }
    }
    expect(f.target('A')?.version.incarnation).not.toBe(f.target('A', orderSource, 'v2')?.version.incarnation);
    const membership = projectionGreenfieldMemberKey(scope, { aggregateType: 'Order', aggregateId: 'a\0b' });
    expect(membership).not.toBe(projectionGreenfieldMemberKey(scope, { aggregateType: 'Order\0a', aggregateId: 'b' }));
    expect(membership).not.toBe(projectionGreenfieldCursorKey(scope, 'Order', orderSource));
    expect(membership).not.toBe(projectionGreenfieldMemberKey({ ...scope, projectionGeneration: 'v2' }, { aggregateType: 'Order', aggregateId: 'a\0b' }));
    expect(() => projectionGreenfieldMemberKey(scope, { aggregateType: 'Order', aggregateId: '\uD800' })).toThrow(/identity/);
    for (const invalid of [direct(1, '\uD800'), turn(orderSource, 1, Order.aggregateType, '\uD800', ['ignored'])]) {
      expect(await f.process(invalid)).toMatchObject({ status: 'terminal' });
    }
    expect(f.write).toHaveBeenCalledTimes(4);
  });

  test('single commit conflict on revision or incarnation returns retryable and observes again', async () => {
    const f = fixture(placement, register(placement, history), { views: seed('A') });
    const { commit } = f;
    f.write.mockImplementation(async (plan) => commit({ ...plan, views: plan.views.map((view) =>
      ({ ...view, expectedVersion: { ...view.expectedVersion!, revision: 999 } })) }));
    const input = direct(0, 'A');
    expect(await f.process(input)).toMatchObject({ status: 'retryable' });
    f.write.mockImplementation(async (plan) => commit({ ...plan, views: plan.views.map((view) =>
      ({ ...view, expectedVersion: { ...view.expectedVersion!, incarnation: 'not-this-incarnation' } })) }));
    expect(await f.process(input)).toMatchObject({ status: 'retryable' });
    expect(f.target('A', sailingSource)).not.toHaveProperty('sequence');
    expect(f.store.inspectHistory()).toEqual([]);
    f.write.mockImplementation(commit);
    await f.completed(input);
    expect(f.load).toHaveBeenCalledTimes(3);
    expect(f.target('A', sailingSource)).toMatchObject({ sequence: 0, state: { count: 1 } });
  });
});
