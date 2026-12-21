import assert from 'node:assert/strict';
import { createProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { type Db, type MongoClient, MongoNetworkError } from 'mongodb';
import { assertDurable, type Fixture, prepareFixture } from './deliveryIoFixture';
import { decodeTapewormProjectionCommit, type TapewormProjectionCommit } from '../src';

const scenario = { joined: true, recording: true };
const maxBytes = 100_000;
const targets = (sequence: number) => (sequence % 2 ? ['A', 'C'] : ['A', 'B']);

async function persistCommit(fixture: Fixture, sequence: number, targetIds: string[]): Promise<TapewormProjectionCommit> {
  const commit = fixture.makeCommit(sequence, targetIds);
  await fixture.source.insertOne(commit, { writeConcern: { w: 'majority' } });
  return commit;
}

async function assertCasConflicts(fixture: Fixture): Promise<void> {
  const scope = { queueBindingId: fixture.manifest.queueId, sourceId: fixture.sourceId };
  const advance = (expectedSequence: number | null, sequence: number) => fixture.transport.advanceCoverage({ ...scope, expectedSequence, sequence });
  await assert.rejects(advance(3, 5), /must be contiguous/);
  await assert.rejects(advance(4, 5), /compare-and-advance conflict/);
  await assert.rejects(advance(null, 4), /compare-and-advance conflict/);
  assert.equal(await fixture.transport.loadCoveredThrough(scope.queueBindingId, scope.sourceId), 3);
}

function loseCoverageReply(fixture: Fixture, sequence: number) {
  const { transportRows } = fixture;
  const updateOne = transportRows.updateOne.bind(transportRows);
  let lost = false;
  transportRows.updateOne = async (...args) => {
    const result = await updateOne(...args);
    if (typeof args[0]._id === 'string' && args[0]._id.startsWith('coverage:') && args[0].sequence === sequence - 1) {
      lost = true;
      assert.equal(result.modifiedCount, 1);
      throw new MongoNetworkError('test: coverage write applied but its response was lost');
    }
    return result;
  };
  return () => {
    transportRows.updateOne = updateOne;
    assert(lost);
  };
}

function runtime({ definitions, manifest, transport, reader, store }: Fixture) {
  return createProjectionCommitCoordinator({
    definitions,
    manifest,
    queueBindingId: manifest.queueId,
    sourceOrder: transport,
    rangeReader: reader,
    store,
    maxCommits: 1,
    maxBytes
  });
}

function decode(wire: TapewormProjectionCommit) {
  const result = decodeTapewormProjectionCommit(wire, wire.id);
  assert.equal(result.status, 'valid');
  return result.commit;
}

export async function checkJoinedCoverage(client: MongoClient, db: Db) {
  const queue = `${db.databaseName}.joined`;
  const fixture = await prepareFixture(db, client, queue, scenario);
  const coordinator = runtime(fixture);
  const persist = (sequence: number) => persistCommit(fixture, sequence, targets(sequence));
  const apply = async (wire: TapewormProjectionCommit) => {
    const result = await coordinator.process(decode(wire));
    assert.equal(result.status, 'completed', JSON.stringify(result));
    await assertDurable(fixture, scenario, wire, targets(wire.commitSequence));
    return result.processedSequences;
  };
  for (const sequence of [1, 2, 3]) await apply(await persist(sequence));
  await assertCasConflicts(fixture);
  const skipped = await persist(4);
  assert.deepEqual(await apply(await persist(5)), [4, 5]);
  assert.equal(await fixture.changes.countDocuments({ commitId: skipped.id, commitSequence: 4 }), 1);
  await apply(await persist(6));
  const commit = await persist(7);
  const assertLost = loseCoverageReply(fixture, 7);
  await apply(commit);
  assertLost();
  await apply(commit);
  await fixture.approvals.updateOne({ _id: `joined_approval:${queue}` }, { $set: { approvedBy: 'changed', digest: `sha256:${'0'.repeat(64)}` } });
  const rejected = await coordinator.process(decode(await persist(8)));
  assert(rejected.status !== 'completed');
  assert.match(rejected.reason ?? '', /approval identity differs/);
  await assertDurable(fixture, scenario, commit, targets(7));
  assert.equal(await fixture.changes.countDocuments({ commitSequence: 8 }), 0);
  await assert.rejects(fixture.transport.verifyJoinedCutover(queue, fixture.sourceId), /approval identity differs/);
  return { covered: 7, recoveredGap: 4, coverageReconciled: true, approvalChangeRejected: true };
}

export async function checkDirectCoverage(client: MongoClient, db: Db) {
  const config = { joined: false, recording: true };
  const fixture = await prepareFixture(db, client, `${db.databaseName}.direct`, config);
  const coordinator = runtime(fixture);
  for (const sequence of [1, 2]) {
    const wire = await persistCommit(fixture, sequence, []);
    assert.equal((await coordinator.process(decode(wire))).status, 'completed');
    await assertDurable(fixture, config, wire, []);
  }
  return { covered: 2 };
}
