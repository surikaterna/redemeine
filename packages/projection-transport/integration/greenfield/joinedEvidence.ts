import assert from 'node:assert/strict';
import type { Document } from 'mongodb';
import type { GreenfieldProjectionRegistration } from '../../src/greenfield';
import type { State } from '../joinSeedFixture';
import { type Fixture, keys, majority, ORDER_SOURCE, type Row } from './fixture';

type Registration = GreenfieldProjectionRegistration<State>;
type Pair = readonly [Registration, Registration];

export async function snapshot(f: Fixture, definitions: Pair, ids: string[]) {
  const rows = (name: string) => f.db.collection<Row>(name).find({}, majority).sort({ commitSequence: 1 }).toArray();
  const engine = await rows('engine');
  const read = async (definition: Registration) => {
    const scope = keys(definition);
    const views = await rows(definition.viewCollection);
    const history = await rows(definition.projectionChanges!);
    const member = engine.find((row) => row._id === scope.member);
    const cursor = engine.find((row) => row._id === scope.cursor('A'));
    assert.equal(views.length, history.length ? 1 : 0);
    history.forEach((row, i) => {
      assert.equal(row.projectionName, definition.definition.name);
      assert.equal(row.projectionGeneration, definition.generation);
      assert.equal(row.sourceId, ORDER_SOURCE);
      assert.equal(row.commitId, ids[i]);
      assert.equal(row.commitSequence, i);
      assert.equal(row.targets.length, 1);
      const [target] = row.targets;
      assert.equal(target.targetDocumentId, 'A');
      assert.equal(target.revision, i + 1);
      assert.equal(target.transitions.length, 1);
      const [transition] = target.transitions;
      assert.equal(transition.changeType, i ? 'update' : 'create');
      assert.deepEqual(transition.joinSeeds, i ? undefined : member?.seeds?.map((seed: Document) => seed.provenance));
    });
    return { view: views[0], history, member, cursor };
  };
  const p = await read(definitions[0]);
  const q = await read(definitions[1]);
  assert.equal(engine.length, q.view ? 4 : 2);
  return { p, q };
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>;

export function durable({ view, history, member, cursor }: Snapshot['p']) {
  if (!view) {
    assert.deepEqual([member, cursor, history], [undefined, undefined, []]);
    return null;
  }
  assert.equal(view._id, 'A');
  assert.equal(typeof view.incarnation, 'string');
  assert(view.incarnation);
  assert.equal(member?.kind, 'members');
  assert.equal(cursor?.kind, 'cursor');
  return {
    revision: view.revision,
    total: view.state.total,
    sequence: cursor.sequence,
    members: member.targetDocumentIds,
    seeds: member.seeds ?? [],
    initialization: history.flatMap((row) => row.targets[0].transitions[0].joinSeeds ?? []),
    history: history.map((row) => row.commitSequence)
  };
}

function operation(command: Document, name: string, definitions: Pair, state: Snapshot) {
  const collection = command[name];
  if (name === 'commitTransaction') {
    assert.equal(command.writeConcern.w, 'majority');
    assert.equal(command.writeConcern.j, true);
    return 'commit:majority+j';
  }
  if (name === 'find' && command.filter._id === '__greenfield_causal_epoch__') {
    assert.equal(collection, 'engine');
    assert.equal(command.readConcern.level, 'linearizable');
    return 'epoch';
  }
  for (const [i, definition] of definitions.entries()) {
    const scope = keys(definition);
    const label = i ? 'Q' : 'P';
    const current = i ? state.q : state.p;
    if (collection === 'engine') {
      const id = name === 'find' ? command.filter._id : command.updates[0].q._id;
      if (id !== scope.member && id !== scope.cursor('A')) continue;
      if (name === 'find') return `${label}.${id === scope.member ? 'member' : 'cursor'}`;
      assert.equal(name, 'update');
      const items = command.updates as Document[];
      const expected = current.cursor?.sequence === 0 ? [current.cursor, current.member] : [current.cursor];
      assert.deepEqual(
        items.map((item) => item.q),
        expected.map((row) => ({ _id: row?._id }))
      );
      assert.deepEqual(
        items.map((item) => item.u),
        expected
      );
      return `${label}.engine:${items.length}`;
    }
    if (collection === definition.projectionChanges) {
      assert.equal(name, 'insert');
      assert.deepEqual(command.documents, [current.history.at(-1)]);
      return `${label}.history`;
    }
    if (collection === definition.viewCollection) return `${label}.${viewOperation(name, command, current.view)}`;
  }
  assert.fail(`Unexpected ${name} on ${collection}`);
}

function viewOperation(name: string, command: Document, view?: Row) {
  if (name === 'find') {
    assert.deepEqual(command.filter, { _id: 'A' });
    return 'read';
  }
  if (name === 'insert') {
    assert.deepEqual(command.documents, [view]);
    return 'insert';
  }
  assert.equal(name, 'update');
  assert.equal(command.updates.length, 1);
  const [{ q, u, upsert }] = command.updates;
  assert.deepEqual(q, { _id: 'A', revision: 1, incarnation: view?.incarnation });
  assert.equal(upsert, false);
  const fields = view?.state.effects.length ? { 'state.effects': view.state.effects } : {};
  assert.deepEqual(u, { $set: { revision: 2, 'state.total': view?.state.total, ...fields } });
  return `guarded:${Object.keys(u.$set).sort().join(',')}`;
}

function transactionStep(name: string, command: Document, reply: Document, transaction?: unknown[]) {
  assert.equal(command.autocommit, false);
  assert(command.lsid && command.txnNumber !== undefined);
  const identity = [command.lsid, command.txnNumber];
  if (command.startTransaction) {
    assert.equal(command.readConcern.level, 'snapshot');
    assert.equal(transaction, undefined);
    transaction = identity;
  }
  assert.deepEqual(identity, transaction);
  if (name === 'commitTransaction') return undefined;
  assert(reply.n > 0);
  assert.equal(reply.n, (command.documents ?? command.updates).length);
  if (name === 'update' && !command.updates[0].upsert) assert.equal(reply.nModified, 1);
  return identity;
}

export function commands(f: Fixture, definitions: Pair, state: Snapshot, begin: number, before: number) {
  let transaction: unknown[] | undefined;
  const order = f.trace.drain().map(({ start, at, end, finishedAt }) => {
    assert(end && 'reply' in end && finishedAt !== undefined && begin <= at && at < finishedAt);
    begin = finishedAt;
    const { commandName: name, command, databaseName } = start;
    const reply = end.reply as Document;
    assert.equal(databaseName, name === 'commitTransaction' ? 'admin' : f.db.databaseName);
    assert.equal(reply.ok, 1);
    assert.equal(reply.writeErrors, undefined);
    assert.equal(reply.writeConcernError, undefined);
    if (name === 'find') {
      assert.equal(transaction, undefined);
      assert.equal(command.autocommit, undefined);
      if (command.filter._id !== '__greenfield_causal_epoch__') assert.equal(command.readConcern.level, 'majority');
    } else transaction = transactionStep(name, command, reply, transaction);
    return operation(command, name, definitions, state);
  });
  assert.equal(transaction, undefined);
  assert(order.length);
  return { order, completedBeforeBoundary: begin < before };
}
