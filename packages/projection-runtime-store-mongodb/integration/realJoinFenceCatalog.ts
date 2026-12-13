import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { MongoClient } from 'mongodb';
import { assertMongoJoinFenceCatalog } from '../src';

export async function checkRealJoinFenceCatalog(client: MongoClient) {
  const db = client.db(`join_fence_catalog_${randomUUID().replaceAll('-', '')}`);
  const name = '_redemeine_join_document_fences';
  try {
    await assert.rejects(() => assertMongoJoinFenceCatalog(db), /must exist as a writable collection/u);
    assert.equal(await db.listCollections().hasNext(), false, 'preflight must not repair or create the sidecar');
    const wrong = await db.createCollection(name, { clusteredIndex: { key: { _id: 1 }, unique: true } });
    await assert.rejects(() => assertMongoJoinFenceCatalog(db), /default unique _id index/u);
    await wrong.drop();
    const validated = await db.createCollection(name, { validator: { token: { $type: 'string' } } });
    await assert.rejects(() => assertMongoJoinFenceCatalog(db), /default collection options/u);
    await validated.drop();
    const collated = await db.createCollection(name, { collation: { locale: 'en', strength: 2 } });
    await assert.rejects(() => assertMongoJoinFenceCatalog(db), /default unique _id index|simple collation/u);
    await collated.drop();
    const valid = await db.createCollection(name, { collation: { locale: 'simple' } });
    await assertMongoJoinFenceCatalog(db);
    await valid.createIndex({ token: 1 }, { unique: true });
    await assert.rejects(() => assertMongoJoinFenceCatalog(db), /default unique _id index/u);
    await valid.dropIndex('token_1');
    await assertMongoJoinFenceCatalog(db);
    assert.equal(await valid.countDocuments(), 0, 'preflight must be read-only');
    return 'passed';
  } finally {
    await db.dropDatabase();
  }
}
