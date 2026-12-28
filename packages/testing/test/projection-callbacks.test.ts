import { describe, expect, it } from '@jest/globals';
import { createProjection } from '@redemeine/projection';
import { testProjection } from '../src';

const source = { aggregateType: 'invoice', pure: { eventProjectors: { created() {} } } };
const event = { type: 'created', aggregateType: 'invoice', aggregateId: 'one', payload: {}, sequence: 1, timestamp: '2026-01-01T00:00:00Z' };
const increment = (state: { count: number }) => {
  state.count++;
};

function fixture(handler = increment, afterEach = increment) {
  return testProjection(
    createProjection('view', () => ({ count: 0 }))
      .from(source, { created: handler })
      .hooks({ afterEach })
      .build()
  );
}

it('skips the hook for missing handlers and streams', () => {
  const view = fixture();
  for (const unmatched of [
    { ...event, type: 'missing' },
    { ...event, aggregateType: 'other' }
  ]) {
    expect(view.applyEvent(unmatched)).toEqual({ state: { count: 0 }, patches: [] });
  }
  expect(view.applyEvent(event).state.count).toBe(2);
});

describe.each(['handler', 'afterEach'] as const)('synchronous %s', (name) => {
  const invalid = (callback: typeof increment) => (name === 'handler' ? fixture(callback) : fixture(increment, callback));
  it.each([
    [
      'async',
      async () => {
        throw new Error('async failure');
      }
    ],
    [
      'generator',
      function* () {
        yield 1;
      }
    ],
    [
      'async generator',
      async function* () {
        yield 1;
      }
    ],
    [
      'wrapped generator',
      () =>
        (function* () {
          yield 1;
        })()
    ],
    [
      'wrapped rejection',
      (state: { count: number }) => {
        increment(state);
        return Promise.reject(new Error('rejected'));
      }
    ]
  ] as const)('rejects %s and rolls back draft changes', (_, callback) => {
    const view = invalid(callback);
    expect(() => view.applyEvent(event)).toThrow(`Projection ${name} must be synchronous.`);
    expect(view.getState()).toEqual({ count: 0 });
  });

  it('observes a rejected continuation without reading then twice', async () => {
    let reads = 0;
    const view = invalid(() => {
      const promise = Promise.reject(new Error('rejected'));
      return {
        // biome-ignore lint/suspicious/noThenProperty: Exercise single-read thenables.
        get then() {
          return ++reads === 1 ? promise.then.bind(promise) : undefined;
        }
      };
    });
    expect(() => view.applyEvent(event)).toThrow(`Projection ${name} must be synchronous.`);
    await Promise.resolve();
    expect(reads).toBe(1);
  });
});
