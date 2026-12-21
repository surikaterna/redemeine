import assert from 'node:assert/strict';
import { createProjection } from '@redemeine/projection';
import {
  createProjectionDispatchBindingProof,
  ProjectionDispatchBindingMismatchError,
  type ProjectionQueueRegistryManifest,
  type ProjectionSourceCommit
} from '@redemeine/projection-runtime-core';
import type { CommandStartedEvent, Db, MongoClient } from 'mongodb';
import { MongoProjectionTransportStore, type ProjectionTransportDocument } from '../src/mongoTransportStore';
import {
  normalizeProjectionRegistryDefinitions,
  projectionDefinitionHash,
  projectionDefinitionRegistryDigest,
  projectionQueueRegistryDigest,
  projectionRuntimeConfigurationDigest
} from '../src/registryIdentity';
import type { TapewormMongoRangeReader } from '../src/tapewormMongoRangeReader';

const artifact = `sha256:${'a'.repeat(64)}` as const;
const definition = createProjection('orders', () => ({ count: 0 }))
  .from(
    { aggregateType: 'Order', initialState: {}, pure: { eventProjectors: {} } },
    {
      Changed(draft) {
        draft.count += 1;
      }
    }
  )
  .identity(() => 'one')
  .deduplication({ strategy: 'own_record' })
  .buildCommitDefinition();

function register(queueId: string, sourceId: string, collection: string | undefined) {
  const policy = collection === undefined ? {} : { projectionChanges: collection };
  const definitions = [{ definition, generation: 'g1', ...policy }];
  const configurations = normalizeProjectionRegistryDefinitions(definitions, [{}]);
  const entries = [
    {
      projectionName: definition.name,
      generation: 'g1',
      sourceSelectors: ['Order'],
      definitionHash: projectionDefinitionHash(configurations[0]!, artifact),
      ...policy
    }
  ];
  const body: Omit<ProjectionQueueRegistryManifest, 'manifestId'> = {
    version: 1,
    queueId,
    registryGeneration: 'r1',
    definitions: entries,
    sourceStartAnchors: { [sourceId]: 0 },
    identity: {
      version: 1,
      executableCodeArtifactDigest: artifact,
      normalizedDefinitionRegistryDigest: projectionDefinitionRegistryDigest(entries),
      normalizedRuntimeConfigurationDigest: projectionRuntimeConfigurationDigest(configurations)
    }
  };
  return { definitions, manifest: { ...body, manifestId: projectionQueueRegistryDigest(body) } };
}

export async function checkRealChangeRecordingAdmission(client: MongoClient, db: Db, reader: TapewormMongoRangeReader, commit: ProjectionSourceCommit) {
  const traces = [];
  for (const [queueId, boundCollection, localCollection] of [
    ['bound_disabled', undefined, 'views'],
    ['bound_enabled', 'views', undefined],
    ['wrong_collection', 'views', 'other'],
    ['matching_enabled', 'views', 'views'],
    ['matching_disabled', undefined, undefined]
  ] as const) {
    const bound = register(queueId, commit.streamId, boundCollection);
    const local = register(queueId, commit.streamId, localCollection);
    const rows = db.collection<ProjectionTransportDocument>(`${queueId}_transport`);
    const sourceOrder = new MongoProjectionTransportStore({
      collection: rows,
      mongoClient: client,
      manifest: bound.manifest,
      cutoverReadiness: { reader }
    });
    await sourceOrder.installAcceptedBaseline({
      version: 2,
      kind: 'existing',
      queueBindingId: queueId,
      manifestId: bound.manifest.manifestId,
      registryGeneration: 'r1',
      sourceId: commit.streamId,
      lastAcceptedSequence: -1,
      startAnchor: 0,
      operator: 'integration',
      acceptedAt: 'now',
      acknowledgesUnverifiedHistoryAndCutoff: true,
      oldWriterStoppedBy: 'integration',
      oldWriterStoppedAt: 'now',
      queueTailReadinessReference: 'indexed',
      strategyScope: [{ projectionName: 'orders', generation: 'g1', strategy: 'own_record', stableSingleTarget: true }]
    });
    const before = await rows.find({}).sort({ _id: 1 }).toArray();
    const trace: Array<{ op: string; collection?: string; startsTransaction: boolean; writes: number }> = [];
    const monitor = ({ databaseName, commandName, command }: CommandStartedEvent) => {
      if (databaseName !== db.databaseName && !['commitTransaction', 'abortTransaction'].includes(commandName)) return;
      const name = command[commandName];
      trace.push({
        op: commandName,
        ...(typeof name === 'string' ? { collection: name } : {}),
        startsTransaction: command.startTransaction === true,
        writes: Array.isArray(command.updates) ? command.updates.length : Array.isArray(command.documents) ? command.documents.length : 0
      });
    };
    client.on('commandStarted', monitor);
    const matches = boundCollection === localCollection;
    const proof = createProjectionDispatchBindingProof(local.manifest);
    try {
      const admission = sourceOrder.admitForDispatch(commit, queueId, proof);
      if (matches) assert.deepEqual((await admission).boundDispatchProof, proof);
      else await assert.rejects(admission, ProjectionDispatchBindingMismatchError);
    } finally {
      client.off('commandStarted', monitor);
    }
    if (!matches) assert.deepEqual(await rows.find({}).sort({ _id: 1 }).toArray(), before, queueId);
    assert.equal(await rows.countDocuments({ kind: 'coverage' }), Number(matches));
    assert.equal(await sourceOrder.loadCoveredThrough(queueId, commit.streamId), null);
    traces.push({ queueId, matches, trace });
  }
  return traces;
}
