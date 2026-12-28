import { runInNewContext } from 'node:vm';
import { afterEach, expect, jest, test } from '@jest/globals';
import { createAggregate } from '@redemeine/aggregate';
import { createProjection } from '@redemeine/projection';
import { InMemoryGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-inmemory';
import { createTestDepot } from '../src';

const source = createAggregate('Order', {})
  .events({ changed: (_state, _event: { payload: Record<string, never> }) => {} })
  .commands((emit) => ({ change: (_state, _payload: { id: string }) => emit.changed({}) }))
  .build();

function view() {
  return createProjection('counts', () => ({ count: 0 }))
    .from(source, {
      changed(state) {
        state.count++;
      }
    })
    .build();
}

afterEach(() => {
  jest.restoreAllMocks();
});

test('depot rejects a hidden generator hook before any write', () => {
  const writes = jest.spyOn(InMemoryGreenfieldProjectionStore.prototype, 'commitProjectionSourceCommit');
  const projection = view();
  const hooks = {
    *afterEach() {
      yield 1;
    }
  };
  Object.defineProperty(projection, 'hooks', { enumerable: false, value: hooks });
  expect(() => createTestDepot({ aggregates: [source], projections: [projection] })).toThrow(/afterEach must be a non-generator function/);
  expect(writes).not.toHaveBeenCalled();
});

test.each([' ', ' /* method */ '])('depot captures a hidden hook named class with separator %p', async (separator) => {
  // Preserve the exact JavaScript spelling across TypeScript compilation and formatting.
  const afterEach = runInNewContext(`({ class${separator}(state) { state.count += 2; } }).class`);
  const get = jest.fn(() => ({ afterEach }));
  const projection = view();
  Object.defineProperty(projection, 'hooks', { enumerable: false, get });
  const depot = createTestDepot({ aggregates: [source], projections: [projection] });
  await depot.dispatch(source.commandCreators.change({ id: 'one' }));
  await expect(depot.projections.get(projection, 'one')).resolves.toEqual({ count: 3 });
  expect(get).toHaveBeenCalledTimes(1);
});
