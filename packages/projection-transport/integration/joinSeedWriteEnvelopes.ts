import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { CommitProjectionSourceCommitRequest, ProjectionSourceCommitSnapshot } from '@redemeine/projection-runtime-core';
import type { MongoClient } from 'mongodb';
import { orderId } from './joinMembershipFixture';
import { evidence, path, read, type Backend, type State } from './joinSeedFixture';
import { assertNoReceipt, historyRequest } from './joinSeedReviewBoundaries';
import { witnessFixtureTurn, withFixtureWitness } from './witnessFixtureTurn';

function malformedEnvelopeFields(
  request: CommitProjectionSourceCommitRequest<State>,
  seeded: CommitProjectionSourceCommitRequest<State>,
  ordinary: Partial<CommitProjectionSourceCommitRequest<State>>,
  onGetter: () => void
) {
  return (['additionalWrites', 'joinMembershipFences'] as const).flatMap((key) => {
    const omitted = { ...request };
    delete omitted[key];
    const value = seeded[key];
    const getter = () => {
      onGetter();
      return value;
    };
    return [
      [`${key}/inherited`, Object.setPrototypeOf({ ...omitted }, { [key]: value })],
      [
        `${key}/inherited-getter`,
        Object.setPrototypeOf(
          { ...omitted },
          {
            get [key]() {
              return getter();
            }
          }
        )
      ],
      [
        `${key}/inherited-ordinary-getter`,
        Object.setPrototypeOf(
          { ...omitted },
          {
            get [key]() {
              onGetter();
              return ordinary[key];
            }
          }
        )
      ],
      [`${key}/own-getter`, Object.defineProperty({ ...omitted }, key, { enumerable: true, get: getter })],
      [
        `${key}/own-getter-undefined`,
        Object.defineProperty({ ...omitted }, key, {
          enumerable: true,
          get() {
            onGetter();
          }
        })
      ],
      [`${key}/hidden`, Object.defineProperty({ ...omitted }, key, { value })]
    ] as const;
  });
}

async function assertRejectedEnvelope(
  backend: Backend,
  store: ReturnType<Backend['store']>,
  invalid: CommitProjectionSourceCommitRequest<State>,
  original: ProjectionSourceCommitSnapshot<State>,
  label: string,
  baseline: Awaited<ReturnType<typeof read>>,
  client?: MongoClient
) {
  let commands = 0;
  const command = () => {
    commands++;
  };
  client?.on('commandStarted', command);
  try {
    const result = await store.commitProjectionSourceCommit(invalid, original);
    assert.equal(result.status, 'rejected', `${label}: ${JSON.stringify(result)}`);
    assert.equal(result.category, 'terminal', label);
    assert.equal(result.retryable, false, label);
  } finally {
    client?.off('commandStarted', command);
  }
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
  const request: CommitProjectionSourceCommitRequest<State> =
    mode === 'versioned'
      ? { ...ordinary, joinSeedVersion: 1, joinMembershipFences: fences }
      : mode === 'proxy-ordinary-fields'
        ? { ...ordinary, ...ordinaryFields }
        : { ...ordinary, joinMembershipFences: [] };
  let getterReads = 0;
  const cases =
    mode === 'ordinary' || mode === 'versioned'
      ? malformedEnvelopeFields(request, seeded, ordinaryFields, () => {
          getterReads++;
        })
      : [];
  const baseline = await read(backend, source, 'a');
  const store = backend.store();
  const original = await witnessFixtureTurn(store, request);
  const unversionedSeed: CommitProjectionSourceCommitRequest<State> = { ...ordinary, additionalWrites: [append], joinMembershipFences: joinMembershipFences! };
  const wrongRoute = withFixtureWitness(mode === 'versioned' ? request : unversionedSeed, original);
  for (const [label, invalid] of cases) {
    await assertRejectedEnvelope(backend, store, withFixtureWitness(invalid, original), original, label, baseline, client);
  }
  await assertRejectedEnvelope(
    backend,
    store,
    mode === 'ordinary' ? wrongRoute : new Proxy(wrongRoute, {}),
    original,
    'seed-metadata-in-wrong-route',
    baseline,
    client
  );
  assert.equal(getterReads, 0);
  const witnessed = withFixtureWitness(request, original);
  const result = await store.commitProjectionSourceCommit(
    mode.startsWith('proxy')
      ? new Proxy<CommitProjectionSourceCommitRequest<State>>(witnessed, {
          getOwnPropertyDescriptor: Reflect.getOwnPropertyDescriptor,
          getPrototypeOf: Reflect.getPrototypeOf,
          get: Reflect.get
        })
      : witnessed,
    original
  );
  assert.equal(result.status, 'committed', JSON.stringify(result));
  const saved = await read(backend, source, 'a');
  assert.equal(saved.progress, 0);
  assert.equal(saved.states[0]?.total, 25);
  assert.equal(saved.row.seeds, undefined);
  assert.deepEqual(saved.row.targetDocumentIds, request.joinMembershipFences?.length ? ['a'] : []);
  const receipts = await backend.history();
  assert.deepEqual(
    receipts.map((receipt) => receipt.targets[0]?.transitions[0]),
    mode === 'proxy-ordinary-fields' ? [transition] : []
  );
  console.log(
    JSON.stringify({
      scenario: 'raw-write-envelope-routing',
      mode,
      rejected: cases.length + 1,
      getterReads,
      rejectedMongoCommands: client ? 0 : undefined,
      committed: result.status
    })
  );
}
