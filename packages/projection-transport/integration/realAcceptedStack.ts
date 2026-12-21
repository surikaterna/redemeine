import strict from 'node:assert/strict';
import type { Collection } from 'mongodb';
import type { ICommit } from 'tapeworm';
import { createProjectionDispatchBindingProof } from '@redemeine/projection-runtime-core';
import { checkCoverage } from './realCoverage';
import { type ProjectionTransportDocument, MongoProjectionTransportStore, type AcceptedBaseline } from '../src';
import { toProjectionCommit, SOURCE_ID, stackDefinitions, stackManifest, tapewormCommit, type StackEvent } from './realStackFixtures';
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
  const transportRows = ctx.db.collection<ProjectionTransportDocument>(`${name}_transport`);
  const transport = new MongoProjectionTransportStore({
    collection: transportRows,
    mongoClient: ctx.mongo,
    manifest,
    cutoverReadiness: { reader: ctx.reader }
  });
  return { queue, transport, transportRows, sourceId: SOURCE_ID, baseline: record(queue, manifest, b), proof: createProjectionDispatchBindingProof(manifest) };
}

async function checkBoundaries(ctx: StackContext) {
  const empty = createRuntime(ctx, 'empty', -1);
  await empty.transport.installAcceptedBaseline(empty.baseline);
  strict.equal(await ctx.reader.probeSource(SOURCE_ID, -1), -1);
  strict.equal(await empty.transport.loadCoveredThrough(empty.queue, SOURCE_ID), null);
  const first = tapewormCommit(0, [1, 1]);
  await ctx.partition.append([first]);
  const zero = createRuntime(ctx, 'from_zero', 0);
  await zero.transport.installAcceptedBaseline(zero.baseline);
  strict.equal(await ctx.reader.probeSource(SOURCE_ID, 0), 0);
  strict.equal(await zero.transport.loadCoveredThrough(zero.queue, SOURCE_ID), null);
  const next = tapewormCommit(1, [1]);
  await ctx.partition.append([next]);
  const last = tapewormCommit(3, [1]);
  await ctx.partition.append([tapewormCommit(2, [1]), last]);
  const nonzero = createRuntime(ctx, 'nonzero', 1);
  await nonzero.transport.installAcceptedBaseline(nonzero.baseline);
  for (const runtime of [empty, zero, nonzero]) {
    const admission = await runtime.transport.admitForDispatch(toProjectionCommit(last), runtime.queue, runtime.proof);
    strict.equal(admission.startAnchor, runtime.baseline.startAnchor);
    strict.equal(admission.coverage.sequence, null);
    const probe = await runtime.transportRows.findOne({ kind: 'source_probe', sourceId: SOURCE_ID });
    strict(probe?.kind === 'source_probe');
    strict.equal(probe.observedHighWatermark, 3);
  }
  const direct = await checkCoverage(nonzero, 2);
  return { empty: -1, zero: 0, nonzero: 1, observedHighWatermark: 3, direct };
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
