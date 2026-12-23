import type { JoinSeedProvenance } from '@redemeine/projection';
import type { ProjectionJsonValue } from './sourceCommit';

/** Ordered RFC 6902 operations over portable JSON, including object members and array elements. */
export type ProjectionChangePatchOperation =
  | { readonly op: 'add' | 'replace'; readonly path: string; readonly value: ProjectionJsonValue }
  | { readonly op: 'remove'; readonly path: string };

export interface ProjectionChangeTransition {
  readonly eventId: string;
  readonly eventIndex: number;
  readonly changeType: 'create' | 'update' | 'noop';
  readonly patch: readonly ProjectionChangePatchOperation[];
  /** Seed facts applied during this captured event, even if a later event detaches the edge. */
  readonly joinSeeds?: readonly JoinSeedProvenance[];
}

export interface ProjectionChangeTarget {
  readonly targetDocumentId: string;
  readonly transitions: readonly ProjectionChangeTransition[];
}
