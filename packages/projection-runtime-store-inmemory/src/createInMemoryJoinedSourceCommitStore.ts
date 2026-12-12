import {
  bindJoinedSourceCommitStore,
  prepareProjectionSeedWrite,
  validateCommitProjectionSourceCommitRelationships,
  type JoinedSourceCommitScope,
  type ProjectionSourceCommitSnapshot,
  type ProjectionSourceCommitStorePort
} from '@redemeine/projection-runtime-core';
import { matchesJoinedCommit, observeJoinedCommit, type JoinedCommitEvidence } from './internal/joinedCommitEvidence';
import { commitV2, createV2State, loadV2Snapshot } from './internal/sourceCommitV2';
import type { StoredDocument } from './internal/storedDocument';

export interface InMemoryJoinedSourceCommitBootstrap<TState> {
  readonly store: ReturnType<typeof bindJoinedSourceCommitStore<TState>>;
  readChanges(): ReturnType<typeof changes>;
}

function changes(state: ReturnType<typeof createV2State>) {
  return [...state.changes.values()].flatMap((result) => structuredClone(result.additionalWrites ?? []));
}

/** In-memory counterpart of a dedicated native set-v1 namespace. */
export function createInMemoryJoinedSourceCommitStore<TState>(scope: JoinedSourceCommitScope): InMemoryJoinedSourceCommitBootstrap<TState> {
  let documents = new Map<string, StoredDocument<TState>>();
  let state = createV2State();
  const reads = new WeakMap<ProjectionSourceCommitSnapshot<TState>, JoinedCommitEvidence<TState>>();
  const engine: ProjectionSourceCommitStorePort<TState> = {
    projectionChangesCapability: 'atomic-turn-receipts-v1',
    sourceCommitSnapshotCapability: 'revision-cas-v1',
    joinSeedCapability: 'atomic-join-seed-v1',
    async loadProjectionSourceCommitSnapshot(request) {
      const snapshot = loadV2Snapshot(request, documents, state);
      if (!request.joinMembership) return snapshot;
      const evidence = observeJoinedCommit(request, snapshot, documents);
      snapshot.joinedCommitEvidenceCapability = 'read-bound-original-v2';
      Object.defineProperty(snapshot, 'joinedCommitReadId', { value: evidence.readId, enumerable: true });
      reads.set(snapshot, evidence);
      if (evidence.seedReadSet) snapshot.joinSeedReadSet = 'revision-cas-v1';
      return snapshot;
    },
    async commitProjectionSourceCommit(request, snapshot) {
      const prepared = prepareProjectionSeedWrite(request);
      if (typeof prepared === 'string') return terminal(prepared);
      const malformed = validateCommitProjectionSourceCommitRelationships(prepared);
      if (malformed) return terminal(malformed);
      const original = snapshot && reads.get(snapshot);
      if (!original || !matchesJoinedCommit(prepared, original)) {
        return terminal('Joined commit requires the original snapshot from this store.');
      }
      const unchanged = original.seedReadSet
        ? () => [...original.targets].every(([id, document]) => document === documents.get(id))
        : () => prepared.finalDocuments.every(({ targetDocumentId: id }) => original.targets.get(id) === documents.get(id));
      const execution = commitV2(prepared, documents, state, original.scope.prepareSourceCommit, unchanged);
      if (execution.documents && execution.state) {
        documents = execution.documents;
        state = execution.state;
      }
      return execution.result;
    }
  };
  return Object.freeze({
    store: bindJoinedSourceCommitStore(scope, engine),
    readChanges: () => changes(state)
  });
}

function terminal(reason: string) {
  return { version: 1, status: 'rejected', category: 'terminal', retryable: false, reason } as const;
}
