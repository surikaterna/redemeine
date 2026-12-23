import { runInNewContext } from 'node:vm';
import { describe, expect, test } from '@jest/globals';
import {
  isCompleteCommitRangeCapability,
  isProjectionJsonValue,
  projectionBase64Url22ToUuid,
  projectionUuidToBase64Url22,
  validateCompleteCommitRange,
  validateProjectionSourceCommit
} from '../src';
import type {
  CommitProjectionSourceCommitRequest,
  ProjectionCompleteCommitRangeRequest,
  ProjectionSourceCheckpoint,
  ProjectionSourceCommit,
  ProjectionSourceCommitStorePort
} from '../src';

const streamId = '00112233-4455-6677-8899-aabbccddeeff';

function createCommit(sequence = 0): ProjectionSourceCommit {
  return {
    streamId,
    commitId: '123e4567-e89b-12d3-a456-426614174000',
    commitSequence: sequence,
    events: [
      {
        eventId: '123e4567-e89b-12d3-a456-426614174001',
        eventIndex: 0,
        streamVersion: 4,
        aggregateType: 'invoice',
        aggregateId: 'invoice-1',
        type: 'invoice.created.event',
        payload: { amount: 42 },
        timestamp: '2026-09-22T10:00:00.000Z'
      },
      {
        eventId: '123e4567-e89b-12d3-a456-426614174002',
        eventIndex: 1,
        streamVersion: 5,
        aggregateType: 'invoice',
        aggregateId: 'invoice-1',
        type: 'invoice.approved.event',
        payload: { approver: 'operator' },
        timestamp: '2026-09-22T10:00:00.001Z'
      }
    ]
  };
}

describe('complete projection source commits', () => {
  test('accepts shared plain records across realms but rejects non-JSON object graphs', () => {
    const shared: unknown = runInNewContext('({ nested: [null, true, 1, "x"] })');
    expect(isProjectionJsonValue([shared, shared])).toBe(true);
    const cycle: unknown[] = [];
    cycle.push(cycle);
    const accessor = Object.defineProperty({}, 'key', {
      enumerable: true,
      get() {
        throw new Error('getter invoked');
      }
    });
    for (const invalid of [
      Object.create(null),
      Object.create({ inherited: true }),
      new Date(),
      Infinity,
      NaN,
      undefined,
      cycle,
      accessor,
      Object.defineProperty({}, 'hidden', { value: true }),
      { [Symbol()]: 0 },
      Array(1),
      Object.assign(Array(1), { extra: 1 }),
      Object.assign([1], { extra: 2 })
    ]) {
      expect(isProjectionJsonValue({ nested: invalid })).toBe(false);
    }
    const commit = createCommit();
    commit.events[0].payload = { nested: Object.create(null) };
    expect(validateProjectionSourceCommit(commit)).toEqual({ valid: false, issues: ['events[0].payload'] });
  });

  test('accepts sequence zero and contiguous event indexes and versions', () => {
    const result = validateProjectionSourceCommit(createCommit());
    expect(result.valid).toBe(true);
  });

  test('rejects malformed UUIDs, unsafe JSON, and incomplete event ordering', () => {
    const invalid = createCommit();
    const events = invalid.events.map((event, index) => (index === 1 ? { ...event, eventIndex: 2, streamVersion: 7, payload: { amount: Number.NaN } } : event));

    const result = validateProjectionSourceCommit({
      ...invalid,
      commitId: invalid.commitId.toUpperCase(),
      events
    });
    expect(result).toEqual({
      valid: false,
      issues: expect.arrayContaining(['commitId', 'events[1].eventIndex', 'events[1].streamVersion', 'events[1].payload'])
    });
  });

  test('keeps checkpoint absence distinct from sequence zero and excludes commit identity', () => {
    const absent: ProjectionSourceCheckpoint | null = null;
    const atZero: ProjectionSourceCheckpoint = { sequence: 0 };
    expect(absent).toBeNull();
    expect(atZero.sequence).toBe(0);
    // @ts-expect-error projection checkpoints contain sequence only
    const invalid: ProjectionSourceCheckpoint = { sequence: 0, commitId: 'not-checkpoint-data' };
    void invalid;
  });
});

describe('canonical UUID base64url codec', () => {
  test.each([
    ['00000000-0000-0000-0000-000000000000', 'AAAAAAAAAAAAAAAAAAAAAA'],
    ['00112233-4455-6677-8899-aabbccddeeff', 'ABEiM0RVZneImaq7zN3u_w'],
    ['ffffffff-ffff-ffff-ffff-ffffffffffff', '_____________________w']
  ])('round-trips %s', (uuid, encoded) => {
    expect(projectionUuidToBase64Url22(uuid)).toBe(encoded);
    expect(projectionBase64Url22ToUuid(encoded)).toBe(uuid);
  });

  test('rejects noncanonical and padded values', () => {
    expect(() => projectionUuidToBase64Url22(streamId.toUpperCase())).toThrow(TypeError);
    expect(() => projectionBase64Url22ToUuid('AAAAAAAAAAAAAAAAAAAAAA==')).toThrow(TypeError);
    expect(() => projectionBase64Url22ToUuid('AAAAAAAAAAAAAAAAAAAAAB')).toThrow(TypeError);
  });
});

describe('ordering and range contracts', () => {
  test('requires contiguous same-source commits, exact continuation and honest pagination', () => {
    const request = { sourceId: streamId, afterSequence: 0, throughSequence: 2, maxCommits: 1, maxBytes: 512 };
    const commit = createCommit(1);
    const page = {
      status: 'complete' as const,
      commits: [{ commit, encodedByteLength: 512 }],
      encodedByteLength: 512,
      continuationAfterSequence: 1,
      hasMore: true
    };
    expect(validateCompleteCommitRange(request, page).valid).toBe(true);
    expect(validateCompleteCommitRange(request, { ...page, hasMore: false }).issues).toEqual(['range_coverage']);
    expect(validateCompleteCommitRange({ ...request, throughSequence: 1 }, page).issues).toEqual(['has_more']);
    expect(validateCompleteCommitRange(request, { ...page, continuationAfterSequence: 0 }).issues).toEqual(['continuation']);
    commit.streamId = commit.commitId;
    commit.commitSequence = 2;
    commit.events[0].payload = { value: Infinity };
    expect(validateCompleteCommitRange(request, { ...page, continuationAfterSequence: 2, hasMore: false }).issues).toEqual([
      'commit[2]',
      'source[2]',
      'sequence[2]'
    ]);
  });

  test('requires explicit complete unsliced capability', () => {
    expect(
      isCompleteCommitRangeCapability({
        completeCommitBoundaries: true,
        unslicedCommitEvents: true
      })
    ).toBe(true);
    expect(
      isCompleteCommitRangeCapability({
        completeCommitBoundaries: true,
        unslicedCommitEvents: false
      })
    ).toBe(false);
  });

  test('accepts byte-accounted complete contiguous ranges and rejects sliced boundaries', () => {
    const request: ProjectionCompleteCommitRangeRequest = {
      sourceId: streamId,
      afterSequence: null,
      throughSequence: 0,
      maxCommits: 10,
      maxBytes: 1_024
    };
    expect(
      validateCompleteCommitRange(request, {
        status: 'complete',
        commits: [{ commit: createCommit(0), encodedByteLength: 512 }],
        encodedByteLength: 512,
        continuationAfterSequence: 0,
        hasMore: false
      }).valid
    ).toBe(true);
    expect(
      validateCompleteCommitRange(request, {
        status: 'incomplete',
        reason: 'sliced_boundary',
        details: 'first event was sliced by the upstream query',
        continuationAfterSequence: null
      })
    ).toEqual({ valid: false, issues: ['sliced_boundary'] });
  });

  test('rejects invalid limits, byte mismatches, excess counts, and out-of-range commits', () => {
    const request = {
      sourceId: streamId,
      afterSequence: 0,
      throughSequence: 1,
      maxCommits: 0,
      maxBytes: 500
    };
    const result = validateCompleteCommitRange(request, {
      status: 'complete',
      commits: [
        { commit: createCommit(1), encodedByteLength: 300 },
        { commit: createCommit(2), encodedByteLength: 300 }
      ],
      encodedByteLength: 599,
      continuationAfterSequence: 2,
      hasMore: false
    });
    expect(result.issues).toEqual(expect.arrayContaining(['request.maxCommits', 'max_commits', 'boundary[2]', 'encoded_bytes_mismatch', 'max_bytes']));
    expect(
      validateCompleteCommitRange(
        {
          ...request,
          maxCommits: 1,
          maxBytes: Number.MAX_SAFE_INTEGER + 1
        },
        {
          status: 'complete',
          commits: [],
          encodedByteLength: 0,
          continuationAfterSequence: 0,
          hasMore: false
        }
      ).issues
    ).toContain('request.maxBytes');
  });

  test('reports an oversized first commit without advancing continuation', () => {
    const request: ProjectionCompleteCommitRangeRequest = {
      sourceId: streamId,
      afterSequence: 4,
      throughSequence: 8,
      maxCommits: 2,
      maxBytes: 1_024
    };
    expect(
      validateCompleteCommitRange(request, {
        status: 'oversized_commit',
        sourceId: streamId,
        commitSequence: 5,
        commitId: '123e4567-e89b-12d3-a456-426614174000',
        encodedByteLength: 1_025,
        continuationAfterSequence: 4
      })
    ).toEqual({ valid: false, issues: ['oversized_commit'] });
  });
});

describe('atomic source commit store contract', () => {
  test('selects strategy-specific sequence-only progress', async () => {
    const sourceKey = projectionUuidToBase64Url22(streamId);
    const requests: CommitProjectionSourceCommitRequest[] = [
      {
        version: 1,
        mode: 'atomic-all',
        projectionName: 'summary',
        projectionGeneration: 'v1',
        commit: createCommit(),
        finalDocuments: [{ targetDocumentId: 'doc-1', expectedRevision: null, finalDocument: { total: 42 } }],
        stagedLinks: [],
        progress: {
          strategy: 'in_document',
          targets: [{ targetDocumentId: 'doc-1', expected: {}, final: { [sourceKey]: 0 } }]
        }
      },
      {
        version: 1,
        mode: 'atomic-all',
        projectionName: 'summary',
        projectionGeneration: 'v1',
        commit: createCommit(),
        finalDocuments: [],
        stagedLinks: [],
        progress: { strategy: 'own_record', source: { sourceId: streamId, expectedSequence: null, finalSequence: 0 } }
      },
      {
        version: 1,
        mode: 'atomic-all',
        projectionName: 'effects',
        projectionGeneration: 'v1',
        commit: createCommit(),
        finalDocuments: [],
        stagedLinks: [],
        progress: { strategy: 'none' }
      }
    ];
    const store: Pick<ProjectionSourceCommitStorePort, 'commitProjectionSourceCommit'> = {
      async commitProjectionSourceCommit(request) {
        return {
          version: 1,
          status: 'committed',
          commitSequence: request.commit.commitSequence,
          documentRevisions: {},
          linkRevisions: {},
          progress: request.progress
        };
      }
    };
    const results = await Promise.all(requests.map((request) => store.commitProjectionSourceCommit(request)));
    expect(results.map((result) => result.status)).toEqual(['committed', 'committed', 'committed']);
  });
});
