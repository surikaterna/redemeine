import assert from 'node:assert/strict';
import { type Document, Timestamp } from 'mongodb';
import { awaitEvidence, count, definition, type Fixture, keys, marker, ORDER, type Row, viewRows, wire } from './fixture';

type Captures = ReturnType<Fixture['trace']['drain']>;

function time({ end }: Captures[number]) {
  assert(end && 'reply' in end);
  const { operationTime } = end.reply as Document;
  assert(operationTime instanceof Timestamp);
  return operationTime;
}

function joinedReads(entries: Captures, view: string, floor: Timestamp) {
  const reads = entries.filter(({ start }) => start.commandName === 'find');
  assert.deepEqual(
    reads.map(({ start }) => start.command.find),
    ['engine', view, 'engine']
  );
  const session = reads[0]!.start.command.lsid;
  assert(session);
  for (const {
    start: { command }
  } of reads) {
    assert.deepEqual(command.lsid, session);
    assert.equal(command.$readPreference?.mode ?? 'primary', 'primary');
    assert.equal(command.readConcern.level, 'majority');
    assert(command.readConcern.afterClusterTime.greaterThanOrEqual(floor));
  }
  return session;
}

/** The sibling establishes the epoch. A later unpaired join must see its commit on the primary context. */
export async function joinedContexts(f: Fixture) {
  const direct = definition(['in_document', false], 'direct', 'viewsP');
  const joined = ['viewsQ', 'viewsR'].map((name) => definition(['own_record', false], 'plain', name));
  await viewRows(f.db, direct, ORDER.aggregateId);
  for (const entry of joined) {
    await viewRows(f.db, entry, 'A');
    await f.db.collection<Row>('engine').insertOne({ _id: keys(entry).member, kind: 'members', targetDocumentIds: ['A'] });
  }
  const service = await f.open([direct, ...joined], { definitionWidth: 2 });
  await service.start();
  try {
    const message = wire(0, 'bump');
    const send = async () => {
      await f.publish(message);
      const result = await awaitEvidence(() => service.paused ?? f.trace.settled.shift()?.event, 'joined context settlement');
      assert.equal(result.kind, 'ack');
      return f.trace.drain();
    };
    const first = await send();
    const fences = first.filter(({ start }) => start.command.readConcern?.level === 'linearizable');
    assert.equal(fences.length, 1);
    const commits = first.filter(({ start }) => start.commandName === 'commitTransaction');
    assert.equal(commits.length, 2);
    const split = first.indexOf(commits[0]!);
    const q = joinedReads(
      first.slice(0, split).filter((e) => e !== fences[0] && e.start.command.find !== 'viewsP'),
      'viewsQ',
      time(fences[0]!)
    );
    const r = joinedReads(first.slice(split + 1), 'viewsR', time(commits[0]!));
    assert.notDeepEqual(q, r);
    assert.deepEqual(first.find(({ start }) => start.command.find === 'viewsP')!.start.command.lsid, r);
    const replay = (await send()).filter(({ start }) => start.command.find !== 'viewsP');
    assert.equal(replay.length, 6);
    assert.deepEqual(joinedReads(replay.slice(0, 3), 'viewsQ', time(commits[1]!)), q);
    assert.deepEqual(joinedReads(replay.slice(3), 'viewsR', time(commits[1]!)), r);
    for (const entry of joined) {
      assert.equal(await count(f.db, entry, 'A'), 1);
      assert.equal(await marker(f.db, entry, 'A'), 0);
    }
  } finally {
    await service.shutdown();
  }
}
