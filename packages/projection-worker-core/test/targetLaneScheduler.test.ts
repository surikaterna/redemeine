import { describe, expect, test } from '@jest/globals';
import { createProjectionLaneScheduler } from '../src';
import { observeProjectionLaneCountForTest } from '../src/targetLaneScheduler';

describe('projection lane scheduler lifecycle', () => {
  test('reclaims high-cardinality idle lanes', async () => {
    const scheduler = createProjectionLaneScheduler();
    await Promise.all(Array.from({ length: 1_000 }, (_, index) => scheduler.run([`lane-${index}`], async () => index)));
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
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const didStart = new Promise<void>((resolve) => {
      started = resolve;
    });
    const first = scheduler.run(['B', 'A'], async () => {
      events.push('start:first');
      started();
      await gate;
      late = scheduler.run(['B'], async () => {
        events.push('run:late');
      });
      events.push('end:first');
    });
    const queued = scheduler.run(['B'], async () => {
      events.push('run:queued');
    });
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
    await expect(
      scheduler.run(['A', 'B'], async () => {
        throw new Error('failed turn');
      })
    ).rejects.toThrow('failed turn');
    expect(observeProjectionLaneCountForTest(scheduler)).toBe(0);
    await expect(scheduler.run(['A'], async () => 'recovered')).resolves.toBe('recovered');
  });

  test('allows independent lanes to run while overlap remains excluded', async () => {
    const scheduler = createProjectionLaneScheduler();
    const events: string[] = [];
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const didStart = new Promise<void>((resolve) => {
      started = resolve;
    });
    const first = scheduler.run(['A'], async () => {
      events.push('start:A');
      started();
      await gate;
      events.push('end:A');
    });
    const overlap = scheduler.run(['A'], async () => {
      events.push('run:A2');
    });
    const independent = scheduler.run(['C'], async () => {
      events.push('run:C');
    });
    await didStart;
    await independent;
    expect(events).toEqual(['start:A', 'run:C']);
    release();
    await Promise.all([first, overlap]);
    expect(events).toEqual(['start:A', 'run:C', 'end:A', 'run:A2']);
    expect(observeProjectionLaneCountForTest(scheduler)).toBe(0);
  });

  test('locks all sorted target lanes while independent lanes overlap', async () => {
    const lanes = createProjectionLaneScheduler();
    const events: string[] = [];
    let release!: () => void;
    let started!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const didStart = new Promise<void>((resolve) => {
      started = resolve;
    });
    const first = lanes.run(['B', 'A'], async () => {
      events.push('start:AB');
      started();
      await blocked;
      events.push('end:AB');
    });
    const overlap = lanes.run(['B'], async () => {
      events.push('run:B');
    });
    const independent = lanes.run(['C'], async () => {
      events.push('run:C');
    });
    await didStart;
    await independent;
    expect(events).toEqual(['start:AB', 'run:C']);
    release();
    await Promise.all([first, overlap]);
    expect(events).toEqual(['start:AB', 'run:C', 'end:AB', 'run:B']);
  });
});
