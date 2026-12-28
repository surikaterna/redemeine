import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type ProjectionGreenfieldHistoryReceipt, type ProjectionJsonValue, replayProjectionChangeTransition } from '@redemeine/projection-runtime-core';
import { Binary, type Db, type MongoClient } from 'mongodb';
import { InMemoryGreenfieldProjectionStore } from '../../../projection-runtime-store-inmemory/src';
import { composeOwnedGreenfieldMongo } from '../../../projection-transport/src/ownedGreenfieldMongo';
import { createGreenfieldProjectionCommitCoordinator, type ProjectionCommitRegistryInput } from '../../../projection-worker-core/src';
import { MongoGreenfieldProjectionStore } from '../../src';
import { durable, order, orderSource, type Row, scope, turn } from './fixture';

const _id = order.aggregateId;
const state = (count: number) => ({
  constructor: [{ count }],
  toString: [[{ count }]],
  hasOwnProperty: { valueOf: [{ count }] },
  records: [{ toLocaleString: { count } }]
});
type State = ReturnType<typeof state>;

const definitions: [ProjectionCommitRegistryInput<State>] = [
  {
    generation: scope.projectionGeneration,
    projectionChanges: 'changes',
    definition: {
      name: scope.projectionName,
      deduplication: { strategy: 'in_document' },
      subscriptions: [],
      initialState: () => state(0),
      identity: () => _id,
      fromStream: {
        aggregate: order,
        handlers: {
          bump(draft) {
            draft.constructor[0]!.count++;
            draft.toString[0]![0]!.count++;
            draft.hasOwnProperty.valueOf[0]!.count++;
            draft.records[0]!.toLocaleString.count++;
          }
        }
      }
    }
  }
];

function owner(client: MongoClient, db: Db, hosted: boolean) {
  const options = {
    client,
    database: db.databaseName,
    projections: [{ ...scope, viewCollection: 'views', directOnly: true, changesCollection: 'changes' }]
  };
  if (hosted) return composeOwnedGreenfieldMongo(options, definitions);
  const store = new MongoGreenfieldProjectionStore(options);
  return { store, coordinator: createGreenfieldProjectionCommitCoordinator({ store, definitions }) };
}

async function roundTrip(client: MongoClient, hosted: boolean) {
  const db = client.db(`gf_fields_${randomUUID()}`);
  const { store, coordinator } = owner(client, db, hosted);
  const memory = new InMemoryGreenfieldProjectionStore();
  const reference = createGreenfieldProjectionCommitCoordinator({ store: memory, definitions });
  let replay: ProjectionJsonValue | undefined;
  try {
    for (const sequence of [1, 2, 3]) {
      const input = turn(sequence, order, orderSource, ['bump']);
      assert.equal((await reference.process(input)).status, 'completed');
      const expected = memory.readView(scope, _id);
      assert.deepEqual(expected, state(sequence));
      const result = await coordinator.process(input);
      assert.equal(result.status, 'completed', JSON.stringify(result));
      // The control driver has the same inherited-field default as the adapter.
      const read = { ...durable, fieldsAsRaw: Object.create(null) };
      const view = await db.collection<Row>('views').findOne({ _id }, read);
      assert.deepEqual(view?.state, expected);
      assert.equal(view?.revision, sequence);
      const receipt = await db.collection('changes').findOne<ProjectionGreenfieldHistoryReceipt>({ commitId: input.commitId }, read);
      const transitions = receipt!.targets[0]!.transitions;
      assert.deepEqual(transitions, memory.inspectHistory().at(-1)!.targets[0]!.transitions);
      replay = transitions.reduce<ProjectionJsonValue | undefined>(replayProjectionChangeTransition, replay);
      assert.deepEqual(replay, expected);
    }
  } finally {
    await store.close();
    await db.dropDatabase();
  }
}

async function rejectBinary(client: MongoClient) {
  const db = client.db(`gf_binary_${randomUUID()}`);
  const { store } = owner(client, db, false);
  try {
    await db.collection<Row>('views').insertOne({
      _id,
      revision: 1,
      incarnation: randomUUID(),
      state: { constructor: [{ count: 1 }, new Binary(Buffer.from([1]))] }
    });
    await assert.rejects(
      store.loadProjectionSourceCommitSnapshot(
        { ...scope, sourceId: orderSource, progressPlacement: 'in_document', targetDocumentIds: [_id], routedMemberships: [] },
        async () => assert.fail('Binary must not pass as portable JSON')
      ),
      /Invalid Mongo view/
    );
  } finally {
    await store.close();
    await db.dropDatabase();
  }
}

export async function inheritedFields(client: MongoClient) {
  await roundTrip(client, false);
  await roundTrip(client, true);
  await rejectBinary(client);
}
