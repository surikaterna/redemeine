#!/usr/bin/env node

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const repoRoot = resolve(__dirname, '..');
const temporaryDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'redemeine-projection-consumer-')));

function run(command, argumentsList, options = {}) {
  execFileSync(command, argumentsList, { stdio: 'inherit', ...options });
}

function pack(packageDirectory) {
  run('pnpm', ['pack', '--pack-destination', temporaryDirectory], { cwd: packageDirectory });
}

function checkTypes(tsc, consumer, declaration, cwd = temporaryDirectory) {
  writeFileSync(
    join(cwd, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        skipLibCheck: false,
        types: []
      },
      files: [consumer]
    })
  );
  const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--listFiles'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit']
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stdout);
  const files = result.stdout.split(/\r?\n/).map((file) => resolve(file));
  for (const entry of [declaration].flat()) {
    assert.ok(files.includes(join(cwd, 'node_modules/@redemeine/projection/dist', entry)), `${consumer} did not load the installed ${entry}`);
  }
}

function compileAuthoringFixtures(tsc, cwd) {
  const name = 'projection-packed-authoring';
  const source = readFileSync(join(repoRoot, 'bin/fixtures', `${name}.ts`), 'utf8');
  for (const mode of ['m', 'c']) {
    const ts = `${name}.${mode}ts`;
    writeFileSync(join(cwd, ts), mode === 'm' ? source : source.replace(/import \* as (\w+) from ('[^']+');/g, 'import $1 = require($2);'));
    const suffix = mode === 'm' ? 'ts' : 'cts';
    checkTypes(tsc, ts, [`index.d.${suffix}`, `seed-contract.d.${suffix}`], cwd);
    run(process.execPath, [tsc, '-p', 'tsconfig.json', '--noEmit', 'false'], { cwd });
  }
}

function checkStandalone(tsc, projectionTarball) {
  const cwd = join(temporaryDirectory, 'public-only');
  mkdirSync(cwd);
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false', projectionTarball], { cwd });
  assert.deepEqual(readdirSync(join(cwd, 'node_modules/@redemeine')), ['projection']);
  compileAuthoringFixtures(tsc, cwd);
  run(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
    import { verifyStandalone } from './projection-packed-authoring.mjs';
    import cjs from './projection-packed-authoring.cjs';
    verifyStandalone();
    cjs.verifyStandalone();
  `
    ],
    { cwd }
  );
}

const retiredRuntimeValues = [
  'DEFAULT_PROJECTION_POISON_CLASSIFICATION_MODEL',
  'classifyProjectionEnvelopeCandidate',
  'evaluateCutoverReadiness',
  'transitionToCutover',
  'transitionToRollback',
  'PROJECTION_DEDUPE_KEY_VERSION',
  'encodeProjectionDedupeKey',
  'decodeProjectionDedupeKey',
  'evaluateProjectionDedupeRetention'
];

const retiredRuntimeTypes = [
  ...retiredRuntimeValues,
  ...`IngressPriority ResumeToken EnvelopeMetadata IngressEnvelope RoutingKey RouterFanoutEnvelope RouterDecision
    PoisonClass PoisonHandlingAction PoisonClassificationModel PoisonClassifier EnvelopeValidationCandidate
    EnvelopeValidValidationResult EnvelopePoisonValidationResult EnvelopeValidationResult EnvelopeValidator
    ShardLeaseTransitionReason ShardOwnerIdentity ShardLeaseIdentity ShardLeaseStatus ShardLeaseTimeline
    ShardCheckpointLeaseState ShardLeaseClaimRequest ShardLeaseClaimed ShardLeaseClaimRejected ShardLeaseClaimResult
    ShardLeaseRenewRequest ShardLeaseRenewed ShardLeaseRenewRejected ShardLeaseRenewResult ShardCheckpointCommitRequest
    ShardCheckpointCommitted ShardCheckpointCommitRejected ShardCheckpointCommitResult ShardLeaseAssignment
    ShardLeaseRebalancePlan ShardCheckpointLeaseContract HydrationMode HydrationStatus HydrationFailure MetadataEnvelope HydrationHint
    RebuildGenerationId RebuildLifecycleStatus CutoverReadinessCriteria CutoverReadiness RebuildLifecycleState
    CutoverRequest RollbackRequest GenerationCutoverContract GenerationRollbackContract GenerationSwitchContract
    DedupeKeyVersion DedupeKey DedupeRetentionDisposition DedupeRetentionEvaluationInput`
    .split(/\s+/)
    .map((suffix) => `Projection${suffix}`),
  'ProjectionIngress',
  'ProjectionIngressAckBarrierStage',
  'ProjectionIngressReceivedLifecycleStep',
  'ProjectionIngressPublishedDurableLifecycleStep',
  'ProjectionIngressAckableLifecycleStep',
  'ProjectionIngressNackLifecycleStep',
  'ProjectionIngressAckLifecycle',
  'ProjectionIngressNackLifecycle',
  'ProjectionIngressNackCause',
  'ProjectionIngressAckDecision',
  'ProjectionIngressNackDecision',
  'ProjectionIngressDecision',
  'ProjectionIngressResultItem',
  'ProjectionIngressPushResult',
  'ProjectionIngressPushManyResult',
  'ProjectionCatchupPollingAdapter'
];

try {
  const projectionDirectory = join(repoRoot, 'packages/projection');
  const runtimeDirectory = join(repoRoot, 'packages/projection-runtime-core');
  pack(projectionDirectory);
  pack(runtimeDirectory);
  for (const name of ['projection-worker-core', 'projection-runtime-store-inmemory', 'projection-runtime-store-mongodb', 'projection-transport']) {
    pack(join(repoRoot, 'packages', name));
  }

  const tarballs = readdirSync(temporaryDirectory)
    .filter((name) => name.endsWith('.tgz'))
    .map((name) => join(temporaryDirectory, name));
  const tsc = join(runtimeDirectory, 'node_modules/typescript/bin/tsc');
  checkStandalone(
    tsc,
    tarballs.find((file) => /\/redemeine-projection-\d/.test(file))
  );
  const immerDirectory = realpathSync(join(runtimeDirectory, 'node_modules/immer'));
  const nodeTypesDirectory = realpathSync(join(repoRoot, 'node_modules/@types/node'));
  run(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--package-lock=false',
      ...tarballs,
      immerDirectory,
      nodeTypesDirectory,
      '@types/bluebird@3.5.42'
    ],
    { cwd: temporaryDirectory }
  );

  writeFileSync(join(temporaryDirectory, 'package.json'), JSON.stringify({ type: 'module' }));
  const workerDeclarations = readFileSync(join(temporaryDirectory, 'node_modules/@redemeine/projection-worker-core/dist/index.d.ts'), 'utf8');
  assert.doesNotMatch(
    workerDeclarations,
    /\b(?:createProjectionWorker\w+|ProjectionWorker\w+|ProjectionDefinitionLike|ProjectionRouteDecision|ProjectionRouteTarget|ProjectionRouterEnvelope)\b/
  );
  copyFileSync(join(repoRoot, 'bin/fixtures/projection-join-initializer.ts'), join(temporaryDirectory, 'join-initializer.mts'));
  copyFileSync(join(repoRoot, 'bin/fixtures/projection-join-initializer.cts'), join(temporaryDirectory, 'join-initializer.cts'));
  writeFileSync(
    join(temporaryDirectory, 'consumer.mts'),
    `
import {
  createProjection,
  inherit,
  type InheritExtended,
  type MirrorableAggregateSource,
  type ProjectionBuilder as PublicBuilder,
  type ProjectionCommitBuilder,
  type ProjectionCommitDefinition as PublicCommitDefinition,
  type ProjectionContext,
  type ProjectionEvent
} from '@redemeine/projection';
import {
  projectionUuidToBase64Url22,
  type ProjectionDedupeKeyEncoded,
  type ProjectionDedupeRetentionCleanupPolicy,
  type ProjectionDedupeRetentionPolicy,
  type ProjectionStoreDurableDedupeContract,
  type IEventSubscription,
  type EventStoreCatchUpReader,
  EventStoreCatchUpSubscription,
  type ProjectionGreenfieldCommitStore,
  validateProjectionQueueRegistryManifest,
  type ProjectionNoCommitProgress,
  type ProjectionCommitDefinition as RuntimeCommitDefinition,
  type ProjectionCompleteCommitRangeRequest,
  type ProjectionQueueRegistryManifest,
  type ProjectionSourceCheckpoint,
  type ProjectionSourceCommit,
  type ProjectionSourceCommitStorePort
} from '@redemeine/projection-runtime-core';
${retiredRuntimeTypes.map((name) => `// @ts-expect-error Retired runtime type\nimport type { ${name} } from '@redemeine/projection-runtime-core';`).join('\n')}
import {
  createGreenfieldProjectionCommitCoordinator, type ProjectionCommitDispatch, type ProjectionCommitDispatchOutcome,
  type ProjectionCommitCoordinatorOutcome, type ProjectionDefinitionCommitOutcome
} from '@redemeine/projection-worker-core';
import { InMemoryGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-inmemory';

const aggregate = { aggregateType: 'sample', pure: { eventProjectors: { changed: () => undefined } } };
type ReadonlyView = { readonly metadata: { readonly timestamps: readonly string[] } };
const initialView = (): ReadonlyView => ({ metadata: { timestamps: [] } });
createProjection('public-hook', initialView).hooks({
  afterEach(draft, event) { draft.metadata.timestamps.push(event.timestamp); }
});
const definition = createProjection('sample', () => ({}))
  .deduplication({ strategy: 'own_record' })
  .from(aggregate, {})
  .hooks({})
  .initialState(() => ({}))
  .identity((event) => event.aggregateId)
  .build() satisfies PublicCommitDefinition<{}>;
const joinSource = { ...aggregate, aggregateType: 'joined' };
const runtimeBuilder = createProjection('sample', () => ({}))
  .deduplication({ strategy: 'own_record' })
  .from(aggregate, {})
  .join(joinSource, { changed: () => {} })
  .joinRight(joinSource, { changed: (event) => event.aggregateId })
  .initialState(() => ({}))
  .hooks({})
  .identity((event) => event.aggregateId);
const runtimeDefinition = {
  ...runtimeBuilder.build(), reverseSubscribeStreams: [{ aggregate: { aggregateType: 'other' }, handlers: {} }]
} satisfies RuntimeCommitDefinition<{}>;
// @ts-expect-error Reverse metadata is not a public fluent method.
runtimeBuilder.reverseSubscribe({ aggregateType: 'other' }, {});
const alias = runtimeBuilder.buildCommitDefinition() satisfies RuntimeCommitDefinition<{}>;
const greenfieldDefinition = createProjection('greenfield', () => ({ visits: 0 }))
  .from(aggregate, { changed: (state) => { state.visits++; } })
  .deduplication({ strategy: 'in_document' })
  .build();
const greenfieldStore: ProjectionGreenfieldCommitStore = new InMemoryGreenfieldProjectionStore();
const greenfieldDispatch: ProjectionCommitDispatch = createGreenfieldProjectionCommitCoordinator({
  store: greenfieldStore, definitions: [{ generation: 'v1', definition }, { generation: 'v1', definition: greenfieldDefinition }]
});
void greenfieldDispatch;
// Keep the legacy exhaustive status contract additive. The lean Rabbit seam needs only status and reason.
type OldCoordinatorStatus = 'completed' | 'retryable' | 'terminal';
type OldDefinitionStatus = 'committed' | 'deduplicated' | 'conflict' | 'transient' | 'ambiguous' | 'terminal';
declare const oldCoordinator: ProjectionCommitCoordinatorOutcome;
declare const oldDefinition: ProjectionDefinitionCommitOutcome;
const oldCoordinatorStatus: OldCoordinatorStatus = oldCoordinator.status;
const oldDefinitionStatus: OldDefinitionStatus = oldDefinition.status;
declare const oldStatuses: [OldCoordinatorStatus, OldDefinitionStatus];
const statuses: [ProjectionCommitCoordinatorOutcome['status'], ProjectionDefinitionCommitOutcome['status']] =
  oldStatuses;
type RabbitOutcome = { status: 'completed' } | { status: 'retryable' | 'terminal' | 'unresolved'; reason: string };
const leanRabbitDispatch: { process(commit: ProjectionSourceCommit): Promise<RabbitOutcome> } = greenfieldDispatch;
const unresolved: ProjectionCommitDispatchOutcome = {
  status: 'unresolved', reason: 'Write outcome unknown.', processedSequences: [], definitions: []
};
void [oldCoordinatorStatus, oldDefinitionStatus, statuses, leanRabbitDispatch, unresolved];
// @ts-expect-error A public build without explicit deduplication is not commit-native.
const legacyPublic: PublicCommitDefinition<{}> = createProjection('legacy', () => ({})).from(aggregate, {}).build();
// @ts-expect-error The runtime builder has the same distinction.
const legacyRuntime: RuntimeCommitDefinition<{}> = createProjection('legacy', () => ({})).from(aggregate, {}).build();
// @ts-expect-error The compatibility alias is only typed on the explicit-dedupe stage.
createProjection('legacy', () => ({})).from(aggregate, {}).buildCommitDefinition();
type MirrorState = { count: number };
type NarrowState = { count: 0 };
type ChangedEvent = Omit<ProjectionEvent, 'payload' | 'type'> & {
  payload: { amount: number };
  type: 'changed' | 'sample.changed.event';
};
const extended: InheritExtended<MirrorState, ChangedEvent> = inherit.extend((state, event) => {
  state.count += event.payload.amount;
});
const defaultExtended: InheritExtended = inherit.extend((state: MirrorState, event: ChangedEvent) => {
  state.count += event.payload.amount;
});
const stateExtended: InheritExtended<MirrorState> = inherit.extend((state: MirrorState, event: ChangedEvent) => {
  state.count += event.payload.amount;
});
const supertypeStateExtended: InheritExtended<NarrowState> = inherit.extend((state: MirrorState, event: ChangedEvent) => {
  state.count += event.payload.amount;
});
const mirrorSource = {
  aggregateType: 'sample' as const,
  initialState: { count: 0 },
  pure: { eventProjectors: { changed: (_state: MirrorState, _event: ChangedEvent) => undefined } },
  applyToDraft(state: MirrorState, event: ChangedEvent) { state.count += event.payload.amount; }
} satisfies MirrorableAggregateSource<MirrorState, ChangedEvent>;
const changedEvent: ChangedEvent = {
  aggregateType: 'sample', aggregateId: 'one', type: 'sample.changed.event', payload: { amount: 1 },
  sequence: 1, timestamp: '2024-01-01T00:00:00Z'
};
mirrorSource.applyToDraft(mirrorSource.initialState, changedEvent);
const unparameterizedMirror: MirrorableAggregateSource = mirrorSource;
const mirrored = createProjection('mirror').mirror(mirrorSource, { changed: extended }).build();
const commitMirrorBuilder: ProjectionCommitBuilder<MirrorState> = createProjection('mirror')
  .deduplication({ strategy: 'own_record' })
  .mirror(mirrorSource)
  .join(joinSource, { changed: (state) => { state.count++; } })
  .joinRight(joinSource, { changed: (event) => [event.aggregateId] });
const commitMirror = commitMirrorBuilder.build() satisfies PublicCommitDefinition<MirrorState>;
const commitMirrorAlias = commitMirrorBuilder.buildCommitDefinition() satisfies PublicCommitDefinition<MirrorState>;
const publicAsBuilder: PublicBuilder<MirrorState> = commitMirrorBuilder;
const checkpoint: ProjectionSourceCheckpoint | null = { sequence: 0 };
const sourceKey = projectionUuidToBase64Url22('00112233-4455-6677-8899-aabbccddeeff');
const digest = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
const rangeRequest: ProjectionCompleteCommitRangeRequest = {
  sourceId: '00112233-4455-6677-8899-aabbccddeeff',
  afterSequence: null,
  throughSequence: 0,
  maxCommits: 10,
  maxBytes: 1_048_576
};
const manifest: ProjectionQueueRegistryManifest = {
  version: 1,
  manifestId: digest,
  queueId: 'projection-v1',
  registryGeneration: 'v1',
  identity: {
    version: 1,
    normalizedDefinitionRegistryDigest: digest,
    normalizedRuntimeConfigurationDigest: digest,
    executableCodeArtifactDigest: digest
  },
  definitions: [],
  sourceStartAnchors: {}
};
validateProjectionQueueRegistryManifest(manifest);
declare const store: ProjectionSourceCommitStorePort;
void [definition, runtimeDefinition, alias, legacyPublic, legacyRuntime, commitMirror, commitMirrorAlias, publicAsBuilder,
  defaultExtended, stateExtended, supertypeStateExtended, unparameterizedMirror, mirrored, checkpoint, sourceKey, rangeRequest, manifest, store];

declare const context: ProjectionContext;
declare const defaultOnly: InheritExtended;
defaultOnly.after({ count: 0 }, changedEvent, context);
stateExtended.after({ count: 0 }, changedEvent, context);
extended.after({ count: 0 }, changedEvent, context);
// @ts-expect-error partial generics retain the explicit state contract
const wrongPartialState: InheritExtended<MirrorState> = inherit.extend((_state: { wrong: boolean }, _event: ChangedEvent) => {});
// @ts-expect-error an explicit partial state rejects a callback accepting only a related narrower state
const unsafePartialNarrowState: InheritExtended<MirrorState> = inherit.extend((_state: NarrowState, _event: ChangedEvent) => {});
// @ts-expect-error partial generic invocation retains the explicit state contract
stateExtended.after({ wrong: true }, changedEvent, context);
// @ts-expect-error explicitly typed extensions reject callbacks with incompatible state
const wrongExtended: InheritExtended<MirrorState, ChangedEvent> = inherit.extend((_state: { wrong: boolean }, _event: ChangedEvent) => {});
type WrongChangedEvent = Omit<ChangedEvent, 'payload'> & { payload: { amount: string } };
// @ts-expect-error fully explicit extensions reject callbacks with incompatible events
const wrongExplicitEvent: InheritExtended<MirrorState, ChangedEvent> = inherit.extend((_state: MirrorState, _event: WrongChangedEvent) => {});
// @ts-expect-error mirror sources retain their declared event payload
mirrorSource.applyToDraft({ count: 0 }, { ...changedEvent, payload: { amount: 'invalid' } });
type WideEvent = Omit<ChangedEvent, 'payload'> & { payload: { amount: number | string } };
// @ts-expect-error a narrow event mutator cannot be assigned where wider events may be supplied
const unsafeWideEventSource: MirrorableAggregateSource<MirrorState, WideEvent> = mirrorSource;
// @ts-expect-error state appears in input and output positions and is invariant
const unsafeNarrowStateSource: MirrorableAggregateSource<NarrowState, ChangedEvent> = mirrorSource;
// @ts-expect-error handler event payload remains inferred from the source projector
createProjection('bad-handler', () => ({ count: 0 })).from(mirrorSource, { changed: (_state, event) => event.payload.missing });
// @ts-expect-error none requires explicit duplicate-effects acknowledgement
createProjection('unsafe', () => ({})).deduplication({ strategy: 'none', reason: 'unsafe' });
// @ts-expect-error commit identity belongs to the envelope, not projection checkpoints
const invalidCheckpoint: ProjectionSourceCheckpoint = { sequence: 0, commitId: 'not-allowed' };
// @ts-expect-error none carries no projection dedupe checkpoint payload
const invalidNone = { strategy: 'none', source: { finalSequence: 0 } } satisfies ProjectionNoCommitProgress;
// @ts-expect-error bounded complete-range reads require an explicit byte limit
const unboundedRange: ProjectionCompleteCommitRangeRequest = {
  sourceId: '00112233-4455-6677-8899-aabbccddeeff', afterSequence: null, throughSequence: 0, maxCommits: 10
};
// @ts-expect-error immutable manifests require normalized config and executable artifact identity
const unboundManifest: ProjectionQueueRegistryManifest = {
  version: 1, manifestId: digest, queueId: 'q', registryGeneration: 'v1', definitions: [], sourceStartAnchors: {}
};
// @ts-expect-error selectors remain a normalized string array
const invalidSelectors: ProjectionQueueRegistryManifest = { ...manifest, definitions: [{ projectionName: 'p', generation: 'v1', definitionHash: digest, sourceSelectors: null }] };
// @ts-expect-error source anchors remain a UUID-to-sequence record
const invalidAnchors: ProjectionQueueRegistryManifest = { ...manifest, sourceStartAnchors: [] };
void [wrongPartialState, unsafePartialNarrowState, wrongExtended, wrongExplicitEvent, unsafeWideEventSource, unsafeNarrowStateSource, invalidCheckpoint, invalidNone, unboundedRange, unboundManifest, invalidSelectors, invalidAnchors];
`
  );

  writeFileSync(
    join(temporaryDirectory, 'consumer.cts'),
    `
import projection = require('@redemeine/projection');
const definition: projection.ProjectionDefinition<{ count: number }> =
  projection.createProjection('cjs', () => ({ count: 0 })).build();
definition.initialState('one').count.toFixed();
// @ts-expect-error The CommonJS builder retains the inferred state.
projection.createProjection('cjs', () => ({ count: 0 })).build().initialState('one').count.toUpperCase();
`
  );

  writeFileSync(
    join(temporaryDirectory, 'runtime.mjs'),
    `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createProjection } from '@redemeine/projection';
import { validateProjectionQueueRegistryManifest } from '@redemeine/projection-runtime-core';
import { createGreenfieldProjectionCommitCoordinator } from '@redemeine/projection-worker-core';
import { InMemoryGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-inmemory';

const runtime = await import('@redemeine/projection-runtime-core');
for (const name of ${JSON.stringify(retiredRuntimeValues)}) assert.ok(!(name in runtime), name);
assert.equal(typeof runtime.EventStoreCatchUpSubscription, 'function');
assert.equal(typeof runtime.selectJoinTargets, 'function');

const worker = await import('@redemeine/projection-worker-core');
assert.equal(typeof worker.createProjectionCommitCoordinator, 'function');
assert.ok(!('createProjectionWorkerCore' in worker));
assert.ok(!('createProjectionWorkerReplayPollingAdapter' in worker));

const name = '@redemeine/projection';
const require = createRequire(import.meta.url);
const dist = new URL('./node_modules/@redemeine/projection/dist/', import.meta.url);
assert.equal(import.meta.resolve(name), new URL('index.js', dist).href);
assert.equal(require.resolve(name), fileURLToPath(new URL('index.cjs', dist)));
for (const create of [createProjection, require(name).createProjection]) {
  const projection = create('packed-view', (id) => ({ id, count: 0 }))
    .from({ aggregateType: 'counter', pure: { eventProjectors: {} } }, {
      incremented: (state) => { state.count += 1; }
    })
    .build();
  const state = projection.initialState('one');
  projection.fromStream.handlers.incremented(state, { type: 'incremented', payload: {} }, {});
  assert.deepEqual(state, { id: 'one', count: 1 });
}

const greenfield = createProjection('greenfield-packed', () => ({ count: 0 }))
  .from({ aggregateType: 'counter', pure: { eventProjectors: {} } }, {
    'incremented.event': (state) => { state.count++; }
  })
  .deduplication({ strategy: 'own_record' })
  .build();
const greenfieldStore = new InMemoryGreenfieldProjectionStore();
const dispatch = createGreenfieldProjectionCommitCoordinator({
  store: greenfieldStore, definitions: [{ definition: greenfield, generation: 'v1', projectionChanges: 'changes' }]
});
const sourceId = '00112233-4455-6677-8899-aabbccddeeff';
const input = {
  streamId: sourceId, commitId: '00000000-0000-4000-8000-000000000001', commitSequence: 0,
  events: [{ aggregateType: 'counter', aggregateId: 'A', eventId: '00000000-0000-4000-8000-000000000002',
    eventIndex: 0, streamVersion: 1, type: 'counter.incremented.event',
    payload: { nested: JSON.parse('['.repeat(4000) + '0' + ']'.repeat(4000)) }, timestamp: '2026-12-02T00:00:00Z' }]
};
assert.equal((await dispatch.process(input)).status, 'completed');
assert.equal((await dispatch.process(input)).status, 'completed');
const view = greenfieldStore.inspectTarget({
  projectionName: 'greenfield-packed', projectionGeneration: 'v1', sourceId, progressPlacement: 'own_record'
}, 'A');
assert.deepEqual([view.state.count, view.sequence, greenfieldStore.inspectHistory().length], [1, 0, 1]);

const digest = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const issues = validateProjectionQueueRegistryManifest({
  version: 1,
  manifestId: digest,
  queueId: 'q',
  registryGeneration: 'v1',
  identity: {
    version: 1,
    normalizedDefinitionRegistryDigest: digest,
    normalizedRuntimeConfigurationDigest: digest,
    executableCodeArtifactDigest: digest
  },
  definitions: [{
    projectionName: 'p', generation: 'v1', definitionHash: digest, sourceSelectors: [' invoice ', 'invoice']
  }],
  sourceStartAnchors: []
});
if (!issues.includes('definitions[0].sourceSelectors[0].normalized')
  || !issues.includes('definitions[0].sourceSelectors[1].duplicate')
  || !issues.includes('sourceStartAnchors')) process.exit(1);
`
  );

  checkTypes(tsc, 'consumer.mts', 'index.d.ts');
  checkTypes(tsc, 'consumer.cts', 'index.d.cts');
  checkTypes(tsc, 'join-initializer.mts', 'index.d.ts');
  checkTypes(tsc, 'join-initializer.cts', 'index.d.cts');
  run(process.execPath, [tsc, '-p', 'tsconfig.json', '--noEmit', 'false'], { cwd: temporaryDirectory });
  run(process.execPath, [join(temporaryDirectory, 'join-initializer.cjs')]);
  const indexed = 'projection-indexed-store-consumer.mts';
  copyFileSync(join(repoRoot, 'bin/fixtures', indexed), join(temporaryDirectory, indexed));
  checkTypes(tsc, indexed, 'index.d.ts');
  for (const fixture of ['projection-joined-store-consumer.mts', 'projection-authored-consumer.mts']) {
    copyFileSync(join(repoRoot, 'bin/fixtures', fixture), join(temporaryDirectory, fixture));
    checkTypes(tsc, fixture, 'index.d.ts');
    run(process.execPath, [tsc, '-p', 'tsconfig.json', '--noEmit', 'false', '--outDir', 'compiled'], { cwd: temporaryDirectory });
  }
  run(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
import assert from 'node:assert/strict';
import { createInMemoryJoinedSourceCommitStore } from '@redemeine/projection-runtime-store-inmemory';
import { MongoClient } from 'mongodb';
import { createMongoJoinedSourceCommitStore, MongoProjectionStore } from '@redemeine/projection-runtime-store-mongodb';
import * as transport from '@redemeine/projection-transport';
import { openGreenfieldProjectionService } from '@redemeine/projection-transport/greenfield';
import { verifyAuthoredDispatch } from './compiled/projection-authored-consumer.mjs';
import { verifyJoinedStores } from './compiled/projection-joined-store-consumer.mjs';
await verifyAuthoredDispatch();
assert.equal(typeof openGreenfieldProjectionService, 'function');
const client = new MongoClient('mongodb://127.0.0.1:1');
try {
  await verifyJoinedStores(client);
  verifyIndexedStores(client);
} finally {
  await client.close();
}

function verifyIndexedStores(client) {
  const scope = { projectionName: 'boards', projectionGeneration: 'v1' };
  const { store: memory } = createInMemoryJoinedSourceCommitStore(scope);
  const db = client.db('packed_joined');
  const obsolete = { collection: db.collection('views'), joinMembershipCollection: db.collection('members'),
    linkCollection: db.collection('scalar'), dedupeCollection: db.collection('progress'), mongoClient: client };
  assert.throws(() => new MongoProjectionStore(obsolete), /createMongoJoinedSourceCommitStore/);
  const { store: mongo } = createMongoJoinedSourceCommitStore({ scope, ...obsolete });
  for (const store of [memory, mongo]) {
    for (const method of ['save', 'delete', 'commitAtomic', 'commitAtomicMany', 'getCheckpoint', 'getDedupeCheckpoint',
      'initializeProjectionSourceCommitStore', 'options', 'collection', 'mongoClient', 'session', 'resolveTarget']) {
      assert(!(method in store), method);
    }
  }
  assert(!('joinedMembershipSeedRow' in transport));
}
`
    ],
    { cwd: temporaryDirectory }
  );
  run(process.execPath, [join(temporaryDirectory, 'runtime.mjs')]);
  compileAuthoringFixtures(tsc, temporaryDirectory);
  const packedSeeds = 'projection-packed-seed-runtime.mjs';
  copyFileSync(join(repoRoot, 'bin/fixtures', packedSeeds), join(temporaryDirectory, packedSeeds));
  run(process.execPath, [join(temporaryDirectory, packedSeeds)]);
  const hostedSeed = 'projection-greenfield-seeded.mjs';
  const runner = 'projection-installed-runner.mjs';
  copyFileSync(join(repoRoot, 'bin/fixtures', runner), join(temporaryDirectory, runner));
  copyFileSync(join(repoRoot, 'bin/fixtures', hostedSeed), join(temporaryDirectory, hostedSeed));
  run(process.execPath, [join(temporaryDirectory, hostedSeed)]);
  if (process.env.REDEMEINE_MONGO_URI && process.env.REDEMEINE_RABBIT_URI) {
    for (const format of ['esm', 'cjs', 'peer']) run(process.execPath, [join(temporaryDirectory, hostedSeed), format]);
    for (const format of ['esm', 'cjs']) run(process.execPath, [join(temporaryDirectory, hostedSeed), format, 'near-limit']);
    console.log('✅ Installed ESM/CJS retained-edge scalar and metadata-only writes passed near the BSON limit.');
    console.log('✅ Installed runner with ESM/CJS definitions, causal reads, seed re-observation and peer loss passed.');
    console.log('✅ Hosted first attach through installed transport and externally bound reader passed on Rabbit and Mongo.');
  }
  console.log('✅ Installed projection ESM/CJS contracts and authored native set dispatch passed.');
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true });
}
