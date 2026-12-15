import assert from 'node:assert/strict';
import type { GreenfieldProjectionService } from '../../src/greenfield';
import { count, definition, type Fixture, keys, majority, marker, members, type Mode, ORDER, type Row, viewRows, wire } from './fixture';
import { epochFence, gates, receive } from './gates';
import { rabbitStartup } from './rabbitAckProxy';
import { type Sample, summary } from './trace';

export interface Repeats {
  readonly warmup: number;
  readonly measured: number;
}

async function startup(f: Fixture, service: GreenfieldProjectionService, existing: readonly string[]) {
  await service.start();
  assert.equal(f.trace.commands.size, 0, 'startup must perform no Mongo commands');
  if (f.measured) {
    assert.deepEqual(f.measured.rabbit.methods, rabbitStartup);
    assert.equal(f.measured.mongo.exchanges.size + f.measured.mongo.handshakes.length, 0, 'Mongo must remain unopened during Rabbit startup');
  }
  assert.deepEqual((await f.db.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name).sort(), [...existing].sort());
  await f.mark(true);
}

async function finish(f: Fixture, service: GreenfieldProjectionService, expected: readonly string[]) {
  await service.shutdown();
  await f.mark(false);
  assert.deepEqual(
    f.trace.drain().map(({ start }) => `${start.databaseName}.${start.commandName}`),
    ['admin.endSessions']
  );
  if (f.measured) {
    assert.deepEqual(f.measured.rabbit.methods.slice(-2), ['20.40', '10.50']);
    assert(f.measured.rabbit.methods.slice(rabbitStartup.length, -2).every((method) => method === '60.80'));
    assert.deepEqual(
      [...f.measured.mongo.exchanges.values()].map(({ request }) => request.kind),
      ['endSessions']
    );
    assert(f.measured.mongo.handshakes.length >= 2);
  }
  assert.deepEqual((await f.db.listCollections({}, { nameOnly: true }).toArray()).map(({ name }) => name).sort(), [...expected].sort());
}

export async function benchmarkDirect(f: Fixture, mode: Mode, { warmup, measured }: Repeats) {
  const registration = definition(mode, 'direct');
  await viewRows(f.db, registration, ORDER.aggregateId);
  const service = await f.open([registration]);
  const expected = gates(mode);
  await startup(f, service, ['views']);
  const samples: Sample[] = [];
  for (let n = 0; n < warmup + measured; n += 1) {
    const message = wire(n, 'bump');
    samples.push(await receive(f, message, n === 0 ? expected.firstDirect : expected.direct));
    if (n === 0) await receive(f, message, expected.duplicate);
  }
  assert.equal(await count(f.db, registration), warmup + measured);
  assert.equal(await marker(f.db, registration, ORDER.aggregateId), warmup + measured - 1);
  const [, history] = mode;
  if (history) {
    const receipts = await f.db.collection<Row>('changes').find({}, majority).sort({ commitSequence: 1 }).toArray();
    assert.equal(receipts.length, warmup + measured);
    for (const [index, receipt] of receipts.entries()) {
      const { previousRevision, revision, transitions } = receipt.targets[0];
      assert.equal(previousRevision, index + 1);
      assert.equal(revision, index + 2);
      assert.equal(transitions.length, 1);
      assert.equal(transitions[0].changeType, 'update');
      assert.deepEqual(transitions[0].patch, [{ op: 'replace', path: '/count', value: index + 1 }]);
    }
  }
  await finish(f, service, ['views', ...(mode[0] === 'own_record' ? ['engine'] : []), ...(history ? ['changes'] : [])]);
  return summary(samples.slice(warmup));
}

export async function benchmarkSingleRoute(f: Fixture, mode: Mode, { warmup, measured }: Repeats) {
  const registration = definition(mode, 'plain');
  await viewRows(f.db, registration, 'A');
  const service = await f.open([registration]);
  const expected = gates(mode);
  await startup(f, service, ['views']);
  await receive(f, wire(0, 'attach', { target: 'A' }, true), [epochFence, ...expected.attach(0)]);
  assert.deepEqual(await members(f.db, registration), ['A']);
  const samples: Sample[] = [];
  for (let n = 0; n < warmup + measured; n++) {
    samples.push(await receive(f, wire(n, 'bump'), expected.singleRoute));
  }
  assert.deepEqual(await members(f.db, registration), ['A']);
  assert.equal(await marker(f.db, registration, 'A'), warmup + measured - 1);
  assert.equal(await count(f.db, registration, 'A'), warmup + measured);
  if (mode[1]) assert.equal(await f.db.collection('changes').countDocuments({}), warmup + measured + 1);
  await finish(f, service, ['views', 'engine', ...(mode[1] ? ['changes'] : [])]);
  return summary(samples.slice(warmup));
}

export async function benchmarkPlain(f: Fixture, mode: Mode, { warmup, measured }: Repeats) {
  const registration = definition(mode, 'plain');
  await viewRows(f.db, registration, 'A', 'B');
  const service = await f.open([registration]);
  const expected = gates(mode);
  await startup(f, service, ['views']);
  const sampleSets: Record<'add' | 'route' | 'removeAll' | 'empty', Sample[]> = { add: [], route: [], removeAll: [], empty: [] };
  for (let n = 0; n < warmup + measured; n += 1) {
    await receive(f, wire(n * 2, 'attach', { target: 'A' }, true), n === 0 ? [epochFence, ...expected.attach(0)] : expected.attach(0));
    sampleSets.add.push(await receive(f, wire(n * 2 + 1, 'attach', { target: 'B' }, true), expected.attach(1)));
    assert.deepEqual(await members(f.db, registration), ['A', 'B']);
    sampleSets.route.push(await receive(f, wire(n * 3, 'bump'), expected.plainRoute));
    sampleSets.removeAll.push(await receive(f, wire(n * 3 + 1, 'clear'), expected.removeAll));
    sampleSets.empty.push(await receive(f, wire(n * 3 + 2, 'bump'), expected.empty));
  }
  assert.deepEqual(await members(f.db, registration), []);
  for (const id of ['A', 'B']) {
    assert.equal(await marker(f.db, registration, id), (warmup + measured) * 3 - 2);
    assert.equal(await count(f.db, registration, id), 2 * (warmup + measured));
  }
  if (mode[1]) assert.equal(await f.db.collection('changes').countDocuments({}), 4 * (warmup + measured));
  await finish(f, service, ['views', 'engine', ...(mode[1] ? ['changes'] : [])]);
  return Object.fromEntries(Object.entries(sampleSets).map(([name, samples]) => [name, summary(samples.slice(warmup))]));
}

export async function benchmarkSailing(f: Fixture, mode: Mode, { warmup, measured }: Repeats) {
  const registration = definition(mode, 'many');
  await viewRows(f.db, registration, 'A', 'B', 'C', 'D');
  await f.db.collection<Row>('engine').insertOne({ _id: keys(registration).member, kind: 'members', targetDocumentIds: ['A', 'B'] });
  const service = await f.open([registration]);
  const expected = gates(mode);
  await startup(f, service, ['engine', 'views']);
  const samples: [Sample[], Sample[]] = [[], []];
  const changed: Sample[] = [];
  for (let n = 0; n < warmup + measured; n += 1) {
    for (const [index, targets] of [
      ['C', 'A', 'A'],
      ['B', 'A']
    ].entries()) {
      const sequence = n * 2 + index;
      const message = wire(sequence, 'amended', { targets });
      const commands = sequence === 0 ? [epochFence, ...expected.sailing] : expected.sailing;
      samples[index]!.push(await receive(f, message, commands));
      assert.deepEqual(await members(f.db, registration), index === 0 ? ['A', 'C'] : ['A', 'B']);
      if (index === 0) changed.push(await changedRecipients(f, mode, n, message));
      if (sequence === 1) await receive(f, message, expected.duplicateSailing);
    }
  }
  const turns = warmup + measured;
  for (const id of ['A', 'B', 'C', 'D']) {
    assert.equal(await count(f.db, registration, id), id === 'D' ? turns : turns * 2);
    assert.equal(await marker(f.db, registration, id), id === 'D' ? turns * 2 - 2 : turns * 2 - 1);
  }
  if (mode[1]) assert.equal(await f.db.collection('changes').countDocuments({}), turns * 4);
  await finish(f, service, ['views', 'engine', ...(mode[1] ? ['changes'] : [])]);
  return {
    toAC: summary(samples[0].slice(warmup)),
    toAB: summary(samples[1].slice(warmup)),
    changedRecipients: summary(changed.slice(warmup))
  };
}

async function changedRecipients(f: Fixture, mode: Mode, n: number, message: ReturnType<typeof wire>) {
  const registration = definition(mode, 'many');
  const expected = gates(mode);
  const changes = f.db.collection<Row>('changes');
  const original = mode[1] ? await changes.findOne({ commitId: message.id }, majority) : null;
  // Attachment reads existing members A and C for consistency; both are not loaded as views for the primary event.
  await receive(f, wire(n, 'attach', { target: 'D' }, true), expected.attach(2));
  assert.deepEqual(await members(f.db, registration), ['A', 'C', 'D']);
  const changed = await receive(f, message, expected.newRecipient);
  if (n === 0) await receive(f, message, expected.duplicateSailing);
  assert.deepEqual(await members(f.db, registration), ['A', 'C']);
  if (mode[1]) {
    assert(original);
    const newer = await changes.find({ commitId: message.id, _id: { $ne: original._id } }, majority).toArray();
    assert.equal(newer.length, 1);
    assert.deepEqual(await changes.findOne({ _id: original._id }, majority), original);
    assert.deepEqual(
      original.targets.map((target: { targetDocumentId: string }) => target.targetDocumentId),
      ['A', 'B', 'C']
    );
    assert.deepEqual(newer[0]!.targets[0].transitions[0].patch, [
      { op: 'replace', path: '/count', value: n + 1 },
      ...(n === 0 ? [{ op: 'add', path: '/attached', value: false }] : [])
    ]);
    assert.equal(newer[0]!.targets[0].targetDocumentId, 'D');
  }
  return changed;
}
