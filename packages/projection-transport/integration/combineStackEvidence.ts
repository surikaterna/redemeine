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

const sha = required('REDEMEINE_GIT_SHA');
const old = await load(required('REDEMEINE_OLD_EVIDENCE_PATH'), sha);
const accepted = await load(required('REDEMEINE_ACCEPTED_EVIDENCE_PATH'), sha);
const memberships = await load(required('REDEMEINE_MEMBERSHIP_EVIDENCE_PATH'), sha);
const initialization = await load(required('REDEMEINE_JOIN_INITIALIZATION_EVIDENCE_PATH'), sha);
const expectedMongoVersion = required('REDEMEINE_EXPECTED_MONGO_VERSION');
const originalMongo = (old.versions as Record<string, unknown> | undefined)?.mongoServer;
const acceptedMongo = (accepted.versions as Record<string, unknown> | undefined)?.mongo;
if (originalMongo !== expectedMongoVersion || acceptedMongo !== expectedMongoVersion) {
  throw new Error(`Expected MongoDB ${expectedMongoVersion}; original reported ${originalMongo}, accepted reported ${acceptedMongo}.`);
}
const oldScenarios = ['normal-seq0', 'before-save', 'after-p', 'after-all', 'after-coverage',
  'gap-catchup', 'reconnect-redelivery', 'terminal-poison', 'durable-retry', 'reduced-registry',
  'unknown-source-retry', 'joined-rabbit-default-and-recovery', 'direct-rabbit-default', 'joined-rabbit-indexed-mismatch',
  'direct-rabbit-indexed-mismatch'];
const acceptedScenarios = ['empty-B=-1', 'unnotified-seq0', 'B0-H0', 'unnotified-seq1', 'none-redelivery',
  'B1-bootstrap', 'restart-unnotified', 'missing-queue', 'incompatible-topology', 'invalid-birth',
  'retained-gap', 'missing-B', 'B3-joined-manual-seed'];
const poison = old.poison as Record<string, unknown> | undefined;
const unknown = poison?.unknownSource as Record<string, unknown> | undefined;
const trusted = old.trusted as Record<string, unknown> | undefined;
const direct = old.direct as Record<string, unknown> | undefined;
const joined = accepted.joined as Record<string, unknown> | undefined;
const set = memberships.rabbit as Record<string, unknown> | undefined;
if (memberships.mongo !== expectedMongoVersion || memberships.memoryAndMongoMemberships !== 'passed'
  || set?.name !== 'rabbit-set-gap-attach' || set.covered !== 2 || set.index !== 'sourceRange' || set.acknowledgements !== 1
  || set.membershipRevision !== 2 || JSON.stringify(set.receipts) !== '[1,2]' || JSON.stringify(set.targets) !== '["A","B","C"]') {
  throw new Error('Real join-membership or set-mode broker evidence is missing.');
}
for (const mode of [trusted, direct]) {
  if (mode?.warmSourceCommands !== 0 || mode.warmProbeChanged !== false || mode.indexedMismatchRejected !== true
    || mode.indexedMismatchRedelivered !== true) {
    throw new Error('Default Rabbit delivery or explicit indexed mismatch evidence is missing.');
  }
}
if (trusted?.covered !== 7
  || trusted.recoveredGap !== 4 || trusted.polled !== 6 || trusted.coverageReconciled !== true
  || trusted.brokerRedelivered !== true || trusted.approvalChangeRejected !== true) {
  throw new Error('Trusted Rabbit delivery and recovery evidence is missing.');
}
const seed = initialization.rabbit as Record<string, unknown> | undefined;
const trustedSeed = initialization.trustedRabbit as Record<string, unknown> | undefined;
if (initialization.mongo !== expectedMongoVersion || initialization.memoryAndMongoInitialization !== 'passed'
  || seed?.name !== 'rabbit-native-seeded-attach' || seed.index !== 'sourceRange' || seed.providerReads !== 1
  || seed.acknowledgements !== 1 || seed.covered !== 2 || seed.total !== 37 || JSON.stringify(seed.receipts) !== '[1,2]') {
  throw new Error('Real join-initialization evidence is missing.');
}
if (trustedSeed?.name !== 'rabbit-trusted-seeded-attach' || trustedSeed.covered !== 2 || trustedSeed.providerReads !== 2
  || trustedSeed.sourceCommands !== 0 || trustedSeed.failedSeedUnacknowledged !== true || trustedSeed.rolledBack !== true
  || trustedSeed.brokerRedelivered !== true || trustedSeed.replayDidNotReseed !== true) {
  throw new Error('Trusted Rabbit seeded attach and redelivery evidence is missing.');
}
const multi = initialization.multiDefinitionRabbit as Record<string, unknown>[];
const multiNames = ['rabbit-two-joined-definition-bindings', 'rabbit-mixed-definition-bindings'];
if (!Array.isArray(multi) || multi.length !== multiNames.length || multi.some((row, i) =>
  row.name !== multiNames[i] || row.covered !== 1 || row.prefixDeduplicated !== true || row.ackAfterAll !== true
  || row.brokerRedelivered !== true || row.nativeDelta !== true || row.portsReadyBeforeAdmission !== true)) {
  throw new Error('Multi-definition Rabbit binding, retry or coverage evidence is missing.');
}
if (!Array.isArray(old.crashes) || old.crashes.length !== 4 || !poison || unknown?.rejected !== true || old.gap === undefined
  || old.reducedRegistryRejected !== true || accepted.gapStatus !== 'incomplete'
  || accepted.missingRejected !== true || accepted.incompatibleRejected !== true
  || accepted.birthRejected !== true || accepted.missingBoundaryRejected !== true
  || joined?.name !== 'B3-joined-manual-seed' || joined.baseline !== 3
  || joined.queueId !== `${accepted.databaseName}.joined_manual`
  || !Array.isArray(accepted.queues) || !accepted.queues.includes(joined.queueId)
  || joined.manuallySeededLink !== ['joined-own', 'v1', 'Customer', 'customer-17'].join('\u0000')
  || joined.targetDocumentId !== 'Joined:one'
  || joined.rejectedBeforeQueueCheckBootstrapConsume !== true || joined.noCoverageOrOwnRecordOnRejection !== true
  || joined.newLinkAndProgressEmptyBeforeSeed !== true || joined.scopedRowsAfterSeed !== 1
  || joined.targetCount !== 13 || joined.v2Revision !== 1 || joined.ownRecordSequence !== 4
  || joined.coveredSequence !== 4 || joined.acknowledgements !== 2
  || joined.restartRedeliveryDeduplicated !== true) {
  throw new Error('One of the original or accepted-baseline scenarios is missing.');
}
const membershipScenarios = [set.name];
const initializationScenarios = [seed.name, trustedSeed.name, ...multiNames];
await writeFile(required('REDEMEINE_EVIDENCE_PATH'), JSON.stringify({ gitSha: sha,
  oldScenarios, acceptedScenarios, membershipScenarios, initializationScenarios,
  scenarioCount: oldScenarios.length + acceptedScenarios.length + membershipScenarios.length + initializationScenarios.length,
  old, accepted, memberships, initialization, logicalCleanupVerified: true }), { flag: 'wx' });
