import strict from 'node:assert/strict';
import type { Collection } from 'mongodb';
import type { ICommit } from 'tapeworm';
import { MongoProjectionStore } from '@redemeine/projection-runtime-store-mongodb';
import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { type ProjectionTransportDocument, MongoProjectionTransportStore, type AcceptedBaseline } from '../src';
import { toProjectionCommit, SOURCE_ID, stackDefinitions, stackManifest, tapewormCommit, type StackEvent, type StackState } from './realStackFixtures';
import { runJoinedAcceptedScenario, type JoinedStackContext } from './realJoinedAcceptedScenario';

interface StackContext extends JoinedStackContext {
  source: Collection<ICommit<StackEvent>>;
}

function record(queue: string, manifest: ReturnType<typeof stackManifest>, b: number): AcceptedBaseline {
  return {
    version: 2,
    kind: 'existing',
    queueBindingId: queue,
    manifestId: manifest.manifestId,
    registryGeneration: manifest.registryGeneration,
    sourceId: SOURCE_ID,
    lastAcceptedSequence: b,
    startAnchor: b + 1,
    operator: 'real-stack-operator',
    acceptedAt: new Date().toISOString(),
    acknowledgesUnverifiedHistoryAndCutoff: true,
    oldWriterStoppedBy: 'real-stack-operator',
    oldWriterStoppedAt: new Date().toISOString(),
    queueTailReadinessReference: 'indexed-source-probe',
    strategyScope: stackDefinitions().map(({ generation, definition }) => ({
      projectionName: definition.name,
      generation,
      strategy: definition.deduplication.strategy,
      stableSingleTarget: definition.deduplication.strategy === 'in_document'
    }))
  };
}

function createRuntime(ctx: StackContext, name: string, b: number) {
  const queue = `${ctx.db.databaseName}.${name}`;
  const manifest = stackManifest(queue, 'v1', { [SOURCE_ID]: b + 1 });
  const transport = new MongoProjectionTransportStore({
    collection: ctx.db.collection<ProjectionTransportDocument>(`${name}_transport`),
    mongoClient: ctx.mongo,
    manifest,
    cutoverReadiness: { reader: ctx.reader }
  });
  const store = new MongoProjectionStore<StackState>({
    collection: ctx.db.collection(`${name}_documents`),
    linkCollection: ctx.db.collection(`${name}_links`),
    dedupeCollection: ctx.db.collection(`${name}_dedupe`),
    mongoClient: ctx.mongo
  });
  const coordinator = createProjectionCommitCoordinator({
    queueBindingId: queue,
    manifest,
    definitions: stackDefinitions(),
    store,
    sourceOrder: transport,
    rangeReader: ctx.reader,
    maxCommits: 2,
    maxBytes: 1_048_576,
    maxGapPages: 5
  });
  return { queue, transport, coordinator, baseline: record(queue, manifest, b) };
}

async function assertMixedState(ctx: StackContext, coverage: number, expectedN: number) {
  const docs = ctx.db.collection<{ _id: string; state: StackState }>('empty_documents');
  strict.equal((await docs.findOne({ _id: 'P:one' }))?.state.count, coverage + 2);
  const inlineCount = (await docs.findOne({ _id: 'Q:one' }))?.state.count;
  strict.equal(inlineCount, coverage + 2);
  strict.equal((await docs.findOne({ _id: 'N:one' }))?.state.count, expectedN);
  const progress = await ctx.db.collection('empty_dedupe').findOne({ projectionName: 'O-own-no-target', sourceId: SOURCE_ID });
  const noTargetSequence = progress?.commitSequence;
  strict.equal(noTargetSequence, coverage);
  const links = await ctx.db.collection('empty_links').countDocuments();
  strict.equal(links, 2);
  const transport = ctx.db.collection<ProjectionTransportDocument>('empty_transport');
  const cursor = await transport.findOne({ kind: 'coverage', sourceId: SOURCE_ID });
  strict(cursor?.kind === 'coverage');
  strict.equal(cursor.sequence, coverage);
  const probe = await transport.findOne({ _id: `probe:${ctx.db.databaseName}.empty:${SOURCE_ID}` });
  strict(probe?.kind === 'source_probe');
  strict.equal(probe.observedHighWatermark, coverage);
  return { inlineCount, noTargetSequence, links, observedHighWatermark: probe.observedHighWatermark };
}

async function checkBoundaries(ctx: StackContext) {
  const empty = createRuntime(ctx, 'empty', -1);
  await empty.transport.installAcceptedBaseline(empty.baseline);
  strict.equal(await ctx.reader.probeSource(SOURCE_ID, -1), -1);
  strict.equal(await empty.transport.loadCoveredThrough(empty.queue, SOURCE_ID), null);
  const first = tapewormCommit(0, [1, 1]);
  await ctx.partition.append([first]);
  strict.equal((await empty.coordinator.process(toProjectionCommit(first))).status, 'completed');
  await assertMixedState(ctx, 0, 2);
  const zero = createRuntime(ctx, 'from_zero', 0);
  await zero.transport.installAcceptedBaseline(zero.baseline);
  strict.equal(await ctx.reader.probeSource(SOURCE_ID, 0), 0);
  strict.equal(await zero.transport.loadCoveredThrough(zero.queue, SOURCE_ID), null);
  const next = tapewormCommit(1, [1]);
  await ctx.partition.append([next]);
  for (const runtime of [zero, empty, empty]) {
    strict.equal((await runtime.coordinator.process(toProjectionCommit(next))).status, 'completed');
    strict.equal(await runtime.transport.loadCoveredThrough(runtime.queue, SOURCE_ID), 1);
  }
  const zeroDocs = ctx.db.collection<{ _id: string; state: StackState }>('from_zero_documents');
  strict.equal((await zeroDocs.findOne({ _id: 'P:one' }))?.state.count, 1);
  await assertMixedState(ctx, 1, 4);
  const last = tapewormCommit(3, [1]);
  await ctx.partition.append([tapewormCommit(2, [1]), last]);
  const nonzero = createRuntime(ctx, 'nonzero', 1);
  await nonzero.transport.installAcceptedBaseline(nonzero.baseline);
  for (const runtime of [nonzero, createRuntime(ctx, 'empty', -1)]) {
    const result = await runtime.coordinator.process(toProjectionCommit(last));
    strict.equal(result.status, 'completed', JSON.stringify(result));
    strict.deepEqual(result.processedSequences, [2, 3]);
    strict.equal(await runtime.transport.loadCoveredThrough(runtime.queue, SOURCE_ID), 3);
  }
  const mixed = await assertMixedState(ctx, 3, 6);
  return { empty: -1, zero: 0, noneCount: 4, restartedThrough: 3, mixed };
}

async function rejectBadHistory(ctx: StackContext) {
  const invalidBirth = createRuntime(ctx, 'invalid_birth', -1);
  await strict.rejects(
    invalidBirth.transport.installAcceptedBaseline({ ...invalidBirth.baseline, kind: 'birth' } as unknown as AcceptedBaseline),
    /birth registration is disabled/
  );
  strict.equal(await invalidBirth.transport.readAcceptedBaseline(invalidBirth.queue, SOURCE_ID), null);
  const gapId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await ctx.source.insertMany([
    { ...tapewormCommit(0, [1]), streamId: gapId, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa0' },
    { ...tapewormCommit(2, [1]), streamId: gapId, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2' }
  ]);
  strict.equal(await ctx.reader.probeSource(gapId, 0), 2);
  const page = await ctx.reader.readCompleteRange({ sourceId: gapId, afterSequence: 0, throughSequence: 2, maxCommits: 2, maxBytes: 1_048_576 });
  strict.equal(page.status, 'incomplete');
  await ctx.source.deleteOne({ streamId: gapId, commitSequence: 0 });
  await strict.rejects(ctx.reader.probeSource(gapId, 0), /Accepted source boundary B is missing/);
  return { birthRejected: true, gapStatus: page.status, missingB: true };
}

export async function checkAccepted(ctx: StackContext) {
  const boundaries = await checkBoundaries(ctx);
  const joined = await runJoinedAcceptedScenario(ctx);
  const history = await rejectBadHistory(ctx);
  return { databaseName: ctx.db.databaseName, boundaries, joined, history };
}
