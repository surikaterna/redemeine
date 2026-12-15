import {
  type ProjectionGreenfieldCommitPlan, type ProjectionGreenfieldViewVersion, type ProjectionGreenfieldViewWrite,
  ProjectionGreenfieldSnapshotError
} from '@redemeine/projection-runtime-core';
import { BSON } from 'mongodb';
import type { GreenfieldRow, Namespaces } from './namespaces';
import { VersionConflict } from './transactions';

type Element = ReturnType<typeof BSON.onDemand.parseToElements> extends Iterable<infer T> ? T : never;
export type ViewCapacity = {
  readonly version: ProjectionGreenfieldViewVersion;
  readonly ns: Namespaces;
  readonly targetId: string;
  readonly markerKey: string | undefined;
  /** Full stored document less the fields replaced by this turn. Includes BSON framing. */
  readonly retainedBytes: number;
};

function named(raw: Buffer, elements: Iterable<Element>, name: string) {
  // Only ASCII schema fields and the UUID22 key are used here.
  for (const element of elements) {
    const [, from, length] = element;
    if (length === name.length && raw.toString('latin1', from, from + length) === name) return element;
  }
  return undefined;
}

function fieldBytes(element: Element): number {
  return element[2] + 2 + element[4]; // UTF-8 cstring, type, value.
}

function retainedBytes(raw: Buffer, markerKey: string | undefined): number {
  const elements = BSON.onDemand.parseToElements(raw);
  const state = named(raw, elements, 'state');
  const revision = named(raw, elements, 'revision');
  if (!state || !revision) throw new ProjectionGreenfieldSnapshotError('Mongo view is missing state or revision.');
  const retained = raw.byteLength - fieldBytes(state) - fieldBytes(revision);
  if (!markerKey) return retained;
  const progress = named(raw, elements, 'sourceProgress');
  // If the parent is missing, the dotted $set creates an embedded document and its framing.
  if (!progress) return retained + 2 + 'sourceProgress'.length + 5;
  if (progress[0] !== 3) throw new ProjectionGreenfieldSnapshotError('Mongo sourceProgress must be a BSON document.');
  const previous = named(raw, BSON.onDemand.parseToElements(raw, progress[3]), markerKey);
  return retained - (previous ? fieldBytes(previous) : 0);
}

export function observeCapacity(ns: Namespaces, version: ProjectionGreenfieldViewVersion, markerKey: string | undefined, row: GreenfieldRow, raw: Buffer): ViewCapacity {
  return { ns, version, markerKey, targetId: row._id, retainedBytes: retainedBytes(raw, markerKey) };
}

export class ViewCapacityProofs {
  private readonly proofs = new WeakMap<ProjectionGreenfieldViewVersion, ViewCapacity>();

  confirm(observed: readonly ViewCapacity[]): void {
    for (const proof of observed) this.proofs.set(proof.version, proof);
  }

  retained(ns: Namespaces, plan: ProjectionGreenfieldCommitPlan, view: ProjectionGreenfieldViewWrite): number {
    const proof = view.expectedVersion && this.proofs.get(view.expectedVersion);
    const markerKey = plan.progressPlacement === 'in_document' ? plan.sourceProgressKey : undefined;
    if (!proof || proof.ns !== ns || proof.targetId !== view.targetDocumentId || proof.markerKey !== markerKey) {
      throw new VersionConflict('Greenfield Mongo view write requires its observed version.');
    }
    return proof.retainedBytes;
  }
}
