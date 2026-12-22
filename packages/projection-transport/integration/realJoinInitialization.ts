import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { orderId, turn } from './joinMembershipFixture';
import { evidence } from './joinSeedFixture';
import { qualify, type JoinedFixture } from './realJoinedStore';

const streamId = randomUUID();
const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId, commitSequence: 0 });
const commit = turn(streamId, 0, orderId, [['assign', { to: 'a', amount: 25 }]]);
let valid = false;
let reads = 0;

async function empty(f: JoinedFixture) {
  for (const collection of [f.engine, f.views, f.changes]) assert.equal(await collection.countDocuments(), 0);
}

async function seed(f: JoinedFixture) {
  f.commands.length = 0;
  assert.equal((await f.process(commit)).status, 'terminal');
  assert.equal(reads, 1);
  f.noMutations();
  await empty(f);
  valid = true;
  await f.db.createCollection('changes', { validator: { _id: { $exists: false } } });
  f.commands.length = 0;
  assert.equal((await f.process(commit)).status, 'terminal');
  assert(f.commands.some(({ command }) => command.insert === 'changes'));
  assert(f.commands.some(({ commandName }) => commandName === 'abortTransaction'));
  await empty(f);
  await f.db.command({ collMod: 'changes', validator: {} });
  assert.equal((await f.process(commit)).status, 'completed');
  assert.equal((await f.views.findOne({ _id: 'a' }))?.state.total, 25);
  assert.deepEqual((await f.engine.findOne({ kind: 'members' }))?.seeds, [{ targetDocumentId: 'a', provenance: proof }]);
  assert.equal((await f.engine.findOne({ kind: 'cursor' }))?.sequence, 0);
  assert.deepEqual((await f.changes.findOne({ commitId: commit.commitId }))?.targets[0].transitions[0].joinSeeds, [proof]);
}

await qualify(
  async () => {
    reads++;
    return { state: { booking: { total: 25 } }, provenance: valid ? proof : { ...proof, aggregateId: 'wrong' } };
  },
  seed,
  process.env.REDEMEINE_JOIN_INITIALIZATION_EVIDENCE_PATH,
  {
    seedStorage: ['invalid-no-writes', 'membership', 'history'],
    committedAfterRollback: 0
  }
);
