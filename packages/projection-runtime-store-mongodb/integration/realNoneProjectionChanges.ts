import assert from 'node:assert/strict';
import type { CommitProjectionSourceCommitRequest, ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import {
  MongoProjectionStore,
  type MongoProjectionChangesRecord,
  type ProjectionDedupeRecord,
  type ProjectionDocumentRecord,
  type ProjectionLinkRecord
} from '../src';

type State = { value: number };

function application(commit: ProjectionSourceCommit, revision: number): CommitProjectionSourceCommitRequest<State> {
  const finalDocument = { value: revision };
  return {
    version: 1,
    mode: 'atomic-all',
    projectionName: 'none',
    projectionGeneration: 'g1',
    commit,
    stagedLinks: [],
    finalDocuments: [{ targetDocumentId: 'one', expectedRevision: revision === 1 ? null : revision - 1, finalDocument }],
    progress: { strategy: 'none' },
    additionalWrites: [
      {
        kind: 'projection_changes',
        collection: 'views',
        targets: [
          {
            targetDocumentId: 'one',
            transitions: [
              {
                eventId: commit.events[0].eventId,
                eventIndex: 0,
                changeType: revision === 1 ? 'create' : 'update',
                patch: revision === 1 ? [{ op: 'add', path: '', value: finalDocument }] : [{ op: 'replace', path: '/value', value: revision }]
              }
            ]
          }
        ]
      }
    ]
  };
}

function createUnknownCommitInjection(client: MongoClient) {
  let pending: 'before' | 'after' | undefined;
  return {
    arm(when: 'before' | 'after') {
      pending = when;
    },
    startSession(): ClientSession {
      const session = client.startSession();
      const withTransaction: ClientSession['withTransaction'] = async (work, options) => {
        const inject = pending;
        pending = undefined;
        const unknown = Object.assign(new Error('injected unknown commit outcome'), {
          hasErrorLabel: (label: string) => label === 'UnknownTransactionCommitResult'
        });
        if (inject === 'before') throw unknown;
        const result = await session.withTransaction(work, options);
        if (inject === 'after') throw unknown;
        return result;
      };
      return new Proxy(session, {
        get(target, property) {
          if (property === 'withTransaction') return withTransaction;
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    }
  };
}

export async function checkRealNoneProjectionChanges(db: Db, client: MongoClient, commit: ProjectionSourceCommit): Promise<void> {
  const collection = db.collection<ProjectionDocumentRecord<State>>('none_views');
  const linkCollection = db.collection<ProjectionLinkRecord>('none_links');
  const dedupeCollection = db.collection<ProjectionDedupeRecord>('none_dedupe');
  const rows = await db.createCollection<MongoProjectionChangesRecord>('none_feed', {
    validator: { 'targets.0.revision': { $lte: 4 } }
  });
  const mongoClient = createUnknownCommitInjection(client);
  let hideReceipt = false;
  const store = new MongoProjectionStore({
    collection,
    linkCollection,
    dedupeCollection,
    mongoClient,
    changeCollection: {
      findOne: (filter, options) => (hideReceipt && !options?.session ? Promise.resolve(null) : rows.findOne(filter, options)),
      updateOne: (filter, update, options) => rows.updateOne(filter, update, options)
    }
  });
  const apply = (revision: number) => store.commitProjectionSourceCommit(application(commit, revision));
  assert.equal((await apply(1)).status, 'committed');
  mongoClient.arm('after');
  assert.equal((await apply(2)).status, 'committed', 'same-invocation receipt must resolve actual commit');
  assert.equal(await rows.countDocuments(), 2);
  mongoClient.arm('before');
  assert.match(JSON.stringify(await apply(3)), /"category":"transient".*ambiguous transaction outcome/);
  assert.equal(await rows.countDocuments(), 2, 'an earlier application is not proof of this invocation');
  mongoClient.arm('after');
  hideReceipt = true;
  assert.match(JSON.stringify(await apply(3)), /"category":"transient".*ambiguous transaction outcome/);
  hideReceipt = false;
  assert.deepEqual(await store.load('one'), { value: 3 });
  assert.equal((await apply(4)).status, 'committed');
  assert.deepEqual(await store.load('one'), { value: 4 });
  const records = (await rows.find({}).toArray()).filter((row) => row.kind === 'projection_changes');
  assert.deepEqual(records.map((row) => row.targets[0]?.revision).sort(), [1, 2, 3, 4]);
  assert.equal(new Set(records.map((row) => row.applicationId)).size, 4);
  assert.match(JSON.stringify(await apply(5)), /"category":"terminal".*code 121/);
  assert.deepEqual(await store.load('one'), { value: 4 }, 'a rejected fifth append rolls back the projection mutation');
  assert.equal(await rows.countDocuments(), 4);
}
