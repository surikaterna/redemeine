import {
  joinMembershipKey,
  type ProjectionJoinMembership,
  type ProjectionJoinSource,
  type ProjectionSourceCommitLink
} from '@redemeine/projection-runtime-core';
import type { JoinSeedKey } from '@redemeine/projection/seed-contract';
import { findSortedTarget, hasSortedTarget, type JoinMembershipStaging } from './joinMembershipReduction';
import { replaceJoinSeedProof, type JoinSeedEdges, type JoinSeedEvent } from './joinSeedReduction';
import type { RoutingLinkState } from './projectionCommitRouting';
import { projectionVisitContext } from './projectionVisit';

export interface ReductionLinks {
  links: Map<string, RoutingLinkState>;
  memberships?: JoinMembershipStaging;
  membershipReads: Set<string>;
  stagedLinks: Map<string, ProjectionSourceCommitLink>;
  missingLinks: Map<string, ProjectionJoinSource>;
}

function stageScalarLink(reduction: ReductionLinks, source: ProjectionJoinSource, target: string, subscribe: boolean): void {
  const { aggregateType, aggregateId } = source;
  const key = `${aggregateType}\u0000${aggregateId}`;
  const current = reduction.links.get(key);
  if (!current) reduction.missingLinks.set(key, source);
  else
    reduction.stagedLinks.set(key, {
      ...source,
      operation: subscribe ? 'subscribe' : 'unsubscribe',
      targetDocumentId: target,
      expectedRevision: current.revision
    });
  reduction.links.set(key, { ...source, targetDocumentId: subscribe ? target : null, revision: current?.revision ?? null });
}

export function createReductionContext<T>(reduction: ReductionLinks, target: string, attached?: Set<string>, seeds?: JoinSeedEvent<T>) {
  function stage(type: string, id: string, subscribe: boolean, binding?: JoinSeedKey) {
    // Validate the initializer first, but do not record it until membership staging also succeeds.
    const applySeed = seeds?.prepareStage(type, id, subscribe, binding);
    const source = { aggregateType: type, aggregateId: id };
    const key = reduction.memberships ? reduction.memberships.stage(reduction.missingLinks, source, target, subscribe) : joinMembershipKey(type, id);
    if (reduction.memberships) reduction.membershipReads.add(key);
    else stageScalarLink(reduction, source, target, subscribe);
    if (subscribe) attached?.add(key);
    else attached?.delete(key);
    applySeed?.();
  }

  return projectionVisitContext(stage, seeds);
}

export function indexedJoinSeedEdges(rows: Map<string, ProjectionJoinMembership>, target: string): JoinSeedEdges {
  const keyOf = ({ aggregateType, aggregateId }: ProjectionJoinSource) => joinMembershipKey(aggregateType, aggregateId);
  return {
    observe(binding) {
      const row = rows.get(keyOf(binding));
      if (!row) return undefined;
      const proof = row.seeds && findSortedTarget(row.seeds, target, (edge) => edge.targetDocumentId)?.provenance;
      return { present: hasSortedTarget(row.targetDocumentIds, target), ...(proof && { proof }) };
    },
    writeProof(binding, proof) {
      const key = keyOf(binding);
      const { seeds, ...row } = rows.get(key)!;
      const entries = replaceJoinSeedProof(seeds, target, proof);
      rows.set(key, { ...row, ...(entries.length ? { seeds: entries } : {}) });
    }
  };
}
