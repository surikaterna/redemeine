import { randomUUID } from 'node:crypto';
import {
  type ProjectionGreenfieldCommitPlan,
  projectionGreenfieldHistoryKey,
  projectionGreenfieldMemberKey,
  projectionUuidToBase64Url22
} from '@redemeine/projection-runtime-core';
import { BSON, MongoClient } from 'mongodb';
import { registerNamespaces } from '../src/greenfield/namespaces';
import { ViewObservations } from '../src/greenfield/viewObservation';
import { prepareWrites } from '../src/greenfield/writes';

const client = new MongoClient('mongodb://127.0.0.1:27017');
const db = client.db('greenfield_capacity_preflight');
const limit = 16 * 1024 * 1024;
const scope = { projectionName: 'sailing', projectionGeneration: 'v1' };
const sourceId = randomUUID();
const applicationId = randomUUID();
const commitId = randomUUID();
const base: ProjectionGreenfieldCommitPlan = {
  ...scope,
  sourceId,
  sourceProgressKey: projectionUuidToBase64Url22(sourceId),
  applicationId,
  commitId,
  commitSequence: 0,
  progressPlacement: 'in_document',
  views: [{ targetDocumentId: 'A', state: null, expectedVersion: null, nextVersion: { revision: 1, incarnation: 'first' } }],
  members: []
};

function prepare(plan: ProjectionGreenfieldCommitPlan) {
  const namespace = registerNamespaces(db, {
    client,
    database: db.databaseName,
    projections: [
      {
        ...scope,
        viewCollection: 'views',
        directOnly: false,
        ...(plan.history && { changesCollection: 'changes' })
      }
    ]
  });
  return prepareWrites(namespace(plan), plan, new ViewObservations());
}

function shape(acceptAt: number, item: (budget: number) => ProjectionGreenfieldCommitPlan, failure: RegExp) {
  expect(() => prepare(item(acceptAt))).not.toThrow();
  expect(() => prepare(item(acceptAt + 1))).toThrow(failure);
}

afterAll(async () => client.close());

test('view inserts use the inserted BSON row and the strict collection-bulk limit', () => {
  const view = base.views[0]!;
  const shell = { _id: 'A', state: '', ...view.nextVersion, sourceProgress: { [base.sourceProgressKey]: 0 } };
  shape(
    limit - 1,
    (budget) => ({
      ...base,
      views: [{ ...view, state: 'x'.repeat(budget - BSON.calculateObjectSize(shell)) }]
    }),
    /bulk item/
  );
});

test('engine replacements count the filter key as well as the entire replacement', () => {
  const binding = { aggregateType: 'Order', aggregateId: '' };
  const _id = projectionGreenfieldMemberKey(scope, { ...binding, aggregateId: 'a' });
  const targetDocumentIds = ['A'];
  const u = { _id, kind: 'members', targetDocumentIds };
  const shell = { q: { _id }, u, upsert: true, collation: { locale: 'simple' } };
  const size = BSON.calculateObjectSize(shell);
  shape(
    limit - 1,
    (budget) => {
      const extra = budget - size;
      return {
        ...base,
        members: [
          {
            ...binding,
            targetDocumentIds: ['A'.repeat(1 + (extra % 2))],
            aggregateId: 'a'.repeat(1 + Math.floor(extra / 2))
          }
        ]
      };
    },
    /bulk item/
  );
});

test('engine deletes check their BSON statement even without a replacement document', () => {
  const binding = { aggregateType: 'Order', aggregateId: 'a' };
  const _id = projectionGreenfieldMemberKey(scope, binding);
  const size = BSON.calculateObjectSize({ q: { _id }, limit: 1, collation: { locale: 'simple' } }) - 1;
  shape(
    limit - 1,
    (budget) => ({
      ...base,
      members: [{ ...binding, aggregateId: 'a'.repeat(budget - size), targetDocumentIds: [] }]
    }),
    /bulk item/
  );
});

test('changes insertOne uses the non-bulk BSON envelope at the complete receipt limit', () => {
  function plan(value: string): ProjectionGreenfieldCommitPlan {
    return {
      ...base,
      history: {
        ...scope,
        _id: projectionGreenfieldHistoryKey(scope, sourceId, commitId, applicationId),
        kind: 'changes',
        collection: 'changes',
        sourceId,
        commitId,
        applicationId,
        commitSequence: 0,
        targets: [
          {
            targetDocumentId: 'A',
            previousRevision: null,
            revision: 1,
            transitions: [
              {
                eventId: randomUUID(),
                eventIndex: 0,
                changeType: 'create',
                patch: [{ op: 'add', path: '', value }]
              }
            ]
          }
        ]
      }
    };
  }
  const size = BSON.calculateObjectSize(plan('').history!);
  shape(limit, (budget) => plan('x'.repeat(budget - size)), /document exceeds 16 MiB/);
});
