import { describe, expect, test } from '@jest/globals';
import { createProjectionLaneScheduler } from '../src';
import {
  observeProjectionLaneCountForTest, observeProjectionLanes, observeProjectionReadActivityForTest,
  runProjectionTargetLanes, trackProjectionMembershipWrite
} from '../src/targetLaneScheduler';

const scope = { name: 'boards', generation: 'g1' };
const otherScope = { ...scope, generation: 'g2' };
const order = { aggregateType: 'Order', aggregateId: '42' };

describe('projection lane scheduler lifecycle', () => {
  test('reclaims high-cardinality idle lanes', async () => {
    const scheduler = createProjectionLaneScheduler();
    await Promise.all(Array.from({ length: 1_000 }, (_, index) =>
      scheduler.run([`lane-${index}`], async () => index)));
    expect(observeProjectionLaneCountForTest(scheduler)).toBe(0);
  });

  test('exposes only the run operation', () => {
    expect(Object.keys(createProjectionLaneScheduler())).toEqual(['run']);
  });

  test('retains exact entries for queued overlap and a waiter added during completion', async () => {
    const scheduler = createProjectionLaneScheduler();
    const events: string[] = [];
    let release!: () => void;
    let started!: () => void;
    let late: Promise<void> | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const didStart = new Promise<void>((resolve) => { started = resolve; });
    const first = scheduler.run(['B', 'A'], async () => {
      events.push('start:first');
      started();
      await gate;
      late = scheduler.run(['B'], async () => { events.push('run:late'); });
      events.push('end:first');
    });
    const queued = scheduler.run(['B'], async () => { events.push('run:queued'); });
    await didStart;
    expect(observeProjectionLaneCountForTest(scheduler)).toBe(2);
    release();
    await Promise.all([first, queued]);
    await late;
    expect(events).toEqual(['start:first', 'end:first', 'run:queued', 'run:late']);
    expect(observeProjectionLaneCountForTest(scheduler)).toBe(0);
  });

  test('releases every lane after rejection', async () => {
    const scheduler = createProjectionLaneScheduler();
    await expect(scheduler.run(['A', 'B'], async () => {
      throw new Error('failed turn');
    })).rejects.toThrow('failed turn');
    expect(observeProjectionLaneCountForTest(scheduler)).toBe(0);
    await expect(scheduler.run(['A'], async () => 'recovered')).resolves.toBe('recovered');
  });

  test('allows independent lanes to run while overlap remains excluded', async () => {
    const scheduler = createProjectionLaneScheduler();
    const events: string[] = [];
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const didStart = new Promise<void>((resolve) => { started = resolve; });
    const first = scheduler.run(['A'], async () => {
      events.push('start:A');
      started();
      await gate;
      events.push('end:A');
    });
    const overlap = scheduler.run(['A'], async () => { events.push('run:A2'); });
    const independent = scheduler.run(['C'], async () => { events.push('run:C'); });
    await didStart;
    await independent;
    expect(events).toEqual(['start:A', 'run:C']);
    release();
    await Promise.all([first, overlap]);
    expect(events).toEqual(['start:A', 'run:C', 'end:A', 'run:A2']);
    expect(observeProjectionLaneCountForTest(scheduler)).toBe(0);
  });
});

describe('joined discovery observations', () => {
  test('tracks an already-active target through lane release, including physical ID aliases across scopes', async () => {
    const scheduler = createProjectionLaneScheduler();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const prior = runProjectionTargetLanes(scheduler, otherScope, ['A'], () => gate);
    const read = observeProjectionLanes(scheduler, scope, [])!;
    expect(read.canReuse(['A'])).toBe(false);
    expect(read.canReuse(['B'])).toBe(true);
    release();
    await prior;
    expect(read.canReuse(['A'])).toBe(false);
    read.close();
    expect(read.canReuse(['B'])).toBe(false);
    expect(observeProjectionReadActivityForTest(scheduler)).toEqual({ targets: 0, membershipWrites: 0, observations: 0 });
  });

  test('membership writes match exact scopes and a failed in-flight write does not leave an active key', async () => {
    const scheduler = createProjectionLaneScheduler();
    let fail!: (reason: Error) => void;
    const write = new Promise<never>((_, reject) => { fail = reject; });
    const prior = trackProjectionMembershipWrite(scheduler, scope, [order], () => write);
    const overlap = observeProjectionLanes(scheduler, scope, [order])!;
    const disjoint = observeProjectionLanes(scheduler, otherScope, [order])!;
    expect(overlap.canReuse([])).toBe(true);
    expect(disjoint.canReuse([])).toBe(true);
    await runProjectionTargetLanes(scheduler, scope, ['unrelated'], async () => {});
    expect(overlap.canReuse([])).toBe(false);
    expect(disjoint.canReuse([])).toBe(true);
    fail(new Error('ambiguous'));
    await expect(prior).rejects.toThrow('ambiguous');
    expect(overlap.canReuse([])).toBe(false);
    expect(disjoint.canReuse([])).toBe(true);
    overlap.close();
    disjoint.close();
    expect(observeProjectionReadActivityForTest(scheduler)).toEqual({ targets: 0, membershipWrites: 0, observations: 0 });
  });

  test('observation saturation fails closed and leaves no history for later reads', async () => {
    const scheduler = createProjectionLaneScheduler();
    const active = Array.from({ length: 32 }, () => observeProjectionLanes(scheduler, scope, [])!);
    expect(observeProjectionLanes(scheduler, scope, [])).toBeUndefined();
    const [read, ...remaining] = active;
    remaining.forEach((value) => value.close());
    await runProjectionTargetLanes(scheduler, scope, Array.from({ length: 257 }, (_, index) => `lane-${index}`), async () => {});
    expect(read?.canReuse(['untouched'])).toBe(false);
    read?.close();
    const long = observeProjectionLanes(scheduler, scope, [])!;
    await runProjectionTargetLanes(scheduler, scope, ['x'.repeat(32_769)], async () => {});
    expect(long.canReuse(['untouched'])).toBe(false);
    long.close();
    const next = observeProjectionLanes(scheduler, scope, [])!;
    expect(next.canReuse(['lane-0'])).toBe(true);
    next.close();
    expect(observeProjectionReadActivityForTest(scheduler)).toEqual({ targets: 0, membershipWrites: 0, observations: 0 });
  });
});
