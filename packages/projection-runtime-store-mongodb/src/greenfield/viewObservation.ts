import type { ProjectionGreenfieldCommitPlan, ProjectionGreenfieldViewVersion, ProjectionGreenfieldViewWrite } from '@redemeine/projection-runtime-core';
import type { Namespaces } from './namespaces';
import { VersionConflict } from './transactions';

export type ViewObservation = {
  readonly version: ProjectionGreenfieldViewVersion;
  readonly ns: Namespaces;
  readonly targetId: string;
  readonly markerKey: string | undefined;
  /** Only capture-enabled observations authorize a delta against this exact state. */
  readonly state?: unknown;
};

export class ViewObservations {
  private readonly proofs = new WeakMap<ProjectionGreenfieldViewVersion, ViewObservation>();

  confirm(observed: readonly ViewObservation[]): void {
    for (const proof of observed) this.proofs.set(proof.version, proof);
  }

  require(ns: Namespaces, plan: ProjectionGreenfieldCommitPlan, view: ProjectionGreenfieldViewWrite): ViewObservation {
    const proof = view.expectedVersion && this.proofs.get(view.expectedVersion);
    const markerKey = plan.progressPlacement === 'in_document' ? plan.sourceProgressKey : undefined;
    if (!proof || proof.ns !== ns || proof.targetId !== view.targetDocumentId || proof.markerKey !== markerKey) {
      throw new VersionConflict('Greenfield Mongo view write requires its observed version.');
    }
    return proof;
  }
}
