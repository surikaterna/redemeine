import { type ProjectionGreenfieldViewWrite, readGreenfieldViewEdits } from '@redemeine/projection-runtime-core';
import { BSON, type Document } from 'mongodb';
import { compileMongoStateDelta, formatMongoStateUpdate } from '../store/mongoStateDelta';
import { assertValueDepth, maxDocumentBytes } from './bsonCapacity';
import { coalesceCapturedMongoEdits } from './capturedMongoEdits';
import type { ViewObservation } from './viewObservation';

export function prepareMongoViewDelta(
  view: ProjectionGreenfieldViewWrite,
  observed: ViewObservation,
  filter: Document,
  metadata: Document,
  collation: Document
): { update: Document; statementBytes: number } | undefined {
  const hint = readGreenfieldViewEdits(view);
  if (!hint || !Object.hasOwn(observed, 'state') || !Object.is(hint.before, observed.state)) return undefined;
  const batches = coalesceCapturedMongoEdits(hint.batches, observed.state, view.state);
  if (!batches) return undefined;
  const delta = compileMongoStateDelta(batches, observed.state, view.state);
  if (delta.mode === 'full') return undefined;

  for (const { kind, path, value } of delta.mutations.values()) {
    const depth = 2 + path.split('.').length;
    if (kind === '$set') assertValueDepth(value, depth);
    if (kind === '$push') {
      for (const item of (value as { $each: unknown[] }).$each) assertValueDepth(item, depth + 1);
    }
  }
  const update = formatMongoStateUpdate(delta.mutations, metadata);
  const updateBytes = BSON.calculateObjectSize(update);
  if (updateBytes > maxDocumentBytes) return undefined;
  const statementBytes = BSON.calculateObjectSize({ q: filter, u: null, upsert: false, collation }) + updateBytes;
  return { update, statementBytes };
}
