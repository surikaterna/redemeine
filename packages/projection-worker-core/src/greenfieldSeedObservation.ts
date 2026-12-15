import {
  JoinTurnBudget,
  ProjectionGreenfieldSnapshotError,
  projectionGreenfieldMemberKey,
  type ProjectionGreenfieldMemberBinding,
  type ProjectionGreenfieldMembers,
  type ProjectionGreenfieldSnapshot,
  type ProjectionGreenfieldSnapshotRequest
} from '@redemeine/projection-runtime-core';
import { NeedsJoinSeedMemberships, NeedsJoinSeeds } from './joinSeedReduction';

const MAX_EXPANSIONS = 256;

/** Re-observe known keys after a provider read; their old rows and drafts cannot survive the snapshot. */
export class GreenfieldSeedObservation {
  private readonly discovered = new Map<string, ProjectionGreenfieldMemberBinding>();
  private readonly budget = new JoinTurnBudget();
  private expansions = 0;

  constructor(
    private readonly request: ProjectionGreenfieldSnapshotRequest,
    private readonly expired: () => boolean
  ) {}

  async observe<T>(
    snapshot: ProjectionGreenfieldSnapshot,
    reduce: (edited: ReadonlyMap<string, { binding: ProjectionGreenfieldMemberBinding; saved: ProjectionGreenfieldMembers }>) => Promise<T>
  ): Promise<{ plan: T } | { need: NeedsJoinSeeds['inputs'] }> {
    const edited = new Map<string, { binding: ProjectionGreenfieldMemberBinding; saved: ProjectionGreenfieldMembers }>();
    await this.load(snapshot, this.discovered, edited);
    for (;;) {
      if (this.expired()) throw new Error('Join seed turn deadline exceeded.');
      try {
        return { plan: await reduce(edited) };
      } catch (error) {
        if (error instanceof NeedsJoinSeeds) return { need: error.inputs };
        if (!(error instanceof NeedsJoinSeedMemberships)) throw error;
        const keys = this.expand(error.bindings);
        await this.load(snapshot, keys, edited);
      }
    }
  }

  private async load(
    snapshot: ProjectionGreenfieldSnapshot,
    keys: ReadonlyMap<string, ProjectionGreenfieldMemberBinding>,
    edited: Map<string, { binding: ProjectionGreenfieldMemberBinding; saved: ProjectionGreenfieldMembers }>
  ): Promise<void> {
    if (!keys.size) return;
    const rows = await snapshot.loadMemberships([...keys.values()]);
    for (const [key, binding] of keys) edited.set(key, { binding, saved: rows.get(key) ?? { targetDocumentIds: [] } });
  }

  private expand(bindings: readonly ProjectionGreenfieldMemberBinding[]) {
    const keys = new Map<string, ProjectionGreenfieldMemberBinding>();
    try {
      if (++this.expansions > MAX_EXPANSIONS) throw new Error('Join seed membership expansions exceed capacity.');
      for (const binding of bindings) {
        const key = projectionGreenfieldMemberKey(this.request, binding);
        if (this.discovered.has(key)) continue;
        this.budget.add(key);
        this.discovered.set(key, binding);
        keys.set(key, binding);
      }
      if (!keys.size) throw new Error('Join seed membership discovery made no progress.');
    } catch (error) {
      throw new ProjectionGreenfieldSnapshotError(error instanceof Error ? error.message : 'Invalid join seed membership discovery.', { cause: error });
    }
    return keys;
  }
}
