import assert from 'node:assert/strict';
import { MongoNetworkError, type Collection } from 'mongodb';
import type { MongoProjectionTransportStore, ProjectionTransportDocument } from '../src';

type Fixture = {
  queue: string;
  sourceId: string;
  transport: MongoProjectionTransportStore;
  transportRows: Collection<ProjectionTransportDocument>;
};

async function assertCasConflicts(fixture: Fixture): Promise<void> {
  const scope = { queueBindingId: fixture.queue, sourceId: fixture.sourceId };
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

export async function checkCoverage(fixture: Fixture, start: number) {
  const { queue: queueBindingId, sourceId, transport } = fixture;
  const advance = (expectedSequence: number | null, sequence: number) => transport.advanceCoverage({ queueBindingId, sourceId, expectedSequence, sequence });
  await advance(null, start);
  const assertLost = loseCoverageReply(fixture, start + 1);
  await advance(start, start + 1);
  assertLost();
  const covered = await transport.loadCoveredThrough(queueBindingId, sourceId);
  assert.equal(covered, start + 1);
  if (start === 2) await assertCasConflicts(fixture);
  return { covered, coverageReconciled: true };
}
