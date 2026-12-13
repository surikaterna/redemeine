import { isDeepStrictEqual } from 'node:util';
import {
  type JoinSeedEdge,
  type ProjectionGreenfieldMemberBinding,
  type ProjectionGreenfieldMembers,
  type ProjectionGreenfieldMemberWrite,
  type ProjectionGreenfieldSnapshot,
  type ProjectionGreenfieldSnapshotRequest,
  isProjectionGreenfieldIdentifier,
  freezeJoinSeedEdges,
  JoinTurnBudget,
  ProjectionGreenfieldSnapshotError,
  projectionGreenfieldMemberKey,
  validateJoinTargetSet,
  validateJoinMembershipSeeds
} from '@redemeine/projection-runtime-core';
import type { JoinSeedProvenance } from '@redemeine/projection';
import type { GreenfieldCardinality } from './greenfieldRouting';
import type { JoinSeedReader } from './joinSeedReaders';
import { assertJoinSeedDeployment, replaceJoinSeedProof, type JoinSeedEdges } from './joinSeedReduction';

export interface GreenfieldMembershipEdit extends ProjectionGreenfieldMemberBinding {
  readonly targetDocumentId: string;
  readonly attach: boolean;
  readonly eventIndex: number;
}

class MembershipRow {
  readonly original: ReadonlySet<string>;
  readonly current: Set<string>;
  readonly attachedAt = new Map<string, number>();
  private readonly originalProofs: readonly JoinSeedEdge[];
  private proofs: readonly JoinSeedEdge[];

  constructor(
    readonly binding: ProjectionGreenfieldMemberBinding,
    readonly cardinality: GreenfieldCardinality,
    saved: ProjectionGreenfieldMembers,
    readers: ReadonlyMap<string, JoinSeedReader> | undefined
  ) {
    const { targetDocumentIds, seeds } = saved;
    validateJoinTargetSet(targetDocumentIds);
    if (cardinality === 'single' && targetDocumentIds.length > 1) {
      throw new ProjectionGreenfieldSnapshotError('Persisted single membership contains multiple targets.');
    }
    if (seeds !== undefined) {
      validateJoinMembershipSeeds({ ...binding, ...saved });
      for (const { provenance } of seeds) assertJoinSeedDeployment(provenance, readers?.get(binding.aggregateType));
    }
    this.original = new Set(targetDocumentIds);
    this.current = new Set(targetDocumentIds);
    this.originalProofs = this.proofs = seeds ? freezeJoinSeedEdges(seeds) : [];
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
      if (this.proofs.length) this.writeProof(targetDocumentId, undefined);
    }
  }

  observe(target: string) {
    const proof = this.proofs.find((edge) => edge.targetDocumentId === target)?.provenance;
    return { present: this.current.has(target), ...(proof && { proof }) };
  }

  writeProof(target: string, proof: JoinSeedProvenance | undefined): void {
    this.proofs = replaceJoinSeedProof(this.proofs, target, proof);
  }

  write(): ProjectionGreenfieldMemberWrite | undefined {
    if (
      this.current.size === this.original.size &&
      [...this.current].every((id) => this.original.has(id)) &&
      (this.proofs === this.originalProofs || isDeepStrictEqual(this.proofs, this.originalProofs))
    )
      return undefined;
    const targetDocumentIds = [...this.current].sort();
    validateJoinTargetSet(targetDocumentIds);
    const write = { ...this.binding, targetDocumentIds, ...(this.proofs.length ? { seeds: this.proofs } : {}) };
    validateJoinMembershipSeeds(write);
    return write;
  }
}

export class GreenfieldMembership {
  private readonly rows = new Map<string, MembershipRow>();
  private readonly unread = new Map<string, { binding: ProjectionGreenfieldMemberBinding; edits: GreenfieldMembershipEdit[] }>();
  private editBudget?: JoinTurnBudget;

  constructor(
    private readonly request: ProjectionGreenfieldSnapshotRequest,
    private readonly snapshot: ProjectionGreenfieldSnapshot,
    private readonly bindings: ReadonlyMap<string, GreenfieldCardinality>,
    private readonly readers?: ReadonlyMap<string, JoinSeedReader>,
    edited?: ReadonlyMap<string, { binding: ProjectionGreenfieldMemberBinding; saved: ProjectionGreenfieldMembers }>
  ) {
    for (const binding of request.routedMemberships) {
      const key = projectionGreenfieldMemberKey(request, binding);
      const row = this.open(binding, snapshot.memberships.get(key));
      for (const id of row.original) {
        if (!snapshot.targets.get(id)) throw new Error(`Persisted membership references missing view ${id}.`);
      }
      this.rows.set(key, row);
    }
    for (const [key, { binding, saved }] of edited ?? []) this.rows.set(key, this.open(binding, saved));
  }

  seedEdges(target: string, stageProof: (binding: ProjectionGreenfieldMemberBinding, proof: JoinSeedProvenance | undefined) => void): JoinSeedEdges {
    return {
      observe: (binding) => this.rows.get(projectionGreenfieldMemberKey(this.request, binding))?.observe(target),
      writeProof: stageProof
    };
  }

  chargeEdit(binding: ProjectionGreenfieldMemberBinding): void {
    (this.editBudget ??= new JoinTurnBudget()).add(projectionGreenfieldMemberKey(this.request, binding));
  }

  writeProof(binding: ProjectionGreenfieldMemberBinding, target: string, proof: JoinSeedProvenance | undefined): void {
    const row = this.rows.get(projectionGreenfieldMemberKey(this.request, binding));
    if (!row) throw new Error('Cannot stage join seed proof for an unread row.');
    row.writeProof(target, proof);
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
      let row: MembershipRow;
      try {
        row = this.open(binding, saved.get(key));
      } catch (error) {
        throw new ProjectionGreenfieldSnapshotError(error instanceof Error ? error.message : 'Invalid persisted edited membership.', { cause: error });
      }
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

  private open(binding: ProjectionGreenfieldMemberBinding, saved: ProjectionGreenfieldMembers = { targetDocumentIds: [] }): MembershipRow {
    const cardinality = this.bindings.get(binding.aggregateType);
    if (!cardinality) throw new Error(`Unregistered greenfield join: ${binding.aggregateType}.`);
    if (saved.targetDocumentIds.some((id) => !isProjectionGreenfieldIdentifier(id))) {
      throw new ProjectionGreenfieldSnapshotError('Invalid persisted membership target ID.');
    }
    return new MembershipRow(binding, cardinality, saved, this.readers);
  }
}
