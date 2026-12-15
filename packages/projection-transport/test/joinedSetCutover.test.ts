import { expect, test } from '@jest/globals';
import { validateJoinedSetInventory, type ApprovedJoinedSetInventory } from '../src/joinedSetCutover';

const inventory: ApprovedJoinedSetInventory = {
  format: 'set-v1', projectionName: 'boards', generation: 'next', linkNamespace: 'example.members',
  documentNamespace: 'example.views', expectedSets: [], maxLinkRows: 0, maxEdges: 0, maxTargetBytes: 0,
  knownEmpty: true, emptyInventoryReference: 'new isolated generation'
};

test('requires a native-empty approval; neither tombstones nor populated inventory are authorized', () => {
  expect(() => validateJoinedSetInventory(inventory)).not.toThrow();
  for (const fields of [{ knownEmpty: undefined }, { maxLinkRows: 1 }, { emptyInventoryReference: ' ' },
    { expectedSets: [{ aggregateType: 'Order', aggregateId: 'gone', targetDocumentIds: [] }] },
    { expectedSets: [{ aggregateType: 'Order', aggregateId: 'live', targetDocumentIds: ['A', 'B'] }] }]) {
    const invalid = { ...inventory, ...fields } as ApprovedJoinedSetInventory;
    expect(() => validateJoinedSetInventory(invalid)).toThrow(/inventory import is not supported/);
  }
});
