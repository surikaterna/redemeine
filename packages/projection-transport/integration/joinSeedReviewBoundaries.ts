import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION,
  type CommitProjectionSourceCommitRequest,
  type ProjectionSourceCommit,
  type ProjectionSourceCommitSnapshot
} from '@redemeine/projection-runtime-core';
import type { JoinSeedProvenance } from '@redemeine/projection';
import { decodeMongoProjectionChangesReceipt } from '@redemeine/projection-runtime-store-mongodb';
import type { MongoClient } from 'mongodb';
import { orderId } from './joinMembershipFixture';
import { evidence, fixtureRuntime, generation, path, read, snapshotFixture, type Backend, type State, viewFixture } from './joinSeedFixture';
import { complete, order } from './joinSeedScenarios';
import { witnessFixtureTurn, withFixtureWitness } from './witnessFixtureTurn';

async function submitter(backend: Backend, request: CommitProjectionSourceCommitRequest<State>) {
  const store = backend.store();
  const original = await witnessFixtureTurn(store, request);
  return (turn = request) => store.commitProjectionSourceCommit(withFixtureWitness(turn, original), original);
}

async function assertNoReceipt(backend: Backend, commit: ProjectionSourceCommit) {
  const { changeReceipt } = await backend.store().loadProjectionSourceCommitSnapshot({
    projectionName: 'boards', projectionGeneration: generation, targetDocumentIds: [], links: [], progressStrategy: 'none',
    changeIdentity: { collection: 'join-changes', sourceId: commit.streamId, commitId: commit.commitId, commitSequence: commit.commitSequence }
  });
  assert.equal(changeReceipt, 'missing');
  assert.deepEqual(await backend.history(), []);
}

export async function readerEvidenceBoundary(backend: Backend) {
  const source = randomUUID();
  const commit = order(source, 0, [['assign', { to: 'a', amount: 5 }]]);
  const position = { kind: 'throughCommit', streamId: source, commitSequence: 0 } as const;
  const proof = evidence(orderId, 'projection', position);
  const { position: _, ...missing } = proof;
  const known = { state: { booking: { total: 25 } }, provenance: proof };
  let getters = 0;
  let proxyTraps = 0;
  const traps = { ownKeys() { proxyTraps += 1; throw new Error('Proxy should never be inspected.'); } };
  const malformed = {
    resultState: { ...known, get state() { return ++getters < 3 ? known.state : { booking: { total: 90 }, bytes: 'x'.repeat(2 ** 21) }; } },
    resultProof: { ...known, get provenance() { getters += 1; return proof; } },
    proofPosition: { ...known, provenance: { ...proof, get position() { getters += 1; return position; } } },
    positionField: { ...known, provenance: { ...proof, position: { ...position, get commitSequence() { return getters++; } } } },
    nestedState: { ...known, state: { booking: { get total() { return getters++; } } } },
    proxyState: { ...known, state: new Proxy(known.state, traps) },
    proxyPosition: { ...known, provenance: { ...proof, position: new Proxy(position, traps) } },
    malformedPosition: { ...known, provenance: { ...proof, position: null } },
    oversized: { ...known, state: { ...known.state, padding: 'x'.repeat(2 ** 20) } }
  };
  const baseline = await read(backend, source, 'a');
  for (const [label, result] of Object.entries(malformed)) {
    const outcome = await fixtureRuntime(backend, viewFixture(async () => result as typeof known)).start().process(commit);
    assert.equal(outcome.status, 'terminal', `${label}: ${JSON.stringify(outcome)}`);
    if (label === 'oversized') assert.match(outcome.reason, /state exceeds capacity/);
    assert.deepEqual(await read(backend, source, 'a'), baseline);
    await assertNoReceipt(backend, commit);
  }
  assert.equal(getters, 0);
  assert.equal(proxyTraps, 0);
  const unproven = fixtureRuntime(backend, viewFixture(async () => ({ ...known, provenance: missing as typeof proof })));
  assert.equal((await unproven.start().process(commit)).status, 'retryable');
  const { position: _unknown, ...missingSnapshot } = evidence(orderId, 'snapshot', { kind: 'unknown' });
  const ambiguous = fixtureRuntime(backend, snapshotFixture(async () =>
    ({ state: { warehouse: { remaining: [25] } }, provenance: missingSnapshot as typeof proof })));
  assert.equal((await ambiguous.start().process(commit)).status, 'terminal');
  assert.deepEqual(await read(backend, source, 'a'), baseline);
  await assertNoReceipt(backend, commit);
  const good = fixtureRuntime(backend, viewFixture(async () => known));
  await complete(good.start(), commit);
  assert.equal(Object.isFrozen(known.state.booking), false);
  const before = await read(backend, source, 'a');
  assert.equal(before.states[0]?.total, 25);
  assert.deepEqual(before.row.seeds?.[0]?.provenance, proof);
  await complete(good.start(), order(source, 1, [['delta', { amount: 3 }]]));
  assert.equal((await read(backend, source, 'a')).states[0]?.total, 28);
  console.log(JSON.stringify({ scenario: 'reader-evidence-boundary', rejected: Object.keys(malformed).length,
    getters, proxyTraps, retainedSequence: position.commitSequence, uncoveredTotal: 28 }));
}

function historyRequest(source: string, proof: JoinSeedProvenance): CommitProjectionSourceCommitRequest<State> {
  const commit = order(source, 0, [['assign', { to: 'a', amount: 25 }]]);
  const state = { total: 25, effects: ['direct'] };
  return {
    version: 1, mode: 'atomic-all', projectionName: 'boards', projectionGeneration: generation, commit,
    finalDocuments: [{ targetDocumentId: 'a', expectedRevision: null, finalDocument: state }],
    stagedLinks: [], joinSeedVersion: 1,
    joinMembershipFences: [{ ...path, expectedRevision: null, targetDocumentIds: ['a'], seeds: [{ targetDocumentId: 'a', provenance: proof }] }],
    progress: { strategy: 'own_record', source: { sourceId: source, expectedSequence: null, finalSequence: 0 } },
    additionalWrites: [{ kind: 'projection_changes', collection: 'join-changes', targets: [{ targetDocumentId: 'a',
      transitions: [{ eventIndex: 0, eventId: commit.events[0].eventId, changeType: 'create',
        patch: [{ op: 'add', path: '', value: state }], joinSeeds: [proof] }] }] }]
  };
}

export async function seedHistoryBoundary(backend: Backend) {
  const source = randomUUID();
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 });
  const request = historyRequest(source, proof);
  const apply = await submitter(backend, request);
  const baseline = await read(backend, source, 'a');
  const inherited = Object.setPrototypeOf(new Array<JoinSeedProvenance>(1), Object.assign(Object.create(Array.prototype), { 0: proof }));
  const [append] = request.additionalWrites!;
  const target = append.targets[0]!;
  const transition = target.transitions[0]!;
  const submit = (joinSeeds: readonly JoinSeedProvenance[]) => apply({
    ...request, additionalWrites: [{ ...append, targets: [{ ...target, transitions: [{ ...transition, joinSeeds }] }] }]
  });
  const limit = MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION;
  let getterReads = 0;
  const accessor = Object.defineProperty({ ...transition }, 'joinSeeds', {
    enumerable: true, get: () => Array<JoinSeedProvenance>(++getterReads <= 2 ? 1 : limit + 1).fill(proof)
  });
  const descriptor = { ...proof, position: { ...proof.position, get kind() { getterReads += 1; return 'throughCommit'; } } };
  for (const malformed of [new Array<JoinSeedProvenance>(1), inherited, [descriptor as JoinSeedProvenance],
    Array<JoinSeedProvenance>(limit + 1).fill(proof)]) {
    assert.equal((await submit(malformed)).status, 'rejected');
    assert.deepEqual(await read(backend, source, 'a'), baseline);
    await assertNoReceipt(backend, request.commit);
  }
  const invalid = await apply({
    ...request, additionalWrites: [{ ...append, targets: [{ ...target, transitions: [accessor] }] }]
  });
  assert.equal(invalid.status, 'rejected');
  assert.equal(getterReads, 0);
  assert.deepEqual(await read(backend, source, 'a'), baseline);
  await assertNoReceipt(backend, request.commit);
  const valid = await submit([proof]);
  assert.equal(valid.status, 'committed', JSON.stringify(valid));
  const [receipt] = await backend.history();
  assert(receipt);
  assert.deepEqual(receipt.targets[0]?.transitions[0]?.joinSeeds, [proof]);
  const replay = await apply();
  assert.equal(replay.status, 'committed', JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  const { states, row, progress } = await read(backend, source, 'a');
  assert.equal(states[0]?.total, 25);
  assert.equal(row.revision, 1);
  assert.equal(progress, 0);
  checkDecoderLimits(receipt, proof);
  console.log(JSON.stringify({ scenario: 'seed-history-boundary', rejected: 5, getterReads, limit, descriptors: 1, replayed: replay.replayed }));
}

export async function seedHistoryOwnership(backend: Backend) {
  const source = randomUUID();
  const position = { kind: 'throughCommit' as const, streamId: source, commitSequence: 0 };
  const proof = evidence(orderId, 'projection', position);
  const later = evidence(orderId, 'projection', { ...position, commitSequence: 1 });
  const request = historyRequest(source, proof);
  const apply = await submitter(backend, request);
  const [append] = request.additionalWrites!;
  const target = append.targets[0]!;
  const limit = MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION;
  const descriptors = Array.from({ length: limit }, (_, index) => index % 2 ? later : proof);
  const expected = structuredClone(descriptors);
  const transitions = [{ ...target.transitions[0]!, joinSeeds: descriptors }];
  const pending = apply({
    ...request, additionalWrites: [{ ...append, targets: [{ ...target, transitions }] }]
  });
  position.commitSequence = 99;
  Object.assign(proof, { seedGeneration: 'caller-mutated' });
  descriptors.push(proof);
  transitions.push(transitions[0]!);
  assert.equal(descriptors.length, limit + 1);
  const result = await pending;
  assert.equal(result.status, 'committed', JSON.stringify(result));
  assert.deepEqual(result.additionalWrites?.[0].targets[0]?.transitions.map((item) => item.joinSeeds), [expected]);
  const loaded = await backend.history();
  assert.deepEqual(loaded[0]?.targets[0]?.transitions.map((item) => item.joinSeeds), [expected]);
  const exact = await apply({
    ...request, joinMembershipFences: [{ ...request.joinMembershipFences![0]!,
      seeds: [{ targetDocumentId: 'a', provenance: expected[0]! }] }],
    additionalWrites: [{ ...append, targets: [{ ...target, transitions: [{ ...target.transitions[0]!, joinSeeds: [expected[0]!] }] }] }]
  });
  assert.equal(exact.status, 'committed', JSON.stringify(exact));
  assert.equal(exact.replayed, true);
  assert.deepEqual(exact.additionalWrites?.[0].targets[0]?.transitions[0]?.joinSeeds, expected);
  const { row, progress } = await read(backend, source, 'a');
  assert.deepEqual(row.seeds?.[0]?.provenance, expected[0]);
  assert.equal(row.revision, 1);
  assert.equal(progress, 0);
  console.log(JSON.stringify({ scenario: 'owned-seed-history', submitted: limit, callerAfter: descriptors.length,
    loaded: loaded[0]?.targets[0]?.transitions[0]?.joinSeeds?.length, replayed: exact.replayed, progress }));
}

export async function inheritedSeedHistoryField(backend: Backend, versioned: boolean) {
  const source = randomUUID();
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 });
  const { joinSeedVersion, ...base } = historyRequest(source, proof);
  const [append] = base.additionalWrites!;
  const target = append.targets[0]!;
  const { joinSeeds: _, ...transition } = target.transitions[0]!;
  const request = (prototype: object): CommitProjectionSourceCommitRequest<State> => ({
    ...base, ...(versioned && joinSeedVersion ? { joinSeedVersion } : {}),
    joinMembershipFences: [{ ...path, expectedRevision: null, targetDocumentIds: ['a'] }],
    additionalWrites: [{ ...append,
      targets: [{ ...target, transitions: [Object.setPrototypeOf({ ...transition }, prototype)] }] }]
  });
  let getterReads = 0;
  const inherited = [
    { joinSeeds: [proof] },
    Object.create({ get joinSeeds() { getterReads += 1; return undefined; } })
  ];
  const baseline = await read(backend, source, 'a');
  const control = request({ unrelated: true });
  const apply = await submitter(backend, control);
  for (const prototype of inherited) {
    const result = await apply(request(prototype));
    assert.equal(result.status, 'rejected', JSON.stringify(result));
    assert.equal(result.category, 'terminal');
    assert.equal(result.retryable, false);
    assert.equal(getterReads, 0);
    assert.deepEqual(await read(backend, source, 'a'), baseline);
    await assertNoReceipt(backend, base.commit);
  }
  const result = await apply();
  assert.equal(result.status, 'committed', JSON.stringify(result));
  const [history] = await backend.history();
  const replay = await apply();
  assert.equal(replay.status, 'committed', JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  for (const record of [result.additionalWrites?.[0], history, replay.additionalWrites?.[0]]) {
    const item = record?.targets[0]?.transitions[0];
    assert(item && !('joinSeeds' in item));
    assert.deepEqual({ ...item }, transition);
  }
  const { row, states, progress } = await read(backend, source, 'a');
  assert.deepEqual(row.targetDocumentIds, ['a']);
  assert.equal(row.revision, 1);
  assert.equal(progress, 0);
  assert.equal(states[0]?.total, 25);
  console.log(JSON.stringify({ scenario: 'inherited-seed-history-field', versioned, rejected: inherited.length,
    getterReads, control: result.status, replayed: replay.replayed }));
}

export async function seedWriteMetadataBoundary(backend: Backend) {
  const source = randomUUID();
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 });
  const request = historyRequest(source, proof);
  const [fence] = request.joinMembershipFences!;
  const { seeds, ...bareFence } = fence!;
  const { additionalWrites, joinMembershipFences, joinSeedVersion, ...bareRequest } = request;
  const noHistory = { ...bareRequest, joinSeedVersion, joinMembershipFences };
  let getterReads = 0;
  let proxyTraps = 0;
  const getter = () => { getterReads++; return undefined; };
  const prototypeProxy = new Proxy({}, { getOwnPropertyDescriptor() { proxyTraps++; return undefined; } });
  const cases = {
    inheritedHistory: Object.setPrototypeOf({ ...noHistory }, { additionalWrites }),
    inheritedHistoryGetter: Object.setPrototypeOf({ ...noHistory }, Object.create({ get additionalWrites() { return getter(); } })),
    inheritedFences: Object.setPrototypeOf({ ...bareRequest, joinSeedVersion }, { joinMembershipFences }),
    inheritedVersion: Object.setPrototypeOf({ ...bareRequest, joinMembershipFences }, { joinSeedVersion }),
    accessorVersion: Object.defineProperty({ ...noHistory }, 'joinSeedVersion', { enumerable: true, get: getter }),
    hiddenHistory: Object.defineProperty({ ...noHistory }, 'additionalWrites', { value: additionalWrites }),
    inheritedSeeds: { ...noHistory, joinMembershipFences: [Object.setPrototypeOf({ ...bareFence }, { seeds })] },
    inheritedSeedsUnversioned: { ...noHistory, joinSeedVersion: undefined,
      joinMembershipFences: [Object.setPrototypeOf({ ...bareFence }, { get seeds() { return getter(); } })] },
    accessorSeeds: { ...noHistory, joinMembershipFences: [Object.defineProperty({ ...bareFence }, 'seeds', { enumerable: true, get: getter })] },
    proxyPrototype: { ...noHistory, joinMembershipFences: [Object.setPrototypeOf({ ...bareFence }, prototypeProxy)] }
  };
  const apply = await submitter(backend, request);
  const baseline = await read(backend, source, 'a');
  for (const [label, invalid] of Object.entries(cases)) {
    const result = await apply(invalid);
    assert.equal(result.status, 'rejected', `${label}: ${JSON.stringify(result)}`);
    assert.equal(result.category, 'terminal', label);
    assert.deepEqual(await read(backend, source, 'a'), baseline, label);
    await assertNoReceipt(backend, request.commit);
  }
  assert.deepEqual([getterReads, proxyTraps], [0, 0]);
  const control = await apply();
  assert.equal(control.status, 'committed', JSON.stringify(control));
  assert.deepEqual((await read(backend, source, 'a')).row.seeds, seeds);
  assert.deepEqual((await backend.history())[0]?.targets[0]?.transitions[0]?.joinSeeds, [proof]);
  console.log(JSON.stringify({ scenario: 'seed-write-metadata-boundary', rejected: Object.keys(cases), getterReads, proxyTraps }));
}

function malformedEnvelopeFields(request: CommitProjectionSourceCommitRequest<State>,
  seeded: CommitProjectionSourceCommitRequest<State>, ordinary: Partial<CommitProjectionSourceCommitRequest<State>>, onGetter: () => void) {
  return (['additionalWrites', 'joinMembershipFences'] as const).flatMap((key) => {
    const omitted = { ...request };
    delete omitted[key];
    const value = seeded[key];
    const getter = () => { onGetter(); return value; };
    return [
      [`${key}/inherited`, Object.setPrototypeOf({ ...omitted }, { [key]: value })],
      [`${key}/inherited-getter`, Object.setPrototypeOf({ ...omitted }, { get [key]() { return getter(); } })],
      [`${key}/inherited-ordinary-getter`, Object.setPrototypeOf({ ...omitted }, { get [key]() { onGetter(); return ordinary[key]; } })],
      [`${key}/own-getter`, Object.defineProperty({ ...omitted }, key, { enumerable: true, get: getter })],
      [`${key}/own-getter-undefined`, Object.defineProperty({ ...omitted }, key, { enumerable: true, get() { onGetter(); } })],
      [`${key}/hidden`, Object.defineProperty({ ...omitted }, key, { value })]
    ] as const;
  });
}

async function assertRejectedEnvelope(backend: Backend, store: ReturnType<Backend['store']>,
  invalid: CommitProjectionSourceCommitRequest<State>, original: ProjectionSourceCommitSnapshot<State>,
  label: string, baseline: Awaited<ReturnType<typeof read>>, client?: MongoClient) {
  let commands = 0;
  const command = () => { commands++; };
  client?.on('commandStarted', command);
  try {
    const result = await store.commitProjectionSourceCommit(invalid, original);
    assert.equal(result.status, 'rejected', `${label}: ${JSON.stringify(result)}`);
    assert.equal(result.category, 'terminal', label);
    assert.equal(result.retryable, false, label);
  } finally { client?.off('commandStarted', command); }
  assert.equal(commands, 0, label);
  await assertNoReceipt(backend, invalid.commit);
  assert.deepEqual(await read(backend, invalid.commit.streamId, 'a'), baseline, label);
}

export async function writeEnvelopeRouting(backend: Backend, mode: 'ordinary' | 'versioned' | 'proxy' | 'proxy-ordinary-fields', client?: MongoClient) {
  const source = randomUUID();
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 });
  const seeded = historyRequest(source, proof);
  const { additionalWrites, joinMembershipFences, joinSeedVersion: _version, ...ordinary } = seeded;
  const [append] = additionalWrites!;
  const [target] = append.targets;
  const { joinSeeds: _, ...transition } = target!.transitions[0]!;
  const plainWrites = [{ ...append, targets: [{ ...target!, transitions: [transition] }] }] as const;
  const fences = [{ ...path, expectedRevision: null, targetDocumentIds: ['a'] }];
  const ordinaryFields = { additionalWrites: plainWrites, joinMembershipFences: fences };
  const request: CommitProjectionSourceCommitRequest<State> = mode === 'versioned' ? { ...ordinary, joinSeedVersion: 1, joinMembershipFences: fences }
    : mode === 'proxy-ordinary-fields' ? { ...ordinary, ...ordinaryFields } : { ...ordinary, joinMembershipFences: [] };
  let getterReads = 0;
  const cases = mode === 'ordinary' || mode === 'versioned'
    ? malformedEnvelopeFields(request, seeded, ordinaryFields, () => { getterReads++; }) : [];
  const baseline = await read(backend, source, 'a');
  const store = backend.store();
  const original = await witnessFixtureTurn(store, request);
  const unversionedSeed: CommitProjectionSourceCommitRequest<State> = { ...ordinary, additionalWrites: [append], joinMembershipFences: joinMembershipFences! };
  const wrongRoute = withFixtureWitness(mode === 'versioned' ? request : unversionedSeed, original);
  for (const [label, invalid] of cases) {
    await assertRejectedEnvelope(backend, store, withFixtureWitness(invalid, original), original, label, baseline, client);
  }
  await assertRejectedEnvelope(backend, store, mode === 'ordinary' ? wrongRoute : new Proxy(wrongRoute, {}),
    original, 'seed-metadata-in-wrong-route', baseline, client);
  assert.equal(getterReads, 0);
  const witnessed = withFixtureWitness(request, original);
  const result = await store.commitProjectionSourceCommit(mode.startsWith('proxy') ? new Proxy<CommitProjectionSourceCommitRequest<State>>(witnessed, {
    getOwnPropertyDescriptor: Reflect.getOwnPropertyDescriptor, getPrototypeOf: Reflect.getPrototypeOf, get: Reflect.get
  }) : witnessed, original);
  assert.equal(result.status, 'committed', JSON.stringify(result));
  const saved = await read(backend, source, 'a');
  assert.equal(saved.progress, 0);
  assert.equal(saved.states[0]?.total, 25);
  assert.equal(saved.row.seeds, undefined);
  assert.deepEqual(saved.row.targetDocumentIds, request.joinMembershipFences?.length ? ['a'] : []);
  const receipts = await backend.history();
  assert.deepEqual(receipts.map((receipt) => receipt.targets[0]?.transitions[0]), mode === 'proxy-ordinary-fields' ? [transition] : []);
  console.log(JSON.stringify({ scenario: 'raw-write-envelope-routing', mode, rejected: cases.length + 1, getterReads,
    rejectedMongoCommands: client ? 0 : undefined, committed: result.status }));
}

function checkDecoderLimits(receipt: NonNullable<Awaited<ReturnType<Backend['history']>>[number]>, proof: JoinSeedProvenance) {
  const [target] = receipt.targets;
  const { joinSeeds: _, ...transition } = target!.transitions[0]!;
  const limit = MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION;
  const decode = (length: number, interned: boolean) => decodeMongoProjectionChangesReceipt({
    ...receipt,
    _id: receipt.resumeToken,
    outcome: { progress: { strategy: 'none' }, documentRevisionEntries: [], linkRevisionEntries: [] },
    targets: [{ ...target!, transitions: [{ ...transition, ...(interned ? { joinSeedRefs: Array<number>(length).fill(0) }
      : { joinSeeds: Array<JoinSeedProvenance>(length).fill(proof) }) }] }],
    ...(interned ? { seedEncoding: { kind: 'interned-v1', descriptors: [proof] } } : {})
  });
  for (const interned of [false, true]) {
    const accepted = decode(limit, interned);
    assert.equal(accepted.kind, 'projection_changes');
    assert.equal(accepted.targets[0]?.transitions[0]?.joinSeeds?.length, limit);
    assert.throws(() => decode(limit + 1, interned), /Malformed MongoDB/);
  }
}
