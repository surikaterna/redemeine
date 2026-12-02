import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { ProjectionCompleteCommitRange, ProjectionCompleteCommitRangeRequest } from '@redemeine/projection-runtime-core';
import { decodeTapewormProjectionCommit } from '../../src/tapewormDecoder';
import { awaitEvidence, count, definition, type Fixture, marker, type Mode, ORDER, ORDER_SOURCE, viewRows, wire } from './fixture';
import { gates } from './gates';
import { requireCommands } from './trace';

const request = { sourceId: ORDER_SOURCE, afterSequence: null, throughSequence: 2, maxCommits: 3, maxBytes: 8192 } as const;
const capability = { completeCommitBoundaries: true, unslicedCommitEvents: true } as const;

function interval() {
  const messages = [0, 1, 2].map((n) => wire(n, 'bump'));
  const commits = messages.map(({ body, id }) => {
    const result = decodeTapewormProjectionCommit(JSON.parse(body.toString()), id);
    assert.equal(result.status, 'valid');
    return { commit: result.commit, encodedByteLength: body.length };
  });
  return { messages, commits };
}

function complete(commits: ProjectionCompleteCommitRange['commits']): ProjectionCompleteCommitRange {
  return { status: 'complete', commits, continuationAfterSequence: 2, hasMore: false,
    encodedByteLength: commits.reduce((bytes, entry) => bytes + entry.encodedByteLength, 0) };
}

export async function exceptionalRecovery(f: Fixture, mode: Mode) {
  const registration = definition(mode, 'direct');
  await viewRows(f.db, registration, ORDER.aggregateId);
  const { messages, commits } = interval();
  const calls: ProjectionCompleteCommitRangeRequest[] = [];
  let valid = false;
  const service = await f.open([registration], { recoveryReader: {
    capability,
    async readCompleteRange(actual): Promise<ProjectionCompleteCommitRange> {
      calls.push(actual);
      const batch = valid ? commits : [commits[0]!, commits[2]!];
      return complete(batch);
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

export async function cleanPausedRecovery(f: Fixture) {
  assert(f.measured);
  const taps = f.measured;
  const mode = ['in_document', false] as const;
  const registration = definition(mode, 'direct');
  const { messages, commits } = interval();
  const child = fileURLToPath(new URL('./hostProcess.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [child, f.options.ownerDirectory, f.queue, ORDER_SOURCE], {
    env: { ...process.env, REDEMEINE_MONGO_URI: f.options.mongoUri, REDEMEINE_RABBIT_URI: f.options.rabbitUrl }, timeout: 15_000
  });
  assert.equal(stdout.trim(), 'HOST_CLOSED');
  await f.mark(false, true);
  assert.equal(taps.mongo.connections + taps.rabbit.connections, 0, 'unavailable reader connected to an engine peer');
  assert.deepEqual(await f.db.listCollections().toArray(), []);
  const service = await f.open([registration], { recoveryReader: {
    capability,
    async readCompleteRange(actual) { assert.deepEqual(actual, request); return complete(commits); }
  } });
  await f.mark(true, true);
  assert.equal(service.paused?.kind, 'recovery');
  await assert.rejects(f.open([registration]), /owner active or unclean/);
  await assert.rejects(service.start(), /resolve/);
  await assert.rejects(service.resumeDelivery(), /not established/);
  await assert.rejects(service.resumeRecovered(), /No completed recovery/);
  assert.equal(taps.mongo.connections + taps.rabbit.connections, 0);
  await service.recover(request);
  assert.equal(taps.rabbit.connections, 0);
  assert(taps.mongo.connections > 0);
  assert.deepEqual(f.trace.settled, []);
  assert.equal(await count(f.db, registration), 3);
  assert.equal(await marker(f.db, registration, ORDER.aggregateId), 2);
  await assert.rejects(service.start(), /resolve/);
  f.trace.drain();
  taps.mongo.exchanges.clear();
  await service.resumeRecovered();
  assert.equal(taps.rabbit.connections, 0);
  await service.start();
  await receiveQueuedRecovery(f, messages[2]!);
  await service.shutdown();
  await f.mark(false);
}

async function receiveQueuedRecovery(f: Fixture, message: ReturnType<typeof wire>) {
  await f.publish(message);
  const result = await awaitEvidence(() => f.trace.settled.shift(), 'notification after offline handoff');
  assert.equal(result.event.kind, 'ack');
  requireCommands(f.trace.sample(f.db.databaseName, result.timing), gates(['in_document', false]).duplicate);
}
