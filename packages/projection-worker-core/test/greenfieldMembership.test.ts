import { describe, expect, jest, test } from '@jest/globals';
import { createProjection, joinInitializer } from '@redemeine/projection';
import { projectionGreenfieldMemberKey } from '@redemeine/projection-runtime-core';
import { createGreenfieldProjectionCommitCoordinator } from '../src';
import {
  edit,
  fixture,
  Order,
  orderBinding,
  orderSource,
  placements,
  Port,
  portBinding,
  portSource,
  register,
  sailingSource,
  scope,
  seed,
  turn
} from './greenfieldFixture';

describe.each(placements)('unified membership %s history=%s', (placement, history) => {
  test('single binding replaces then clears a slot from both a member and a nonmember', async () => {
    const calls: string[] = [];
    const registration = register(placement, history, [
      {
        aggregate: Order,
        handlers: {
          amended(draft, event, context) {
            if (!draft) return;
            calls.push(draft.id);
            draft.count++;
            if (event.payload.detach) context.unsubscribeFrom(Order, orderBinding.aggregateId);
          }
        }
      }
    ]);
    const f = fixture(placement, registration, { views: seed('A', 'B') });
    expect(f.members()).toEqual([]);
    await f.completed(edit(0, 'attach', 'A'));
    expect(f.members()).toEqual(['A']);
    await f.completed(edit(1, 'attach', 'B'));
    expect(f.members()).toEqual(['B']);
    await f.completed(turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['amended']));
    expect(f.members()).toEqual(['B']);
    await f.completed(turn(orderSource, 1, 'Order', orderBinding.aggregateId, ['amended', { detach: true }]));
    expect(f.members()).toEqual([]);
    await f.completed(turn(orderSource, 2, 'Order', orderBinding.aggregateId, ['amended']));
    expect(calls).toEqual(['B', 'B']);
    expect(f.target('A')).not.toHaveProperty('sequence');
    expect(f.target('B')).toMatchObject({ sequence: 1, state: { count: 2 } });
    expect(f.write).toHaveBeenCalledTimes(4);
    expect(f.store.inspectHistory()).toHaveLength(history ? 4 : 0);
    await f.completed(edit(2, 'attach', 'B'));
    await f.completed(edit(3, 'detach', 'A'));
    expect(f.members()).toEqual([]);
    expect(f.store.inspectEngine().some(({ kind }) => kind === 'members')).toBe(false);
  });

  test('mixed joins use addressed cardinality in staged direct edits; saved routing is binding-local', async () => {
    const calls: string[] = [];
    const record = (draft: { id: string } | null) => {
      if (draft) calls.push(draft.id);
    };
    const registration = register(placement, history, [
      { aggregate: Order, handlers: { amended: record }, candidateSelectors: {} },
      { aggregate: Port, handlers: { amended: record } }
    ]);
    const f = fixture(placement, registration, {
      views: seed('A', 'B', 'C'),
      memberships: [
        { ...scope, ...orderBinding, targetDocumentIds: ['A'] },
        { ...scope, ...portBinding, targetDocumentIds: ['C'] }
      ]
    });
    await f.completed(
      turn(sailingSource, 0, 'Sailing', 'Sailing1', ['attach', { target: 'B', order: true, port: true }], ['attach', { target: 'C', order: true }])
    );
    expect(f.store.inspectEngine().filter(({ kind }) => kind === 'members')).toEqual([
      { _id: projectionGreenfieldMemberKey(scope, orderBinding), kind: 'members', targetDocumentIds: ['A', 'B', 'C'] },
      { _id: projectionGreenfieldMemberKey(scope, portBinding), kind: 'members', targetDocumentIds: ['B'] }
    ]);
    await f.completed(turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['amended']));
    await f.completed(turn(portSource, 0, 'Port', portBinding.aggregateId, ['amended']));
    expect(calls.splice(0)).toEqual(['A', 'B', 'C', 'B']);
    await f.completed(turn(sailingSource, 1, 'Sailing', 'Sailing1', ['detach', { target: 'B', order: true }], ['detach', { target: 'A', port: true }]));
    expect(f.members()).toEqual(['A', 'C']);
    expect(f.members(portBinding)).toEqual([]);
    await f.completed(turn(orderSource, 1, 'Order', orderBinding.aggregateId, ['amended']));
    await f.completed(turn(portSource, 1, 'Port', portBinding.aggregateId, ['amended']));
    expect(calls).toEqual(['A', 'C']);
    expect(f.store.inspectEngine().filter(({ kind }) => kind === 'members')).toHaveLength(1);
    expect(f.target('B')).toMatchObject({ sequence: 0 });
    expect(f.target('B', portSource)).toMatchObject({ sequence: 0 });
  });

  test('same-turn events see staged detach, but the marker is published once at definition commit', async () => {
    const registration = register(placement, history, [
      {
        aggregate: Order,
        handlers: {
          double(draft) {
            if (draft) draft.count *= 2;
          },
          detach(draft, event, context) {
            if (draft) draft.count++;
            context.unsubscribeFrom(Order, event.aggregateId);
          },
          late(draft) {
            if (draft) draft.count += 10;
          }
        }
      }
    ]);
    const f = fixture(placement, registration, {
      views: [{ ...scope, targetDocumentId: 'A', state: { id: 'A', count: 2 } }],
      memberships: [{ ...scope, ...orderBinding, targetDocumentIds: ['A'] }]
    });
    const input = turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['double'], ['detach'], ['late']);
    await f.completed(input);
    expect(f.target('A')).toMatchObject({ state: { count: 5 }, sequence: 0, version: { revision: 2 } });
    expect(f.members()).toEqual([]);
    const [receipt] = f.store.inspectHistory();
    expect(f.store.inspectHistory()).toHaveLength(Number(history));
    if (history)
      expect(receipt?.targets[0]?.transitions).toEqual(
        [4, 5].map((value, eventIndex) => ({
          eventId: input.events[eventIndex]?.eventId,
          eventIndex,
          changeType: 'update',
          patch: [{ op: 'replace', path: '/count', value }]
        }))
      );
  });

  test('membership rows are independent between generations', async () => {
    const registration = register(placement, history, [{ aggregate: Order, handlers: {}, candidateSelectors: {} }]);
    const f = fixture(
      placement,
      registration,
      {
        views: seed('A', 'B'),
        memberships: [{ ...scope, ...orderBinding, targetDocumentIds: ['A'] }]
      },
      [registration, { ...registration, generation: 'v2' }]
    );
    await f.completed(edit(0, 'attach', 'B'));
    expect(f.members()).toEqual(['A', 'B']);
    expect(f.store.inspectMembers({ ...scope, projectionGeneration: 'v2' }, orderBinding)).toEqual(['B']);
  });

  test('invalid context edits and inconsistent saved membership commit nothing', async () => {
    const registration = register(placement, history, [{ aggregate: Order, handlers: { amended: jest.fn() } }]);
    for (const [ids, check] of [
      [['A', 'B'], 'multiple targets'],
      [['Missing'], 'missing view']
    ] as const) {
      const f = fixture(placement, registration, { views: seed('A', 'B'), memberships: [{ ...scope, ...orderBinding, targetDocumentIds: ids }] });
      expect(await f.process(turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['amended']))).toMatchObject({
        status: 'terminal',
        reason: expect.stringContaining(check)
      });
      expect(await f.process(edit(0, 'attach', 'A'))).toMatchObject({ status: 'terminal', reason: expect.stringContaining(check) });
      expect(await f.process(turn(sailingSource, 0, 'Sailing', 'Sailing1', ['invalid', { target: 'A' }]))).toMatchObject({
        status: 'terminal',
        reason: expect.stringContaining('membership edit')
      });
      expect(f.target('A', sailingSource)).not.toHaveProperty('sequence');
      expect(f.target('A')).toMatchObject({ state: { count: 0 }, version: { revision: 1 } });
      expect(f.write).not.toHaveBeenCalled();
      expect(f.store.inspectHistory()).toEqual([]);
    }
  });
});

describe('public DSL registration', () => {
  const primary = { aggregateType: 'Sailing', initialState: {}, pure: { eventProjectors: { edited: () => undefined } } };
  const order = { ...Order, pure: { eventProjectors: { amended: () => undefined, detached: () => undefined } } };
  const port = { ...Port, pure: { eventProjectors: { amended: () => undefined } } };
  const make = () =>
    createProjection('sailing_overview', () => ({ count: 0 }))
      .from(primary, { edited: () => undefined })
      .deduplication({ strategy: 'in_document' });
  const registration = (definition: ReturnType<ReturnType<typeof make>['build']>) => {
    const store = fixture('in_document', register('in_document', false)).store;
    return createGreenfieldProjectionCommitCoordinator({ store, definitions: [{ generation: 'v1', definition }] });
  };
  test('rejects reverse streams on raw indexed definitions', () => {
    const definition = { ...make().build(), reverseSubscribeStreams: [{ aggregate: order, handlers: {} }] };
    expect(() => registration(definition)).toThrow('Greenfield projections do not support reverse subscriptions.');
  });
  test.each(['callable', 'object'] as const)('commits an ordinary %s aggregate attachment and routes its joined event', async (shape) => {
    const source = shape === 'callable' ? Object.assign(() => undefined, order) : order;
    const definition = make()
      .identity(() => 'A')
      .join(source, {
        amended: (draft) => {
          draft.count++;
        }
      })
      .joinRight(source, { amended: () => [] })
      .build();
    definition.fromStream.handlers.edited = (draft, _event, context) => {
      draft.count++;
      context.subscribeTo(source, orderBinding.aggregateId);
    };
    const f = fixture('in_document', register('in_document', false));
    const coordinator = createGreenfieldProjectionCommitCoordinator({ store: f.store, definitions: [{ definition, generation: 'v1' }] });
    expect(await coordinator.process(turn(sailingSource, 0, 'Sailing', 'Sailing1', ['edited']))).toMatchObject({ status: 'completed' });
    expect(f.members()).toEqual(['A']);
    expect(await coordinator.process(turn(orderSource, 0, 'Order', orderBinding.aggregateId, ['amended']))).toMatchObject({ status: 'completed' });
    expect(f.target('A')).toMatchObject({ state: { count: 2 }, sequence: 0 });
  });
  test('rejects ambiguous DSL mixtures but admits all-plain and all-set joins', () => {
    const join = () => make().join(order, { amended: () => undefined });
    expect(registration(join().join(port, {}).build())).toHaveProperty('process');
    expect(
      registration(
        join()
          .joinRight(order, { amended: () => 'A' })
          .build()
      )
    ).toHaveProperty('process');
    expect(registration(join().joinRight(order, {}).join(port, {}).joinRight(port, {}).build())).toHaveProperty('process');
    expect(() => registration(join().joinRight(order, {}).join(port, {}).build())).toThrow(/Ambiguous greenfield set-v1 join/);
  });
  test('rejects duplicate, unmatched, missing-handler and primary/join overlap registrations', () => {
    expect(() => registration(make().join(order, {}).join(order, {}).build())).toThrow(/Ambiguous greenfield join/);
    expect(() => make().join(order, {}).joinRight(order, {}).joinRight(order, {})).toThrow(/Duplicate/);
    expect(() => make().joinRight(order, {}).build()).toThrow(/requires one/);
    expect(() =>
      make()
        .join(order, {})
        .joinRight(order, { detached: () => 'A' })
        .build()
    ).toThrow(/matching handlers/);
    expect(() => registration(make().join(primary, {}).build())).toThrow(/Ambiguous greenfield join/);
  });
});

test.each([
  [joinInitializer({ ...Order, initialState: { count: 0 } }, { from: 'snapshot' }), 'requires a registered native join initializer'],
  [null, 'Invalid projection membership aggregate'],
  [{ aggregateType: 1 }, 'Invalid projection membership aggregate']
] as const)('rejects invalid subscription input %p without committing staged changes', async (source, reason) => {
  const registration = register('in_document', true, [{ aggregate: Order, handlers: {} }]);
  registration.definition.fromStream.handlers.bump = (draft, _event, context) => {
    if (draft) draft.count++;
    // @ts-expect-error Exercise malformed inputs from untyped hosts as well as a genuine seed token.
    context.subscribeTo(source, orderBinding.aggregateId);
  };
  const f = fixture('in_document', registration, { views: seed('A') });
  expect(await f.process(turn(sailingSource, 0, 'Sailing', 'Sailing1', ['bump', { target: 'A' }]))).toMatchObject({
    status: 'terminal',
    reason: expect.stringContaining(reason)
  });
  expect(f.write).not.toHaveBeenCalled();
  expect(f.members()).toEqual([]);
  expect(f.target('A', sailingSource)).not.toHaveProperty('sequence');
  expect(f.store.inspectHistory()).toEqual([]);
});
