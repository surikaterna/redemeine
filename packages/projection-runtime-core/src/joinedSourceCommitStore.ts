import { types } from 'node:util';
import { assertJoinIdentifier } from './contracts/joinMembership';
import { InvalidJoinSeedHistory, readOptionalJoinSeedField } from './contracts/joinSeedProvenance';
import { isSealedProjectionCaptureRequest } from './contracts/projectionChangeCapture';
import type {
  LoadProjectionSourceCommitSnapshotRequest,
  CommitProjectionSourceCommitRequest,
  CommitProjectionSourceCommitResult,
  JoinedSourceCommitScope,
  ProjectionSourceCommitSnapshot,
  ProjectionSourceCommitStorePort
} from './contracts/sourceCommitStore';

export type { JoinedSourceCommitScope } from './contracts/sourceCommitStore';

function validTurnEnvelope(request: CommitProjectionSourceCommitRequest, seedVersion?: 1): boolean {
  const { progress } = request;
  if (request.version !== 1 || (progress?.strategy !== 'none'
    && (progress?.strategy !== 'own_record' || progress.source?.sourceId !== request.commit?.streamId))) return false;
  const sealed = isSealedProjectionCaptureRequest(request);
  const proxy = !sealed && types.isProxy(request);
  const field = (key: 'joinSeedVersion' | 'joinMembershipFences') =>
    sealed ? request[key] : readOptionalJoinSeedField(request, key, proxy);
  try {
    const seed = field('joinSeedVersion');
    return (seed === undefined || seed === seedVersion) && Array.isArray(field('joinMembershipFences'))
      && Array.isArray(request.finalDocuments)
      && !request.finalDocuments.some(({ legacyOriginal }) => legacyOriginal !== undefined);
  } catch (error) {
    if (error instanceof InvalidJoinSeedHistory) return false;
    throw error;
  }
}

export interface JoinedSourceCommitStorePort<TState = unknown> extends ProjectionSourceCommitStorePort<TState> {
  readonly joinedSourceCommitScope: JoinedSourceCommitScope;
  readonly joinMembershipCapability: 'set-v1';
  commitProjectionSourceCommit(
    request: WitnessedJoinedSourceCommitRequest<TState>, original: ProjectionSourceCommitSnapshot<TState>
  ): Promise<CommitProjectionSourceCommitResult>;
}

export type WitnessedJoinedSourceCommitRequest<TState = unknown> = CommitProjectionSourceCommitRequest<TState> & {
  mode: 'atomic-all-joined-witnessed';
  readonly joinedCommitReadId: string;
  joinMembershipFences: NonNullable<CommitProjectionSourceCommitRequest<TState>['joinMembershipFences']>;
};

function isReceiptOnly(request: LoadProjectionSourceCommitSnapshotRequest): boolean {
  return request.joinMembership === undefined && request.progressStrategy === 'none'
    && request.changeIdentity !== undefined && request.targetDocumentIds.length === 0 && request.links.length === 0
    && request.prepareSourceCommit === undefined && request.joinedTargetDiscovery === undefined && request.joinSeedVersion === undefined;
}

/** Adapter wiring only. The engine must still verify the original read by object identity. */
export function bindJoinedSourceCommitStore<TState>(
  scope: JoinedSourceCommitScope, engine: ProjectionSourceCommitStorePort<TState>
): JoinedSourceCommitStorePort<TState> {
  const { projectionName, projectionGeneration, joinSeedVersion } = scope;
  assertJoinIdentifier(projectionName);
  assertJoinIdentifier(projectionGeneration);
  if (joinSeedVersion !== undefined && joinSeedVersion !== 1) throw new Error('Unsupported joined seed registration.');
  const inScope = (request: JoinedSourceCommitScope) => request.projectionName === projectionName
    && request.projectionGeneration === projectionGeneration
    && (request.joinSeedVersion === undefined || request.joinSeedVersion === joinSeedVersion);
  const port: JoinedSourceCommitStorePort<TState> = {
    joinedSourceCommitScope: Object.freeze({ projectionName, projectionGeneration, ...(joinSeedVersion ? { joinSeedVersion } : {}) }),
    projectionChangesCapability: engine.projectionChangesCapability,
    sourceCommitSnapshotCapability: engine.sourceCommitSnapshotCapability,
    joinedSourceCommitSnapshotCapability: engine.joinedSourceCommitSnapshotCapability,
    joinMembershipCapability: 'set-v1',
    joinSeedCapability: joinSeedVersion === 1 ? engine.joinSeedCapability : undefined,
    async loadProjectionSourceCommitSnapshot(request) {
      if (!inScope(request) || (!isReceiptOnly(request) && (request.joinMembership !== 'set-v1'
        || (request.progressStrategy !== 'none' && request.progressStrategy !== 'own_record')))) {
        throw new Error('Snapshot is outside the registered joined source commit scope.');
      }
      return engine.loadProjectionSourceCommitSnapshot(request);
    },
    async commitProjectionSourceCommit(request, snapshot) {
      if (!snapshot) {
        return { version: 1, status: 'rejected', category: 'terminal', retryable: false,
          reason: 'Joined commit requires the original snapshot from this store.' };
      }
      if (request.projectionName !== projectionName || request.projectionGeneration !== projectionGeneration
        || request.mode !== 'atomic-all-joined-witnessed' || !validTurnEnvelope(request, joinSeedVersion)) {
        return { version: 1, status: 'rejected', category: 'terminal', retryable: false,
          reason: 'Joined commit requires the original snapshot and a native witnessed turn in the registered scope.' };
      }
      return engine.commitProjectionSourceCommit(request, snapshot);
    }
  };
  Object.defineProperty(port, 'joinedSourceCommitScope', { writable: false, configurable: false });
  return Object.preventExtensions(port);
}
