import { createHash, randomUUID } from 'node:crypto';
import type { ClientSession, Collection } from 'mongodb';
import type { MongoProjectionStoreOptions } from '../types';
import { setIdentityCollation, sourceCommitChunks } from './sourceCommitMembership';
import type { TransactionExecutor } from './transactionExecutor';

export const JOINED_DOCUMENT_FENCE_COLLECTION = '_redemeine_join_document_fences';

export interface JoinedDocumentFence {
  collection: Pick<Collection<{ _id: string; token: string }>, 'updateOne'>;
  key: string;
}

export function joinedDocumentFence<TState>(options: MongoProjectionStoreOptions<TState>): JoinedDocumentFence | undefined {
  const namespace = options.collection.namespace;
  const separator = namespace?.indexOf('.') ?? -1;
  if (!options.joinMembershipCollection || !options.mongoClient.db || !namespace || separator < 1) return undefined;
  const db = options.mongoClient.db(namespace.slice(0, separator));
  if ([options.collection, options.linkCollection, options.joinMembershipCollection, options.changeCollection, options.dedupeCollection]
    .some((resource) => resource && 'namespace' in resource && resource.namespace === `${db.databaseName}.${JOINED_DOCUMENT_FENCE_COLLECTION}`)) {
    throw new Error('Joined document fence must not reuse a projection resource.');
  }
  return { collection: db.collection(JOINED_DOCUMENT_FENCE_COLLECTION), key: createHash('sha256').update(namespace).digest('hex') };
}

export function mongoErrorCode(error: unknown): number | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'number' ? error.code : undefined;
}

export function duplicateOnIndex(error: unknown, index: string): boolean {
  return mongoErrorCode(error) === 11000 && error instanceof Error
    && error.message.includes(` index: ${index} dup key:`);
}

export class JoinedDocumentFenceError extends Error {}

/** Acquire before any presence read/write; the durable write serializes through commit or abort. */
export async function acquireJoinedDocumentFence({ collection, key }: JoinedDocumentFence, session: ClientSession): Promise<void> {
  try {
    await collection.updateOne({ _id: key }, { $set: { token: randomUUID() } }, { upsert: true, session });
  } catch (error) {
    if (duplicateOnIndex(error, '_id_')) throw new Error('projection-v2-occ:joined-document-fence', { cause: error });
    if ([13, 121, 11000].includes(mongoErrorCode(error) ?? -1)) {
      throw new JoinedDocumentFenceError('MongoDB cannot write the dedicated joined document fence.', { cause: error });
    }
    throw error;
  }
}

/** Verify the worker can write the actual key, then roll back the probe even on success. */
export async function probeJoinedDocumentFence(fence: JoinedDocumentFence, execute: TransactionExecutor): Promise<void> {
  const probed = new Error('Abort joined document fence readiness probe.');
  try {
    await execute(async (session) => {
      await acquireJoinedDocumentFence(fence, session);
      throw probed;
    });
  } catch (error) {
    if (error !== probed) throw error;
  }
}

export async function observedCandidateAbsence<TState>(
  ids: readonly string[], { collection }: MongoProjectionStoreOptions<TState>, session: ClientSession
): Promise<boolean> {
  for (const chunk of sourceCommitChunks(ids)) {
    if (!collection.find) throw new JoinedDocumentFenceError('Joined candidate absence fencing needs batched view reads.');
    const present = await collection.find({ _id: { $in: chunk } },
      { session, collation: setIdentityCollation, projection: { _id: 1 }, limit: 1 }).toArray();
    if (present.length) return false;
  }
  return true;
}

export function withJoinedPresenceFence(execute: TransactionExecutor, required: boolean, fence?: JoinedDocumentFence): TransactionExecutor {
  if (!required) return execute;
  return (work) => execute(async (session) => {
    if (!fence) throw new JoinedDocumentFenceError('Joined document presence fencing is not configured.');
    await acquireJoinedDocumentFence(fence, session);
    return work(session);
  });
}
