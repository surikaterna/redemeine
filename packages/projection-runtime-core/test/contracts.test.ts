import { describe, expect, test } from '@jest/globals';
import type {
  ProjectionDedupeRetentionPolicy,
  ProjectionStoreAtomicManyContract,
  ProjectionStoreAtomicManyResult,
  ProjectionStoreCommitAtomicManyRequest,
  ProjectionStoreContract,
  ProjectionStoreDedupeRetentionContract,
  ProjectionStoreDocumentWrite,
  ProjectionStoreDurableDedupeContract,
  ProjectionStoreWriteFailure,
  ProjectionStoreRfc6902Operation,
  ProjectionStoreWriteWatermark
} from '../src';

describe('projection-runtime-core contract types', () => {
  test('atomicMany results include global and lane watermarks', () => {
    const atomic: ProjectionStoreAtomicManyResult = {
      status: 'committed',
      highestWatermark: { sequence: 11, timestamp: '2026-04-09T18:00:01.000Z' },
      byLaneWatermark: {
        'invoice-summary:doc-1': { sequence: 11 }
      },
      committedCount: 1
    };

    const writeWatermark: ProjectionStoreWriteWatermark = {
      checkpoint: { sequence: 11 }
    };

    expect(atomic.status).toBe('committed');
    expect(atomic.highestWatermark.sequence).toBe(11);
    expect(atomic.byLaneWatermark?.['invoice-summary:doc-1']?.sequence).toBe(11);
    expect(writeWatermark.checkpoint.sequence).toBe(11);
  });

  test('store document write contract discriminates full and patch writes', () => {
    const fullWrite: ProjectionStoreDocumentWrite<{ total: number }> = {
      documentId: 'doc-1',
      mode: 'full',
      fullDocument: { total: 11 },
      checkpoint: { sequence: 11 }
    };

    const patchWrite: ProjectionStoreDocumentWrite = {
      documentId: 'doc-1',
      mode: 'patch',
      fullDocument: { total: 12 },
      patch: [{ op: 'replace', path: '/total', value: 12 }],
      checkpoint: { sequence: 12 }
    };

    expect(fullWrite.mode).toBe('full');
    if (fullWrite.mode === 'full') {
      expect(fullWrite.fullDocument.total).toBe(11);
    }

    expect(patchWrite.mode).toBe('patch');
    if (patchWrite.mode === 'patch') {
      expect(patchWrite.patch).toEqual([{ op: 'replace', path: '/total', value: 12 }]);
    }
  });

  test('store patch contract uses RFC6902 operations', () => {
    const operations: ProjectionStoreRfc6902Operation[] = [
      { op: 'add', path: '/status', value: 'open' },
      { op: 'replace', path: '/total', value: 21 },
      { op: 'test', path: '/total', value: 21 }
    ];

    expect(operations.map((operation) => operation.op)).toEqual(['add', 'replace', 'test']);
    expect(operations[1]?.path).toBe('/total');
  });

  test('store atomicMany contract exposes highest watermark and durable dedupe semantics', async () => {
    const canonicalKey = 'invoice-summary:1:11';

    const dedupeStore: ProjectionStoreDurableDedupeContract = {
      async getDedupeCheckpoint(key) {
        return key === canonicalKey ? { sequence: 11 } : null;
      }
    };

    const dedupeRetentionPolicy: ProjectionDedupeRetentionPolicy = {
      windowMs: 30_000,
      ttlMs: 300_000,
      cleanup: {
        mode: 'scheduled',
        maxDeletesPerRun: 1_000
      }
    };

    const dedupeRetention: ProjectionStoreDedupeRetentionContract = {
      async setDedupeRetentionPolicy(policy) {
        expect(policy.cleanup?.mode).toBe('scheduled');
        expect(policy.ttlMs).toBeGreaterThanOrEqual(policy.windowMs);
      }
    };

    await dedupeRetention.setDedupeRetentionPolicy(dedupeRetentionPolicy);

    const atomicManyOnly: ProjectionStoreAtomicManyContract = {
      async commitAtomicMany(request: ProjectionStoreCommitAtomicManyRequest): Promise<ProjectionStoreAtomicManyResult> {
        if (request.writes.length === 0) {
          return {
            status: 'rejected',
            highestWatermark: null,
            failedAtIndex: 0,
            failure: {
              category: 'terminal',
              code: 'invalid-request',
              message: 'no writes',
              retryable: false
            },
            reason: 'no writes',
            committedCount: 0
          };
        }

        return {
          status: 'committed',
          highestWatermark: { sequence: 21 },
          byLaneWatermark: {
            [request.writes[0]?.routingKeySource ?? 'unknown:unknown']: { sequence: 21 }
          },
          committedCount: request.writes.length
        };
      }
    };

    const store: ProjectionStoreContract = {
      ...atomicManyOnly,
      ...dedupeStore
    };

    const rejected = await store.commitAtomicMany({ mode: 'atomic-all', writes: [] });
    expect(rejected.status).toBe('rejected');
    if (rejected.status === 'rejected') {
      expect(rejected.highestWatermark).toBeNull();
      expect(rejected.committedCount).toBe(0);
      expect(rejected.failedAtIndex).toBe(0);
      expect(rejected.failure).toEqual({
        category: 'terminal',
        code: 'invalid-request',
        message: 'no writes',
        retryable: false
      });
    }

    const committed = await store.commitAtomicMany({
      mode: 'atomic-all',
      writes: [
        {
          routingKeySource: 'invoice-summary:doc-1',
          documents: [
            {
              documentId: 'doc-1',
              mode: 'patch',
              fullDocument: { total: 21 },
              patch: [{ op: 'replace', path: '/total', value: 21 }],
              checkpoint: { sequence: 21 }
            }
          ],
          dedupe: {
            upserts: [
              {
                key: 'invoice-summary:1:21',
                checkpoint: { sequence: 21 }
              }
            ]
          }
        }
      ]
    });

    expect(committed.status).toBe('committed');
    if (committed.status === 'committed') {
      expect(committed.highestWatermark.sequence).toBe(21);
      expect(committed.committedCount).toBe(1);
      expect(committed.byLaneWatermark?.['invoice-summary:doc-1']?.sequence).toBe(21);
    }

    const dedupeCheckpoint = await store.getDedupeCheckpoint(canonicalKey);
    expect(dedupeCheckpoint?.sequence).toBe(11);
  });

  test('store failure taxonomy keeps deterministic retryability', () => {
    const conflict: ProjectionStoreWriteFailure = {
      category: 'conflict',
      code: 'occ-conflict',
      message: 'expected revision mismatch',
      retryable: true
    };

    const transient: ProjectionStoreWriteFailure = {
      category: 'transient',
      code: 'io-timeout',
      message: 'temporary network timeout',
      retryable: true
    };

    const terminal: ProjectionStoreWriteFailure = {
      category: 'terminal',
      code: 'invalid-request',
      message: 'no writes',
      retryable: false
    };

    expect(conflict.retryable).toBe(true);
    expect(transient.retryable).toBe(true);
    expect(terminal.retryable).toBe(false);

    const failures: ProjectionStoreWriteFailure[] = [conflict, transient, terminal];
    const retryabilityByCategory = Object.fromEntries(failures.map((failure) => [failure.category, failure.retryable]));

    expect(retryabilityByCategory).toEqual({
      conflict: true,
      transient: true,
      terminal: false
    });
  });
});
