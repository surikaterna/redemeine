import strict from 'node:assert/strict';
import type { Db, Document, MongoClient } from 'mongodb';
import type EventStore from 'tapeworm';
import { createProjectionDispatchBindingProof } from '@redemeine/projection-runtime-core';
import { checkCoverage } from './realCoverage';
import {
  MongoProjectionTransportStore,
  type AcceptedBaseline,
  type JoinedApproval,
  type ProjectionTransportDocument,
  type TapewormMongoRangeReader
} from '../src';
import { toProjectionCommit, SOURCE_ID, tapewormCommit } from './realStackFixtures';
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
  joinedManifest
} from './realJoinedAcceptedDefinition';

export interface JoinedStackContext {
  readonly mongo: MongoClient;
  readonly db: Db;
  readonly partition: Awaited<ReturnType<InstanceType<typeof EventStore>['openPartition']>>;
  readonly reader: TapewormMongoRangeReader;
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
  const transportRows = ctx.db.collection<ProjectionTransportDocument>(joinedCollections.transport);
  const transport = new MongoProjectionTransportStore({
    collection: transportRows,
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
  return { transport, manifest, transportRows };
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

export async function runJoinedAcceptedScenario(ctx: JoinedStackContext) {
  const queue = `${ctx.db.databaseName}.joined_manual`;
  assert(
    (await ctx.reader.probeSource(SOURCE_ID, JOINED_BASELINE)) === JOINED_BASELINE,
    'Accepted B=3 is not present in the indexed source before joined cutover.'
  );
  await prepare(ctx, queue);
  await assertRejectedBeforeDispatch(ctx, queue);
  const scopedId = await seedScoped(ctx);
  const [commit, next] = [JOINED_SEQUENCE, JOINED_SEQUENCE + 1].map((sequence) => {
    const wire = tapewormCommit(sequence, [3]);
    return { ...wire, events: wire.events.map((event) => ({ ...event, aggregateType: JOINED_AGGREGATE_TYPE, aggregateId: JOINED_AGGREGATE_ID })) };
  });
  assert(commit && next, 'Expected two joined source commits.');
  await ctx.partition.append([commit, next]);
  const { transport, manifest, transportRows } = createRuntime(ctx, queue);
  const proof = createProjectionDispatchBindingProof(manifest);
  await transport.admitForDispatch(toProjectionCommit(commit), queue, proof);
  const coverage = await checkCoverage({ queue, sourceId: SOURCE_ID, transport, transportRows }, JOINED_SEQUENCE);
  await createRuntime(ctx, queue).transport.verifyJoinedCutover(queue, SOURCE_ID);
  await ctx.db
    .collection<JoinedApproval>(joinedCollections.approvals)
    .updateOne({ _id: `joined_approval:${queue}` }, { $set: { approvedBy: 'changed', digest: `sha256:${'0'.repeat(64)}` } });
  await strict.rejects(transport.verifyJoinedCutover(queue, SOURCE_ID), /approval identity differs/);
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
    coverage,
    approvalChangeRejected: true
  };
}
