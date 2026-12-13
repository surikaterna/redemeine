import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  isCanonicalProjectionUuid, JoinTurnBudget, joinMembershipKey, projectionUuidToBase64Url22, registerNativeProjectionCaptureSnapshot,
  ProjectionPersistedJoinMembershipError,
  type CommitProjectionSourceCommitRequest, type LoadProjectionSourceCommitSnapshotRequest,
  type ProjectionJoinMembership, type ProjectionSourceCommitSnapshot
} from '@redemeine/projection-runtime-core';
import type { ClientSession, FindOptions } from 'mongodb';
import type { MongoSourceCommitOptions as MongoProjectionStoreOptions, ProjectionDocumentRecord } from '../types';
import { readSnapshotChangeReceipt } from './sourceCommitChanges';
import { checkedSourceCommitIds, readMongoMemberships, setIdentityCollation, sourceCommitChunks } from './sourceCommitMembership';
import type { TransactionExecutor } from './transactionExecutor';

const scope = (name: string, generation: string): string => `${name}\u0000${generation}`;
export const linkId = (name: string, generation: string, type: string, id: string): string =>
  `${scope(name, generation)}\u0000${type}\u0000${id}`;
export const ownId = (name: string, generation: string, source: string): string => `${scope(name, generation)}\u0000${source}`;
export const majorityPrimary = { readConcern: 'majority', readPreference: 'primary' } as const;

export interface LoadedSourceSnapshot<TState> {
  snapshot: ProjectionSourceCommitSnapshot<TState>;
  rows: ReadonlyMap<string, ProjectionDocumentRecord<TState> | null>;
  ownWriteId?: string;
}

async function readRows<TInput, TRow>(
  inputs: readonly TInput[], load: (input: TInput) => Promise<TRow>, session?: ClientSession
): Promise<TRow[]> {
  if (!session) return Promise.all(inputs.map(load));
  // The Mongo driver does not support parallel operations on a transaction session.
  const rows: TRow[] = [];
  for (const input of inputs) rows.push(await load(input));
  return rows;
}

function documentTarget<TState>(id: string, row: ProjectionDocumentRecord<TState> | null) {
  if (row?.v2ObservedUpdatedAt !== undefined && (row.updatedAt !== row.v2ObservedUpdatedAt
    || ('checkpoint' in row) !== row.v2LegacyCheckpointPresent
    || JSON.stringify(row.checkpoint ?? null) !== JSON.stringify(row.v2LegacyCheckpoint ?? null))) {
    throw new Error(`Detected legacy writer after first touch: ${id}`);
  }
  return {
    targetDocumentId: id, revision: row?.v2Revision ?? null, state: row?.state ?? null,
    sourceProgress: { ...row?.sourceProgress },
    ...(row && row.v2Revision === undefined ? { legacyOriginal: {
      state: row.state,
      ...('updatedAt' in row ? { updatedAt: row.updatedAt } : {}),
      ...('checkpoint' in row ? { checkpoint: row.checkpoint } : {})
    } } : {})
  };
}

function needsReceipt(request: LoadProjectionSourceCommitSnapshotRequest, snapshot: ProjectionSourceCommitSnapshot): boolean {
  const identity = request.changeIdentity;
  if (!identity) return false;
  if (!request.prepareSourceCommit) return true;
  if (request.progressStrategy === 'own_record') return (snapshot.ownRecordSequence ?? -1) >= identity.commitSequence;
  const source = projectionUuidToBase64Url22(identity.sourceId);
  return snapshot.targets.some((target) => (target.sourceProgress[source] ?? -1) >= identity.commitSequence);
}

async function readSetDocuments<TState>(ids: readonly string[], options: MongoProjectionStoreOptions<TState>,
  readOptions?: FindOptions): Promise<(readonly [string, ProjectionDocumentRecord<TState> | null])[]> {
  const rows = new Map<string, ProjectionDocumentRecord<TState>>();
  for (const chunk of sourceCommitChunks(checkedSourceCommitIds(ids, (id) => id))) {
    if (!options.collection.find) throw new Error('Join membership sets require Mongo batched document reads.');
    for (const row of await options.collection.find({ _id: { $in: chunk } },
      { ...readOptions, collation: setIdentityCollation }).toArray()) {
      if (!canCaptureRow(row) || !(row.v2Revision! > 0)
        || Object.hasOwn(row, 'v2ObservedUpdatedAt') || Object.hasOwn(row, 'v2LegacyCheckpoint')
        || Object.hasOwn(row, 'v2LegacyCheckpointPresent') || Object.hasOwn(row, 'sourceProgress')) {
        throw new ProjectionPersistedJoinMembershipError(`Invalid native joined projection row: ${row._id}`);
      }
      rows.set(row._id, row);
    }
  }
  return ids.map((id) => [id, rows.get(id) ?? null]);
}

function discoveredDocumentIds(events: readonly string[], memberships: readonly ProjectionJoinMembership[]): string[] {
  const targets = new Set<string>();
  const budget = new JoinTurnBudget();
  budget.assertEntriesAvailable(events.length);
  for (const id of events) {
    budget.add(id);
    targets.add(id);
  }
  for (const { targetDocumentIds } of memberships) {
    for (const id of targetDocumentIds) {
      if (targets.has(id)) continue;
      budget.add(id);
      targets.add(id);
    }
  }
  return [...targets].sort();
}

async function readDiscoveredSourceSnapshot<TState>(
  request: LoadProjectionSourceCommitSnapshotRequest,
  discovery: NonNullable<LoadProjectionSourceCommitSnapshotRequest['joinedTargetDiscovery']>,
  options: MongoProjectionStoreOptions<TState>, session: ClientSession
): Promise<LoadedSourceSnapshot<TState>> {
  const joinMemberships = await readMongoMemberships(request, options, { session });
  const ownRecord = request.progressStrategy === 'own_record' && request.sourceId !== undefined
    ? await options.dedupeCollection.findOne({ _id: ownId(request.projectionName, request.projectionGeneration, request.sourceId) }, { session })
    : null;
  const ownRecordSequence = ownRecord?.commitSequence ?? null;
  const covered = ownRecordSequence !== null && ownRecordSequence >= discovery.commitSequence;
  const entries = covered ? [] : await readSetDocuments(discoveredDocumentIds(discovery.eventTargetDocumentIds, joinMemberships), options, { session });
  const changeReceipt = covered && request.changeIdentity ? await readSnapshotChangeReceipt(request, options.changeCollection, session) : undefined;
  return {
    snapshot: { targets: entries.map(([id, row]) => documentTarget(id, row)), links: [], joinMemberships, ownRecordSequence,
      joinCandidateAbsenceCapability: 'atomic-absence-v1',
      ...(changeReceipt ? { changeReceipt } : {}) },
    rows: new Map(entries),
    ...(ownRecord?.v2WriteId !== undefined ? { ownWriteId: ownRecord.v2WriteId } : {})
  };
}

export async function readMongoSourceSnapshot<TState>(
  request: LoadProjectionSourceCommitSnapshotRequest,
  options: MongoProjectionStoreOptions<TState>,
  session?: ClientSession
): Promise<LoadedSourceSnapshot<TState>> {
  if (request.joinedTargetDiscovery !== undefined) {
    if (!session || !request.joinMembership || !request.prepareSourceCommit || request.targetDocumentIds.length
      || request.progressStrategy === 'in_document' || !Number.isSafeInteger(request.joinedTargetDiscovery.commitSequence)
      || (request.changeIdentity && request.changeIdentity.commitSequence !== request.joinedTargetDiscovery.commitSequence)) {
      throw new Error('Invalid joined target discovery request.');
    }
    return readDiscoveredSourceSnapshot(request, request.joinedTargetDiscovery, options, session);
  }
  const readOptions: FindOptions | undefined = session ? { session } : request.prepareSourceCommit ? majorityPrimary : undefined;
  const documents = () => request.joinMembership ? readSetDocuments(request.targetDocumentIds, options, readOptions)
    : readRows(request.targetDocumentIds, async (id) => {
    const row = await options.collection.findOne({ _id: id }, readOptions);
    return [id, row] as const;
  }, session);
  const memberships = () => readRows(request.joinMembership ? [] : request.links, async ({ aggregateType, aggregateId }) => {
    const _id = linkId(request.projectionName, request.projectionGeneration, aggregateType, aggregateId);
    const row = await options.linkCollection.findOne({ _id }, readOptions);
    return { aggregateType, aggregateId, targetDocumentId: row?.targetDocId ?? null, revision: row?.v2Revision ?? null };
  }, session);
  const [entries, links] = session ? [await documents(), await memberships()] : await Promise.all([documents(), memberships()]);
  const joinMemberships = request.joinMembership ? await readMongoMemberships(request, options, readOptions) : undefined;
  const ownRecord = request.progressStrategy === 'own_record' && request.sourceId !== undefined
    ? await options.dedupeCollection.findOne({ _id: ownId(request.projectionName, request.projectionGeneration, request.sourceId) }, readOptions)
    : null;
  const targets = entries.map(([id, row]) => documentTarget(id, row));
  const snapshot = { targets, links, ownRecordSequence: ownRecord?.commitSequence ?? null,
    ...(joinMemberships ? { joinMemberships, joinCandidateAbsenceCapability: 'atomic-absence-v1' as const } : {}) };
  const changeReceipt = needsReceipt(request, snapshot) ? await readSnapshotChangeReceipt(request, options.changeCollection, session) : undefined;
  return { snapshot: { ...snapshot, ...(changeReceipt ? { changeReceipt } : {}) }, rows: new Map(entries),
    ...(ownRecord?.v2WriteId !== undefined ? { ownWriteId: ownRecord.v2WriteId } : {}) };
}

function canCaptureRow<TState>(row: ProjectionDocumentRecord<TState> | null): boolean {
  return row === null || (Number.isSafeInteger(row.v2Revision) && row.v2ObservedUpdatedAt === undefined
    && isCanonicalProjectionUuid(row.v2WriteId) && !Object.hasOwn(row, 'checkpoint')
    && typeof row.updatedAt === 'string' && row.state !== undefined);
}

export async function loadMongoSourceSnapshot<T>(
  request: LoadProjectionSourceCommitSnapshotRequest, options: MongoProjectionStoreOptions<T>, transaction: () => TransactionExecutor,
  snapshots: WeakMap<ProjectionSourceCommitSnapshot<T>, NativeSourceSnapshot<T>>
): Promise<ProjectionSourceCommitSnapshot<T>> {
  const receiptWithReadSet = request.changeIdentity && options.changeCollection && !request.prepareSourceCommit
    && (request.targetDocumentIds.length || request.links.length || request.progressStrategy !== 'none');
  // Negative candidate reads and membership rows must describe the same database instant.
  const loaded = request.joinMembership || receiptWithReadSet
    ? await transaction()((session) => readMongoSourceSnapshot(request, options, session))
    : await readMongoSourceSnapshot(request, options);
  if (!request.prepareSourceCommit && !request.joinMembership) return loaded.snapshot;
  const proof = protectSourceSnapshot(loaded, request);
  if (proof) snapshots.set(loaded.snapshot, proof);
  if (proof?.captureEligible) {
    if (request.joinSeedVersion === 1) loaded.snapshot.joinSeedReadSet = 'revision-cas-v1';
    registerNativeProjectionCaptureSnapshot(loaded.snapshot);
  }
  return loaded.snapshot;
}

export interface NativeSourceSnapshot<TState> extends LoadedSourceSnapshot<TState> {
  request: LoadProjectionSourceCommitSnapshotRequest;
  captureEligible: boolean;
}

export function matchesObservedFences<T>(fresh: LoadedSourceSnapshot<T>, observed: NativeSourceSnapshot<T>): boolean {
  return [...fresh.rows].every(([id, row]) => {
    const previous = observed.rows.get(id);
    if (!row || !previous) return row === previous;
    return row.v2Revision === previous.v2Revision && row.v2WriteId === previous.v2WriteId && row.updatedAt === previous.updatedAt
      && row.v2ObservedUpdatedAt === previous.v2ObservedUpdatedAt
      && Object.hasOwn(row, 'checkpoint') === Object.hasOwn(previous, 'checkpoint')
      && isDeepStrictEqual(row.checkpoint, previous.checkpoint);
  });
}

/** Keep private row identities even if a legacy target makes native state capture ineligible. */
export function protectSourceSnapshot<TState>(
  loaded: LoadedSourceSnapshot<TState>, request: LoadProjectionSourceCommitSnapshotRequest
): NativeSourceSnapshot<TState> | undefined {
  const captureEligible = request.prepareSourceCommit === true && [...loaded.rows.values()].every(canCaptureRow);
  if (!captureEligible && !request.joinMembership) return undefined;
  if (request.joinMembership) {
    loaded.snapshot.joinedCommitEvidenceCapability = 'read-bound-original-v2';
    Object.defineProperty(loaded.snapshot, 'joinedCommitReadId', { value: randomUUID(), enumerable: true });
  }
  const rows = new Map([...loaded.rows].map(([id, row]) => [id, row ? {
    ...row, ...(Object.hasOwn(row, 'checkpoint') ? { checkpoint: structuredClone(row.checkpoint!) } : {})
  } : null]));
  return { rows, captureEligible, request: structuredClone(request), snapshot: {
    ...loaded.snapshot,
    targets: loaded.snapshot.targets.map((target) => ({ ...target, sourceProgress: { ...target.sourceProgress } })),
    links: loaded.snapshot.links.map((link) => ({ ...link })),
    ...(loaded.snapshot.joinMemberships ? { joinMemberships: loaded.snapshot.joinMemberships.map((row) =>
      ({ ...row, targetDocumentIds: [...row.targetDocumentIds] })) } : {})
  } };
}

export function matchesSourceSnapshot<TState>(request: CommitProjectionSourceCommitRequest<TState>, loaded: NativeSourceSnapshot<TState>): boolean {
  const scope = loaded.request;
  if (request.mode === 'atomic-all-joined-witnessed' && request.joinedCommitReadId !== loaded.snapshot.joinedCommitReadId) return false;
  if (request.projectionName !== scope.projectionName || request.projectionGeneration !== scope.projectionGeneration
    || Boolean(request.joinMembershipFences) !== Boolean(scope.joinMembership) || request.joinSeedVersion !== scope.joinSeedVersion
    || request.progress.strategy !== scope.progressStrategy
    || (request.progress.strategy === 'own_record' && request.progress.source.sourceId !== scope.sourceId)) return false;
  if (request.additionalWrites && request.progress.strategy !== 'none' && (
    scope.changeIdentity?.sourceId !== request.commit.streamId || scope.changeIdentity.commitId !== request.commit.commitId
    || scope.changeIdentity.commitSequence !== request.commit.commitSequence
    || scope.changeIdentity.collection !== request.additionalWrites[0].collection)) return false;
  const links = new Set(loaded.snapshot.links.map(({ aggregateType, aggregateId }) => linkId(scope.projectionName, scope.projectionGeneration, aggregateType, aggregateId)));
  const memberships = new Map(loaded.snapshot.joinMemberships?.map((row) =>
    [joinMembershipKey(row.aggregateType, row.aggregateId), row.revision]));
  return request.finalDocuments.every(({ targetDocumentId }) => loaded.rows.has(targetDocumentId))
    && (request.absentCandidateDocumentIds ?? []).every((id) => loaded.rows.get(id) === null)
    && request.stagedLinks.every(({ aggregateType, aggregateId }) => links.has(linkId(scope.projectionName, scope.projectionGeneration, aggregateType, aggregateId)))
    && (request.joinMembershipFences ?? []).every((row) =>
      memberships.get(joinMembershipKey(row.aggregateType, row.aggregateId)) === row.expectedRevision);
}

const recordsEqual = (left: Readonly<Record<string, number>>, right: Readonly<Record<string, number>>): boolean => {
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => left[key] === right[key]);
};

export function validateSourceSnapshot<TState>(
  request: CommitProjectionSourceCommitRequest<TState>, snapshot: ProjectionSourceCommitSnapshot<TState>
): string | null {
  const documents = new Map(snapshot.targets.map((target) => [target.targetDocumentId, target]));
  for (const document of request.finalDocuments) {
    const observed = documents.get(document.targetDocumentId);
    if (observed?.revision !== document.expectedRevision) {
      return `document revision conflict for ${document.targetDocumentId}`;
    }
    if (document.legacyOriginal && JSON.stringify(observed?.legacyOriginal) !== JSON.stringify(document.legacyOriginal)) {
      return `legacy document changed before first touch: ${document.targetDocumentId}`;
    }
  }
  const key = (type: string, id: string) => linkId(request.projectionName, request.projectionGeneration, type, id);
  const links = new Map(snapshot.links.map((link) => [key(link.aggregateType, link.aggregateId), link.revision]));
  for (const link of request.stagedLinks) {
    if (links.get(key(link.aggregateType, link.aggregateId)) !== link.expectedRevision) return 'link revision conflict';
  }
  const memberships = new Map(snapshot.joinMemberships?.map((row) =>
    [joinMembershipKey(row.aggregateType, row.aggregateId), row.revision]));
  for (const row of request.joinMembershipFences ?? []) {
    if (memberships.get(joinMembershipKey(row.aggregateType, row.aggregateId)) !== row.expectedRevision) return 'join membership revision conflict';
  }
  if (request.progress.strategy === 'own_record') {
    return snapshot.ownRecordSequence === request.progress.source.expectedSequence ? null : 'own-record sequence conflict';
  }
  if (request.progress.strategy === 'in_document') {
    for (const progress of request.progress.targets) {
      const actual = documents.get(progress.targetDocumentId)?.sourceProgress ?? {};
      if (!recordsEqual(actual, progress.expected)) return `in-document progress conflict for ${progress.targetDocumentId}`;
    }
  }
  return null;
}
