import { describe, expect, test } from '@jest/globals';
import { createGreenfieldProjectionCommitCoordinator } from '../src';
import { edit, fixture, Order, orderBinding, orderSource, placements, register, sailingSource, turn } from './greenfieldFixture';

describe.each(placements)('restart continuity %s history=%s', (placement, history) => {
  const registration = register(placement, history, [
    {
      aggregate: Order,
      handlers: {
        updated(state) {
          if (state) state.count++;
        }
      }
    }
  ]);
  const update = (sequence: number) => turn(orderSource, sequence, 'Order', orderBinding.aggregateId, ['updated']);

  test('pending unsubscribe cancels routing; explicit transfer leaves only the new recipient', async () => {
    const f = fixture(placement, registration);
    const old = { target: 'old', order: true };
    await f.completed(turn(sailingSource, 1, 'Sailing', 'Sailing1', ['attach', old], ['detach', old]));
    expect(f.members()).toEqual([]);
    await f.completed(update(1));
    expect(f.target('old')?.state).toMatchObject({ count: 0 });
    await f.completed(edit(2, 'attach', 'old'));
    await f.completed(update(2));
    await f.completed(turn(sailingSource, 3, 'Sailing', 'Sailing1', ['detach', old], ['attach', { target: 'new', order: true }]));
    expect(f.members()).toEqual(['new']);
    await f.completed(update(3));
    expect(f.target('old')).toMatchObject({ sequence: 2, state: { count: 1 } });
    expect(f.target('new')).toMatchObject({ sequence: 3, state: { count: 1 } });
  });

  test('failed publication, retry and delayed overlap across restarts apply each source commit once', async () => {
    let fail = true;
    const f = fixture(placement, registration, {
      beforeStage(stage) {
        if (fail && stage === 'members') throw new Error('injected pre-commit failure');
      }
    });
    const restart = () => createGreenfieldProjectionCommitCoordinator({ store: f.store, definitions: [registration] });
    const attach = turn(sailingSource, 1, 'Sailing', 'Sailing1', ['bump', { target: ['A', 'B'] }], ['attach', { target: ['A', 'B'], order: true }]);
    expect(await f.process(attach)).toMatchObject({ status: 'retryable', reason: 'injected pre-commit failure' });
    expect(f.store.inspectEngine()).toEqual([]);
    expect(f.store.inspectHistory()).toEqual([]);
    for (const id of ['A', 'B']) expect(f.target(id, sailingSource)).toBeNull();
    fail = false;
    const first = update(1);
    const second = update(2);
    const retry = restart();
    for (const input of [attach, attach, first, first, second]) expect(await retry.process(input)).toMatchObject({ status: 'completed' });
    const resumed = restart();
    for (const input of [attach, first, second, update(3)]) expect(await resumed.process(input)).toMatchObject({ status: 'completed' });
    expect(f.members()).toEqual(['A', 'B']);
    for (const id of ['A', 'B']) {
      expect(f.target(id, sailingSource)).toMatchObject({ sequence: 1 });
      expect(f.target(id)).toMatchObject({ sequence: 3, state: { count: 4 }, version: { revision: 4 } });
    }
    expect(f.store.inspectHistory()).toHaveLength(history ? 4 : 0);
    expect(f.write).toHaveBeenCalledTimes(5);
  });
});
