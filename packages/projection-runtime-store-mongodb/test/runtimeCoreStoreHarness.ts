import { randomUUID } from 'node:crypto';
import { afterAll } from '@jest/globals';
import { MongoClient } from 'mongodb';
import { MongoProjectionStore, type ProjectionDedupeRecord, type ProjectionDocumentRecord, type ProjectionLinkRecord } from '../src';
import { createFakeMongoClient, createProjectionDedupeCollection, createProjectionDocumentCollection, createProjectionLinkCollection } from './mocks';

// Gate E is self-contained by default. A dedicated replica-set URI runs the same assertions over the wire.
const uri = process.env.REDEMEINE_MATRIX_MONGO_URI;
const client = uri ? new MongoClient(uri, { serverSelectionTimeoutMS: 3000 }) : undefined;
const db = client?.db(`redemeine_matrix_${randomUUID()}`);

afterAll(async () => {
  try {
    await db?.dropDatabase();
  } finally {
    await client?.close();
  }
});

export function createMongoRuntimeCoreStore<TState>() {
  const prefix = randomUUID();
  const store = new MongoProjectionStore<TState>({
    collection: db?.collection<ProjectionDocumentRecord<TState>>(`${prefix}_documents`) ?? createProjectionDocumentCollection<TState>(),
    linkCollection: db?.collection<ProjectionLinkRecord>(`${prefix}_links`) ?? createProjectionLinkCollection(),
    dedupeCollection: db?.collection<ProjectionDedupeRecord>(`${prefix}_dedupe`) ?? createProjectionDedupeCollection(),
    mongoClient: client ?? createFakeMongoClient()
  });
  return { store };
}
