import type { ClientSession } from 'mongodb';
import type { JoinedInventory } from './joinedCutover';

/** Approval for a fresh set-v1 namespace, not an inventory import. */
export interface ApprovedJoinedSetInventory {
  readonly format: 'set-v1';
  readonly projectionName: string;
  readonly generation: string;
  readonly linkNamespace: string;
  readonly documentNamespace: string;
  readonly expectedSets: readonly [];
  readonly maxLinkRows: 0;
  readonly maxEdges: 0;
  readonly maxTargetBytes: 0;
  readonly knownEmpty: true;
  readonly emptyInventoryReference: string;
}

export function validateJoinedSetInventory(item: ApprovedJoinedSetInventory): void {
  const fields = ['format', 'projectionName', 'generation', 'linkNamespace', 'documentNamespace',
    'expectedSets', 'maxLinkRows', 'maxEdges', 'maxTargetBytes', 'knownEmpty', 'emptyInventoryReference'];
  if (Object.keys(item).length !== fields.length || !fields.every((field) => Object.hasOwn(item, field))
    || item.format !== 'set-v1' || !Array.isArray(item.expectedSets) || item.expectedSets.length !== 0
    || item.maxLinkRows !== 0 || item.maxEdges !== 0 || item.maxTargetBytes !== 0 || item.knownEmpty !== true
    || typeof item.emptyInventoryReference !== 'string' || !item.emptyInventoryReference.trim()) {
    throw new Error('Native joined approval requires an empty membership and view namespace; inventory import is not supported.');
  }
}

export async function verifyInitialMembershipSets(resource: JoinedInventory, session: ClientSession): Promise<void> {
  for (const collection of [resource.links, resource.documents]) {
    if (await collection.findOne({}, { hint: { _id: 1 }, projection: { _id: 1 }, session })) {
      throw new Error(`Native joined resource ${collection.namespace} must be empty before admission.`);
    }
  }
}
