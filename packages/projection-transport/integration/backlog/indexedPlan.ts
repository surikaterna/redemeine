import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import { MongoProjectionTransportStore, type ProjectionTransportDocument, projectionQueueRegistryDigest } from '../../src';
import { type Fixture, prepareFixture } from '../deliveryIoFixture';
import { type Direct, fold, initial, workload } from './workload';

const timestamp = '2026-12-02T00:00:00.000Z';

function lane(sourceId: string, id: string) {
  return { sourceId, id, sequence: 0 };
}

async function register(f: Fixture, lanes: ReturnType<typeof lane>[], client: MongoClient, db: Db) {
  const { manifestId: _, ...original } = f.manifest;
  const body = { ...original, sourceStartAnchors: Object.fromEntries(lanes.map(({ sourceId }) => [sourceId, 1])) };
  const manifest = { ...body, manifestId: projectionQueueRegistryDigest(body) };
  // The single-source fixture's immutable transport binding cannot be extended in place.
  const transportRows = db.collection<ProjectionTransportDocument>('multiTransport');
  const transport = new MongoProjectionTransportStore({ collection: transportRows, mongoClient: client, manifest, cutoverReadiness: { reader: f.reader } });
  for (const { sourceId } of lanes) {
    await transport.installAcceptedBaseline({
      version: 2,
      kind: 'existing',
      queueBindingId: manifest.queueId,
      manifestId: manifest.manifestId,
      registryGeneration: manifest.registryGeneration,
      sourceId,
      startAnchor: 1,
      lastAcceptedSequence: 0,
      operator: 'backlog',
      acceptedAt: timestamp,
      acknowledgesUnverifiedHistoryAndCutoff: true,
      oldWriterStoppedBy: 'backlog',
      oldWriterStoppedAt: timestamp,
      queueTailReadinessReference: 'synthetic indexed source',
      strategyScope: [{ ...f.scope, strategy: 'in_document', stableSingleTarget: true }]
    });
  }
  return { ...f, manifest, transport, transportRows };
}

export async function plan(db: Db, client: MongoClient, queue: string, count: number, disjoint: boolean, matched?: Direct) {
  const f = await prepareFixture(db, client, queue, { joined: false, recording: false });
  if (matched) {
    const { lanes, commits, baseline } = workload(matched, count);
    await f.source.deleteOne({ streamId: f.sourceId, commitSequence: 0 });
    await f.source.insertMany(baseline);
    if (matched === 'disjoint')
      await f.views.insertMany(
        lanes.slice(1).map(({ id }) => ({
          _id: id,
          state: initial(id),
          updatedAt: timestamp,
          v2Revision: 1,
          v2WriteId: randomUUID()
        }))
      );
    return { indexed: await register(f, lanes, client, db), lanes, commits };
  }
  const lanes = [lane(f.sourceId, 'Order42')];
  function commit(i: number, baseline = false) {
    const item = lanes[i % lanes.length]!;
    const raw = f.makeCommit(baseline ? 0 : ++item.sequence, []);
    return { ...raw, streamId: item.sourceId, events: raw.events.map((event) => ({ ...event, aggregateId: item.id })) };
  }
  if (disjoint) {
    while (lanes.length < 50) lanes.push(lane(randomUUID(), `Independent${lanes.length}`));
    await f.source.insertMany(lanes.slice(1).map((_, i) => commit(i + 1, true)));
    await f.views.insertMany(
      lanes.slice(1).map(({ id }) => ({ _id: id, state: { id, amendments: 0, attached: true }, updatedAt: timestamp, v2Revision: 1, v2WriteId: randomUUID() }))
    );
  }
  const indexed = disjoint ? await register(f, lanes, client, db) : f;
  const commits = Array.from({ length: count }, (_, i) => commit(i));
  return { indexed, lanes, commits };
}

export async function verify({ indexed: f, lanes, commits }: Awaited<ReturnType<typeof plan>>) {
  const docs = await f.views.find().toArray();
  const expected = fold(lanes);
  assert.equal(docs.length, expected.length);
  for (const { _id, state, revision, sourceProgress } of expected) {
    const row = docs.find((doc) => doc._id === _id);
    assert(row);
    assert.equal(row.v2Revision, revision);
    assert.deepEqual(row.state, state);
    assert.deepEqual(row.sourceProgress, sourceProgress);
  }
  for (const { sourceId, sequence } of lanes) {
    if (sequence) assert.equal(await f.transport.loadCoveredThrough(f.manifest.queueId, sourceId), sequence);
  }
  assert.equal(await f.source.countDocuments(), lanes.length + commits.length);
  assert.equal(await f.members.countDocuments(), 0);
  assert.equal(await f.progress.countDocuments(), 0);
  assert.equal(await f.changes.countDocuments(), 0);
}
