import { describe, expect, test } from '@jest/globals';
import { type ProjectionEvent, type ProjectionJsonValue, validateProjectionGreenfieldSourceCommit } from '@redemeine/projection-runtime-core';
import { fixture, Order, orderBinding, orderSource, placements, register, sailingSource, scope, seed, turn } from './greenfieldFixture';

const depth = 4_000;

function payload() {
  const nested = JSON.parse(`${'['.repeat(depth)}7${']'.repeat(depth)}`) as ProjectionJsonValue;
  return { target: 'A', nested, sourceOnly: { '\0': true } };
}

function inspectEvent(event: ProjectionEvent): number {
  expect(Reflect.set(event, 'type', 'changed')).toBe(false);
  expect(Reflect.set(event.payload, 'target', 'changed')).toBe(false);
  expect(Reflect.set(event.metadata?.labels as object, 0, 'changed')).toBe(false);
  let current = event.payload.nested;
  for (let i = 0; i < depth; i++) {
    if (!Array.isArray(current) || !Object.isFrozen(current)) throw new Error(`Unexpected event data at depth ${i}.`);
    current = current[0];
  }
  expect(current).toBe(7);
  return current as number;
}

describe.each(placements)('deep event dispatch %s history=%s', (placement, history) => {
  test.each(['direct', 'joined'] as const)('applies %s wire-size nested JSON without cloning it for callbacks', async (route) => {
    const observed: ProjectionEvent[] = [];
    const visit = (event: ProjectionEvent) => { observed.push(event); return inspectEvent(event); };
    const selectors = { bump(event: ProjectionEvent) { visit(event); return 'A'; } };
    const registration = register(placement, history, [{ aggregate: Order, candidateSelectors: selectors, handlers: {
      bump(draft, event) { if (draft) draft.count += visit(event); }
    } }]);
    registration.definition.identity = (event) => { visit(event); return 'A'; };
    registration.definition.fromStream.handlers.bump = (draft, event) => { if (draft) draft.count += visit(event); };
    registration.definition.hooks = { afterEach: (_draft, event) => { visit(event); } };
    const direct = route === 'direct';
    const source = direct ? sailingSource : orderSource;
    const targets = direct ? ['A'] : ['A', 'B'];
    const f = fixture(placement, registration, {
      views: seed(...targets), memberships: direct ? [] : [{ ...scope, ...orderBinding, targetDocumentIds: ['B'] }]
    });
    const input = turn(source, 0, direct ? 'Sailing' : 'Order', direct ? 'Sailing1' : orderBinding.aggregateId, ['bump', payload()]);
    input.events[0].metadata = { labels: ['immutable'] };
    const certified = validateProjectionGreenfieldSourceCommit(input);
    if (!certified.valid) throw new Error('Rejected valid source envelope.');
    await f.completed(direct ? input : certified.value);
    expect(observed).toHaveLength(1 + targets.length * 2);
    expect(new Set(observed).size).toBe(1);
    if (!direct) expect(observed[0]?.payload).toBe(certified.value.events[0].payload);
    for (const id of targets) expect(f.target(id, source)).toMatchObject({ state: { id, count: 7 }, sequence: 0, version: { revision: 2 } });
    expect(f.store.inspectHistory()).toHaveLength(Number(history));
    if (history) expect(f.store.inspectHistory()[0]?.targets).toMatchObject(targets.map((targetDocumentId) => ({
      targetDocumentId, previousRevision: 1, revision: 2,
      transitions: [{ changeType: 'update', patch: [{ op: 'replace', path: '/count', value: 7 }] }]
    })));
    await f.completed(certified.value);
    expect(f.write).toHaveBeenCalledTimes(1);
    // Replay evaluates routing, but does not invoke handlers or hooks again.
    expect(observed).toHaveLength(2 + targets.length * 2);
  });

  test('reports output state validation, not input admission failure, when source-only JSON is stored', async () => {
    const registration = register(placement, history);
    registration.definition.fromStream.handlers.bump = (draft, event) => {
      if (draft) Object.assign(draft, { saved: event.payload.sourceOnly });
    };
    const f = fixture(placement, registration, { views: seed('A') });
    const input = turn(sailingSource, 0, 'Sailing', 'Sailing1', ['bump', payload()]);
    expect(await f.process(input)).toMatchObject({
      status: 'terminal', reason: 'Projection state must be portable JSON.',
      definitions: [{ outcome: { status: 'terminal' } }]
    });
    expect(f.load).toHaveBeenCalledTimes(1);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.target('A', sailingSource)).not.toHaveProperty('sequence');
    expect(f.store.inspectHistory()).toEqual([]);
  });
});
