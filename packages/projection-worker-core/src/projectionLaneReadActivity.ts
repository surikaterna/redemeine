// Discovery does not know saved target IDs before the read. Keep an exact,
// short-lived set of touched keys for it; saturation disables reuse, not reads.
const MAX_ACTIVE_READS = 32;
const MAX_TOUCHED_KEYS = 256;
const MAX_TOUCHED_CODE_UNITS = 32_768;

export interface ProjectionLaneReadObservation {
  canReuse(targetIds: readonly string[]): boolean;
  close(): void;
}

class Observation {
  private readonly touched = new Set<string>();
  private size = 0;
  private saturated = false;
  private membershipSettled = false;

  private readonly membershipKeys: Set<string>;

  constructor(membershipKeys: readonly string[]) {
    this.membershipKeys = new Set(membershipKeys);
  }

  noteTarget(key: string): void {
    if (this.saturated || this.touched.has(key)) return;
    this.size += key.length;
    if (this.touched.size >= MAX_TOUCHED_KEYS || this.size > MAX_TOUCHED_CODE_UNITS) {
      this.saturated = true;
      this.touched.clear();
      return;
    }
    this.touched.add(key);
  }

  noteSettledMembership(key: string): void {
    if (this.membershipKeys.has(key)) this.membershipSettled = true;
  }

  permits(targets: readonly string[], activeTargets: ReadonlyMap<string, number>, activeMemberships: ReadonlyMap<string, number>): boolean {
    if (this.saturated || this.membershipSettled) return false;
    // Preserve the old lane-activity refresh for a pending shared write. With no lane activity,
    // a disjoint writer can remain pending through a second read too; let the write fence decide.
    if (this.touched.size) {
      for (const key of this.membershipKeys) if (activeMemberships.has(key)) return false;
    }
    return targets.every((id) => !this.touched.has(id) && !activeTargets.has(id));
  }

  clear(): void {
    this.touched.clear();
    this.membershipKeys.clear();
  }
}

export class ProjectionLaneReadActivity {
  private readonly observations = new Set<Observation>();
  private readonly targets = new Map<string, number>();
  private readonly membershipWrites = new Map<string, number>();

  observe(membershipKeys: readonly string[]): ProjectionLaneReadObservation | undefined {
    if (this.observations.size >= MAX_ACTIVE_READS) return;
    const read = new Observation(membershipKeys);
    this.observations.add(read);
    return {
      canReuse: (keys) => this.observations.has(read) && read.permits(keys, this.targets, this.membershipWrites),
      close: () => {
        this.observations.delete(read);
        read.clear();
      }
    };
  }

  async track<T>(resource: 'target' | 'membership', keys: readonly string[], operation: () => Promise<T>): Promise<T> {
    // Both endpoints matter: a reservation can outlive, straddle, or fit entirely inside a read.
    this.update(resource, keys, 1);
    try {
      return await operation();
    } finally {
      this.update(resource, keys, -1);
    }
  }

  private update(resource: 'target' | 'membership', keys: readonly string[], change: 1 | -1): void {
    const active = resource === 'target' ? this.targets : this.membershipWrites;
    for (const key of keys) {
      const count = (active.get(key) ?? 0) + change;
      if (count > 0) active.set(key, count);
      else active.delete(key);
      for (const read of this.observations) {
        if (resource === 'target') read.noteTarget(key);
        else if (change === -1) read.noteSettledMembership(key);
      }
    }
  }

  countsForTest() {
    return { observations: this.observations.size, targets: this.targets.size, membershipWrites: this.membershipWrites.size };
  }
}
