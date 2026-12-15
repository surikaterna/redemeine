/// <reference types="node" />
import assert from 'node:assert/strict';
import { createProjection } from '@redemeine/projection';
import type { ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import { InMemoryGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-inmemory';
import { createGreenfieldProjectionCommitCoordinator, type GreenfieldProjectionCommitRegistration } from '@redemeine/projection-worker-core';

type View = { count: number };
const board = { aggregateType: 'Board', pure: { eventProjectors: {} } };
const order = {
  aggregateType: 'Order',
  pure: {
    eventProjectors: {
      'added.event': (_state: unknown, _event: { payload: { boardId: string; amount: number } }) => undefined
    }
  }
};
const definition = createProjection('boards', (): View => ({ count: 0 }))
  .from(board, {})
  .join(order, {
    'added.event'(view, event, ctx) {
      view.count += event.payload.amount;
      ctx.subscribeTo(order, event.aggregateId);
    }
  })
  .joinRight(order, { 'added.event': (event) => event.payload.boardId })
  .deduplication({ strategy: 'own_record' })
  .build();

const registration: GreenfieldProjectionCommitRegistration<View> = {
  definition,
  generation: 'v1',
  projectionChanges: 'changes'
};

const sourceId = '00000000-0000-4000-8000-000000000010';
const input: ProjectionSourceCommit = {
  streamId: sourceId,
  commitId: '00000000-0000-4000-8000-000000000011',
  commitSequence: 0,
  events: [
    {
      eventId: '00000000-0000-4000-8000-000000000012',
      eventIndex: 0,
      streamVersion: 0,
      aggregateType: 'Order',
      aggregateId: 'one',
      type: 'Order.added.event',
      timestamp: '2026-11-19T00:00:00.000Z',
      payload: { boardId: 'chosen', amount: 4 }
    }
  ]
};

export async function verifyAuthoredDispatch() {
  const store = new InMemoryGreenfieldProjectionStore();
  const coordinator = createGreenfieldProjectionCommitCoordinator({ store, definitions: [registration] });
  const scope = { projectionName: 'boards', projectionGeneration: 'v1' };
  const snapshot = () => ({
    target: store.inspectTarget({ ...scope, sourceId, progressPlacement: 'own_record' }, 'chosen'),
    members: store.inspectMembers(scope, { aggregateType: 'Order', aggregateId: 'one' }),
    history: store.inspectHistory()
  });

  assert.equal((await coordinator.process(input)).status, 'completed');
  const first = snapshot();
  assert.deepEqual(first.target?.state, { count: 4 });
  assert.equal(first.target?.sequence, 0);
  assert.deepEqual(first.members, ['chosen']);
  assert.equal(first.history.length, 1);
  const [change] = first.history;
  assert.equal(change?.collection, 'changes');
  assert.equal(change?.sourceId, sourceId);
  assert.equal(change?.commitId, input.commitId);
  assert.equal(change?.commitSequence, 0);
  assert.deepEqual(
    change?.targets.map(({ targetDocumentId, transitions }) => [targetDocumentId, transitions.map((t) => t.changeType)]),
    [['chosen', ['create']]]
  );

  assert.equal((await coordinator.process(input)).status, 'completed');
  assert.deepEqual(snapshot(), first);
}
