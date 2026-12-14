import { describe, expect, jest, test } from '@jest/globals';
import type { ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import { reserveDefinition } from '../src/greenfieldDefinitionTurn';
import { GreenfieldReservations } from '../src/greenfieldReservations';
import { normalizeGreenfieldRegistry } from '../src/greenfieldRouting';
import {
  direct,
  edit,
  fixture,
  Order,
  orderBinding,
  orderSource,
  type Placement,
  placements,
  portSource,
  register,
  sailingSource,
  turn,
  uuid
} from './greenfieldFixture';

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

function turns(placement: Placement, registration: ReturnType<typeof register>) {
  const f = fixture(placement, registration);
  const reservations = new GreenfieldReservations();
  const [entry] = normalizeGreenfieldRegistry([registration], false);
  return { ...f, run: (input: ProjectionSourceCommit) => reserveDefinition(reservations, entry!, f.store, input) };
}

const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

describe.each(placements)('reserved definition %s history=%s', (placement, history) => {
  test('A blocks A+B which already owns B, while C can enter before A is durable', async () => {
    const f = turns(placement, register(placement, history));
    const held = barrier();
    f.write.mockImplementationOnce(async (plan) => {
      await held.wait;
      return f.commit(plan);
    });
    const first = f.run(direct(0, 'A'));
    const both = f.run(direct(1, ['B', 'A', 'B'], orderSource));
    const last = f.run(direct(2, 'B', portSource));
    const independent = f.run(direct(3, 'C', uuid(4)));
    await drain();
    expect(f.load.mock.calls.map(([r]) => r.targetDocumentIds)).toEqual([['A'], ['C']]);
    expect(f.target('C', uuid(4))).toMatchObject({ sequence: 3 });
    held.release();
    expect((await Promise.all([first, both, last, independent])).map((r) => r?.status)).toEqual(Array(4).fill('committed'));
    expect(f.load.mock.calls.map(([r]) => r.targetDocumentIds)).toEqual([['A'], ['C'], ['A', 'B'], ['B']]);
    expect(f.target('A')).toMatchObject({ sequence: 1, state: { count: 2 } });
    expect(f.target('B', portSource)).toMatchObject({ sequence: 2, state: { count: 2 } });
    expect(f.store.inspectHistory()).toHaveLength(history ? 4 : 0);
  });

  test('an empty authoritative lookup gates primary routing, attach, changed replay and detach', async () => {
    const registration = register(placement, history, [
      {
        aggregate: Order,
        handlers: {
          delta(draft) {
            if (draft) draft.count++;
          }
        }
      }
    ]);
    const identity = jest.fn(registration.definition.identity);
    registration.definition.identity = identity;
    const f = turns(placement, registration);
    const held = barrier();
    f.load.mockImplementationOnce(async (_request, read) => {
      const plan = await read({ targets: new Map(), memberships: new Map(), loadMemberships: async () => new Map() });
      await held.wait;
      return plan;
    });
    const delta = turn(orderSource, 1, 'Order', orderBinding.aggregateId, ['delta']);
    const next = turn(orderSource, 2, 'Order', orderBinding.aggregateId, ['delta']);
    const pending = [f.run(delta), f.run(edit(0, 'attach', 'A')), f.run(delta), f.run(edit(1, 'detach', 'A')), f.run(next)];
    await drain();
    expect(f.load).toHaveBeenCalledTimes(1);
    expect(identity).not.toHaveBeenCalled();
    held.release();
    expect((await Promise.all(pending)).map((r) => r?.status)).toEqual(['no_work', 'committed', 'committed', 'committed', 'no_work']);
    expect(f.target('A')).toMatchObject({ sequence: 1, state: { count: 1 } });
    expect(f.members()).toEqual([]);
    expect(f.store.inspectHistory()).toHaveLength(history ? 3 : 0);
  });

  test('queued A+B to A+C replay matches serial progress and history, including newly discovered C', async () => {
    const registration = register(placement, history, [
      {
        aggregate: Order,
        handlers: {
          delta(draft) {
            if (draft) draft.count++;
          }
        }
      }
    ]);
    const serial = fixture(placement, registration);
    const queued = turns(placement, registration);
    const delta = turn(orderSource, 9, 'Order', orderBinding.aggregateId, ['delta']);
    const inputs = [edit(0, 'attach', 'A'), edit(1, 'attach', 'B'), delta, edit(2, 'detach', 'B'), edit(3, 'attach', 'C'), delta];
    for (const input of inputs) await serial.completed(input);
    const outcomes = await Promise.all(inputs.map(queued.run));
    expect(outcomes.map((outcome) => outcome?.status)).toEqual(Array(6).fill('committed'));
    expect(queued.members()).toEqual(['A', 'C']);
    expect(queued.write.mock.calls.at(-1)?.[0].views.map((view) => view.targetDocumentId)).toEqual(['C']);
    const observe = (f: typeof serial) => ({
      targets: ['A', 'B', 'C'].map((id) => {
        const view = f.target(id);
        return [view?.state, view?.sequence, view?.version.revision, f.target(id, sailingSource)?.sequence];
      }),
      history: f.store.inspectHistory().map(({ commitId, targets }) => [commitId, targets])
    });
    expect(observe(queued)).toEqual(observe(serial));
  });
});

test('a failed definition fences its overlapping waiters before releasing the entire key set', async () => {
  const f = turns('own_record', register('own_record', true));
  f.write.mockRejectedValueOnce(new Error('unknown write'));
  const pending = [f.run(direct(0, 'A')), f.run(direct(1, ['A', 'B'], orderSource)), f.run(direct(2, 'B', portSource))];
  expect(await Promise.all(pending)).toEqual(Array(3).fill({ status: 'unresolved', reason: 'unknown write' }));
  expect(f.load).toHaveBeenCalledTimes(1);
  expect(f.write).toHaveBeenCalledTimes(1);
});

test.each(['retryable', 'terminal', 'unresolved'] as const)('queued admissions stop before routing on %s', async (status) => {
  const registration = register('own_record', true);
  const identity = jest.fn(registration.definition.identity);
  registration.definition.identity = identity;
  const f = fixture('own_record', registration);
  const held = barrier();
  f.write.mockImplementationOnce(async () => {
    await held.wait;
    return { status, reason: 'failed predecessor' };
  });
  const pending = [f.process(direct(0, 'A')), f.process(direct(1, 'B')), f.process(direct(2, 'C', portSource))];
  await drain();
  expect(f.load).toHaveBeenCalledTimes(1);
  held.release();
  const [first, ...queued] = await Promise.all(pending);
  expect(first?.status).toBe(status);
  expect(queued).toEqual(Array(2).fill({ status, reason: 'failed predecessor', processedSequences: [], definitions: [] }));
  expect(identity).toHaveBeenCalledTimes(1);
  expect(f.write).toHaveBeenCalledTimes(1);
});

test('host admits source successors and other sources in arrival order across registrations', async () => {
  const registration = register('in_document', false);
  const f = fixture('in_document', registration, {}, [registration, { ...registration, generation: 'v2' }]);
  const pending = [f.process(direct(0, 'A')), f.process(direct(1, 'B')), f.process(direct(2, 'A', orderSource))];
  await Promise.all(pending);
  expect(f.write.mock.calls.map(([plan]) => [plan.sourceId, plan.commitSequence, plan.projectionGeneration])).toEqual([
    [sailingSource, 0, 'v1'],
    [sailingSource, 0, 'v2'],
    [sailingSource, 1, 'v1'],
    [sailingSource, 1, 'v2'],
    [orderSource, 2, 'v1'],
    [orderSource, 2, 'v2']
  ]);
});
