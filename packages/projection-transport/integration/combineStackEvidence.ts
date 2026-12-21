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
const accepted = indexed.accepted as Record<string, unknown>;
assert.equal(writer.mongoServer, mongo);
assert.match(String(indexed.mongoImage), /@sha256:[a-f0-9]{64}$/);
assert.equal(writer.multiEventCount, 2);
assert.equal(writer.slicedQueryObserved, true);
assert.equal(index.unique, true);
assert.deepEqual(index.key, { streamId: 1, commitSequence: 1 });
assert.equal(query.hint, index.name);
assert.match(JSON.stringify(query.winningPlan), /"IXSCAN"/);
const traces = writer.changeRecordingAdmissionTrace;
assert(Array.isArray(traces));
assert.deepEqual(
  traces.map(({ queueId, matches, trace }) => [queueId, matches, Array.isArray(trace) && trace.length > 0]),
  [
    ['bound_disabled', false, false],
    ['bound_enabled', false, false],
    ['wrong_collection', false, false],
    ['matching_enabled', true, true],
    ['matching_disabled', true, true]
  ]
);
assert.equal(indexed.reducedRegistryRejected, true);
assert.deepEqual(indexed.joined, { covered: 7, recoveredGap: 4, coverageReconciled: true, approvalChangeRejected: true });
assert.deepEqual(indexed.direct, { covered: 2 });
assert.deepEqual(accepted.boundaries, {
  empty: -1,
  zero: 0,
  noneCount: 4,
  restartedThrough: 3,
  mixed: { inlineCount: 5, noTargetSequence: 3, links: 2, observedHighWatermark: 3 }
});
assert.deepEqual(accepted.history, { birthRejected: true, gapStatus: 'incomplete', missingB: true });
assert.deepEqual(accepted.joined, {
  name: 'B3-joined-manual-seed',
  queueId: `${accepted.databaseName}.joined_manual`,
  baseline: 3,
  missingSeedRejected: true,
  noCoverageOrOwnRecordOnRejection: true,
  newLinkAndProgressEmptyBeforeSeed: true,
  scopedRowsAfterSeed: 1,
  manuallySeededLink: ['joined-own', 'v1', 'Customer', 'customer-17'].join('\u0000'),
  targetDocumentId: 'Joined:one',
  targetCount: 13,
  v2Revision: 1,
  ownRecordSequence: 4,
  coveredSequence: 4,
  restartReplayDeduplicated: true
});
assert.equal(memberships.mongo, mongo);
assert.equal(memberships.memoryAndMongoMemberships, 'passed');
assert.deepEqual(memberships.gap, {
  name: 'set-gap-attach',
  index: 'sourceRange',
  receipts: [1, 2],
  covered: 2,
  views: [2, 2, 1],
  membershipRevision: 2,
  targets: ['A', 'B', 'C']
});
assert.equal(initialization.mongo, mongo);
assert.equal(initialization.memoryAndMongoInitialization, 'passed');
assert.deepEqual(initialization.seed, { name: 'native-seeded-attach', index: 'sourceRange', providerReads: 1, covered: 2, total: 37, receipts: [1, 2] });
assert.deepEqual(initialization.retry, { name: 'seed-retry', providerReads: 2, rolledBack: true, replayDidNotReseed: true, covered: 2 });
const bindings = ['two-joined-definition-bindings', 'mixed-definition-bindings'];
assert.deepEqual(
  initialization.bindings,
  bindings.map((name) => ({
    name,
    prefixDeduplicated: true,
    covered: 1,
    nativeDelta: true,
    portsReadyBeforeAdmission: true
  }))
);

const scenarios = [
  'writer-range',
  'change-recording-admission',
  'reduced-registry',
  'joined-coverage',
  'direct-coverage',
  'accepted-boundaries',
  'invalid-birth',
  'retained-gap',
  'missing-B',
  'B3-joined-manual-seed',
  'set-gap-attach',
  'native-seeded-attach',
  'seed-retry',
  ...bindings
];
await writeFile(
  required('REDEMEINE_EVIDENCE_PATH'),
  JSON.stringify({ gitSha, mongo, scenarios, scenarioCount: scenarios.length, indexed, memberships, initialization, logicalCleanupVerified: true }),
  { flag: 'wx' }
);
