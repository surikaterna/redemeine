import {
  type ProjectionGreenfieldCommitPlan, type ProjectionGreenfieldViewVersion, type ProjectionGreenfieldViewWrite,
  ProjectionGreenfieldSnapshotError
} from '@redemeine/projection-runtime-core';
import { BSON } from 'mongodb';
import type { GreenfieldRow, Namespaces } from './namespaces';
import { VersionConflict } from './transactions';

export type Element = ReturnType<typeof BSON.onDemand.parseToElements> extends Iterable<infer T> ? T : never;
export type ViewCapacity = {
  readonly version: ProjectionGreenfieldViewVersion;
  readonly ns: Namespaces;
  readonly targetId: string;
  readonly markerKey: string | undefined;
  /** Full stored document less the fields replaced by this turn. Includes BSON framing. */
  readonly retainedBytes: number;
  readonly baseline?: { readonly state: unknown; readonly raw: Buffer; readonly element: Element };
};

function named(raw: Buffer, elements: Iterable<Element>, name: string) {
  // Only ASCII schema fields and the UUID22 key are used here.
  for (const element of elements) {
    const [, from, length] = element;
    if (length === name.length && raw.toString('latin1', from, from + length) === name) return element;
  }
  return undefined;
}

export function fieldBytes(element: Element): number {
  return element[2] + 2 + element[4]; // UTF-8 cstring, type, value.
}

function splitViewBytes(raw: Buffer, markerKey: string | undefined) {
  const elements = BSON.onDemand.parseToElements(raw);
  const state = named(raw, elements, 'state');
  const revision = named(raw, elements, 'revision');
  if (!state || !revision) throw new ProjectionGreenfieldSnapshotError('Mongo view is missing state or revision.');
  let retainedBytes = raw.byteLength - fieldBytes(state) - fieldBytes(revision);
  if (!markerKey) return { state, retainedBytes };
  const progress = named(raw, elements, 'sourceProgress');
  // If the parent is missing, the dotted $set creates an embedded document and its framing.
  if (!progress) return { state, retainedBytes: retainedBytes + 2 + 'sourceProgress'.length + 5 };
  if (progress[0] !== 3) throw new ProjectionGreenfieldSnapshotError('Mongo sourceProgress must be a BSON document.');
  const previous = named(raw, BSON.onDemand.parseToElements(raw, progress[3]), markerKey);
  if (previous) retainedBytes -= fieldBytes(previous);
  return { state, retainedBytes };
}

export function observeCapacity(ns: Namespaces, version: ProjectionGreenfieldViewVersion, markerKey: string | undefined,
  row: GreenfieldRow, raw: Buffer, capture: boolean
): ViewCapacity {
  const { state, retainedBytes } = splitViewBytes(raw, markerKey);
  return { ns, version, markerKey, targetId: row._id, retainedBytes,
    ...(capture && { baseline: { state: row.state, raw, element: state } }) };
}

export class ViewCapacityProofs {
  private readonly proofs = new WeakMap<ProjectionGreenfieldViewVersion, ViewCapacity>();

  confirm(observed: readonly ViewCapacity[]): void {
    for (const proof of observed) this.proofs.set(proof.version, proof);
  }

  require(ns: Namespaces, plan: ProjectionGreenfieldCommitPlan, view: ProjectionGreenfieldViewWrite): ViewCapacity {
    const proof = view.expectedVersion && this.proofs.get(view.expectedVersion);
    const markerKey = plan.progressPlacement === 'in_document' ? plan.sourceProgressKey : undefined;
    if (!proof || proof.ns !== ns || proof.targetId !== view.targetDocumentId || proof.markerKey !== markerKey) {
      throw new VersionConflict('Greenfield Mongo view write requires its observed version.');
    }
    return proof;
  }
}
