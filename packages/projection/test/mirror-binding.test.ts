import { createAggregate } from '@redemeine/aggregate';
import { createProjection, joinInitializer } from '../src';

const counter = createAggregate('counter', { total: 0 })
  .events({
    counted(state) {
      state.total++;
    }
  })
  .build();
const other = createAggregate('other', { total: '' })
  .events({ changed() {} })
  .build();
const event = { type: 'counter.counted.event', aggregateType: 'counter', aggregateId: 'one', sequence: 1, timestamp: '', payload: {} };

test('binding a factory leaves the original handle free to infer another state', () => {
  const root = createProjection('factory')
    .from(counter, {})
    .identity(() => 'configured');
  const audit = root
    .initialState((id) => ({ audit: id }))
    .hooks({
      afterEach(state) {
        state.audit = state.audit.toUpperCase();
      }
    });
  expect(() => root.build()).toThrow('requires an initial state');
  const mirrored = root.mirror(counter).build();
  expect(mirrored.initialState('x').total.toFixed()).toBe('0');
  expect(mirrored.hooks?.afterEach).toBeUndefined();
  expect(mirrored.identity(event)).toBe('configured');
  expect(audit.build().initialState('x')).toEqual({ audit: 'x' });
  expect(audit.build().fromStream.handlers).toEqual({});
});

test('each first mirror owns its inferred factory, handlers and hooks', () => {
  const root = createProjection('shared').deduplication({ strategy: 'own_record' });
  const text = root.mirror(other).hooks({
    afterEach(state) {
      state.total = state.total.toUpperCase();
    }
  });
  const numeric = root.mirror(counter).buildCommitDefinition();
  expect(numeric.initialState('x').total.toFixed()).toBe('0');
  expect(numeric.hooks?.afterEach).toBeUndefined();
  expect(text.build().initialState('x').total.toUpperCase()).toBe('');
  expect(text.build().fromStream.aggregate).toBe(other);
  expect(
    root
      .initialState(() => ({ audit: '' }))
      .from(other, {})
      .build()
      .initialState('x')
  ).toEqual({ audit: '' });
  expect(() => root.build()).toThrow('must have at least one .from()');
});

test('both first bindings preserve preconfigured joins and isolate all registration tables', () => {
  const extra = createAggregate('extra', {})
    .events({ updated() {} })
    .build();
  const seed = joinInitializer(other, { from: 'snapshot' });
  const extraSeed = joinInitializer(extra, { from: 'snapshot' });
  const hook = jest.fn();
  const root = createProjection('configured')
    .from(counter, { counted() {} })
    .hooks({ afterEach: hook })
    .join(other, { changed() {} })
    .joinRight(other, { changed: () => 'one' })
    .onJoinInitialize(seed, () => undefined)
    .deduplication({ strategy: 'own_record' });
  const factory = root.initialState(() => ({ total: 10 }));
  const mirror = root.mirror(counter);
  for (const branch of [factory, mirror]) {
    branch
      .join(extra, { updated() {} })
      .joinRight(extra, { updated: () => 'two' })
      .onJoinInitialize(extraSeed, () => undefined);
    const definition = branch.buildCommitDefinition();
    expect(definition.hooks?.afterEach).toBe(hook);
    expect(definition.joinStreams?.map((join) => join.aggregate)).toEqual([other, extra]);
    expect(definition.joinStreams?.[0]?.candidateSelectors).toBeDefined();
    expect(definition.joinInitializers?.map(({ binding }) => binding)).toEqual([seed, extraSeed]);
  }
  const sibling = root.initialState(() => ({ total: 1 })).build();
  expect(sibling.joinStreams).toHaveLength(1);
  expect(sibling.joinInitializers).toHaveLength(1);
  expect(sibling.fromStream.handlers).not.toBe(factory.build().fromStream.handlers);
  expect(sibling.joinStreams?.[0]?.handlers).not.toBe(mirror.build().joinStreams?.[0]?.handlers);
});
