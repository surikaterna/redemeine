import type { IBaseEvent, ICommit } from 'tapeworm';
export const SOURCE_ID = '11111111-1111-4111-8111-111111111111';
export const PARTITION_ID = 'orders';
export interface StackEvent extends IBaseEvent {
  aggregateType: string;
  aggregateId: string;
  payload: { amount: number };
  timestamp: string;
}

export function tapewormCommit(sequence: number, amounts: readonly number[]): ICommit<StackEvent> {
  const offset = sequence === 0 ? 0 : sequence + 1;
  return {
    id: `22222222-2222-4222-8222-${String(sequence).padStart(12, '0')}`,
    partitionId: PARTITION_ID,
    streamId: SOURCE_ID,
    commitSequence: sequence,
    headers: { trace: `commit-${sequence}` },
    metadata: { source: 'real-stack' },
    events: amounts.map((amount, index) => ({
      id: `33333333-3333-4333-8333-${String(offset + index).padStart(12, '0')}`,
      type: 'Changed',
      version: offset + index,
      aggregateType: 'Order',
      aggregateId: 'one',
      payload: { amount },
      timestamp: '2026-09-22T00:00:00.000Z',
      headers: { event: index },
      metadata: { sequence }
    }))
  };
}
