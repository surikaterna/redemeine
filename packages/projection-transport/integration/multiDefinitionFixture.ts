import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createProjection } from '@redemeine/projection';
import type {
  ProjectionQueueRegistryManifest,
  ProjectionSourceCommitStorePort
} from '@redemeine/projection-runtime-core';
import {
  joinSeedDeployments, type ProjectionCommitRegistryInput, type ProjectionCommitStoreBinding
} from '@redemeine/projection-worker-core';
import {
  normalizeProjectionRegistryDefinitions, projectionDefinitionHash, projectionDefinitionRegistryDigest,
  projectionQueueRegistryDigest, projectionRuntimeConfigurationDigest, type TapewormProjectionCommit
} from '../src';
import { orderId } from './joinMembershipFixture';
import { evidence, generation, type State, viewFixture } from './joinSeedFixture';

const Board = { aggregateType: 'Board', pure: { eventProjectors: { opened() {} } } };
const Order = { aggregateType: 'Order', pure: { eventProjectors: { assign() {} } } };
const artifact = `sha256:${'a'.repeat(64)}` as const;
export const firstScope = { projectionName: 'first', projectionGeneration: 'g1' } as const;
export const secondScope = { projectionName: 'boards', projectionGeneration: generation, joinSeedVersion: 1 } as const;

export function multiDefinitionFixture(queueId: string, mixed: boolean) {
  const sourceId = randomUUID();
  let firstCalls = 0;
  let seedReads = 0;
  let available = false;
  const first = createProjection(firstScope.projectionName, (): State => ({ total: 0, effects: [] }));
  const count = (draft: State) => { firstCalls++; draft.total++; };
  if (mixed) first.from(Order, { assign: count }).identity(() => 'A');
  else first.from(Board, {}).join(Order, { assign(draft, event, context) {
    count(draft);
    context.subscribeTo(Order, event.aggregateId);
  } }).joinRight(Order, { assign: () => 'A' });
  const seeded = viewFixture(async (id) => {
    seedReads++;
    return available ? { state: { booking: { total: 30 } }, provenance: evidence(id, 'projection',
      { kind: 'throughCommit', streamId: sourceId, commitSequence: 0 }) } : null;
  });
  const definitions: readonly ProjectionCommitRegistryInput<State>[] = [
    { generation: firstScope.projectionGeneration, projectionChanges: 'first_history',
      definition: first.deduplication({ strategy: mixed ? 'in_document' : 'own_record' }).build() },
    { generation, projectionChanges: 'second_history', definition: seeded.definition, joinSeedReaders: [seeded.reader] }
  ];
  const manifest = fixtureManifest(queueId, sourceId, definitions, mixed);
  const makeWire = (sequence: number): TapewormProjectionCommit => ({
    id: randomUUID(), partitionId: queueId, streamId: sourceId, commitSequence: sequence,
    events: [{ aggregateType: 'Order', aggregateId: orderId, id: randomUUID(), type: 'assign',
      payload: { to: 'A', amount: 5 }, version: sequence, timestamp: '2026-12-12T00:00:00.000Z' }]
  });
  return { sourceId, definitions, manifest, makeWire, allowSeed: () => { available = true; },
    counts: () => ({ firstCalls, seedReads }),
    strategyScope: definitions.map(({ definition, generation }, i) => ({
      projectionName: definition.name, generation, strategy: definition.deduplication.strategy, stableSingleTarget: mixed && i === 0
    })) };
}

function fixtureManifest(queueId: string, sourceId: string, definitions: readonly ProjectionCommitRegistryInput<State>[],
  mixed: boolean): ProjectionQueueRegistryManifest {
  const compiled = normalizeProjectionRegistryDefinitions(definitions, [{}, {}]);
  const entries = definitions.map(({ definition, generation, projectionChanges, joinSeedReaders }, index) => {
    const joined = !mixed || index === 1;
    return { projectionName: definition.name, generation, projectionChanges: projectionChanges!,
      ...(joined ? { joined: true as const, joinMembership: 'set-v1' as const } : {}),
      ...(joinSeedReaders ? { joinSeeds: joinSeedDeployments(joinSeedReaders) } : {}),
      sourceSelectors: joined ? ['Board', 'Order'] : ['Order'], definitionHash: projectionDefinitionHash(compiled[index]!, artifact) };
  });
  const body: Omit<ProjectionQueueRegistryManifest, 'manifestId'> = { version: 1, queueId, registryGeneration: 'v1',
    definitions: entries, sourceStartAnchors: { [sourceId]: 0 }, identity: { version: 1,
      executableCodeArtifactDigest: artifact, normalizedDefinitionRegistryDigest: projectionDefinitionRegistryDigest(entries),
      normalizedRuntimeConfigurationDigest: projectionRuntimeConfigurationDigest(compiled) } };
  return { ...body, manifestId: projectionQueueRegistryDigest(body) };
}

type Store = ProjectionSourceCommitStorePort<State>;
export function fixtureBindings(first: Store, second: Store): ProjectionCommitStoreBinding<State>[] {
  return [
    { projectionName: secondScope.projectionName, projectionGeneration: generation, store: second },
    { ...firstScope, store: first }
  ];
}

export async function assertMultiDefinitionState(fixture: ReturnType<typeof multiDefinitionFixture>, [first, second]: readonly [Store, Store],
  mixed: boolean, sequence: number, secondCommitted: boolean) {
  const { sourceId } = fixture;
  const primary = await first.loadProjectionSourceCommitSnapshot({ ...firstScope, progressStrategy: mixed ? 'in_document' : 'own_record',
    sourceId, targetDocumentIds: ['A'], links: mixed ? [] : [{ aggregateType: 'Order', aggregateId: orderId }],
    ...(mixed ? {} : { joinMembership: 'set-v1' }) });
  assert.equal(primary.targets[0]?.revision, sequence + 1);
  assert.equal(primary.targets[0]?.state?.total, sequence + 1);
  if (!mixed) {
    assert.equal(primary.ownRecordSequence, sequence);
    assert.deepEqual(primary.joinMemberships?.[0]?.targetDocumentIds, ['A']);
  }
  const initialized = await second.loadProjectionSourceCommitSnapshot({ ...secondScope, progressStrategy: 'own_record',
    sourceId, targetDocumentIds: ['A'], links: [{ aggregateType: 'Order', aggregateId: orderId }], joinMembership: 'set-v1' });
  assert.equal(initialized.ownRecordSequence, secondCommitted ? sequence : null);
  assert.equal(initialized.targets[0]?.revision, secondCommitted ? sequence + 1 : null);
  assert.equal(initialized.targets[0]?.state?.total, secondCommitted ? 30 + sequence * 5 : undefined);
  assert.deepEqual(initialized.joinMemberships?.[0]?.targetDocumentIds, secondCommitted ? ['A'] : []);
  assert.equal(initialized.joinMemberships?.[0]?.seeds?.length, secondCommitted ? 1 : undefined);
}
