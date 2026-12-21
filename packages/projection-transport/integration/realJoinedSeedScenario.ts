import strict from 'node:assert/strict';
import type { Db, Document } from 'mongodb';
import type { TapewormMongoRangeReader } from '../src';
import type EventStore from 'tapeworm';
import { SOURCE_ID, tapewormCommit } from './realStackFixtures';
import {
  JOINED_AGGREGATE_ID,
  JOINED_AGGREGATE_TYPE,
  JOINED_GENERATION,
  JOINED_NAME,
  JOINED_SEQUENCE,
  JOINED_TARGET,
  joinedCollections
} from './realJoinedSeedDefinition';

export interface JoinedStackContext {
  readonly db: Db;
  readonly partition: Awaited<ReturnType<InstanceType<typeof EventStore>['openPartition']>>;
  readonly reader: TapewormMongoRangeReader;
}

function assert(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(reason);
}

async function prepare(ctx: JoinedStackContext): Promise<void> {
  const documents = ctx.db.collection<Document & { _id: string }>(joinedCollections.documents);
  await documents.insertOne({ _id: JOINED_TARGET, state: { count: 10, seen: [] }, updatedAt: new Date().toISOString() });
  assert(
    (await ctx.db.collection(joinedCollections.links).countDocuments({})) === 0 && (await ctx.db.collection(joinedCollections.dedupe).countDocuments({})) === 0,
    'New joined link/progress collections must start empty.'
  );
}

async function seedScoped(ctx: JoinedStackContext): Promise<string> {
  const _id = [JOINED_NAME, JOINED_GENERATION, JOINED_AGGREGATE_TYPE, JOINED_AGGREGATE_ID].join('\u0000');
  const row = {
    _id,
    aggregateType: JOINED_AGGREGATE_TYPE,
    aggregateId: JOINED_AGGREGATE_ID,
    targetDocId: JOINED_TARGET,
    createdAt: new Date().toISOString(),
    v2Revision: 0
  };
  const links = ctx.db.collection<Document & { _id: string }>(joinedCollections.links);
  await links.updateOne({ _id }, { $setOnInsert: row }, { upsert: true });
  const actual = await links.findOne({ _id });
  assert(
    actual &&
      Object.keys(actual).length === Object.keys(row).length &&
      Object.entries(row).every(([key, value]) => actual[key] === value) &&
      (await links.countDocuments({})) === 1,
    'Manual scoped link seed conflicted with persisted row.'
  );
  return _id;
}

export async function runJoinedSeedScenario(ctx: JoinedStackContext) {
  await prepare(ctx);
  const scopedId = await seedScoped(ctx);
  const [commit, next] = [JOINED_SEQUENCE, JOINED_SEQUENCE + 1].map((sequence) => {
    const wire = tapewormCommit(sequence, [3]);
    return { ...wire, events: wire.events.map((event) => ({ ...event, aggregateType: JOINED_AGGREGATE_TYPE, aggregateId: JOINED_AGGREGATE_ID })) };
  });
  assert(commit && next, 'Expected two joined source commits.');
  await ctx.partition.append([commit, next]);
  const page = await ctx.reader.readCompleteRange({ sourceId: SOURCE_ID, afterSequence: 3, throughSequence: 5, maxCommits: 2, maxBytes: 1_048_576 });
  strict.equal(page.status, 'complete');
  for (const { commit } of page.commits) {
    strict.equal(commit.events[0].aggregateId, JOINED_AGGREGATE_ID);
    strict.equal(commit.events[0].aggregateType, JOINED_AGGREGATE_TYPE);
  }
  const sequences = page.commits.map(({ commit }) => commit.commitSequence);
  strict.deepEqual(sequences, [4, 5]);
  return { manuallySeededLink: scopedId, sequences };
}
