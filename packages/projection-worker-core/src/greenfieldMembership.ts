import {
  type ProjectionGreenfieldMemberBinding,
  type ProjectionGreenfieldMemberWrite,
  type ProjectionGreenfieldSnapshot,
  type ProjectionGreenfieldSnapshotRequest,
  isProjectionGreenfieldIdentifier,
  ProjectionGreenfieldSnapshotError,
  projectionGreenfieldMemberKey,
  validateJoinTargetSet
} from '@redemeine/projection-runtime-core';
import type { GreenfieldCardinality } from './greenfieldRouting';

export interface GreenfieldMembershipEdit extends ProjectionGreenfieldMemberBinding {
  readonly targetDocumentId: string;
  readonly attach: boolean;
  readonly eventIndex: number;
}

class MembershipRow {
  readonly original: ReadonlySet<string>;
  readonly current: Set<string>;
  readonly attachedAt = new Map<string, number>();

  constructor(
    readonly binding: ProjectionGreenfieldMemberBinding,
    readonly cardinality: GreenfieldCardinality,
    saved: readonly string[]
  ) {
    if (!Array.isArray(saved)) throw new ProjectionGreenfieldSnapshotError('Invalid persisted membership list.');
    if (cardinality === 'single' && saved.length > 1) throw new ProjectionGreenfieldSnapshotError('Persisted single membership contains multiple targets.');
    if (saved.some((id) => !isProjectionGreenfieldIdentifier(id))) throw new ProjectionGreenfieldSnapshotError('Invalid persisted membership target ID.');
    this.original = new Set(saved);
    this.current = new Set(saved);
    if (this.original.size !== saved.length) throw new ProjectionGreenfieldSnapshotError('Persisted membership contains duplicate targets.');
  }

  edit({ targetDocumentId, attach, eventIndex }: GreenfieldMembershipEdit): void {
    if (attach && this.current.has(targetDocumentId)) return;
    if (this.cardinality === 'single') {
      this.current.clear();
      this.attachedAt.clear();
    }
    if (attach) {
      this.current.add(targetDocumentId);
      this.attachedAt.set(targetDocumentId, eventIndex);
    } else {
      this.current.delete(targetDocumentId);
      this.attachedAt.delete(targetDocumentId);
    }
  }

  write(): ProjectionGreenfieldMemberWrite | undefined {
    if (this.current.size === this.original.size && [...this.current].every((id) => this.original.has(id))) return undefined;
    const targetDocumentIds = [...this.current].sort();
    validateJoinTargetSet(targetDocumentIds);
    return { ...this.binding, targetDocumentIds };
  }
}

export class GreenfieldMembership {
  private readonly rows = new Map<string, MembershipRow>();
  private readonly unread = new Map<string, { binding: ProjectionGreenfieldMemberBinding; edits: GreenfieldMembershipEdit[] }>();

  constructor(
    private readonly request: ProjectionGreenfieldSnapshotRequest,
    private readonly snapshot: ProjectionGreenfieldSnapshot,
    private readonly bindings: ReadonlyMap<string, GreenfieldCardinality>
  ) {
    for (const binding of request.routedMemberships) {
      const key = projectionGreenfieldMemberKey(request, binding);
      const row = this.open(binding, snapshot.memberships.get(key) ?? []);
      for (const id of row.original) {
        if (!snapshot.targets.get(id)) throw new Error(`Persisted membership references missing view ${id}.`);
      }
      this.rows.set(key, row);
    }
  }

  targets(key: string): ReadonlySet<string> {
    const row = this.rows.get(key);
    if (!row) throw new Error('Routed membership was not loaded.');
    return row.current;
  }

  stage(edit: GreenfieldMembershipEdit): void {
    const { aggregateType, aggregateId } = edit;
    const binding = { aggregateType, aggregateId };
    const key = projectionGreenfieldMemberKey(this.request, binding);
    const row = this.rows.get(key);
    if (row) {
      row.edit(edit);
      return;
    }
    const unread = this.unread.get(key);
    if (unread) unread.edits.push(edit);
    else this.unread.set(key, { binding, edits: [edit] });
  }

  async loadEditedRows(): Promise<void> {
    if (!this.unread.size) return;
    const saved = await this.snapshot.loadMemberships([...this.unread.values()].map(({ binding }) => binding));
    for (const [key, { binding, edits }] of this.unread) {
      const row = this.open(binding, saved.get(key) ?? []);
      for (const edit of edits) row.edit(edit);
      this.rows.set(key, row);
    }
  }

  finish(): { writes: readonly ProjectionGreenfieldMemberWrite[]; attachedAt: ReadonlyMap<string, number> } {
    const writes: ProjectionGreenfieldMemberWrite[] = [];
    const attachedAt = new Map<string, number>();
    for (const row of this.rows.values()) {
      const write = row.write();
      if (write) writes.push(write);
      for (const [id, index] of row.attachedAt) {
        attachedAt.set(id, Math.min(attachedAt.get(id) ?? index, index));
      }
    }
    return { writes, attachedAt };
  }

  private open(binding: ProjectionGreenfieldMemberBinding, saved: readonly string[]): MembershipRow {
    const cardinality = this.bindings.get(binding.aggregateType);
    if (!cardinality) throw new Error(`Unregistered greenfield join: ${binding.aggregateType}.`);
    return new MembershipRow(binding, cardinality, saved);
  }
}
