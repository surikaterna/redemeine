import type {
  ProjectionSourceCommitDocument, VerifiedProjectionSourceCommitStatePatch
} from '@redemeine/projection-runtime-core';
import { BSON } from 'mongodb';
import type { MongoSourceCommitPatchDecision } from '../types';
import { authoritativeMongoEdits } from './authoritativeMongoEdits';
import { compileMongoStateDelta, formatMongoStateUpdate, type MongoStateEdit } from './mongoStateDelta';

function fullWriteReason(
  document: ProjectionSourceCommitDocument,
  legacyFence: boolean,
  patch: VerifiedProjectionSourceCommitStatePatch | undefined
): Extract<MongoSourceCommitPatchDecision, { mode: 'full' }>['reason'] | undefined {
  if (legacyFence) return 'legacy-fence';
  if (document.expectedRevision === null) return 'creation';
  if (patch) return undefined;
  const hint = document.statePatch;
  if (!hint) return 'missing-state-patch';
  if (hint.kind === 'full' && (hint.reason === 'nonportable-state' || hint.reason === 'unrepresentable-patch')) return hint.reason;
  return 'invalid-state-patch';
}

function orderedEdits(patch: VerifiedProjectionSourceCommitStatePatch): Iterable<readonly MongoStateEdit[]> {
  return {
    *[Symbol.iterator]() {
      for (const transition of patch.transitions) yield transition.patch;
    }
  };
}

export function planSourceDocumentWrite(
  document: ProjectionSourceCommitDocument,
  patch: VerifiedProjectionSourceCommitStatePatch | undefined,
  original: unknown,
  metadata: Record<string, unknown>
): { update: Record<string, unknown>; decision: MongoSourceCommitPatchDecision } {
  const reason = fullWriteReason(document, metadata.v2ObservedUpdatedAt !== undefined, patch);
  const full = { $set: { ...metadata, state: document.finalDocument } };
  if (!reason && patch) {
    if (patch.unchanged) {
      return { update: { $set: metadata }, decision: { mode: 'metadata-only' } };
    }
    const authoritative = patch.captured ? authoritativeMongoEdits(original, document.finalDocument) : undefined;
    if (authoritative?.length === 0) return { update: { $set: metadata }, decision: { mode: 'metadata-only' } };
    const delta = compileMongoStateDelta(authoritative ? [authoritative] : orderedEdits(patch), original, document.finalDocument);
    if (delta.mode === 'delta') {
      const update = formatMongoStateUpdate(delta.mutations, metadata);
      // Repeated dotted prefixes can make the modifier document larger than full-state persistence.
      return BSON.calculateObjectSize(update) <= 16 * 1024 * 1024
        ? { update, decision: { mode: 'delta' } }
        : { update: full, decision: { mode: 'full', reason: 'modifier-capacity' } };
    }
  }
  return {
    update: full,
    decision: { mode: 'full', reason: reason ?? 'unsafe-delta' }
  };
}
