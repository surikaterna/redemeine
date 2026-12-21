import {
  captureProjectionSourceEvent,
  sealProjectionCaptureRequest,
  replayProjectionChangeTransition,
  type ProjectionChangeTransition,
  type ProjectionJsonValue,
  type ProjectionSourceCommit,
  type ProjectionSourceCommitSnapshot,
  type ProjectionStoreCommitAtomicManyRequest
} from '@redemeine/projection-runtime-core';

type Line = { sku: string; quantity: number };
export type Order = { lines: Line[]; shipping: { region: string; label?: string; zone?: string; priority?: boolean; 'tax.rate'?: number } };
type Edit =
  | 'RemoveMiddle'
  | 'InsertMiddle'
  | 'EditSecond'
  | 'ReplaceSecond'
  | 'RemoveLast'
  | 'Append'
  | 'Reverse'
  | 'Ship'
  | 'UndoShip'
  | 'Tax'
  | 'Opened'
  | 'AddZone'
  | 'RemoveLabel'
  | 'AddSiblings';
export interface OrderCase {
  name: string;
  edits: readonly [Edit, ...Edit[]];
  expected: Order;
  writes: readonly string[];
  nativeWrites?: readonly string[];
}

const line = (sku: string, quantity = 1): Line => ({ sku, quantity });
const order = (...lines: Line[]): Order => ({ lines, shipping: { region: 'EU', label: 'standard' } });
export const baselineOrder = order(line('a'), line('b'), line('c'));
export const orderSourceId = '00000000-0000-4000-8000-000000000001';

export const orderCases: readonly OrderCase[] = [
  { name: 'middle removal', edits: ['RemoveMiddle'], expected: order(line('a'), line('c')), writes: ['$set:state.lines'] },
  { name: 'middle insertion', edits: ['InsertMiddle'], expected: order(line('a'), line('d'), line('b'), line('c')), writes: ['$set:state.lines'] },
  { name: 'remove then edit moved line', edits: ['RemoveMiddle', 'EditSecond'], expected: order(line('a'), line('c', 4)), writes: ['$set:state.lines'] },
  {
    name: 'independent events',
    edits: ['EditSecond', 'Ship'],
    expected: { ...order(line('a'), line('b', 4), line('c')), shipping: { ...baselineOrder.shipping, region: 'US' } },
    writes: ['$set:state.lines.1.quantity', '$set:state.shipping.region']
  },
  { name: 'metadata only', edits: ['Opened', ...Array<'Opened'>(31).fill('Opened')], expected: baselineOrder, writes: [] },
  { name: 'net no-op', edits: ['Ship', 'UndoShip'], expected: baselineOrder, writes: [] },
  {
    name: 'literal dotted key',
    edits: ['Tax'],
    expected: { ...baselineOrder, shipping: { ...baselineOrder.shipping, 'tax.rate': 5 } },
    writes: ['$set:state']
  },
  {
    name: 'safe leaf unset and insert',
    edits: ['RemoveLabel', 'AddZone'],
    expected: { ...baselineOrder, shipping: { region: 'EU', zone: '3' } },
    writes: ['$set:state.shipping.zone', '$unset:state.shipping.label']
  },
  {
    name: 'new siblings in BSON order',
    edits: ['AddSiblings'],
    expected: { ...baselineOrder, shipping: { ...baselineOrder.shipping, zone: '3', priority: true } },
    writes: ['$set:state']
  },
  { name: 'nested line edit', edits: ['EditSecond'], expected: order(line('a'), line('b', 4), line('c')), writes: ['$set:state.lines.1.quantity'] },
  {
    name: 'line replacement',
    edits: ['ReplaceSecond'],
    expected: order(line('a'), line('d'), line('c')),
    writes: ['$set:state.lines.1'],
    nativeWrites: ['$set:state.lines.1.sku']
  },
  {
    name: 'array reorder',
    edits: ['Reverse'],
    expected: order(line('c'), line('b'), line('a')),
    writes: ['$set:state.lines.0', '$set:state.lines.2'],
    nativeWrites: ['$set:state.lines.0.sku', '$set:state.lines.2.sku']
  },
  { name: 'last line removal', edits: ['RemoveLast'], expected: order(line('a'), line('b')), writes: ['$pop:state.lines'] },
  { name: 'append line', edits: ['Append'], expected: order(line('a'), line('b'), line('c'), line('d')), writes: ['$push:state.lines'] }
];

export function stateWriteShape(update: Record<string, Record<string, unknown>>): string[] {
  return Object.entries(update)
    .flatMap(([modifier, fields]) =>
      Object.keys(fields)
        .filter((path) => path === 'state' || path.startsWith('state.'))
        .map((path) => `${modifier}:${path}`)
    )
    .sort();
}

export function orderSnapshotRequest(scenario: OrderCase) {
  return {
    projectionName: scenario.name,
    projectionGeneration: 'g1',
    targetDocumentIds: [scenario.name],
    links: [],
    progressStrategy: 'own_record' as const,
    sourceId: orderSourceId
  };
}

const edits: Record<Edit, (draft: Order) => void> = {
  Opened() {},
  RemoveMiddle(draft) {
    draft.lines.splice(1, 1);
  },
  InsertMiddle(draft) {
    draft.lines.splice(1, 0, line('d'));
  },
  EditSecond(draft) {
    draft.lines[1]!.quantity = 4;
  },
  ReplaceSecond(draft) {
    draft.lines[1] = line('d');
  },
  RemoveLast(draft) {
    draft.lines.pop();
  },
  Append(draft) {
    draft.lines.push(line('d'));
  },
  Reverse(draft) {
    draft.lines.reverse();
  },
  Ship(draft) {
    draft.shipping.region = 'US';
  },
  UndoShip(draft) {
    draft.shipping.region = 'EU';
  },
  Tax(draft) {
    draft.shipping['tax.rate'] = 5;
  },
  AddZone(draft) {
    draft.shipping.zone = '3';
  },
  RemoveLabel(draft) {
    delete draft.shipping.label;
  },
  AddSiblings(draft) {
    draft.shipping.zone = '3';
    draft.shipping.priority = true;
  }
};

export function orderTurn(scenario: OrderCase, sequence: 0 | 1, snapshot: ProjectionSourceCommitSnapshot<Order>, recording = true) {
  const types = sequence === 0 ? ['Opened'] : scenario.edits;
  const events = types.map((type, eventIndex) => ({
    type,
    eventIndex,
    eventId: `00000000-0000-4000-8001-${String(sequence * 10 + eventIndex).padStart(12, '0')}`,
    streamVersion: sequence + eventIndex,
    aggregateType: 'Order',
    aggregateId: 'order',
    payload: {},
    timestamp: '2026-09-22T00:00:00.000Z'
  })) as unknown as ProjectionSourceCommit['events'];
  const source = { streamId: orderSourceId, commitSequence: sequence, events, commitId: `00000000-0000-4000-8000-${String(sequence + 10).padStart(12, '0')}` };
  const targetDocumentId = scenario.name;
  let state = snapshot.targets[0]?.state ?? structuredClone(baselineOrder);
  const transitions = events.map((event) => {
    const result = captureProjectionSourceEvent(state, event, edits[event.type as Edit], sequence === 0, { snapshot, targetId: targetDocumentId });
    if (!result.transition) throw new Error('Missing order edit');
    state = result.state;
    return result.transition;
  });
  return sealProjectionCaptureRequest<Order>({
    version: 1,
    mode: 'atomic-all',
    projectionName: scenario.name,
    projectionGeneration: 'g1',
    commit: source,
    stagedLinks: [],
    finalDocuments: [{ targetDocumentId, expectedRevision: sequence || null, finalDocument: state, statePatch: { kind: 'ordered', transitions } }],
    progress: { strategy: 'own_record', source: { sourceId: orderSourceId, expectedSequence: sequence ? 0 : null, finalSequence: sequence } },
    ...(recording ? { additionalWrites: [{ kind: 'projection_changes', collection: 'orders_view', targets: [{ targetDocumentId, transitions }] }] } : {})
  });
}

export function replayOrderEdits(transitions: readonly ProjectionChangeTransition[]): ProjectionJsonValue[] {
  let state: ProjectionJsonValue = baselineOrder;
  return transitions.map((transition) => {
    const next = replayProjectionChangeTransition(state, transition);
    if (next === undefined) throw new Error('Could not replay recorded order transition');
    state = next;
    return next;
  });
}

export function legacyOrderWrite(scenario: OrderCase, documentId = scenario.name) {
  const request = orderTurn(scenario, 1, {
    ownRecordSequence: 0,
    links: [],
    targets: [{ targetDocumentId: scenario.name, state: baselineOrder, revision: 1, sourceProgress: {} }]
  });
  const patch = request.additionalWrites![0].targets[0]!.transitions[0]!.patch;
  return {
    mode: 'atomic-all' as const,
    writes: [
      {
        routingKeySource: `Order:${scenario.name}`,
        dedupe: { upserts: [] },
        documents: [
          {
            mode: 'patch' as const,
            documentId,
            fullDocument: scenario.expected,
            patch,
            checkpoint: { sequence: 1 },
            precondition: { expectedRevision: 0 }
          }
        ]
      }
    ]
  } satisfies ProjectionStoreCommitAtomicManyRequest<Order>;
}
