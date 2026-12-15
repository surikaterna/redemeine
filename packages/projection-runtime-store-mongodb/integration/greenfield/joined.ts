import assert from 'node:assert/strict';
import { type ProjectionGreenfieldHistoryReceipt, projectionUuidToBase64Url22, replayProjectionChangeTransition } from '@redemeine/projection-runtime-core';
import type { ProjectionCommitDispatch } from '../../../projection-worker-core/src';
import type { CommandStartedEvent, Db, MongoClient } from 'mongodb';
import { definition, durable, fixture, majorityCommit, order, orderSource, type Placement, port, requireTrace, sail, sailSource, sameOperation, turn } from './fixture';

type Fixture = ReturnType<typeof fixture>;
type Process = ProjectionCommitDispatch['process'];
const targets = { targets: ['C', 'A', 'A'] };

function many(placement: Placement, visits: string[]) {
  return {
    ...definition(placement, false),
    joinStreams: [{ aggregate: order, handlers: {
      amended(draft, event, context) {
        assert(draft);
        const id = draft.id as string;
        visits.push(id);
        draft.count++;
        const selected = event.payload.targets as string[];
        draft.attached = selected.includes(id);
        const edit = draft.attached ? context.subscribeTo : context.unsubscribeFrom;
        edit(order, order.aggregateId);
      }
    }, candidateSelectors: { amended: (event) => event.payload.targets as string[] } }]
  } satisfies Parameters<Fixture['dispatch']>[0];
}

function readTrace(placement: Placement): string[] {
  return ['find:engine', 'find:views', ...(placement === 'own_record' ? ['find:engine'] : []), 'commitTransaction:admin'];
}

function joinedTraces(commands: readonly CommandStartedEvent[], placement: Placement, history: boolean, count: number) {
  const reads = readTrace(placement);
  requireTrace(commands, [...reads, 'update:views', 'update:engine', ...(history ? ['insert:changes'] : []), 'commitTransaction:admin']);
  const readCommit = commands[reads.length - 1]!;
  const writeCommit = commands.at(-1)!;
  assert.equal(commands[0]!.command.readConcern.level, 'snapshot');
  for (const command of commands.slice(0, reads.length - 1)) sameOperation(command, readCommit);
  for (const command of commands.slice(reads.length, -1)) sameOperation(command, writeCommit);
  majorityCommit(readCommit);
  majorityCommit(writeCommit);
  assert.equal(commands[reads.length]!.command.updates.length, count);
  if (placement === 'in_document') {
    const key = `sourceProgress.${projectionUuidToBase64Url22(orderSource)}`;
    for (const item of commands[reads.length]!.command.updates) assert.ok(Object.hasOwn(item.u.$set, key));
  }
  const engine = commands[reads.length + 1]!.command.updates;
  assert.equal(engine.filter((item: { u: { kind: string } }) => item.u.kind === 'members').length, 1);
  assert.equal(engine.filter((item: { u: { kind: string } }) => item.u.kind === 'cursor').length, placement === 'own_record' ? count : 0);
  if (history) assert.equal(commands.at(-2)!.command.documents.length, 1);
}

async function assertSailingState(f: Fixture, members: readonly string[], revisions: number, marks: number) {
  assert.deepEqual(await f.members(), members);
  for (const id of ['A', 'B', 'C']) {
    assert.equal((await f.state(id))?.state.count, revisions - 1);
    assert.equal((await f.state(id))?.revision, revisions);
    assert.equal(await f.marker(id), marks);
  }
}

async function changedReplay(f: Fixture, process: Process, first: ReturnType<typeof turn>, history: boolean, placement: Placement) {
  const original = await f.changes.findOne({ commitId: first.commitId }, durable);
  assert.equal((await process(turn(0, sail, sailSource, ['attach', { target: 'D', order: true }]))).status, 'completed');
  assert.deepEqual(await f.members(), ['A', 'C', 'D']);
  assert.equal(await f.marker('D'), undefined);
  f.commands.length = 0;
  assert.equal((await process(first)).status, 'completed');
  joinedTraces(f.commands, placement, history, 1);
  assert.equal((await f.state('D'))?.state.count, 1);
  assert.equal(await f.marker('D'), 11);
  await assertSailingState(f, ['A', 'C'], 2, 11);
  const receipts = await f.changes.find({ commitId: first.commitId }, durable).toArray();
  assert.equal(receipts.length, history ? 2 : 0);
  if (original) {
    assert.deepEqual(receipts.find((row) => row._id === original._id), original);
    const newReceipt = receipts.find((row) => row._id !== original._id)!;
    assert.notEqual(newReceipt.applicationId, original.applicationId);
    assert.equal(newReceipt.commitSequence, 11);
    assert.deepEqual(newReceipt.targets.map((target: { targetDocumentId: string }) => target.targetDocumentId), ['D']);
  }
  f.commands.length = 0;
  assert.equal((await process(first)).status, 'completed');
  requireTrace(f.commands, readTrace(placement));
}

export async function sailingCases(client: MongoClient, db: Db, placement: Placement, history: boolean, changed: boolean) {
  const f = fixture(client, db, placement, history, false);
  const visits: string[] = [];
  const dispatch = f.dispatch({
    ...many(placement, visits), initialState: () => { throw new Error('D must not be loaded as a candidate.'); }
  });
  await f.views.insertMany(['A', 'B', 'C', 'D'].map((_id) => ({ _id, state: { id: _id, count: 0 }, revision: 1, incarnation: _id })));
  await f.seedMembers(['A', 'B']);
  const first = turn(11, order, orderSource, ['amended', targets]);
  f.commands.length = 0;
  assert.equal((await dispatch.process(first)).status, 'completed');
  joinedTraces(f.commands, placement, history, 3);
  assert(!JSON.stringify(f.commands[1]!.command.filter).includes('"D"'));
  await assertSailingState(f, ['A', 'C'], 2, 11);
  const firstReceipt = await f.changes.findOne<ProjectionGreenfieldHistoryReceipt>({ commitId: first.commitId }, durable);
  if (history) await assertInitialReceipt(firstReceipt, f);
  if (changed) {
    await changedReplay(f, dispatch.process, first, history, placement);
    assert.deepEqual(visits, ['A', 'B', 'C', 'D']);
  } else {
    await secondSailingTurn(f, dispatch.process, placement, history);
    assert.deepEqual(visits, ['A', 'B', 'C', 'A', 'B', 'C']);
    assert.equal(await f.marker('D'), undefined);
  }
  const allowed = await db.listCollections().toArray();
  assert.deepEqual(allowed.map((row) => row.name).sort(), [...(history ? ['changes'] : []), 'engine', 'views']);
  await f.close();
}

async function assertInitialReceipt(receipt: ProjectionGreenfieldHistoryReceipt | null, f: Fixture) {
  assert(receipt);
  assert.deepEqual(receipt.targets.map((entry) => entry.targetDocumentId), ['A', 'B', 'C']);
  for (const { targetDocumentId: id, previousRevision, revision, transitions } of receipt.targets) {
    assert.equal(previousRevision, 1);
    assert.equal(revision, 2);
    assert.equal(transitions.length, 1);
    const state = replayProjectionChangeTransition({ id, count: 0 }, transitions[0]!);
    assert.deepEqual(state, (await f.state(id))?.state);
  }
}

async function secondSailingTurn(f: Fixture, process: Process, placement: Placement, history: boolean) {
  const second = turn(12, order, orderSource, ['amended', { targets: ['B', 'A'] }]);
  f.commands.length = 0;
  assert.equal((await process(second)).status, 'completed');
  joinedTraces(f.commands, placement, history, 3);
  await assertSailingState(f, ['A', 'B'], 3, 12);
  f.commands.length = 0;
  assert.equal((await process(second)).status, 'completed');
  requireTrace(f.commands, readTrace(placement));
}

export async function bindingCases(client: MongoClient, db: Db, placement: Placement, history: boolean) {
  const f = fixture(client, db, placement, history, false);
  const { process } = f.dispatch({
    ...definition(placement, false),
    joinStreams: [
      { aggregate: order, handlers: {
        noop(_draft, event, context) {
          if (event.payload.attach) context.subscribeTo(order, event.aggregateId);
        }
      }, candidateSelectors: { noop: (event) => event.payload.targets as string[] | undefined } },
      { aggregate: port, handlers: { clear(_draft, _event, context) { context.unsubscribeFrom(port, port.aggregateId); } } }
    ]
  });
  await f.seed('A', 'B', 'C');
  await f.seedMembers(['A']);
  await f.seedMembers(['C'], port);
  assert.equal((await process(turn(0, sail, sailSource,
    ['attach', { target: 'B', order: true, port: true }], ['attach', { target: 'C', order: true }]))).status, 'completed');
  assert.deepEqual(await f.members(), ['A', 'B', 'C']);
  assert.deepEqual(await f.members(port), ['B', 'C']);
  assert.equal((await process(turn(1, sail, sailSource,
    ['detach', { target: 'B', order: true }], ['detach', { target: 'A', port: true }]))).status, 'completed');
  assert.deepEqual(await f.members(), ['A', 'C']);
  assert.deepEqual(await f.members(port), ['B', 'C']);
  assert.equal((await process(turn(0, port, orderSource, ['clear']))).status, 'completed');
  assert.deepEqual(await f.members(port), []);
  await emptyOrNoop(f, process, history);
  await invalidDanglingRow(f, process);
  await f.close();
}

async function invalidDanglingRow(f: Fixture, process: Process) {
  await f.seedMembers(['A', 'Missing'], port);
  f.commands.length = 0;
  assert.equal((await process(turn(1, port, orderSource, ['clear']))).status, 'terminal');
  assert(!f.commands.some(({ commandName }) => ['insert', 'update', 'delete'].includes(commandName)));
  assert.deepEqual(await f.members(port), ['A', 'Missing']);
}

async function emptyOrNoop(f: Fixture, process: Process, history: boolean) {
  f.commands.length = 0;
  assert.equal((await process(turn(1, port, orderSource, ['clear']))).status, 'completed');
  requireTrace(f.commands, ['find:engine', 'commitTransaction:admin']);
  f.commands.length = 0;
  assert.equal((await process(turn(1, port, orderSource, ['unhandled']))).status, 'completed');
  requireTrace(f.commands, []);
  const noMembers = { ...order, aggregateId: 'without-members' };
  const noop = turn(0, noMembers, orderSource, ['noop', { targets: ['X', 'X', 'A'] }]);
  assert.equal((await process(noop)).status, 'completed');
  assert.equal(await f.state('X'), null);
  assert.equal(await f.marker('X'), undefined);
  assert.equal(await f.marker('A'), 0);
  if (history) {
    const receipt = await f.changes.findOne({ commitId: noop.commitId }, durable);
    assert.equal(receipt?.targets.length, 1);
    assert.equal(receipt?.targets[0].targetDocumentId, 'A');
    assert.equal(receipt?.targets[0].transitions[0].changeType, 'noop');
    assert.deepEqual(receipt?.targets[0].transitions[0].patch, []);
  }
  const attach = turn(1, noMembers, orderSource, ['noop', { targets: ['X'], attach: true }]);
  assert.equal((await process(attach)).status, 'completed');
  assert.deepEqual((await f.state('X'))?.state, { count: 0 });
  assert.deepEqual(await f.members(noMembers), ['X']);
  assert.equal(await f.marker('X'), 1);
  if (history) {
    const receipt = await f.changes.findOne({ commitId: attach.commitId }, durable);
    assert.equal(receipt?.targets[0].transitions[0].changeType, 'create');
  }
}

export async function atomicFailure(client: MongoClient, db: Db, placement: Placement, history: boolean) {
  const f = fixture(client, db, placement, history, false);
  const { process } = f.dispatch(many(placement, []));
  await f.views.insertMany(['A', 'B', 'C'].map((_id) => ({ _id, state: { id: _id, count: 0 }, revision: 1, incarnation: _id })));
  await f.seedMembers(['A', 'B']);
  if (history) await db.createCollection('changes');
  const collection = history ? 'changes' : 'engine';
  await db.command({ collMod: collection, validator: { _id: { $exists: false } } });
  const first = turn(11, order, orderSource, ['amended', targets]);
  f.commands.length = 0;
  const failed = await process(first);
  assert.equal(failed.status, 'terminal', JSON.stringify(failed));
  requireTrace(f.commands, [
    ...readTrace(placement), 'update:views', 'update:engine', ...(history ? ['insert:changes'] : []), 'abortTransaction:admin'
  ]);
  assert.deepEqual(await f.members(), ['A', 'B']);
  for (const id of ['A', 'B', 'C']) {
    assert.equal((await f.state(id))?.revision, 1);
    assert.equal(await f.marker(id), undefined);
  }
  assert.equal(await f.changes.countDocuments(), 0);
  await db.command({ collMod: collection, validator: {} });
  f.commands.length = 0;
  assert.equal((await process(first)).status, 'completed');
  joinedTraces(f.commands, placement, history, 3);
  await assertSailingState(f, ['A', 'C'], 2, 11);
  await f.close();
}
