import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from '@jest/globals';
import {
  MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION,
  prepareProjectionSeedWrite,
  validateCommitProjectionSourceCommitRelationships,
  type CommitProjectionSourceCommitRequest
} from '@redemeine/projection-runtime-core';
import type { JoinSeedProvenance } from '@redemeine/projection';
import { orderId, turn } from '../integration/joinMembershipFixture';
import { evidence, generation, path, type State } from '../integration/joinSeedFixture';

type Request = CommitProjectionSourceCommitRequest<State>;
function invalid(request: Request) {
  const prepared = prepareProjectionSeedWrite(request);
  if (typeof prepared !== 'string') assert(validateCommitProjectionSourceCommitRelationships(prepared));
}
function valid(request: Request) {
  const prepared = prepareProjectionSeedWrite(request);
  assert(typeof prepared !== 'string');
  assert.equal(validateCommitProjectionSourceCommitRelationships(prepared), null);
  return prepared;
}

function historyRequest(source: string, proof: JoinSeedProvenance): CommitProjectionSourceCommitRequest<State> {
  const commit = turn(source, 0, orderId, [['assign', { to: 'a', amount: 25 }]]);
  const state = { total: 25, effects: ['direct'] };
  return {
    version: 1,
    mode: 'atomic-all',
    projectionName: 'boards',
    projectionGeneration: generation,
    commit,
    finalDocuments: [{ targetDocumentId: 'a', expectedRevision: null, finalDocument: state }],
    stagedLinks: [],
    joinSeedVersion: 1,
    joinMembershipFences: [{ ...path, expectedRevision: null, targetDocumentIds: ['a'], seeds: [{ targetDocumentId: 'a', provenance: proof }] }],
    progress: { strategy: 'own_record', source: { sourceId: source, expectedSequence: null, finalSequence: 0 } },
    additionalWrites: [
      {
        kind: 'projection_changes',
        collection: 'join-changes',
        targets: [
          {
            targetDocumentId: 'a',
            transitions: [
              { eventIndex: 0, eventId: commit.events[0].eventId, changeType: 'create', patch: [{ op: 'add', path: '', value: state }], joinSeeds: [proof] }
            ]
          }
        ]
      }
    ]
  };
}

test('seed history rejects malformed descriptors without invoking getters', () => {
  const source = randomUUID();
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 });
  const request = historyRequest(source, proof);
  const inherited = Object.setPrototypeOf(new Array<JoinSeedProvenance>(1), Object.assign(Object.create(Array.prototype), { 0: proof }));
  const [append] = request.additionalWrites!;
  const target = append.targets[0]!;
  const transition = target.transitions[0]!;
  const submit = (joinSeeds: readonly JoinSeedProvenance[]) =>
    invalid({
      ...request,
      additionalWrites: [{ ...append, targets: [{ ...target, transitions: [{ ...transition, joinSeeds }] }] }]
    });
  const limit = MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION;
  let getterReads = 0;
  const accessor = Object.defineProperty({ ...transition }, 'joinSeeds', {
    enumerable: true,
    get: () => Array<JoinSeedProvenance>(++getterReads <= 2 ? 1 : limit + 1).fill(proof)
  });
  const descriptor = {
    ...proof,
    position: {
      ...proof.position,
      get kind() {
        getterReads += 1;
        return 'throughCommit';
      }
    }
  };
  for (const malformed of [new Array<JoinSeedProvenance>(1), inherited, [descriptor as JoinSeedProvenance], Array<JoinSeedProvenance>(limit + 1).fill(proof)]) {
    submit(malformed);
  }
  invalid({
    ...request,
    additionalWrites: [{ ...append, targets: [{ ...target, transitions: [accessor] }] }]
  });
  assert.equal(getterReads, 0);
  valid(request);
});
test('preparation owns the maximum history and edge evidence despite caller mutation', () => {
  const source = randomUUID();
  const position = { kind: 'throughCommit' as const, streamId: source, commitSequence: 0 };
  const proof = evidence(orderId, 'projection', position);
  const later = evidence(orderId, 'projection', { ...position, commitSequence: 1 });
  const request = historyRequest(source, proof);
  const [append] = request.additionalWrites!;
  const target = append.targets[0]!;
  const limit = MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION;
  const descriptors = Array.from({ length: limit }, (_, index) => (index % 2 ? later : proof));
  const expected = descriptors.map((entry) => ({ ...entry, position: { ...entry.position } }));
  const transitions = [{ ...target.transitions[0]!, joinSeeds: descriptors }];
  const prepared = valid({
    ...request,
    additionalWrites: [{ ...append, targets: [{ ...target, transitions }] }]
  });
  position.commitSequence = 99;
  Object.assign(proof, { seedGeneration: 'caller-mutated' });
  descriptors.push(proof);
  transitions.push(transitions[0]!);
  assert.equal(descriptors.length, limit + 1);
  assert.deepEqual(
    prepared.additionalWrites?.[0].targets[0]?.transitions.map((item) => item.joinSeeds),
    [expected]
  );
  assert.deepEqual(prepared.joinMembershipFences?.[0]?.seeds?.[0]?.provenance, expected[0]);
});
test.each([true, false])('rejects inherited seed history: versioned=%s', (versioned) => {
  const source = randomUUID();
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 });
  const { joinSeedVersion, ...base } = historyRequest(source, proof);
  const [append] = base.additionalWrites!;
  const target = append.targets[0]!;
  const { joinSeeds: _, ...transition } = target.transitions[0]!;
  const request = (prototype: object): CommitProjectionSourceCommitRequest<State> => ({
    ...base,
    ...(versioned && joinSeedVersion ? { joinSeedVersion } : {}),
    joinMembershipFences: [{ ...path, expectedRevision: null, targetDocumentIds: ['a'] }],
    additionalWrites: [{ ...append, targets: [{ ...target, transitions: [Object.setPrototypeOf({ ...transition }, prototype)] }] }]
  });
  let getterReads = 0;
  const inherited = [
    { joinSeeds: [proof] },
    Object.create({
      get joinSeeds() {
        getterReads += 1;
        return undefined;
      }
    })
  ];
  for (const prototype of inherited) invalid(request(prototype));
  assert.equal(getterReads, 0);
  valid(request({ unrelated: true }));
});
test('seed metadata requires own data fields and rejects proxy prototypes without inspection', () => {
  const source = randomUUID();
  const proof = evidence(orderId, 'projection', { kind: 'throughCommit', streamId: source, commitSequence: 0 });
  const request = historyRequest(source, proof);
  const [fence] = request.joinMembershipFences!;
  const { seeds, ...bareFence } = fence!;
  const { additionalWrites, joinMembershipFences, joinSeedVersion, ...bareRequest } = request;
  const noHistory = { ...bareRequest, joinSeedVersion, joinMembershipFences };
  let getterReads = 0;
  let proxyTraps = 0;
  const getter = () => {
    getterReads++;
    return undefined;
  };
  const prototypeProxy = new Proxy(
    {},
    {
      getOwnPropertyDescriptor: () => {
        proxyTraps++;
        return undefined;
      }
    }
  );
  const inherited = Object.create(Object.defineProperty({}, 'additionalWrites', { get: getter }));
  const inheritedSeeds = Object.defineProperty({}, 'seeds', { get: getter });
  const cases = {
    inheritedHistory: Object.setPrototypeOf({ ...noHistory }, { additionalWrites }),
    inheritedHistoryGetter: Object.setPrototypeOf({ ...noHistory }, inherited),
    inheritedFences: Object.setPrototypeOf({ ...bareRequest, joinSeedVersion }, { joinMembershipFences }),
    inheritedVersion: Object.setPrototypeOf({ ...bareRequest, joinMembershipFences }, { joinSeedVersion }),
    accessorVersion: Object.defineProperty({ ...noHistory }, 'joinSeedVersion', { enumerable: true, get: getter }),
    hiddenHistory: Object.defineProperty({ ...noHistory }, 'additionalWrites', { value: additionalWrites }),
    inheritedSeeds: { ...noHistory, joinMembershipFences: [Object.setPrototypeOf({ ...bareFence }, { seeds })] },
    inheritedSeedsUnversioned: {
      ...noHistory,
      joinSeedVersion: undefined,
      joinMembershipFences: [Object.setPrototypeOf({ ...bareFence }, inheritedSeeds)]
    },
    accessorSeeds: { ...noHistory, joinMembershipFences: [Object.defineProperty({ ...bareFence }, 'seeds', { enumerable: true, get: getter })] },
    proxyPrototype: { ...noHistory, joinMembershipFences: [Object.setPrototypeOf({ ...bareFence }, prototypeProxy)] }
  };
  for (const item of Object.values(cases)) invalid(item);
  assert.deepEqual([getterReads, proxyTraps], [0, 0]);
  valid(request);
});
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
    const inherited = Object.defineProperty({}, key, { get: getter });
    const ordinaryGetter = Object.defineProperty({}, key, {
      get() {
        onGetter();
        return ordinary[key];
      }
    });
    return [
      [`${key}/inherited`, Object.setPrototypeOf({ ...omitted }, { [key]: value })],
      [`${key}/inherited-getter`, Object.setPrototypeOf({ ...omitted }, inherited)],
      [`${key}/inherited-ordinary-getter`, Object.setPrototypeOf({ ...omitted }, ordinaryGetter)],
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

test.each(['ordinary', 'versioned', 'proxy', 'proxy-ordinary-fields'])('write envelope routing: %s', (mode) => {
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
  const unversionedSeed: CommitProjectionSourceCommitRequest<State> = { ...ordinary, additionalWrites: [append], joinMembershipFences: joinMembershipFences! };
  for (const [, item] of cases) invalid(item);
  const wrongRoute = mode === 'versioned' ? request : unversionedSeed;
  invalid(mode === 'ordinary' ? wrongRoute : new Proxy(wrongRoute, {}));
  assert.equal(getterReads, 0);
  valid(mode.startsWith('proxy') ? new Proxy(request, {}) : request);
});
