import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { projectionGreenfieldMemberKey } from '@redemeine/projection-runtime-core';
import { orderId, turn } from './joinMembershipFixture';
import { generation, path } from './joinSeedFixture';
import { qualify, type JoinedFixture } from './realJoinedStore';

const _id = projectionGreenfieldMemberKey({ projectionName: 'boards', projectionGeneration: generation }, path);
const members = { _id, kind: 'members', targetDocumentIds: ['A', 'a'] };
const commit = turn(randomUUID(), 0, orderId, [['unlink']]);

async function invalidRows(f: JoinedFixture) {
  const invalid = { ...members, targetDocumentIds: ['a', 'A'] };
  await f.engine.insertOne(invalid);
  f.commands.length = 0;
  const result = await f.process(commit);
  assert.equal(result.status, 'terminal');
  assert.match(JSON.stringify(result), /Invalid Mongo membership row/);
  f.noMutations();
  assert.deepEqual(await f.engine.find().toArray(), [invalid]);
  await f.engine.replaceOne({ _id }, members);
  await f.db.admin().command({ configureFailPoint: 'failCommand', mode: { times: 1 }, data: { failCommands: ['find'], errorCode: 50 } });
  f.commands.length = 0;
  assert.equal((await f.process(commit)).status, 'retryable');
  f.noMutations();
}

async function rollback(f: JoinedFixture) {
  await f.db.createCollection('changes', { validator: { _id: { $exists: false } } });
  f.commands.length = 0;
  assert.equal((await f.process(commit)).status, 'terminal');
  const writes = f.commands.filter(({ commandName }) => commandName === 'update' || commandName === 'delete');
  for (const name of ['views', 'engine']) assert(writes.some(({ command }) => command.update === name));
  for (const { command } of writes) {
    for (const op of command.updates ?? command.deletes) assert.equal(op.collation.locale, 'simple');
  }
  assert(f.commands.some(({ command }) => command.insert === 'changes'));
  assert(f.commands.some(({ commandName }) => commandName === 'abortTransaction'));
  assert.deepEqual(await f.engine.find().toArray(), [members]);
  assert.equal(await f.views.countDocuments({ revision: 1 }), 2);
  assert.equal(await f.changes.countDocuments(), 0);
  await f.db.command({ collMod: 'changes', validator: {} });
}

function membership(collated: string) {
  return async (f: JoinedFixture) => {
    if (collated !== 'neither') await f.db.createCollection(collated, { collation: { locale: 'en', strength: 2 } });
    const targetDocumentIds = collated === 'neither' ? members.targetDocumentIds : ['A', 'B'];
    await f.views.insertMany(targetDocumentIds.map((_id) => ({ _id, state: { total: 0, effects: [] }, revision: 1, incarnation: randomUUID() })));
    if (collated === 'neither') {
      await invalidRows(f);
      await rollback(f);
    } else await f.engine.insertOne({ ...members, targetDocumentIds });
    f.commands.length = 0;
    assert.equal((await f.process(commit)).status, 'completed');
    for (const name of ['views', 'engine']) {
      const reads = f.commands.filter(({ command }) => command.find === name);
      assert(reads.length && reads.every(({ command }) => command.collation?.locale === 'simple'));
    }
    assert.equal(await f.views.countDocuments({ revision: 2 }), 2);
    assert.equal(await f.engine.countDocuments({ kind: 'members' }), 0);
    assert.equal(await f.engine.countDocuments({ kind: 'cursor', sequence: 0 }), 2);
    assert.equal(await f.changes.countDocuments(), 1);
  };
}

for (const name of ['views', 'engine']) await qualify(async () => null, membership(name));
await qualify(async () => null, membership('neither'), process.env.REDEMEINE_MEMBERSHIP_EVIDENCE_PATH, {
  rollback: true,
  snapshotCollation: true,
  invalidRowsAndRetry: true
});
