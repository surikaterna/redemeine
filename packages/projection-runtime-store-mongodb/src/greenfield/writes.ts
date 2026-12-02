import {
  isPortableProjectionChangeJson, isProjectionGreenfieldIdentifier, isProjectionGreenfieldSequence,
  type ProjectionGreenfieldCommitPlan, type ProjectionGreenfieldViewVersion, type ProjectionGreenfieldViewWrite,
  projectionGreenfieldCursorKey, projectionGreenfieldHistoryKey, projectionGreenfieldMemberKey, projectionUuidToBase64Url22,
  validateJoinTargetSet
} from '@redemeine/projection-runtime-core';
import { type AnyBulkWriteOperation, BSON, type ClientSession, type Document } from 'mongodb';
import type { GreenfieldRow, Namespaces } from './namespaces';
import { binary, isServerCode, VersionConflict } from './transactions';

type ViewUpdate = { updateOne: { filter: Document; update: Document; collation: typeof binary; upsert: false } };
type PreparedWrites = {
  inserts: GreenfieldRow[];
  updates: ViewUpdate[];
  engine: AnyBulkWriteOperation<GreenfieldRow>[];
};

function assertSize(doc: Document): void {
  if (BSON.calculateObjectSize(doc) > 16 * 1024 * 1024) throw new Error('Greenfield Mongo document exceeds 16 MiB.');
}

function validVersion(version: ProjectionGreenfieldViewVersion): boolean {
  return isProjectionGreenfieldSequence(version.revision) && isProjectionGreenfieldIdentifier(version.incarnation);
}

function prepareView(plan: ProjectionGreenfieldCommitPlan, view: ProjectionGreenfieldViewWrite, writes: PreparedWrites): void {
  const { targetDocumentId: _id, state, expectedVersion, nextVersion } = view;
  if (!isProjectionGreenfieldIdentifier(_id) || !isPortableProjectionChangeJson(state) || !validVersion(nextVersion)
    || nextVersion.revision !== (expectedVersion?.revision ?? 0) + 1
    || (expectedVersion && (!validVersion(expectedVersion) || nextVersion.incarnation !== expectedVersion.incarnation))) {
    throw new Error('Invalid greenfield Mongo view write.');
  }
  const inline = plan.progressPlacement === 'in_document';
  const initial = { _id, state, ...nextVersion, ...(inline && { sourceProgress: { [plan.sourceProgressKey]: plan.commitSequence } }) };
  assertSize(initial);
  if (!expectedVersion) writes.inserts.push(initial);
  else writes.updates.push({ updateOne: {
    filter: { _id, revision: expectedVersion.revision, incarnation: expectedVersion.incarnation },
    collation: binary,
    upsert: false,
    update: { $set: { state, revision: nextVersion.revision, ...(inline && { [`sourceProgress.${plan.sourceProgressKey}`]: plan.commitSequence }) } }
  } });
  if (!inline) {
    const key = projectionGreenfieldCursorKey(plan, _id, plan.sourceId);
    addEngineRow(writes, key, { kind: 'cursor', sequence: plan.commitSequence });
  }
}

function addEngineRow(writes: PreparedWrites, _id: string, fields: Document): void {
  assertSize({ _id, ...fields });
  writes.engine.push({ replaceOne: { filter: { _id }, replacement: { _id, ...fields }, collation: binary, upsert: true } });
}

function prepareMembers(plan: ProjectionGreenfieldCommitPlan, writes: PreparedWrites): void {
  const keys = new Set<string>();
  for (const membership of plan.members) {
    const _id = projectionGreenfieldMemberKey(plan, membership);
    const { targetDocumentIds } = membership;
    if (keys.has(_id) || targetDocumentIds.some((id) => !isProjectionGreenfieldIdentifier(id))) {
      throw new Error('Invalid greenfield Mongo membership write.');
    }
    keys.add(_id);
    validateJoinTargetSet(targetDocumentIds);
    if (targetDocumentIds.length) addEngineRow(writes, _id, { kind: 'members', targetDocumentIds });
    else writes.engine.push({ deleteOne: { filter: { _id }, collation: binary } });
  }
}

export function prepareWrites(ns: Namespaces, plan: ProjectionGreenfieldCommitPlan): PreparedWrites {
  if (!isProjectionGreenfieldSequence(plan.commitSequence) || plan.sourceProgressKey !== projectionUuidToBase64Url22(plan.sourceId)
    || (plan.progressPlacement !== 'in_document' && plan.progressPlacement !== 'own_record')
    || (ns.directOnly && plan.members.length) || !plan.views.length) throw new Error('Invalid greenfield Mongo commit plan.');
  const historyId = projectionGreenfieldHistoryKey(plan, plan.sourceId, plan.commitId, plan.applicationId);
  if (ns.changes?.collectionName !== plan.history?.collection || (plan.history && plan.history._id !== historyId)) {
    throw new Error('Invalid greenfield Mongo changes registration or application identity.');
  }
  if (plan.history) assertSize(plan.history);
  const writes: PreparedWrites = { inserts: [], updates: [], engine: [] };
  const targets = new Set<string>();
  for (const view of plan.views) {
    if (targets.has(view.targetDocumentId)) throw new Error('Duplicate greenfield Mongo view write.');
    targets.add(view.targetDocumentId);
    prepareView(plan, view, writes);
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
  ns: Namespaces, plan: ProjectionGreenfieldCommitPlan, writes: PreparedWrites, session: ClientSession, timeoutMS: number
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
