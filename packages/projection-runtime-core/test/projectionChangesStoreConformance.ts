import type { CommitProjectionSourceCommitRequest } from '../src';

type State = { value: number; kept?: string };
type Request = CommitProjectionSourceCommitRequest<State>;
const sourceId = '00000000-0000-4000-8000-000000000001';

export function projectionChangesRequest(sequence = 0): Request {
  const commitId = `00000000-0000-4000-8000-${String(sequence + 20).padStart(12, '0')}`;
  const eventId = `00000000-0000-4000-8000-${String(sequence + 10).padStart(12, '0')}`;
  const expectedRevision = sequence === 0 ? null : sequence;
  const value = sequence + 1;
  return {
    version: 1,
    mode: 'atomic-all',
    projectionName: 'orders',
    projectionGeneration: 'g1',
    commit: {
      streamId: sourceId,
      commitId,
      commitSequence: sequence,
      events: [
        {
          eventId,
          eventIndex: 0,
          streamVersion: sequence,
          aggregateType: 'Order',
          aggregateId: 'one',
          type: 'Changed',
          payload: {},
          timestamp: '2026-09-22T00:00:00.000Z'
        }
      ]
    },
    finalDocuments: [{ targetDocumentId: 'one', expectedRevision, finalDocument: { value, kept: 'yes' } }],
    stagedLinks:
      sequence === 0 ? [{ operation: 'subscribe', targetDocumentId: 'one', aggregateType: 'Detail', aggregateId: 'related', expectedRevision: null }] : [],
    progress: { strategy: 'none' },
    additionalWrites: [
      {
        kind: 'projection_changes',
        collection: 'order_views',
        targets: [
          {
            targetDocumentId: 'one',
            transitions: [
              {
                eventId,
                eventIndex: 0,
                changeType: sequence === 0 ? 'create' : 'update',
                patch: sequence === 0 ? [{ op: 'add', path: '', value: { value, kept: 'yes' } }] : [{ op: 'replace', path: '/value', value }]
              }
            ]
          }
        ]
      }
    ]
  };
}
