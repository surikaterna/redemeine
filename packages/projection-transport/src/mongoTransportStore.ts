import type {
  ProjectionDispatchBindingProof,
  ProjectionQueueRegistryBindResult,
  ProjectionQueueRegistryBinding,
  ProjectionQueueRegistryBindingPort,
  ProjectionQueueRegistryManifest,
  ProjectionSourceCommit,
  ProjectionSourceCoverage,
  ProjectionSourceCoverageAdvance,
  ProjectionSourceDispatchAdmission,
  ProjectionSourceOrderPort
} from '@redemeine/projection-runtime-core';
import {
  createProjectionDispatchBindingProof,
  hasMatchingProjectionRegistryIdentity,
  matchesProjectionDispatchBinding,
  ProjectionDispatchBindingMismatchError,
  validateProjectionQueueRegistryManifest,
  validateProjectionSourceCommit
} from '@redemeine/projection-runtime-core';
import type { ClientSession, Collection, Document } from 'mongodb';
import { assertAcceptedBaseline, probeAcceptedTail, type AcceptedBaseline } from './acceptedBaseline';
import type { TapewormMongoRangeReader } from './tapewormMongoRangeReader';
import type { JoinedApproval, JoinedInventory } from './joinedCutover';
import { verifyJoinedAdoption } from './joinedAdoption';
import { verifyJoinedSetResourceCollations } from './joinedSetResources';
import { trustsRabbitCommit } from './trustedRabbitDispatch';

export interface ProjectionTransportBindingDocument extends Document {
  _id: string;
  kind: 'binding';
  queueBindingId: string;
  manifest: ProjectionQueueRegistryManifest;
  binding: ProjectionQueueRegistryBinding;
}

export interface ProjectionTransportCoverageDocument extends Document {
  _id: string;
  kind: 'coverage';
  queueBindingId: string;
  sourceId: string;
  startAnchor: number;
  sequence: number | null;
}

export interface ProjectionTransportBaselineDocument extends Document {
  _id: string;
  kind: 'baseline';
  record: AcceptedBaseline;
}

export interface ProjectionTransportProbeDocument extends Document {
  _id: string;
  kind: 'source_probe';
  queueBindingId: string;
  manifestId: string;
  sourceId: string;
  observedHighWatermark: number;
  observedAt: string;
  queueTopology: 'durable_queue_and_dlx_asserted' | 'not_checked';
  indexName: string;
}

export interface ProjectionTransportJoinedAdoptionDocument extends Document {
  _id: string;
  kind: 'joined_adoption';
  queueBindingId: string;
  manifestId: string;
  registryGeneration: string;
  approvalDigest: string;
  transportNamespace: string;
}

export interface AcceptedBaselineReadiness {
  readonly reader: TapewormMongoRangeReader;
}

export interface MongoProjectionTransportStoreOptions {
  readonly collection: Collection<ProjectionTransportDocument>;
  readonly mongoClient: { startSession(): ClientSession };
  readonly manifest: ProjectionQueueRegistryManifest;
  readonly now?: () => string;
  readonly cutoverReadiness?: AcceptedBaselineReadiness;
  readonly joinedInventories?: readonly JoinedInventory[];
  /** Provisioned with operator-only write rights; workers only read this separate collection. */
  readonly joinedApprovals?: Collection<JoinedApproval>;
}

export type ProjectionTransportDocument = ProjectionTransportBindingDocument | ProjectionTransportCoverageDocument
  | ProjectionTransportBaselineDocument | ProjectionTransportProbeDocument | ProjectionTransportJoinedAdoptionDocument;

const BINDING_INDEX = 'projection_transport_queue_binding_unique';
const COVERAGE_INDEX = 'projection_transport_queue_source_unique';
const BASELINE_INDEX = 'projection_transport_baseline_queue_source_unique';

function sameManifest(left: ProjectionQueueRegistryManifest, right: ProjectionQueueRegistryManifest): boolean {
  return matchesProjectionDispatchBinding({ version: 1, manifest: left }, { version: 1, manifest: right });
}

function coverageId(queueBindingId: string, sourceId: string): string {
  return `coverage:${queueBindingId}:${sourceId}`;
}

function baselineId(queueBindingId: string, sourceId: string): string {
  return `baseline:${queueBindingId}:${sourceId}`;
}

function toCoverage(row: ProjectionTransportCoverageDocument): ProjectionSourceCoverage {
  return { queueBindingId: row.queueBindingId, sourceId: row.sourceId, sequence: row.sequence };
}

function coverageAdvanceScope(request: ProjectionSourceCoverageAdvance) {
  const { queueBindingId, sourceId, sequence, expectedSequence } = request;
  if (!Number.isSafeInteger(sequence) || sequence < 0 || (expectedSequence !== null
    && (!Number.isSafeInteger(expectedSequence) || expectedSequence < 0 || sequence !== expectedSequence + 1))) {
    throw new Error('Coverage advance must be contiguous from the immutable start anchor.');
  }
  return { _id: coverageId(queueBindingId, sourceId), kind: 'coverage' as const, queueBindingId, sourceId,
    startAnchor: expectedSequence === null ? sequence : { $lte: expectedSequence } };
}

export class MongoProjectionTransportStore implements ProjectionSourceOrderPort, ProjectionQueueRegistryBindingPort {
  private readonly options: MongoProjectionTransportStoreOptions;
  private setResourceReadiness: Promise<void> | undefined;
  private readiness: Promise<void> | undefined;
  private readonly now: () => string;

  constructor(options: MongoProjectionTransportStoreOptions) {
    // Both the store and joined adoption must use the same configured queue identity.
    this.options = { ...options, manifest: { ...options.manifest } };
    this.now = options.now ?? (() => new Date().toISOString());
  }

  get queueId(): string { return this.options.manifest.queueId; }

  initialize(): Promise<void> {
    this.readiness ??= this.ensureReady();
    return this.readiness;
  }

  async bindImmutableManifest(manifest: ProjectionQueueRegistryManifest): Promise<ProjectionQueueRegistryBindResult> {
    const issues = validateProjectionQueueRegistryManifest(manifest);
    if (issues.length > 0) throw new Error(`Invalid registry manifest: ${issues.join(',')}`);
    manifest = createProjectionDispatchBindingProof(manifest).manifest;
    const binding: ProjectionQueueRegistryBinding = {
      queueId: manifest.queueId,
      manifestId: manifest.manifestId,
      registryGeneration: manifest.registryGeneration,
      identity: manifest.identity,
      boundAt: this.now()
    };
    const before = await this.readBindingDocument(manifest.queueId);
    if (before) return sameManifest(before.manifest, manifest)
      ? { status: 'matches', binding: before.binding }
      : { status: 'conflict', existing: before.binding, reason: 'Immutable queue registry manifest differs.' };
    await this.options.collection.updateOne(
      { _id: `binding:${manifest.queueId}` },
      { $setOnInsert: { kind: 'binding', queueBindingId: manifest.queueId, manifest, binding } },
      { upsert: true, writeConcern: { w: 'majority' } }
    );
    const existing = await this.readBindingDocument(manifest.queueId);
    if (existing && sameManifest(existing.manifest, manifest)) return { status: 'bound', binding: existing.binding };
    if (!existing) throw new Error('Queue binding insert outcome is unknown.');
    return { status: 'conflict', existing: existing.binding, reason: 'Immutable queue registry manifest differs.' };
  }

  async readQueueBinding(queueId: string): Promise<ProjectionQueueRegistryBinding | null> {
    return (await this.readBindingDocument(queueId))?.binding ?? null;
  }

  async installAcceptedBaseline(record: AcceptedBaseline): Promise<void> {
    await this.initialize();
    assertAcceptedBaseline(record, this.options.manifest);
    const reader = this.options.cutoverReadiness?.reader;
    if (!reader) throw new Error('Indexed source reader is required to install a baseline.');
    await reader.initialize();
    const highWatermark = await probeAcceptedTail(record, reader);
    const _id = baselineId(record.queueBindingId, record.sourceId);
    const prior = await this.options.collection.findOne({ _id }, { readConcern: { level: 'majority' } });
    if (!prior && await this.readCoverage(coverageId(record.queueBindingId, record.sourceId))) {
      throw new Error('Source coverage predates accepted-baseline registration.');
    }
    try {
      await this.options.collection.updateOne({ _id }, { $setOnInsert: { kind: 'baseline', record } },
        { upsert: true, writeConcern: { w: 'majority' } });
    } catch (error) {
      const row = await this.options.collection.findOne({ _id });
      if (!row || row.kind !== 'baseline' || JSON.stringify(row.record) !== JSON.stringify(record)) throw error;
    }
    const row = await this.options.collection.findOne({ _id }, { readConcern: { level: 'majority' } });
    if (!row || row.kind !== 'baseline' || JSON.stringify(row.record) !== JSON.stringify(record)) {
      throw new Error('Immutable accepted-baseline cutover conflict or unknown insert outcome.');
    }
    await this.recordSourceProbe(record, highWatermark, 'not_checked');
  }

  async probeRegisteredSource(queueId: string, sourceId: string,
    queueTopology: ProjectionTransportProbeDocument['queueTopology']): Promise<{ record: AcceptedBaseline; highWatermark: number }> {
    await this.initialize();
    const record = await this.readAcceptedBaseline(queueId, sourceId);
    if (!record) throw new Error('Missing baseline or indexed source reader.');
    return { record, highWatermark: await this.probeBaseline(record, queueTopology) };
  }

  private async probeBaseline(record: AcceptedBaseline, queueTopology: ProjectionTransportProbeDocument['queueTopology']): Promise<number> {
    const reader = this.options.cutoverReadiness?.reader;
    if (!reader) throw new Error('Missing baseline or indexed source reader.');
    await reader.initialize();
    const highWatermark = await probeAcceptedTail(record, reader);
    await this.recordSourceProbe(record, highWatermark, queueTopology);
    return highWatermark;
  }

  async loadCoveredThrough(queueId: string, sourceId: string): Promise<number | null> {
    const record = await this.readAcceptedBaseline(queueId, sourceId);
    if (!record) throw new Error('Unknown accepted source.');
    const row = await this.readCoverage(coverageId(queueId, sourceId));
    if (row && row.startAnchor !== record.startAnchor) throw new Error('Immutable source anchor conflict.');
    return row?.sequence ?? null;
  }

  async readAcceptedBaseline(queueId: string, sourceId: string): Promise<AcceptedBaseline | null> {
    const row = await this.options.collection.findOne({ _id: baselineId(queueId, sourceId), kind: 'baseline' },
      { readConcern: { level: 'majority' } });
    if (!row || row.kind !== 'baseline') return null;
    assertAcceptedBaseline(row.record, this.options.manifest);
    if (row.record.queueBindingId !== queueId || row.record.sourceId !== sourceId) {
      throw new Error('Accepted baseline scope mismatch.');
    }
    return row.record;
  }

  async verifyJoinedCutover(queueId: string, sourceId: string): Promise<void> {
    await this.initialize();
    if (queueId !== this.options.manifest.queueId) throw new Error('Joined cutover queue binding mismatch.');
    const baseline = await this.readAcceptedBaseline(queueId, sourceId);
    if (!baseline) throw new Error('Missing accepted baseline before joined cutover.');
    const binding = await this.readBindingDocument(queueId);
    if (!binding || !hasMatchingProjectionRegistryIdentity(binding.manifest, binding.binding)
      || !sameManifest(binding.manifest, this.options.manifest)) throw new Error('Joined registry binding changed.');
    await this.verifyAdoption();
  }

  async admitForDispatch(
    commit: ProjectionSourceCommit,
    queueBindingId: string,
    expectedDispatchProof: ProjectionDispatchBindingProof
  ): Promise<ProjectionSourceDispatchAdmission> {
    if (!validateProjectionSourceCommit(commit).valid) throw new Error('Cannot admit an invalid source commit.');
    if (queueBindingId !== this.options.manifest.queueId) throw new Error('Queue binding does not match the manifest.');
    const boundDispatchProof = await this.verifyDispatchBinding(queueBindingId, expectedDispatchProof);
    const baseline = await this.readAcceptedBaseline(queueBindingId, commit.streamId);
    if (!baseline) throw new Error('Missing accepted-baseline cutover or source birth record.');
    await this.verifyAdoption();
    if (!trustsRabbitCommit(this, queueBindingId, commit, baseline.lastAcceptedSequence)) {
      await this.probeBaseline(baseline, 'not_checked');
    }
    const coverage = await this.admitCoverage(baseline);
    return { dispatch: true, coverage, startAnchor: baseline.startAnchor, strategyScope: baseline.strategyScope, boundDispatchProof };
  }

  private verifyAdoption(): Promise<void> {
    return verifyJoinedAdoption(this.options, () => this.setResourceReadiness
      ??= verifyJoinedSetResourceCollations(this.options.manifest, this.options.joinedInventories ?? []));
  }

  private async admitCoverage(baseline: AcceptedBaseline): Promise<ProjectionSourceCoverage> {
    const { queueBindingId, sourceId, startAnchor } = baseline;
    const id = coverageId(queueBindingId, sourceId);
    const row = await this.readCoverage(id) ?? await this.createCoverage(id, baseline);
    if (!row || row.startAnchor !== startAnchor || row.queueBindingId !== queueBindingId || row.sourceId !== sourceId) {
      throw new Error('Immutable source coverage scope or start anchor differs.');
    }
    return toCoverage(row);
  }

  private async createCoverage(id: string, { queueBindingId, sourceId, startAnchor }: AcceptedBaseline) {
    await this.options.collection.updateOne(
      { _id: id },
      { $setOnInsert: { kind: 'coverage', queueBindingId, sourceId, startAnchor, sequence: null } },
      { upsert: true, writeConcern: { w: 'majority' } }
    );
    return this.readCoverage(id);
  }

  private async verifyDispatchBinding(queueBindingId: string, expected: ProjectionDispatchBindingProof): Promise<ProjectionDispatchBindingProof> {
    // Initialization can bind a fresh queue; require the full configured proof before it can write.
    if (!matchesProjectionDispatchBinding(expected, { version: 1, manifest: this.options.manifest })) {
      throw new ProjectionDispatchBindingMismatchError();
    }
    let binding = await this.readBindingDocument(queueBindingId);
    if (!binding) {
      await this.initialize();
      binding = await this.readBindingDocument(queueBindingId);
    }
    if (!binding || !hasMatchingProjectionRegistryIdentity(binding.manifest, binding.binding)
      || !matchesProjectionDispatchBinding(expected, { version: 1, manifest: binding.manifest })) {
      throw new ProjectionDispatchBindingMismatchError();
    }
    await this.initialize();
    return { version: 1, manifest: binding.manifest };
  }

  async advanceCoverage(request: ProjectionSourceCoverageAdvance): Promise<ProjectionSourceCoverage> {
    await this.initialize();
    const scope = coverageAdvanceScope(request);
    const coverage = { queueBindingId: request.queueBindingId, sourceId: request.sourceId, sequence: request.sequence };
    const predecessor = request.expectedSequence === null ? { $exists: true, $eq: null } : request.expectedSequence;
    try {
      const result = await this.options.collection.updateOne(
        { ...scope, sequence: predecessor },
        { $set: { sequence: request.sequence } },
        { writeConcern: { w: 'majority' } }
      );
      if (result.matchedCount === 1) return coverage;
    } catch (error) {
      if (await this.coverageReached(scope, request.sequence)) return coverage;
      throw error;
    }
    if (await this.coverageReached(scope, request.sequence)) return coverage;
    throw new Error('Coverage compare-and-advance conflict.');
  }

  private async ensureReady(): Promise<void> {
    await this.options.collection.createIndex({ kind: 1, queueBindingId: 1 }, { name: BINDING_INDEX, unique: true, partialFilterExpression: { kind: 'binding' } });
    await this.options.collection.createIndex(
      { kind: 1, queueBindingId: 1, sourceId: 1 },
      { name: COVERAGE_INDEX, unique: true, partialFilterExpression: { kind: 'coverage' } }
    );
    await this.options.collection.createIndex({ kind: 1, 'record.queueBindingId': 1, 'record.sourceId': 1 },
      { name: BASELINE_INDEX, unique: true, partialFilterExpression: { kind: 'baseline' } });
    const indexes = await this.options.collection.listIndexes().toArray();
    const expectedKeys: Readonly<Record<string, readonly string[]>> = {
      [BINDING_INDEX]: ['kind', 'queueBindingId'],
      [COVERAGE_INDEX]: ['kind', 'queueBindingId', 'sourceId'],
      [BASELINE_INDEX]: ['kind', 'record.queueBindingId', 'record.sourceId']
    };
    for (const name of [BINDING_INDEX, COVERAGE_INDEX, BASELINE_INDEX]) {
      const index = indexes.find((entry) => entry.name === name);
      const keys = index?.key && typeof index.key === 'object' ? Object.keys(index.key) : [];
      if (!index || index.unique !== true || 'expireAfterSeconds' in index || keys.join(',') !== expectedKeys[name]?.join(',')) {
        throw new Error(`Required non-TTL index is not ready: ${name}`);
      }
    }
    const bound = await this.bindImmutableManifest(this.options.manifest);
    if (bound.status === 'conflict' || !hasMatchingProjectionRegistryIdentity(this.options.manifest, bound.binding)) {
      throw new Error('Immutable projection registry binding mismatch.');
    }
    const session = this.options.mongoClient.startSession();
    try {
      await session.withTransaction(() => this.options.collection.findOne({ _id: '__projection_transport_readiness__' }, { session }), {
        readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }
      });
    } finally {
      await session.endSession();
    }
  }

  private async coverageReached(scope: ReturnType<typeof coverageAdvanceScope>, sequence: number): Promise<boolean> {
    return !!await this.options.collection.findOne({ ...scope, sequence }, { readConcern: { level: 'majority' } });
  }

  private async readCoverage(id: string): Promise<ProjectionTransportCoverageDocument | null> {
    const row = await this.options.collection.findOne({ _id: id, kind: 'coverage' }, { readConcern: { level: 'majority' } });
    return row?.kind === 'coverage' ? row : null;
  }

  private async recordSourceProbe(record: AcceptedBaseline, highWatermark: number,
    queueTopology: ProjectionTransportProbeDocument['queueTopology']): Promise<void> {
    const indexName = this.options.cutoverReadiness?.reader.getIndexName();
    if (!indexName) throw new Error('Indexed source reader was not initialized.');
    const _id = `probe:${record.queueBindingId}:${record.sourceId}`;
    const prior = await this.options.collection.findOne({ _id });
    const lastCheckedTopology = queueTopology === 'not_checked' && prior?.kind === 'source_probe'
      ? prior.queueTopology : queueTopology;
    await this.options.collection.updateOne({ _id },
      { $set: { kind: 'source_probe', queueBindingId: record.queueBindingId, manifestId: record.manifestId,
        sourceId: record.sourceId, observedHighWatermark: highWatermark, observedAt: this.now(),
        queueTopology: lastCheckedTopology, indexName } },
      { upsert: true, writeConcern: { w: 'majority' } });
  }

  private async readBindingDocument(queueId: string): Promise<ProjectionTransportBindingDocument | null> {
    const row = await this.options.collection.findOne({ _id: `binding:${queueId}`, kind: 'binding' },
      { readConcern: { level: 'majority' } });
    return row?.kind === 'binding' ? row : null;
  }
}
