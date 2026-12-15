import { isPortableProjectionChangeJson, type ProjectionJoinSource } from '@redemeine/projection-runtime-core';
import { produce } from 'immer';
import type { JoinMembershipStaging } from './joinMembershipReduction';
import type { JoinSeedEvent } from './joinSeedReduction';
import type { RoutedEvent } from './projectionCommitRouting';
import { createReductionContext, type ReductionLinks } from './projectionReductionLinks';

const handlerCompleted = Symbol('discovery handler completed');

export function discoverSiblingKeys<T>(
  memberships: JoinMembershipStaging,
  routed: RoutedEvent<T>,
  start: number,
  stateFor: (id: string) => T,
  seedEventFor: (id: string) => JoinSeedEvent<T>
): readonly ProjectionJoinSource[] {
  // Seed visits already share the immutable event with authoritative replay.
  const { event } = routed;
  const found = new Map<string, ProjectionJoinSource>();
  const local: ReductionLinks = {
    memberships: memberships.discovery(),
    missingLinks: new Map(),
    links: new Map(),
    membershipReads: new Set(),
    stagedLinks: new Map()
  };
  for (let index = start; index < routed.targetIds.length; index += 1) {
    const id = routed.targetIds[index]!;
    try {
      const state = stateFor(id);
      if (!isPortableProjectionChangeJson(state)) break;
      const ctx = createReductionContext(local, id, undefined, seedEventFor(id));
      produce<T>(state, (draft) => {
        ctx.run(draft, event, routed.handler);
        // Revoke the draft without finalizing any speculative edits.
        throw handlerCompleted;
      });
    } catch (error) {
      // Discard everything from this handler. Only replay may report its failure.
      if (error !== handlerCompleted) break;
    }
    for (const [key, link] of local.missingLinks) found.set(key, link);
    local.missingLinks.clear();
  }
  return [...found.values()];
}
