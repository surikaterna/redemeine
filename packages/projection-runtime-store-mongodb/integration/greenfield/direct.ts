import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type ProjectionGreenfieldCommitPlan, projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import type { Db, MongoClient } from 'mongodb';
import { definition, fixture, majorityCommit, order, orderSource, placements, requireTrace, sameOperation, turn } from './fixture';

export async function directCases(client: MongoClient, db: Db, placement: (typeof placements)[number][0], history: boolean) {
  const f = fixture(client, db, placement, history, true);
  requireTrace(f.commands, [], 'startup is local collection registration, not a probe');
  const visits: string[] = [];
  const { process } = f.dispatch(definition(placement, true, (id) => visits.push(id)));
  await f.seed(order.aggregateId);
  const before = (await f.state(order.aggregateId))!;
  const first = turn(0, order, orderSource, ['bump']);
  const inline = placement === 'in_document';
  f.commands.length = 0;
  assert.equal((await process(first)).status, 'completed');
  requireTrace(f.commands, [
    'find:views',
    ...(!inline ? ['find:engine', 'commitTransaction:admin'] : []),
    'update:views',
    ...(!inline ? ['update:engine'] : []),
    ...(history ? ['insert:changes'] : []),
    ...(!inline || history ? ['commitTransaction:admin'] : [])
  ]);
  const [find] = f.commands;
  const update = f.commands.find((item) => item.commandName === 'update')!;
  const command = update.command;
  assert.equal(find!.command.readConcern.level, inline ? 'majority' : 'snapshot');
  assert.deepEqual(command.updates[0].q, { _id: order.aggregateId, revision: 1, incarnation: before.incarnation });
  assert.equal(command.updates[0].upsert, false);
  assert.equal(command.updates[0].u.$set['state.count'], 1);
  assert(!Object.hasOwn(command.updates[0].u.$set, 'state'));
  assert.equal(command.updates.length, 1);
  if (inline && !history) {
    assert.equal(command.writeConcern.w, 'majority');
    assert.equal(command.writeConcern.j, true);
    assert.equal(command.autocommit, undefined);
    assert(command.lsid && command.txnNumber !== undefined);
    assert.deepEqual(
      (await db.listCollections().toArray()).map((row) => row.name),
      ['views']
    );
  } else {
    const commit = f.commands.at(-1)!;
    majorityCommit(commit);
    sameOperation(update, commit);
  }
  assert.equal(await f.marker(order.aggregateId), 0);
  assert.equal((await f.state(order.aggregateId))?.revision, 2);
  const receipts = await f.changes.find().toArray();
  assert.equal(receipts.length, Number(history));
  if (history) assert.deepEqual(receipts[0]!.targets[0].transitions[0].patch, [{ op: 'replace', path: '/count', value: 1 }]);

  f.commands.length = 0;
  assert.equal((await process(first)).status, 'completed');
  requireTrace(f.commands, ['find:views', ...(!inline ? ['find:engine', 'commitTransaction:admin'] : [])]);
  assert(f.commands[0]!.command.readConcern.afterClusterTime, 'replay snapshot is causally after acknowledged write');
  assert.deepEqual(visits, [order.aggregateId]);
  await portableCases(f, process);
  if (inline && !history) {
    await conflicts(f, first);
    assert.equal((await process(turn(4, order, orderSource, ['bump']))).status, 'completed');
    assert.equal(await f.marker(order.aggregateId), 4);
  }
  await f.close();
}

async function portableCases(f: ReturnType<typeof fixture>, process: ReturnType<ReturnType<typeof fixture>['dispatch']>['process']) {
  assert.equal((await process(turn(1, order, orderSource, ['bson']))).status, 'completed');
  const otherSource = randomUUID();
  assert.equal((await process(turn(0, order, otherSource, ['bump']))).status, 'completed');
  assert.equal(await f.marker(order.aggregateId), 1);
  assert.equal(await f.marker(order.aggregateId, otherSource), 0);
  assert.deepEqual((await f.state(order.aggregateId))?.state, {
    count: 2,
    values: [{ 'a.b': 4, $ref: 'not-a-DBRef', 'a/b~c': '😀' }, null, Number.MAX_SAFE_INTEGER]
  });
  f.commands.length = 0;
  assert.equal((await process(turn(2, order, orderSource, ['invalid']))).status, 'terminal');
  assert(!f.commands.some(({ commandName }) => ['insert', 'update', 'delete'].includes(commandName)));
  assert.equal(await f.marker(order.aggregateId), 1);
  await f.views.insertOne({ _id: 'null', state: null, revision: 1, incarnation: randomUUID() });
  f.commands.length = 0;
  assert.equal((await process(turn(Number.MAX_SAFE_INTEGER, order, orderSource, ['bump', { target: 'null' }]))).status, 'completed');
  const update = f.commands.find(({ commandName }) => commandName === 'update')!.command.updates[0].u;
  assert.deepEqual(Object.keys(update), ['$set']);
  assert(Object.keys(update.$set).every((key) => key !== 'state' && !key.startsWith('state.')));
  assert.equal((await f.state('null'))?.state, null);
  assert.equal(await f.marker('null'), Number.MAX_SAFE_INTEGER);
}

async function conflicts(f: ReturnType<typeof fixture>, source: ReturnType<typeof turn>) {
  const base = {
    projectionName: 'sailing_overview',
    projectionGeneration: 'v1',
    applicationId: randomUUID(),
    sourceId: source.streamId,
    commitId: source.commitId,
    commitSequence: 4,
    progressPlacement: 'in_document',
    sourceProgressKey: projectionUuidToBase64Url22(source.streamId),
    members: []
  } as const;
  for (const field of ['revision', 'incarnation'] as const) {
    const expected = await f.store.loadProjectionSourceCommitSnapshot(
      {
        ...base,
        targetDocumentIds: [order.aggregateId],
        routedMemberships: []
      },
      async ({ targets }) => targets.get(order.aggregateId)!.version
    );
    const plan: ProjectionGreenfieldCommitPlan = {
      ...base,
      views: [
        {
          targetDocumentId: order.aggregateId,
          expectedVersion: expected,
          nextVersion: { ...expected, revision: expected.revision + 1 },
          state: { count: 999 }
        }
      ]
    };
    // Break the CAS on exactly one component after a valid snapshot. Test-only side writer.
    await f.views.updateOne(
      { _id: order.aggregateId },
      {
        $set: {
          [field]: field === 'revision' ? expected.revision + 1 : randomUUID()
        }
      }
    );
    const before = await f.state(order.aggregateId);
    f.commands.length = 0;
    assert.equal((await f.store.commitProjectionSourceCommit(plan)).status, 'retryable');
    requireTrace(f.commands, ['update:views']);
    assert.deepEqual(await f.state(order.aggregateId), before);
  }
}
