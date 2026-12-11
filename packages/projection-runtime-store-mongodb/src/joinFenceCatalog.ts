import type { Db, Document } from 'mongodb';
import { JOINED_DOCUMENT_FENCE_COLLECTION } from './store/sourceCommitCandidateFence';

function isDefaultIdIndex(index: Document | undefined): boolean {
  if (!index || index.name !== '_id_' || index.key?._id !== 1 || Object.keys(index.key).length !== 1) return false;
  // MongoDB's default _id index is implicitly unique and commonly omits `unique`.
  return (index.unique === undefined || index.unique === true) && Object.keys(index).every((key) => ['name', 'key', 'v', 'ns', 'unique'].includes(key));
}

function hasDefaultOptions(options: Document): boolean {
  return Object.keys(options).every((key) => key === 'collation') && (options.collation === undefined || options.collation?.locale === 'simple');
}

/** Read-only deployment preflight. Run with operator credentials, not on the delivery path. */
export async function assertMongoJoinFenceCatalog(db: Db): Promise<void> {
  const name = JOINED_DOCUMENT_FENCE_COLLECTION;
  const namespace = `${db.databaseName}.${name}`;
  const entry = await db.listCollections({ name }, { nameOnly: false, readPreference: 'primary' }).next();
  if (!entry || entry.type !== 'collection' || entry.info?.readOnly) {
    throw new Error(`MongoDB joined fence ${namespace} must exist as a writable collection.`);
  }
  const indexes = await db.collection(name).listIndexes({ readPreference: 'primary' }).toArray();
  if (!isDefaultIdIndex(entry.idIndex) || indexes.length !== 1 || !isDefaultIdIndex(indexes[0])) {
    throw new Error(`MongoDB joined fence ${namespace} needs only the default unique _id index.`);
  }
  if (!hasDefaultOptions(entry.options ?? {})) {
    throw new Error(`MongoDB joined fence ${namespace} needs default collection options and simple collation.`);
  }
}
