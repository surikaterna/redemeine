import {
  readGreenfieldViewEdits,
  isPortableProjectionChangeJson,
  isProjectionGreenfieldIdentifier,
  isProjectionGreenfieldSequence,
  type ProjectionGreenfieldCommitPlan,
  type ProjectionGreenfieldViewVersion,
  type ProjectionGreenfieldViewWrite,
  projectionGreenfieldCursorKey,
  projectionGreenfieldHistoryKey,
  projectionGreenfieldMemberKey,
  projectionUuidToBase64Url22,
  validateJoinMembershipSeeds,
  validateJoinTargetSet
} from '@redemeine/projection-runtime-core';
import { type AnyBulkWriteOperation, BSON, type ClientSession, type Document } from 'mongodb';
import {
  assertBsonCapacity, assertBulkItemBytes, assertDocumentBytes, assertSingleWriteBytes, fitsBulkItem, fitsSingleWrite,
  maxDocumentBytes, stateBytes
} from './bsonCapacity';
import { prepareMongoViewDelta } from './mongoViewDelta';
import type { GreenfieldRow, Namespaces } from './namespaces';
import { binary, isServerCode, VersionConflict } from './transactions';
import type { ViewCapacityProofs } from './viewCapacity';

type ViewUpdate = { updateOne: { filter: Document; update: Document; collation: typeof binary; upsert: false } };
type PreparedWrites = {
  inserts: GreenfieldRow[];
  updates: ViewUpdate[];
  engine: AnyBulkWriteOperation<GreenfieldRow>[];
  direct: boolean;
};
type WritePreparation = { ns: Namespaces; plan: ProjectionGreenfieldCommitPlan; capacity: ViewCapacityProofs; writes: PreparedWrites };

function validVersion(version: ProjectionGreenfieldViewVersion): boolean {
  return isProjectionGreenfieldSequence(version.revision) && isProjectionGreenfieldIdentifier(version.incarnation);
}

function prepareView(preparation: WritePreparation, view: ProjectionGreenfieldViewWrite): void {
  const { plan, writes } = preparation;
  const { targetDocumentId: _id, state, expectedVersion, nextVersion } = view;
  if (
    !isProjectionGreenfieldIdentifier(_id) ||
    !validVersion(nextVersion) ||
    nextVersion.revision !== (expectedVersion?.revision ?? 0) + 1 ||
    (expectedVersion && (!validVersion(expectedVersion) || nextVersion.incarnation !== expectedVersion.incarnation))
  ) {
    throw new Error('Invalid greenfield Mongo view write.');
  }
  if (!readGreenfieldViewEdits(view) && !isPortableProjectionChangeJson(state)) {
    throw new Error('Invalid greenfield Mongo view write.');
  }
  const inline = plan.progressPlacement === 'in_document';
  if (expectedVersion) prepareUpdate(preparation, view, expectedVersion);
  else {
    const row = { _id, state, ...nextVersion, ...(inline && { sourceProgress: { [plan.sourceProgressKey]: plan.commitSequence } }) };
    assertBulkItemBytes(assertBsonCapacity(row));
    writes.inserts.push(row);
  }
  if (!inline) {
    const key = projectionGreenfieldCursorKey(plan, _id, plan.sourceId);
    addEngineRow(writes, key, { kind: 'cursor', sequence: plan.commitSequence });
  }
}

function prepareUpdate(
  { ns, plan, capacity, writes }: WritePreparation,
  view: ProjectionGreenfieldViewWrite,
  expectedVersion: ProjectionGreenfieldViewVersion
): void {
  const {
    state,
    targetDocumentId,
    nextVersion: { revision }
  } = view;
  const proof = capacity.require(ns, plan, view);
  const inline = plan.progressPlacement === 'in_document';
  const marker = inline ? { [plan.sourceProgressKey]: plan.commitSequence } : undefined;
  // Use null placeholders so the possibly large new state is sized only once.
  const fixedStoredBytes = proof.retainedBytes + BSON.calculateObjectSize({ state: null, revision, ...marker }) - 5;
  const filter = { _id: targetDocumentId, revision: expectedVersion.revision, incarnation: expectedVersion.incarnation };
  const metadata = { revision, ...(inline && { [`sourceProgress.${plan.sourceProgressKey}`]: plan.commitSequence }) };
  const delta = prepareMongoViewDelta(view, proof, filter, metadata, fixedStoredBytes, binary);
  const fits = writes.direct ? fitsSingleWrite : fitsBulkItem;
  if (delta && delta.documentBytes <= maxDocumentBytes && fits(delta.statementBytes)) {
    writes.updates.push({ updateOne: { filter, upsert: false, collation: binary, update: delta.update } });
    return;
  }
  const bytes = stateBytes(state);
  assertDocumentBytes(fixedStoredBytes + bytes);
  const $set = { state: null, ...metadata };
  const statementBytes = BSON.calculateObjectSize({ q: filter, u: { $set }, upsert: false, collation: binary }) + bytes;
  if (writes.direct) assertSingleWriteBytes(statementBytes);
  else assertBulkItemBytes(statementBytes);
  writes.updates.push({ updateOne: { filter, upsert: false, collation: binary, update: { $set: { ...$set, state } } } });
}

function addEngineRow(writes: PreparedWrites, _id: string, fields: Document): void {
  const replacement = { _id, ...fields };
  const bytes = assertBsonCapacity(replacement);
  const filter = { _id };
  assertBulkItemBytes(BSON.calculateObjectSize({ q: filter, u: null, upsert: true, collation: binary }) + bytes);
  writes.engine.push({ replaceOne: { filter, replacement, collation: binary, upsert: true } });
}

function prepareMembers(plan: ProjectionGreenfieldCommitPlan, writes: PreparedWrites): void {
  const keys = new Set<string>();
  for (const membership of plan.members) {
    const _id = projectionGreenfieldMemberKey(plan, membership);
    const { targetDocumentIds, seeds } = membership;
    if (keys.has(_id) || targetDocumentIds.some((id) => !isProjectionGreenfieldIdentifier(id))) {
      throw new Error('Invalid greenfield Mongo membership write.');
    }
    keys.add(_id);
    validateJoinTargetSet(targetDocumentIds);
    validateJoinMembershipSeeds(membership);
    if (targetDocumentIds.length) addEngineRow(writes, _id, { kind: 'members', targetDocumentIds, ...(seeds && { seeds }) });
    else {
      const filter = { _id };
      assertBulkItemBytes(BSON.calculateObjectSize({ q: filter, limit: 1, collation: binary }));
      writes.engine.push({ deleteOne: { filter, collation: binary } });
    }
  }
}

export function prepareWrites(ns: Namespaces, plan: ProjectionGreenfieldCommitPlan, capacity: ViewCapacityProofs): PreparedWrites {
  if (
    !isProjectionGreenfieldSequence(plan.commitSequence) ||
    plan.sourceProgressKey !== projectionUuidToBase64Url22(plan.sourceId) ||
    (plan.progressPlacement !== 'in_document' && plan.progressPlacement !== 'own_record') ||
    (ns.directOnly && plan.members.length) ||
    !plan.views.length
  )
    throw new Error('Invalid greenfield Mongo commit plan.');
  const historyId = projectionGreenfieldHistoryKey(plan, plan.sourceId, plan.commitId, plan.applicationId);
  if (ns.changes?.collectionName !== plan.history?.collection || (plan.history && plan.history._id !== historyId)) {
    throw new Error('Invalid greenfield Mongo changes registration or application identity.');
  }
  if (plan.history) assertSingleWriteBytes(assertBsonCapacity(plan.history));
  const direct =
    plan.progressPlacement === 'in_document' && !plan.history && !plan.members.length && plan.views.length === 1 && plan.views[0]!.expectedVersion !== null;
  const writes: PreparedWrites = { inserts: [], updates: [], engine: [], direct };
  const preparation = { ns, plan, capacity, writes };
  const targets = new Set<string>();
  for (const view of plan.views) {
    if (targets.has(view.targetDocumentId)) throw new Error('Duplicate greenfield Mongo view write.');
    targets.add(view.targetDocumentId);
    prepareView(preparation, view);
  }
  prepareMembers(plan, writes);
  return writes;
}

async function insertViews(ns: Namespaces, writes: PreparedWrites, options: { session: ClientSession; timeoutMS: number }) {
  try {
    await ns.views.insertMany(writes.inserts, options);
  } catch (error) {
    if (isServerCode(error, 11000)) throw new VersionConflict('Greenfield Mongo view already exists.');
    throw error;
  }
}

export async function writeTransaction(
  ns: Namespaces,
  plan: ProjectionGreenfieldCommitPlan,
  writes: PreparedWrites,
  session: ClientSession,
  timeoutMS: number
): Promise<void> {
  const options = { session, timeoutMS };
  if (writes.updates.length) {
    const result = await ns.views.bulkWrite(writes.updates, options);
    if (result.matchedCount !== writes.updates.length) throw new VersionConflict('Greenfield Mongo view version conflict.');
  }
  if (writes.inserts.length) await insertViews(ns, writes, options);
  if (writes.engine.length) {
    // Keep edits of distinct rows together by command type. Ordered bulk writes otherwise split
    // alternating replace/delete operations into multiple wire commands.
    const replaces = writes.engine.filter((operation) => 'replaceOne' in operation);
    const deletes = writes.engine.filter((operation) => 'deleteOne' in operation);
    await ns.engine.bulkWrite([...replaces, ...deletes], options);
  }
  if (plan.history) await ns.changes!.insertOne(plan.history, options);
}
