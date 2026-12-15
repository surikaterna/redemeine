import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { JoinSeedPosition, JoinSeedProvenance } from '@redemeine/projection';
import { type ProjectionJsonObject, projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import type { MongoClient } from 'mongodb';
import { openGreenfieldProjectionService } from '../../src/greenfield';
import { failCommand } from './brokerFaults';
import { awaitEvidence, type Fixture, type Mode, majority, marker, members, ORDER, ORDER_SOURCE, type Row, SAIL_SOURCE, wire } from './fixture';
import { seedRegistration } from './seedRegistration';

type Kind = 'snapshot' | 'projection';

async function ack(f: Fixture, message?: ReturnType<typeof wire>, redelivered = false) {
  if (message) await f.publish(message);
  const result = await awaitEvidence(() => f.trace.settled.shift(), 'seeded delivery ACK');
  assert.equal(result.event.kind, 'ack');
  assert.equal(result.timing.redelivered, redelivered);
  return f.trace.drain();
}

function attachAndDelta(targets: string[]) {
  const message = wire(1, 'amend', { targets });
  const body = JSON.parse(message.body.toString());
  body.events.push({ ...body.events[0], id: randomUUID(), version: 2, type: 'delta', payload: {} });
  return { ...message, body: Buffer.from(JSON.stringify(body)) };
}

function setup(f: Fixture, mode: Mode, kind: Kind) {
  const producer = f.db.collection<{ _id: string; value: number; position: JoinSeedPosition }>(`producer_${kind}`);
  const position: JoinSeedPosition = kind === 'snapshot' ? { kind: 'throughCommit', streamId: ORDER_SOURCE, commitSequence: 1 } : { kind: 'unknown' };
  let reads = 0;
  let observed = 0;
  const registration = seedRegistration(mode, kind, async () => {
    observed = f.trace.commands.size;
    const last = [...f.trace.commands.values()].at(-1);
    assert(last?.end && 'reply' in last.end && last.start.commandName === 'find');
    assert.equal(last.start.command.readConcern.level, 'majority');
    assert(last.start.command.readConcern.afterClusterTime);
    assert.equal(last.start.command.autocommit, undefined);
    reads++;
    // Independent producer-side read with a distinct Mongo client/session from the projection owner.
    return producer.findOne({ _id: ORDER.aggregateId }, majority);
  });
  const memberRow = () => f.db.collection<Row>('engine').findOne({ kind: 'members' }, majority);
  return {
    open: (mongoUri = f.options.mongoUri) => openGreenfieldProjectionService({ ...f.options, mongoUri, definitions: [registration] }),
    install: (value: number) => producer.replaceOne({ _id: ORDER.aggregateId }, { value, position }, { upsert: true }),
    reads: () => reads,
    observed: () => observed,
    view: (id: string) => f.db.collection<Row>('views').findOne({ _id: id }, majority),
    targets: () => members(f.db, registration),
    sequence: (id: string) => marker(f.db, registration, id),
    proofs: async () => (await memberRow())?.seeds as { targetDocumentId: string; provenance: JoinSeedProvenance }[] | undefined,
    history: () => f.db.collection<Row>('changes').find({}, majority).toArray()
  };
}

export async function seededTurns(f: Fixture, mode: Mode, kind: Kind) {
  const s = setup(f, mode, kind);
  await s.install(50);
  const service = await s.open();
  await service.start();
  try {
    await ack(f, wire(0, 'delta')); // no recipient
    await ack(f, wire(0, 'amend', { targets: ['D'], cancel: true }));
    assert.equal(s.reads(), 0);
    await firstAttach(f, s, kind);
    await seededMembershipEdits(f, s, kind);
    await seededHistory(f, s, mode);
  } finally {
    await service.shutdown();
  }
}

export async function seededReattach(f: Fixture, mode: Mode, control: 'same-turn' | 'plain' | 'separate') {
  const s = setup(f, mode, 'snapshot');
  await s.install(50);
  const service = await s.open();
  await service.start();
  try {
    const first = wire(0, 'cross', { targets: ['A'] }, true);
    const next = { targets: ['A'], reattach: true, plain: control === 'plain' };
    if (control === 'separate') {
      await ack(f, first);
      await s.install(60);
      const message = wire(1, 'cross', next, true);
      const writes = (await ack(f, message)).filter(({ start }) => start.command.update === 'views');
      assert.equal(writes.length, 1);
      const [{ q, u }] = writes[0]!.start.command.updates;
      assert.equal(q._id, 'A');
      assert.equal(q.revision, 1);
      assert.equal(u.$set['state.count'], 60, 'Seeded amendment must retain authenticated field edits.');
      assert.equal(Object.hasOwn(u.$set, 'state'), false);
      const replay = await ack(f, message);
      assert(replay.every(({ start }) => start.commandName === 'find'));
    } else {
      const commit = JSON.parse(first.body.toString());
      commit.events.push({ ...commit.events[0], id: randomUUID(), version: 1, payload: next });
      await ack(f, { ...first, body: Buffer.from(JSON.stringify(commit)) });
    }
    const typed = control !== 'plain';
    const proof = (await s.proofs())?.[0];
    assert.deepEqual(await s.targets(), ['A']);
    assert.deepEqual(proof?.provenance.position, typed ? { kind: 'throughCommit', streamId: ORDER_SOURCE, commitSequence: 1 } : undefined);
    assert.equal(proof?.targetDocumentId, typed ? 'A' : undefined);
    const history = (await s.history()).sort((a, b) => a.commitSequence - b.commitSequence);
    assert.deepEqual(
      history.flatMap(({ targets }) => targets[0].transitions.map((event: Row) => event.joinSeeds?.length ?? 0)),
      mode[1] ? [1, Number(typed)] : []
    );
    await ack(f, wire(1, 'delta')); // Next source event is at the durable proof's inclusive boundary.
    const state = (await s.view('A'))?.state;
    assert.equal(state.count, control === 'separate' ? 60 : typed ? 50 : 51);
    assert.deepEqual(state.steps.slice(-2), [typed ? 'covered' : 'plain', 'hook']);
    assert.equal(await s.sequence('A'), 1);
    assert.equal(s.reads(), control === 'separate' ? 2 : 1);
    if (control === 'separate') await retainedEdge(f, s, mode);
  } finally {
    await service.shutdown();
  }
}

async function retainedEdge(f: Fixture, s: ReturnType<typeof setup>, [placement, history]: Mode) {
  const proofs = await s.proofs();
  const before = await s.view('A');
  assert(before);
  for (const [sequence, type] of [
    [2, 'retained'],
    [3, 'noop']
  ] as const) {
    const message = wire(sequence, type, { targets: ['A'] }, true);
    const commands = await ack(f, message);
    const writes = commands.filter(({ start }) => start.command.update === 'views');
    assert.equal(writes.length, 1);
    const [{ q, u }] = writes[0]!.start.command.updates;
    const revision: number = before.revision + sequence - 1;
    assert.deepEqual(q, { _id: 'A', revision: revision - 1, incarnation: before.incarnation });
    const fields = type === 'retained' ? { 'state.count': 61 } : {};
    const marker = placement === 'in_document' ? { [`sourceProgress.${projectionUuidToBase64Url22(SAIL_SOURCE)}`]: sequence } : {};
    assert.deepEqual(u, { $set: { ...fields, ...marker, revision } });
    const replay = await ack(f, message);
    assert(replay.length && replay.every(({ start }) => start.commandName === 'find'));
    assert.equal(s.reads(), 2);
    assert.deepEqual(await s.proofs(), proofs);
    assert.deepEqual((await s.view('A'))?.state, { ...before.state, count: 61 });
    const receipts = (await s.history()).filter((row) => row.sourceId === SAIL_SOURCE && row.commitSequence === sequence);
    assert.equal(receipts.length, Number(history));
    if (history) {
      const [transition] = receipts[0]!.targets[0].transitions;
      assert.equal(transition.joinSeeds, undefined);
      assert.deepEqual(transition.patch, type === 'retained' ? [{ op: 'replace', path: '/count', value: 61 }] : []);
    }
  }
}

async function firstAttach(f: Fixture, s: ReturnType<typeof setup>, kind: Kind) {
  const message = attachAndDelta(['A', 'B']);
  const commands = await ack(f, message);
  assert.equal(s.reads(), 1, 'One detached provider input shared across two edges.');
  const before = commands.slice(0, s.observed());
  const after = commands.slice(s.observed(), 2 * s.observed());
  const observation = ({ start: { command } }: (typeof commands)[number]) => {
    assert.equal(command.readConcern.level, 'majority');
    assert(command.readConcern.afterClusterTime);
    assert.equal(command.autocommit, undefined);
    return [command.find, command.filter, command.lsid];
  };
  assert.deepEqual(after.map(observation), before.map(observation), 'Re-observe membership, targets and markers after detached seed work.');
  const proven = kind === 'snapshot';
  for (const id of ['A', 'B']) {
    const state = (await s.view(id))?.state;
    assert.deepEqual(state, {
      id,
      count: proven ? 50 : 51,
      steps: ['handler', `seed:${proven ? 'covered' : 'unknown'}`, 'hook', proven ? 'covered' : 'unknown', 'hook']
    });
    assert.equal(await s.sequence(id), 1);
  }
  assert.deepEqual(await s.targets(), ['A', 'B']);
  assert.deepEqual(
    (await s.proofs())?.map(({ targetDocumentId }) => targetDocumentId),
    ['A', 'B']
  );
  const duplicate = await ack(f, message);
  assert(duplicate.every(({ start }) => start.commandName === 'find'));
  assert.equal(s.reads(), 1);
}

async function seededMembershipEdits(f: Fixture, s: ReturnType<typeof setup>, kind: Kind) {
  await s.install(90);
  await ack(f, wire(2, 'amend', { targets: ['A', 'C'] }));
  assert.deepEqual(await s.targets(), ['A', 'C']);
  assert.equal(s.reads(), 2);
  assert.equal((await s.view('A'))?.state.count, kind === 'snapshot' ? 50 : 51);
  assert.equal((await s.view('C'))?.state.count, 90);
  assert.deepEqual((await s.view('C'))?.state.steps, ['handler', `seed:${kind === 'snapshot' ? 'uncovered' : 'unknown'}`, 'hook']);
  await ack(f, wire(3, 'amend', { targets: ['A', 'C'], reattach: true, plain: true }));
  assert.deepEqual(await s.targets(), ['A', 'C']);
  assert.equal(await s.proofs(), undefined, 'Proof removal must write even if target IDs do not change.');
  const delta = wire(4, 'delta');
  await ack(f, delta);
  await ack(f, wire(0, 'plain', { targets: ['E'] }, true));
  await ack(f, delta);
  assert.equal((await s.view('E'))?.state.count, 1);
  assert.equal((await s.view('C'))?.state.count, 91);
  assert.equal(s.reads(), 2, 'Plain attach, retained recipients, and replay for a new plain target never read a seed.');
  await ack(f, wire(5, 'amend', { targets: ['A', 'C', 'E'], reattach: true }));
  assert.equal(s.reads(), 3);
  assert.deepEqual(await s.targets(), ['A', 'C', 'E']);
  assert.equal((await s.proofs())?.length, 3);
}

async function seededHistory(f: Fixture, s: ReturnType<typeof setup>, mode: Mode) {
  for (const [sequence, type, targets] of [
    [1, 'noop', ['D']],
    [2, 'noop', ['N']],
    [3, 'cross', ['X']]
  ] as const) {
    await ack(f, wire(sequence, type, { targets: [...targets] } satisfies ProjectionJsonObject, true));
  }
  assert.equal(s.reads(), 6);
  assert.deepEqual((await s.view('X'))?.state.steps, ['handler', 'seed:differentSource', 'hook']);
  if (!mode[1]) return assert.deepEqual(await s.history(), []);
  const history = await s.history();
  const forTarget = (id: string, type: 'noop' | 'create') =>
    history
      .flatMap(({ targets }) => targets)
      .find(({ targetDocumentId, transitions }) => targetDocumentId === id && transitions[0].changeType === type && transitions[0].joinSeeds);
  assert(forTarget('X', 'create'));
  assert(forTarget('N', 'create'), 'No-op initializer on new view keeps its proof on create promotion.');
  assert(forTarget('D', 'noop'), 'No-op initializer on existing view records provenance without a patch.');
  const initialized = history.find(({ sourceId, commitSequence }) => sourceId === ORDER_SOURCE && commitSequence === 1);
  assert.equal(initialized?.targets.length, 2);
  for (const { transitions } of initialized?.targets ?? []) {
    assert.equal(transitions[0].joinSeeds.length, 1);
    assert.equal(transitions[1].joinSeeds, undefined);
  }
}

export async function seededRollback(f: Fixture, mode: Mode, control: MongoClient) {
  const s = setup(f, mode, 'snapshot');
  const service = await s.open(`${f.options.mongoUri}&appName=greenfield-seed-rollback`);
  try {
    await service.start();
    await f.publish(wire(1, 'amend', { targets: ['A', 'B'] }));
    await awaitEvidence(() => service.paused, 'Missing producer seed pauses without ACK.');
    await assertRollback(f, s);
    await service.stop();
    await s.install(55);
    const failure = {
      appName: 'greenfield-seed-rollback',
      namespace: `${f.db.databaseName}.${mode[1] ? 'changes' : 'engine'}`,
      failCommands: [mode[1] ? 'insert' : 'update'],
      errorCode: 112
    };
    await failCommand(control, 'alwaysOn', failure);
    try {
      await service.resumeDelivery();
      await service.start();
      await awaitEvidence(() => service.paused, 'Transaction body fails before any success ACK.');
      await assertRollback(f, s);
      assert([...f.trace.commands.values()].some(({ end }) => end && 'failure' in end));
      await service.stop();
    } finally {
      await failCommand(control, 'off');
    }
    await s.install(73);
    await service.resumeDelivery();
    await service.start();
    await ack(f, undefined, true);
    assert.deepEqual(await s.targets(), ['A', 'B']);
    assert.equal((await s.view('A'))?.state.count, 73);
    assert.equal(await s.sequence('B'), 1);
    assert.equal((await s.history()).length, Number(mode[1]));
  } finally {
    await service.shutdown();
  }
}

async function assertRollback(f: Fixture, s: ReturnType<typeof setup>) {
  assert.equal(f.trace.settled.length, 0);
  assert.equal(await s.view('A'), null);
  assert.equal(await s.view('B'), null);
  assert.deepEqual(await s.targets(), []);
  assert.equal(await f.db.collection('engine').countDocuments({}), 0);
  assert.deepEqual(await s.history(), []);
}
