import { createHash } from 'node:crypto';
import { projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import type { TapewormProjectionCommit } from '../../src';

export type Direct = 'hot' | 'shared' | 'disjoint';
export const partition = 'backlog_matched';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const initial = (id: string) => ({ id, amendments: 0, attached: true });

export function workload(shape: Direct, count: number) {
  const lanes = Array.from({ length: shape === 'hot' ? 1 : 50 }, (_, i) => ({
    sourceId: uuid(i + 1),
    id: i && shape === 'disjoint' ? `Independent${i}` : 'Order42',
    sequence: 0
  }));
  function commit(i: number, baseline = false): TapewormProjectionCommit {
    const lane = lanes[i % lanes.length]!;
    const sequence = baseline ? 0 : ++lane.sequence;
    const key = (baseline ? 100 : 1000) + 2 * i;
    return {
      id: uuid(key),
      partitionId: partition,
      streamId: lane.sourceId,
      commitSequence: sequence,
      events: [
        {
          aggregateType: 'Order',
          aggregateId: lane.id,
          id: uuid(key + 1),
          type: 'order_line.amended',
          version: sequence,
          timestamp: '2026-12-02T00:00:00.000Z',
          payload: { targets: [] }
        }
      ]
    };
  }
  const baseline = lanes.map((_, i) => commit(i, true));
  const commits = Array.from({ length: count }, (_, i) => commit(i));
  const hash = createHash('sha256');
  for (const row of commits) hash.update(JSON.stringify(row));
  return { lanes, baseline, commits, bodySha256: hash.digest('hex') };
}

export function fold(lanes: ReturnType<typeof workload>['lanes']) {
  return Array.from(new Set([...lanes.map((lane) => lane.id), 'D']), (id) => {
    const touched = lanes.filter((lane) => lane.id === id && lane.sequence > 0);
    const amendments = touched.reduce((sum, lane) => sum + lane.sequence, 0);
    const sourceProgress = Object.fromEntries(touched.map((lane) => [projectionUuidToBase64Url22(lane.sourceId), lane.sequence]));
    return { _id: id, state: { ...initial(id), amendments }, revision: amendments + 1, ...(amendments && { sourceProgress }) };
  });
}
