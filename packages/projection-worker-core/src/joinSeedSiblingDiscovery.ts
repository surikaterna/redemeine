import { isPortableProjectionChangeJson, ownProjectionState, type ProjectionEvent, type ProjectionJoinSource } from '@redemeine/projection-runtime-core';
import { produce } from 'immer';
import type { JoinMembershipStaging } from './joinMembershipReduction';
import type { JoinSeedEvent } from './joinSeedReduction';
import type { RoutedEvent } from './projectionCommitRouting';
import { createReductionContext, type ReductionLinks } from './projectionReductionLinks';
import { observeThenable } from './synchronousResult';

const handlerCompleted = Symbol('discovery handler completed');

function detachedEvent(event: ProjectionEvent): ProjectionEvent | undefined {
  // An out-of-contract write to the event must not leak into authoritative replay.
  try {
    const copy = structuredClone(event);
    if (ownProjectionState(copy)) return copy;
  } catch {
    // Let authoritative replay handle any non-cloneable event.
  }
}

export function discoverSiblingKeys<T>(
  memberships: JoinMembershipStaging, routed: RoutedEvent<T>, start: number,
  stateFor: (id: string) => T, seedEventFor: (id: string) => JoinSeedEvent<T>
): readonly ProjectionJoinSource[] {
  const event = detachedEvent(routed.event);
  if (!event) return [];
  const found = new Map<string, ProjectionJoinSource>();
  const local: ReductionLinks = {
    memberships: memberships.discovery(), missingLinks: new Map(),
    links: new Map(), membershipReads: new Set(), stagedLinks: new Map()
  };
  for (let index = start; index < routed.targetIds.length; index += 1) {
    const id = routed.targetIds[index]!;
    try {
      const state = stateFor(id);
      if (!isPortableProjectionChangeJson(state)) break;
      const ctx = createReductionContext(local, id, undefined, seedEventFor(id));
      produce<T>(state, (draft) => {
        if (observeThenable(routed.handler(draft, event, ctx))) throw new Error('Projection handler must be synchronous.');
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
