import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createProjection } from '@redemeine/projection';
import { projectionGreenfieldMemberKey } from '@redemeine/projection-runtime-core';
import { BSON, type MongoClient } from 'mongodb';
import type { GreenfieldProjectionService } from '../../src/greenfield';
import { failCommand } from './brokerFaults';
import { awaitEvidence, type Fixture, majority, marker, members, type Mode, ORDER, type Row, SAIL, type State, wire, wireFrom } from './fixture';

const port = { aggregateType: 'Port', aggregateId: 'P', initialState: {}, pure: { eventProjectors: { bump: () => undefined, leave: () => undefined } } };
const vessel = { aggregateType: 'Vessel', initialState: {}, pure: { eventProjectors: { report: () => undefined } } };
const order = { ...ORDER, initialState: {}, pure: { eventProjectors: { clear: () => undefined, move: () => undefined } } };
type Assignment = { from?: string; to?: string; order?: boolean; port?: boolean };
const sailing = { ...SAIL, initialState: {}, pure: { eventProjectors: { assign: (_draft: object, _event: { payload: Assignment }) => undefined } } };
const scope = { projectionName: 'views', projectionGeneration: 'v1' };
const memberKey = (aggregateType: string, aggregateId: string) => projectionGreenfieldMemberKey(scope, { aggregateType, aggregateId });
const removalApp = 'greenfield-owner-removal-rollback';

function registration([strategy, history]: Mode) {
  const definition = createProjection('views', (id): State => ({ id, count: 0 }))
    .from(sailing, {
      assign(_draft, { payload }, context) {
        if (payload.from) context.unsubscribeFrom(vessel, payload.from);
        if (payload.to) context.subscribeTo(vessel, payload.to);
        if (payload.order) context.subscribeTo(order, ORDER.aggregateId);
        if (payload.port) context.subscribeTo(port, port.aggregateId);
      }
    })
    .identity(({ payload }) => payload.target as string)
    .join(vessel, {
      report(draft) {
        draft.count++;
      }
    })
    .join(port, {
      bump(draft) {
        draft.count++;
      },
      leave(_draft, _event, context) {
        context.unsubscribeFrom(port, port.aggregateId);
      }
    })
    .join(order, {
      clear(_draft, _event, context) {
        context.unsubscribeFrom(port, port.aggregateId);
      },
      move(draft, event, context) {
        if (draft.id === 'B') context.subscribeTo(order, event.aggregateId);
        else context.unsubscribeFrom(order, event.aggregateId);
      }
    })
    .joinRight(order, { clear: () => 'X', move: () => ['B', 'B'] })
    .deduplication({ strategy })
    .build();
  return { generation: 'v1', viewCollection: 'views', definition, ...(history && { projectionChanges: 'changes' }) };
}

async function ack(f: Fixture, message?: ReturnType<typeof wire>, redelivered = false) {
  if (message) await f.publish(message);
  const { event, timing } = await awaitEvidence(() => f.trace.settled.shift(), 'target-owned membership ACK');
  assert.equal(event.kind, 'ack');
  assert.equal(timing.redelivered, redelivered);
  // Capture asserts all commands have finished and precede the basic.ack call.
  return f.trace.sample(f.db.databaseName, timing);
}

export async function mixedTargetRoutes(f: Fixture, mode: Mode) {
  const reg = registration(mode);
  const service = await f.open([reg]);
  const view = (id: string) => f.db.collection<Row>('views').findOne({ _id: id }, majority);
  const vesselMembers = async (id: string) => (await f.db.collection<Row>('engine').findOne({ _id: memberKey('Vessel', id) }, majority))?.targetDocumentIds;
  try {
    await service.start();
    await ack(f, wire(0, 'assign', { target: 'A', to: 'V1', order: true }, true));
    const movement = wire(0, 'move');
    await ack(f, movement);
    assert.deepEqual(await members(f.db, reg), ['B']);
    assert.equal((await view('B'))?.revision, 1);
    assert.equal(await marker(f.db, reg, 'B'), 0);
    assert.equal(await marker(f.db, reg, 'A'), 0);
    await ack(f, wire(1, 'assign', { target: 'B', to: 'V1' }, true));
    assert.deepEqual(await vesselMembers('V1'), ['A', 'B']);
    await ack(f, wireFrom({ aggregateType: 'Vessel', aggregateId: 'V1' }, randomUUID(), 0, 'report'));
    for (const id of ['A', 'B']) assert.equal((await view(id))?.state.count, 1);
    await ack(f, wire(2, 'assign', { target: 'A', from: 'V1', to: 'V2' }, true));
    assert.deepEqual(await vesselMembers('V1'), ['B']);
    assert.deepEqual(await vesselMembers('V2'), ['A']);
    await ack(f, wire(3, 'assign', { target: 'D', order: true }, true));
    await ack(f, movement);
    assert.deepEqual(await members(f.db, reg), ['B']);
    assert.equal(await marker(f.db, reg, 'D'), 0);
    if (mode[1]) {
      const receipts = await f.db.collection('changes').find({ commitId: movement.id }, majority).toArray();
      assert.deepEqual(receipts.map(({ targets }) => targets.map(({ targetDocumentId }: { targetDocumentId: string }) => targetDocumentId)).sort(), [
        ['A', 'B'],
        ['D']
      ]);
    }
  } finally {
    await service.shutdown();
  }
}

export async function p2AndOwnerRollback(f: Fixture, mode: Mode, control: MongoClient) {
  const reg = registration(mode);
  const portSource = randomUUID();
  const service = await f.open([reg], { mongoUri: `${f.options.mongoUri}&appName=${removalApp}` });
  const engine = f.db.collection<Row>('engine');
  const row = () => engine.findOne({ _id: memberKey('Port', 'P') }, majority);
  const view = (id: string) => f.db.collection<Row>('views').findOne({ _id: id }, majority);
  try {
    await service.start();
    await ack(f, wire(0, 'assign', { target: 'C', port: true }, true));
    const noop = await ack(f, wire(0, 'clear'));
    assert(noop.commands.every(({ writeItems }) => writeItems === 0));
    assert.equal(await view('X'), null);
    assert.equal(await marker(f.db, reg, 'X'), undefined);
    assert.deepEqual((await row())?.targetDocumentIds, ['C']);
    await ack(f, wireFrom(port, portSource, 0, 'bump'));
    assert.equal((await view('C'))?.state.count, 1);
    await rollbackRemoval(f, service, control, mode[1], wireFrom(port, portSource, 1, 'leave'));
    await assertOwnerRemoval(f);
    assert.equal(await row(), null);
    assert.equal((await view('C'))?.revision, 3);
    assert.equal(await f.db.collection('changes').countDocuments({}, majority), mode[1] ? 3 : 0);
    await ack(f, wireFrom(port, portSource, 2, 'bump'));
    assert.equal((await view('C'))?.state.count, 1);
  } finally {
    await service.shutdown();
  }
}

async function rollbackRemoval(f: Fixture, service: GreenfieldProjectionService, control: MongoClient, history: boolean, message: ReturnType<typeof wire>) {
  const inspect = async () => ({
    views: await f.db.collection('views').find({}, majority).toArray(),
    engine: await f.db.collection('engine').find({}, majority).sort({ _id: 1 }).toArray(),
    history: await f.db.collection('changes').find({}, majority).sort({ _id: 1 }).toArray()
  });
  const before = await inspect();
  await failCommand(control, 'alwaysOn', {
    appName: removalApp,
    namespace: `${f.db.databaseName}.${history ? 'changes' : 'engine'}`,
    failCommands: [history ? 'insert' : 'delete'],
    errorCode: 112
  });
  try {
    await f.publish(message);
    await awaitEvidence(() => service.paused, 'owner removal transaction body failure');
    assert.equal(service.paused?.kind, 'retry_exhausted');
    assert.deepEqual(f.trace.settled, []);
    assert([...f.trace.commands.values()].some(({ start, end }) => start.command.update === 'views' && end && 'reply' in end));
    assert.deepEqual(await inspect(), before);
    await service.stop();
  } finally {
    await failCommand(control, 'off');
  }
  f.trace.drain();
  await service.resumeDelivery();
  await service.start();
}

async function assertOwnerRemoval(f: Fixture) {
  const { event, timing } = await awaitEvidence(() => f.trace.settled.shift(), 'successful owner removal redelivery');
  assert.equal(event.kind, 'ack');
  assert(timing.redelivered);
  const captures = [...f.trace.commands.values()];
  const body = captures.findIndex(({ start }) => start.command.update === 'views');
  assert(body >= 0);
  const transaction = captures.slice(body).map(({ start }) => start.command);
  const identity = (command: (typeof transaction)[number]) => BSON.serialize({ lsid: command.lsid, txnNumber: command.txnNumber });
  for (const command of transaction) assert.deepEqual(identity(command), identity(transaction[0]!));
  assert(transaction.some(({ delete: collection }) => collection === 'engine'));
  const commit = transaction.at(-1)!;
  assert.equal(commit.commitTransaction, 1);
  assert.equal(commit.writeConcern.w, 'majority');
  assert.equal(commit.writeConcern.j, true);
  f.trace.sample(f.db.databaseName, timing);
}
