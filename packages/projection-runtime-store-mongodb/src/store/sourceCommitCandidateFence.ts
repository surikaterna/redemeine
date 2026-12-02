import type { ClientSession } from 'mongodb';
import type { MongoProjectionStoreOptions } from '../types';
import { setIdentityCollation, sourceCommitChunks } from './sourceCommitMembership';

/**
 * Snapshot isolation cannot lock an absent row. Claim its real _id index key before any writes,
 * then retain the claim until all writes are staged. Mongo can release this key as soon as the
 * marker is deleted, so deleting early would permit disjoint turns to create each other's negatives.
 */
export async function claimCandidateDocumentAbsences<TState>(
  ids: readonly string[], { collection }: MongoProjectionStoreOptions<TState>, session: ClientSession, writeId: string
): Promise<void> {
  for (const chunk of sourceCommitChunks(ids)) {
    const inserted = await collection.bulkWrite(chunk.map((_id) => ({ insertOne: { document: {
      _id, state: null as TState, updatedAt: new Date().toISOString(), v2WriteId: writeId
    } } })), { session, ordered: true }) as { insertedCount: number };
    if (inserted.insertedCount !== chunk.length) throw new Error('projection-v2-occ:absent-candidate-fence');
  }
}

export async function removeCandidateDocumentClaims<TState>(
  ids: readonly string[], { collection }: MongoProjectionStoreOptions<TState>, session: ClientSession, writeId: string
): Promise<void> {
  for (const chunk of sourceCommitChunks(ids)) {
    const deleted = await collection.bulkWrite([{ deleteMany: {
      filter: { _id: { $in: chunk }, v2WriteId: writeId }, collation: setIdentityCollation
    } }], { session, ordered: true }) as { deletedCount: number };
    if (deleted.deletedCount !== chunk.length) throw new Error('projection-v2-occ:absent-candidate-fence');
  }
}
