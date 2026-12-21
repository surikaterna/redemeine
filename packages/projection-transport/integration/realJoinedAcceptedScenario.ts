import type { Db, Document, MongoClient } from 'mongodb';
import type { ICommit } from 'tapeworm';
import type EventStore from 'tapeworm';
import { MongoProjectionStore, type ProjectionDocumentRecord, type ProjectionLinkRecord } from '@redemeine/projection-runtime-store-mongodb';
import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import {
  MongoProjectionTransportStore,
  type AcceptedBaseline,
  type JoinedApproval,
  type ProjectionTransportDocument,
  type TapewormMongoRangeReader
} from '../src';
import { toProjectionCommit, SOURCE_ID, tapewormCommit, type StackEvent } from './realStackFixtures';
import {
  JOINED_AGGREGATE_ID,
  JOINED_AGGREGATE_TYPE,
  JOINED_BASELINE,
  JOINED_GENERATION,
  JOINED_NAME,
  JOINED_SEQUENCE,
  JOINED_TARGET,
  joinedApproval,
  joinedCollections,
  joinedDefinition,
  joinedManifest,
  type JoinedState
} from './realJoinedAcceptedDefinition';

export interface JoinedStackContext {
  readonly mongo: MongoClient;
  readonly db: Db;
  readonly partition: Awaited<ReturnType<InstanceType<typeof EventStore>['openPartition']>>;
  readonly reader: TapewormMongoRangeReader;
}

export interface JoinedScenarioEvidence {
  readonly name: 'B3-joined-manual-seed';
  readonly queueId: string;
  readonly baseline: 3;
  readonly missingSeedRejected: true;
  readonly noCoverageOrOwnRecordOnRejection: true;
  readonly newLinkAndProgressEmptyBeforeSeed: true;
  readonly scopedRowsAfterSeed: 1;
  readonly manuallySeededLink: string;
  readonly targetDocumentId: string;
  readonly targetCount: number;
  readonly v2Revision: number;
  readonly ownRecordSequence: number;
  readonly coveredSequence: number;
  readonly restartReplayDeduplicated: true;
}

function assert(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(reason);
}

function acceptedBaseline(queue: string, manifestId: string): AcceptedBaseline {
  return {
    version: 2,
    kind: 'existing',
    queueBindingId: queue,
    manifestId: manifestId as `sha256:${string}`,
    registryGeneration: JOINED_GENERATION,
    sourceId: SOURCE_ID,
    lastAcceptedSequence: JOINED_BASELINE,
    startAnchor: JOINED_SEQUENCE,
    operator: 'accepted-stack-operator',
    acceptedAt: new Date().toISOString(),
    acknowledgesUnverifiedHistoryAndCutoff: true,
    oldWriterStoppedBy: 'accepted-stack-operator',
    oldWriterStoppedAt: new Date().toISOString(),
    queueTailReadinessReference: 'indexed-source-probe',
    strategyScope: [{ projectionName: JOINED_NAME, generation: JOINED_GENERATION, strategy: 'own_record', stableSingleTarget: false }]
  };
}

function createRuntime(ctx: JoinedStackContext, queue: string) {
  const manifest = joinedManifest(queue);
  const transport = new MongoProjectionTransportStore({
    collection: ctx.db.collection<ProjectionTransportDocument>(joinedCollections.transport),
    mongoClient: ctx.mongo,
    manifest,
    cutoverReadiness: { reader: ctx.reader },
    joinedInventories: [
      {
        projectionName: JOINED_NAME,
        generation: JOINED_GENERATION,
        links: ctx.db.collection<Document & { _id: string }>(joinedCollections.links),
        documents: ctx.db.collection<Document & { _id: string }>(joinedCollections.documents)
      }
    ],
    joinedApprovals: ctx.db.collection<JoinedApproval>(joinedCollections.approvals)
  });
  const store = new MongoProjectionStore<JoinedState>({
    collection: ctx.db.collection<ProjectionDocumentRecord<JoinedState>>(joinedCollections.documents),
    linkCollection: ctx.db.collection<ProjectionLinkRecord>(joinedCollections.links),
    dedupeCollection: ctx.db.collection(joinedCollections.dedupe),
    mongoClient: ctx.mongo
  });
  const coordinator = createProjectionCommitCoordinator({
    queueBindingId: queue,
    manifest,
    definitions: [joinedDefinition()],
    store,
    sourceOrder: transport,
    rangeReader: ctx.reader,
    maxCommits: 2,
    maxBytes: 1_048_576,
    maxGapPages: 5
  });
  return { coordinator, transport };
}

async function prepare(ctx: JoinedStackContext, queue: string): Promise<void> {
  const documents = ctx.db.collection<Document & { _id: string }>(joinedCollections.documents);
  await documents.insertOne({ _id: JOINED_TARGET, state: { count: 10, seen: [] }, updatedAt: new Date().toISOString() });
  assert(
    (await ctx.db.collection(joinedCollections.links).countDocuments({})) === 0 &&
      (await ctx.db.collection(joinedCollections.dedupe).countDocuments({})) === 0 &&
      (await ctx.db.collection(joinedCollections.transport).countDocuments({})) === 0,
    'New joined link/progress/transport collections must start empty.'
  );
  const manifest = joinedManifest(queue);
  await ctx.db.collection<JoinedApproval>(joinedCollections.approvals).insertOne(joinedApproval(manifest, ctx.db.databaseName));
  const runtime = createRuntime(ctx, queue);
  await runtime.transport.installAcceptedBaseline(acceptedBaseline(queue, manifest.manifestId));
}

async function assertRejectedBeforeDispatch(ctx: JoinedStackContext, queue: string): Promise<void> {
  const runtime = createRuntime(ctx, queue);
  let rejected = false;
  try {
    await runtime.transport.verifyJoinedCutover(queue, SOURCE_ID);
  } catch {
    rejected = true;
  }
  assert(rejected, 'Missing scoped link was not rejected.');
  const coverage = await runtime.transport.loadCoveredThrough(queue, SOURCE_ID);
  const ownCount = await ctx.db.collection(joinedCollections.dedupe).countDocuments({});
  assert(coverage === null && ownCount === 0, 'Rejected joined cutover advanced coverage or own-record progress.');
  const target = await ctx.db.collection<Document & { _id: string }>(joinedCollections.documents).findOne({ _id: JOINED_TARGET });
  assert(target?.v2Revision === undefined && target?.sourceProgress === undefined, 'Rejected joined cutover touched legacy target.');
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

function joinedCommit(): ICommit<StackEvent> {
  const commit = tapewormCommit(JOINED_SEQUENCE, [3]);
  return { ...commit, events: commit.events.map((event) => ({ ...event, aggregateType: JOINED_AGGREGATE_TYPE, aggregateId: JOINED_AGGREGATE_ID })) };
}

async function assertApplied(ctx: JoinedStackContext, runtime: ReturnType<typeof createRuntime>, queue: string): Promise<void> {
  const target = await ctx.db.collection<Document & { _id: string }>(joinedCollections.documents).findOne({ _id: JOINED_TARGET });
  assert(target?.state?.count === 13 && (await runtime.transport.loadCoveredThrough(queue, SOURCE_ID)) === JOINED_SEQUENCE, 'Wrong joined state or coverage.');
  const ownId = [JOINED_NAME, JOINED_GENERATION, SOURCE_ID].join('\u0000');
  const own = await ctx.db.collection<Document & { _id: string }>(joinedCollections.dedupe).findOne({ _id: ownId });
  assert(
    target?.v2Revision === 1 && JSON.stringify(target.state?.seen) === '[3]' && target.sourceProgress === undefined && own?.commitSequence === JOINED_SEQUENCE,
    'Joined event did not update the existing legacy target and durable own-record progress exactly once.'
  );
}

export async function runJoinedAcceptedScenario(ctx: JoinedStackContext): Promise<JoinedScenarioEvidence> {
  const queue = `${ctx.db.databaseName}.joined_manual`;
  assert(
    (await ctx.reader.probeSource(SOURCE_ID, JOINED_BASELINE)) === JOINED_BASELINE,
    'Accepted B=3 is not present in the indexed source before joined cutover.'
  );
  await prepare(ctx, queue);
  await assertRejectedBeforeDispatch(ctx, queue);
  const scopedId = await seedScoped(ctx);
  const commit = joinedCommit();
  await ctx.partition.append([commit]);
  const initial = createRuntime(ctx, queue);
  for (const runtime of [initial, initial, createRuntime(ctx, queue)]) {
    const result = await runtime.coordinator.process(toProjectionCommit(commit));
    assert(result.status === 'completed', JSON.stringify(result));
    await assertApplied(ctx, runtime, queue);
  }
  const target = await ctx.db.collection<Document & { _id: string }>(joinedCollections.documents).findOne({ _id: JOINED_TARGET });
  assert(target?.state?.count === 13 && target.v2Revision === 1, 'Joined target changed on restart/redelivery.');
  return {
    name: 'B3-joined-manual-seed',
    queueId: queue,
    baseline: JOINED_BASELINE,
    missingSeedRejected: true,
    noCoverageOrOwnRecordOnRejection: true,
    newLinkAndProgressEmptyBeforeSeed: true,
    scopedRowsAfterSeed: 1,
    manuallySeededLink: scopedId,
    targetDocumentId: JOINED_TARGET,
    targetCount: target.state.count,
    v2Revision: target.v2Revision,
    ownRecordSequence: JOINED_SEQUENCE,
    coveredSequence: JOINED_SEQUENCE,
    restartReplayDeduplicated: true
  };
}
