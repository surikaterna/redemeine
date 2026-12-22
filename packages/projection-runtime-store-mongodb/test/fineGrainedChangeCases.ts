import type { ProjectionStoreCommitAtomicManyRequest } from '../src';

type Line = { sku: string; quantity: number };
export type Order = { lines: Line[]; shipping: { region: string; label?: string; zone?: string; priority?: boolean; 'tax.rate'?: number } };
const line = (sku: string, quantity = 1): Line => ({ sku, quantity });
const order = (...lines: Line[]): Order => ({ lines, shipping: { region: 'EU', label: 'standard' } });
export const baselineOrder = order(line('a'), line('b'), line('c'));
export const orderCases = [
  {
    name: 'middle removal',
    expected: order(line('a'), line('c')),
    patch: [
      { op: 'replace' as const, path: '/lines/1', value: line('c') },
      { op: 'remove' as const, path: '/lines/2' }
    ]
  },
  {
    name: 'middle insertion',
    expected: order(line('a'), line('d'), line('b'), line('c')),
    patch: [
      { op: 'replace' as const, path: '/lines/1', value: line('d') },
      { op: 'replace' as const, path: '/lines/2', value: line('b') },
      { op: 'add' as const, path: '/lines/3', value: line('c') }
    ]
  }
];

export function legacyOrderWrite(scenario: (typeof orderCases)[number], documentId = scenario.name) {
  const { patch } = scenario;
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
