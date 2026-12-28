import { expect, test } from '@jest/globals';
import { createAggregate } from '@redemeine/aggregate';
import { createProjection, type ProjectionHandler } from '@redemeine/projection';
import { applyTurns, orderSource, turn } from '../../projection-worker-core/test/greenfieldFixture';
import { createTestDepot, testProjection } from '../src';

type View = { winner: string; seen: number };
type Handlers = Record<string, ProjectionHandler<View>>;
const order = {
  aggregateType: 'Order',
  pure: { eventProjectors: { 'changed.event': () => {} } }
};
const initialState = (): View => ({ winner: '-', seen: 0 });
const definition = createProjection('dispatch', initialState)
  .from(order, {
    'changed.event': (state) => {
      state.winner = 'structural';
    }
  })
  .hooks({
    afterEach: (state) => {
      state.seen++;
    }
  })
  .build();

const wire = 'Order.changed.event';
const bare = 'changed';
const withoutSuffix = 'Order.changed';
const withoutPrefix = 'changed.event';
const precedence = [wire, bare, withoutSuffix, withoutPrefix];
const handler =
  (key: string): ProjectionHandler<View> =>
  (state) => {
    state.winner = key;
  };
const handlers = (keys: string[]): Handlers => Object.fromEntries(keys.map((key) => [key, handler(key)]));

const qualifiedCases = precedence.flatMap((first, index) => [
  { title: `only ${first}`, type: wire, table: handlers([first]), winner: first },
  ...precedence.slice(index + 1).map((second) => ({
    title: `${first} beats ${second}`,
    type: wire,
    table: handlers([second, first]),
    winner: first
  }))
]);

const inherited = Object.create(
  Object.defineProperty({}, wire, {
    get() {
      throw new Error('inherited handler must not be read');
    }
  })
) as Handlers;
inherited[bare] = handler(bare);
const nullPrototype = Object.assign(Object.create(null), handlers([withoutPrefix])) as Handlers;

const edgeCases = [
  { title: 'all aliases', type: wire, table: handlers([...precedence].reverse()), winner: wire },
  { title: 'no handler', type: wire, table: {}, winner: '-' },
  { title: 'plain', type: bare, table: handlers([wire, bare]), winner: bare },
  { title: 'prefix-only', type: withoutSuffix, table: handlers([bare]), winner: bare },
  { title: 'suffix-only', type: withoutPrefix, table: handlers([bare]), winner: bare },
  { title: 'overlapping prefix and suffix', type: 'Order.event', table: handlers(['Order', 'event', '']), winner: 'event' },
  { title: 'distinct suffix alias after overlapping prefix miss', type: 'Order.event', table: handlers(['Order']), winner: 'Order' },
  { title: 'foreign prefix retained', type: 'Other.changed.event', table: handlers([bare, 'Other.changed']), winner: 'Other.changed' },
  { title: 'no interior peeling', type: 'Order.line.changed.event', table: handlers([bare, 'line.changed']), winner: 'line.changed' },
  { title: 'no case/name guessing', type: 'Order.item_added.event', table: handlers(['itemAdded', 'Item_added']), winner: '-' },
  { title: 'only one suffix stripped', type: 'Order.changed.event.event', table: handlers([bare, withoutPrefix]), winner: withoutPrefix },
  { title: 'empty own key', type: 'Order..event', table: handlers(['']), winner: '' },
  { title: 'null prototype', type: wire, table: nullPrototype, winner: withoutPrefix },
  { title: 'inherited getter', type: wire, table: inherited, winner: bare },
  { title: 'inherited callable', type: wire, table: Object.assign(Object.create(handlers([wire])), handlers([bare])), winner: bare },
  ...['toString', 'constructor', '__proto__'].flatMap((key) => [
    { title: `inherited ${key}`, type: `Order.${key}.event`, table: {}, winner: '-' },
    { title: `own ${key}`, type: `Order.${key}.event`, table: handlers([key]), winner: key }
  ])
];

async function assertDispatch(consumer: 'fixture' | 'coordinator', type: string, table: Handlers, winner: string, aggregateType = 'Order') {
  const projection = { ...definition, fromStream: { aggregate: { aggregateType }, handlers: table } };
  const event = { type, aggregateType, aggregateId: 'one', payload: {}, sequence: 1, timestamp: '2026-12-01T00:00:00Z' };
  const expected = { winner, seen: 1 };
  if (consumer === 'fixture') {
    expect(testProjection(projection).applyEvent(event)).toEqual({
      state: winner === '-' ? { winner, seen: 0 } : expected,
      patches:
        winner === '-'
          ? []
          : [
              { op: 'replace', path: ['winner'], value: winner },
              { op: 'replace', path: ['seen'], value: 1 }
            ]
    });
    return;
  }
  const view = await applyTurns(projection, 'one', turn(orderSource, 1, aggregateType, 'one', [type]));
  expect(view).toEqual(winner === '-' ? null : expected);
}

test.each([...qualifiedCases, ...edgeCases])('$title through fixture and coordinator', async ({ type, table, winner }) => {
  await assertDispatch('fixture', type, table, winner);
  await assertDispatch('coordinator', type, table, winner);
});

test.each([true, undefined])('fixture skips a non-callable exact key (%p), registered projections reject it', async (value) => {
  let reads = 0;
  const table = Object.defineProperty(handlers([bare]), wire, {
    get() {
      reads++;
      return value;
    }
  });
  await assertDispatch('fixture', wire, table, bare);
  expect(reads).toBe(1);
  const projection = { ...definition, fromStream: { aggregate: order, handlers: table } };
  await expect(applyTurns(projection, 'one')).rejects.toThrow(/Order\.changed\.event must be a non-generator function/);
  expect(reads).toBe(2);
  expect(() => createTestDepot({ aggregates: [], projections: [projection] })).toThrow(/Order\.changed\.event must be a non-generator function/);
  expect(reads).toBe(3);
});

test.each(['fixture', 'coordinator'] as const)('%s reads each candidate once and invokes the validated alias', async (consumer) => {
  const reads: string[] = [];
  let winningReads = 0;
  const table: Handlers = Object.defineProperties(
    {},
    {
      [withoutSuffix]: {
        get() {
          expect(this).toBe(table);
          reads.push(withoutSuffix);
          const winner = `first callable ${++winningReads}`;
          return function (this: unknown, state: View) {
            expect(this).toBeUndefined();
            state.winner = winner;
          };
        }
      },
      [withoutPrefix]: {
        get() {
          reads.push(withoutPrefix);
          return handler('lower alias');
        }
      }
    }
  );
  await assertDispatch(consumer, wire, table, 'first callable 1');
  // Registration snapshots every own callback once; the fixture resolves lazily.
  expect(reads).toEqual(consumer === 'fixture' ? [withoutSuffix] : [withoutSuffix, withoutPrefix]);
});

test.each(['fixture', 'coordinator'] as const)('%s keeps the callable from an own getter that removes itself', async (consumer) => {
  let ownReads = 0;
  let inheritedReads = 0;
  const prototype = {
    get [wire]() {
      inheritedReads++;
      return handler('inherited');
    }
  };
  const table: Handlers = {
    get [wire]() {
      ownReads++;
      Reflect.deleteProperty(this, wire);
      return handler('own');
    },
    [bare]: handler('lower alias')
  };
  Object.setPrototypeOf(table, prototype);
  await assertDispatch(consumer, wire, table, 'own');
  expect(Object.hasOwn(table, wire)).toBe(false);
  expect({ ownReads, inheritedReads }).toEqual({ ownReads: 1, inheritedReads: 0 });
});

test.each([
  ['event.event.event', 'event.event'],
  ['event.event', 'event'],
  ['event.event.event.event', 'event.event.event']
])('reads coincident aliases once: %s (%s)', async (type, alias) => {
  for (const consumer of ['fixture', 'coordinator'] as const) {
    let reads = 0;
    const table: Handlers = Object.defineProperty({}, alias, {
      get() {
        if (++reads !== 1) return handler('duplicate read');
        return consumer === 'fixture' ? undefined : handler('captured');
      }
    });
    await assertDispatch(consumer, type, table, consumer === 'fixture' ? '-' : 'captured', 'event');
    expect(reads).toBe(1);
  }
});

test('public structural source alias survives fixture patches and depot command dispatch', async () => {
  const aggregate = createAggregate('Order', {})
    .events({ changed: (_state, _event: { payload: Record<string, never> }) => {} })
    .commands((emit) => ({ change: (_state, _payload: { id: string }) => emit.changed({}) }))
    .build();
  const command = aggregate.commandCreators.change({ id: 'one' });
  const [emitted] = aggregate.process(aggregate.initialState, command);
  expect(emitted?.type).toBe(wire);
  expect(
    testProjection(definition).applyEvent({
      aggregateType: 'Order',
      aggregateId: 'one',
      type: wire,
      payload: {},
      sequence: 1,
      timestamp: '2026-12-01T00:00:00Z'
    }).patches
  ).toContainEqual({ op: 'replace', path: ['winner'], value: 'structural' });
  const depot = createTestDepot({ aggregates: [aggregate], projections: [definition] });
  await depot.dispatch(command);
  await depot.waitForIdle();
  await expect(depot.projections.get(definition, 'one')).resolves.toEqual({ winner: 'structural', seen: 1 });
});
