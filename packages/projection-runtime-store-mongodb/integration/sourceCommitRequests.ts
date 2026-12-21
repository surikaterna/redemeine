import assert from 'node:assert/strict';
import {
  captureProjectionSourceEvent,
  sealProjectionCaptureRequest,
  type CommitProjectionSourceCommitRequest,
  projectionUuidToBase64Url22,
  type ProjectionSourceCommit,
  type ProjectionSourceCommitSnapshot
} from '@redemeine/projection-runtime-core';
import type { MongoProjectionStore } from '../src';

export type State = {
  quantity: number;
  lastUpdated?: string;
  nested?: { quantity: number };
  items?: Map<string, number> | Set<string> | null;
  when?: Date;
  lines?: { when: Date }[];
};
export const sourceId = '00000000-0000-4000-8000-000000000001';
export const sourceKey = projectionUuidToBase64Url22(sourceId);
export const progressKey = (name: string) => `${name}\0g1\0${sourceId}`;

export function source(sequence: number): ProjectionSourceCommit {
  const id = String(sequence + 1).padStart(12, '0');
  return {
    streamId: sourceId,
    commitSequence: sequence,
    commitId: `00000000-0000-4000-8000-${id}`,
    events: [
      {
        eventIndex: 0,
        eventId: `00000000-0000-4000-8001-${id}`,
        streamVersion: sequence,
        aggregateType: 'Order',
        aggregateId: 'one',
        type: 'Change',
        payload: {},
        timestamp: '2026-09-22T00:00:00.000Z'
      }
    ]
  };
}

export function quantityRequest(
  projectionName: string,
  snapshot: ProjectionSourceCommitSnapshot<State>,
  commit: ProjectionSourceCommit,
  strategy: 'in_document' | 'own_record',
  values: State,
  recording = false
): CommitProjectionSourceCommitRequest<State> {
  const finalDocuments = snapshot.targets.map(({ targetDocumentId, state, revision }) => {
    const captured = captureProjectionSourceEvent(
      state!,
      commit.events[0],
      (draft) => {
        Object.assign(draft, values);
      },
      false,
      { snapshot, targetId: targetDocumentId }
    );
    assert(captured.transition);
    return {
      targetDocumentId,
      expectedRevision: revision,
      finalDocument: captured.state,
      statePatch: { kind: 'ordered' as const, transitions: [captured.transition] }
    };
  });
  const targets = finalDocuments.map(({ targetDocumentId, statePatch }) => ({ targetDocumentId, transitions: statePatch.transitions }));
  return sealProjectionCaptureRequest({
    version: 1,
    mode: 'atomic-all',
    projectionName,
    projectionGeneration: 'g1',
    commit,
    stagedLinks: [],
    finalDocuments,
    progress:
      strategy === 'own_record'
        ? { strategy, source: { sourceId, expectedSequence: commit.commitSequence - 1, finalSequence: commit.commitSequence } }
        : { strategy, targets: [{ targetDocumentId: projectionName, expected: { [sourceKey]: 0 }, final: { [sourceKey]: 1 } }] },
    ...(recording ? { additionalWrites: [{ kind: 'projection_changes', collection: 'views', targets }] } : {})
  });
}

export function inlineSnapshot(store: MongoProjectionStore<State>, id: string, recording: boolean) {
  return store.loadProjectionSourceCommitSnapshot({
    projectionName: id,
    projectionGeneration: 'g1',
    prepareSourceCommit: true,
    progressStrategy: 'in_document',
    targetDocumentIds: [id],
    links: [],
    ...(recording ? { changeIdentity: { sourceId, commitId: source(1).commitId, commitSequence: 1, collection: 'views' } } : {})
  });
}

export function inlineRequest(id: string, captured: ReturnType<typeof captureProjectionSourceEvent<State>>, recording: boolean) {
  assert(captured.transition);
  const transitions = [captured.transition];
  return sealProjectionCaptureRequest({
    version: 1,
    mode: 'atomic-all',
    projectionName: id,
    projectionGeneration: 'g1',
    commit: source(1),
    stagedLinks: [],
    finalDocuments: [{ targetDocumentId: id, expectedRevision: 1, finalDocument: captured.state, statePatch: { kind: 'ordered', transitions } }],
    progress: { strategy: 'in_document', targets: [{ targetDocumentId: id, expected: { [sourceKey]: 0 }, final: { [sourceKey]: 1 } }] },
    ...(recording ? { additionalWrites: [{ kind: 'projection_changes', collection: 'views', targets: [{ targetDocumentId: id, transitions }] }] } : {})
  });
}
