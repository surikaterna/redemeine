import { expect, jest, test } from '@jest/globals';
import { joinInitializer } from '@redemeine/projection';
import { bindJoinSeedReader, type JoinSeedRead } from '../src/joinSeedReaders';
import { readJoinSeed } from '../src/readJoinSeed';

const binding = joinInitializer({ aggregateType: 'Order', initialState: { value: 0 } }, { from: 'snapshot' });
const identity = { aggregateType: 'Order', aggregateId: 'id', documentId: 'id', from: 'snapshot', seedName: 'Order', seedGeneration: 'one' };
const position = { kind: 'throughCommit', streamId: '00000000-0000-4000-8000-000000000010', commitSequence: 0 };
const provenance = { ...identity, position };
const seed = { state: { value: 1 }, provenance };

function read(result: unknown, policy: 'proven' | 'bestEffort' = 'proven') {
  const reader = bindJoinSeedReader(binding, {
    seedGeneration: 'one',
    policy,
    // The provider is an untrusted runtime boundary.
    readOne: async () => result as JoinSeedRead<{ value: number }>
  });
  return readJoinSeed(reader, 'id', 5000);
}

test.each([identity, { ...identity, position: undefined }])('missing coverage is not explicit unknown: %p', async (proof) => {
  const result = { ...seed, provenance: proof };
  await expect(read(result)).resolves.toMatchObject({ status: 'transient' });
  await expect(read(result, 'bestEffort')).resolves.toMatchObject({ status: 'terminal' });
});

test('only explicit unknown coverage satisfies bestEffort', async () => {
  const unknown = { ...seed, provenance: { ...identity, position: { kind: 'unknown' } } };
  await expect(read(unknown, 'bestEffort')).resolves.toMatchObject({ status: 'loaded', seed: unknown });
  await expect(read(unknown)).resolves.toMatchObject({ status: 'transient' });
  await expect(read(seed, 'bestEffort')).resolves.toMatchObject({ status: 'terminal' });
  await expect(read(seed)).resolves.toMatchObject({ status: 'loaded', seed });
  expect(Object.isFrozen(seed.state)).toBe(false);
});

test('requires an enumerable state field on the reader result', async () => {
  const hidden = Object.defineProperty({ ...seed }, 'state', { enumerable: false });
  await expect(read(seed)).resolves.toMatchObject({ status: 'loaded', seed });
  await expect(read(hidden)).resolves.toMatchObject({ status: 'terminal', reason: 'Invalid join seed identity, coverage or state.' });
});

test('rejects malformed seed data without invoking accessors or proxy traps', async () => {
  const get = jest.fn();
  const ownKeys = jest.fn(() => {
    throw new Error('unexpected proxy inspection');
  });
  const accessor = (data: object, key: string) => Object.defineProperty({ ...data }, key, { get, enumerable: true });
  const badProof = (position: unknown) => ({ ...seed, provenance: { ...identity, position } });
  const malformed = {
    undefinedResult: undefined,
    wrongGeneration: { ...seed, provenance: { ...provenance, seedGeneration: 'other' } },
    wrongIdentity: { ...seed, provenance: { ...provenance, aggregateId: 'other', documentId: 'other' } },
    foreignReference: { ...seed, state: { value: { $ref: 'customers', $id: 'c-1' } } },
    result: new Proxy(seed, { ownKeys }),
    state: accessor(seed, 'state'),
    proof: accessor(seed, 'provenance'),
    proofPosition: { ...seed, provenance: accessor(provenance, 'position') },
    positionField: badProof(accessor(position, 'commitSequence')),
    nestedState: { ...seed, state: accessor(seed.state, 'value') },
    proxyState: { ...seed, state: new Proxy(seed.state, { ownKeys }) },
    proxyPosition: badProof(new Proxy(position, { ownKeys })),
    nullPosition: badProof(null)
  };
  for (const [name, result] of Object.entries(malformed)) {
    expect([name, (await read(result)).status]).toEqual([name, 'terminal']);
  }
  expect(get).not.toHaveBeenCalled();
  expect(ownKeys).not.toHaveBeenCalled();
  await expect(read({ ...seed, state: { padding: 'x'.repeat(2 ** 20) } })).resolves.toMatchObject({
    status: 'terminal',
    reason: expect.stringContaining('state exceeds capacity')
  });
});
