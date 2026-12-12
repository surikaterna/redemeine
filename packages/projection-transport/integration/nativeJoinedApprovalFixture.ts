import type { ApprovedJoinedSetInventory, JoinedInventory } from '../src';

export function nativeJoinedInventory(resource: JoinedInventory): ApprovedJoinedSetInventory {
  const { projectionName, generation, links, documents } = resource;
  return { projectionName, generation, format: 'set-v1', linkNamespace: links.namespace, documentNamespace: documents.namespace,
    expectedSets: [], maxLinkRows: 0, maxEdges: 0, maxTargetBytes: 0,
    knownEmpty: true, emptyInventoryReference: 'isolated integration namespace' };
}
