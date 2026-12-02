import assert from 'node:assert/strict';
import type { ProjectionCompleteCommitRange, ProjectionCompleteCommitRangeRequest } from '@redemeine/projection-runtime-core';
import { decodeTapewormProjectionCommit } from '../../src/tapewormDecoder';
import { awaitEvidence, count, definition, type Fixture, marker, type Mode, ORDER, ORDER_SOURCE, viewRows, wire } from './fixture';
import { gates } from './gates';
import { requireCommands } from './trace';

export async function exceptionalRecovery(f: Fixture, mode: Mode) {
  const registration = definition(mode, 'direct');
  await viewRows(f.db, registration, ORDER.aggregateId);
  const messages = [0, 1, 2].map((n) => wire(n, 'bump'));
  const commits = messages.map(({ body, id }) => {
    const result = decodeTapewormProjectionCommit(JSON.parse(body.toString()), id);
    assert.equal(result.status, 'valid');
    return { commit: result.commit, encodedByteLength: body.length };
  });
  const request = { sourceId: ORDER_SOURCE, afterSequence: null, throughSequence: 2, maxCommits: 3, maxBytes: 8192 } as const;
  const calls: ProjectionCompleteCommitRangeRequest[] = [];
  let valid = false;
  const service = await f.open([registration], { recoveryReader: {
    capability: { completeCommitBoundaries: true, unslicedCommitEvents: true },
    async readCompleteRange(actual): Promise<ProjectionCompleteCommitRange> {
      calls.push(actual);
      const batch = valid ? commits : [commits[0]!, commits[2]!];
      return {
        status: 'complete', commits: batch, continuationAfterSequence: 2, hasMore: false,
        encodedByteLength: batch.reduce((bytes, entry) => bytes + entry.encodedByteLength, 0)
      };
    }
  } });
  await service.start();
  assert.deepEqual(calls, []);
  await assert.rejects(service.recover(request), /full valid contiguous/);
  await assert.rejects(service.start(), /resolve/);
  await assert.rejects(service.resumeRecovered(), /No completed recovery/);
  assert.equal(await count(f.db, registration), 0);
  assert.equal(f.trace.commands.size, 0);
  assert.deepEqual(f.trace.settled, []);
  await f.publish(messages[2]!); // Already persisted by the producer, but not admitted by Rabbit yet.
  valid = true;
  await service.recover(request);
  assert.deepEqual(calls, [request, request]);
  assert.deepEqual(f.trace.settled, []);
  assert.equal(await count(f.db, registration), 3);
  assert.equal(await marker(f.db, registration, ORDER.aggregateId), 2);
  await assert.rejects(service.start(), /resolve/);
  const applied = f.trace.drain();
  assert.equal(applied.filter(({ start }) => start.commandName === 'update' && start.command.update === 'views').length, 3);
  await service.resumeRecovered(); // Explicit operator continuity decision, not inferred from a marker.
  await service.start();
  const result = await awaitEvidence(() => f.trace.settled.shift(), 'queued notification after recovery');
  assert.equal(result.event.kind, 'ack');
  requireCommands(f.trace.sample(f.db.databaseName, result.timing), gates(mode).duplicate);
  assert.equal(await count(f.db, registration), 3);
  if (mode[1]) assert.equal(await f.db.collection('changes').countDocuments({}), 3);
  await service.shutdown();
}
