import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

async function load(path: string, sha: string): Promise<Record<string, unknown>> {
  const record = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  if (record.gitSha !== sha || record.logicalCleanupVerified !== true) {
    throw new Error('Real-stack suite has mismatched SHA or unverified logical cleanup.');
  }
  return record;
}

const gitSha = required('REDEMEINE_GIT_SHA');
const indexed = await load(required('REDEMEINE_INDEXED_EVIDENCE_PATH'), gitSha);
const memberships = await load(required('REDEMEINE_MEMBERSHIP_EVIDENCE_PATH'), gitSha);
const initialization = await load(required('REDEMEINE_JOIN_INITIALIZATION_EVIDENCE_PATH'), gitSha);
const mongo = required('REDEMEINE_EXPECTED_MONGO_VERSION');
const writer = indexed.writer as Record<string, unknown>;
const index = writer.index as Record<string, unknown>;
const query = writer.query as Record<string, unknown>;
assert.equal(writer.mongoServer, mongo);
assert.match(String(indexed.mongoImage), /@sha256:[a-f0-9]{64}$/);
assert.equal(writer.multiEventCount, 2);
assert.equal(writer.slicedQueryObserved, true);
assert.equal(index.unique, true);
assert.deepEqual(index.key, { streamId: 1, commitSequence: 1 });
assert.equal(query.hint, index.name);
assert.match(JSON.stringify(query.winningPlan), /"IXSCAN"/);
assert.deepEqual(writer.eventCounts, [2, 1]);
assert.deepEqual(indexed.history, {
  gapStatus: 'incomplete',
  seed: { manuallySeededLink: ['joined-own', 'v1', 'Customer', 'customer-17'].join('\0'), sequences: [4, 5] }
});
assert.equal(memberships.mongo, mongo);
assert.deepEqual(memberships.fenceBudgets, ['mongo']);
assert.equal(memberships.rollback, true);
assert.equal(memberships.snapshotCollation, true);
assert.equal(memberships.invalidRowsAndRetry, true);
assert.equal(memberships.candidateAbsences, true);
assert.equal(initialization.mongo, mongo);
assert.deepEqual(initialization.seedStorage, ['history', 'ownership', 'metadata', 'envelopes']);
assert.equal(initialization.committedAfterRollback, 0);

const scenarios = [
  'writer-range',
  'retained-gap',
  'joined-manual-seed',
  'membership-fence-budgets',
  'membership-rollback',
  'candidate-absences',
  'snapshot-collation',
  'invalid-membership-and-retry',
  'seed-storage-boundaries',
  'seed-storage-rollback'
];
await writeFile(
  required('REDEMEINE_EVIDENCE_PATH'),
  JSON.stringify({ gitSha, mongo, scenarios, scenarioCount: scenarios.length, indexed, memberships, initialization, logicalCleanupVerified: true }),
  { flag: 'wx' }
);
