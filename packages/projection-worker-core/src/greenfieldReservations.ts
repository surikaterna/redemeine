import type { ProjectionGreenfieldWriteOutcome } from '@redemeine/projection-runtime-core';
import { createProjectionLaneScheduler } from './targetLaneScheduler';

export type DefinitionOutcome = ProjectionGreenfieldWriteOutcome | { status: 'no_work' };
type Failure = Extract<DefinitionOutcome, { reason: string }>;

/** Releasing a failed turn must wake waiters without authorizing any more reads.
 * Only a fresh, drained admission may retry under the host's resolution interlock. */
export class GreenfieldReservations {
  private readonly lanes = createProjectionLaneScheduler();
  private pending = 0;
  private failure: Failure | undefined;

  async run(keys: readonly string[], operation: () => Promise<DefinitionOutcome | undefined>): Promise<DefinitionOutcome | undefined> {
    this.pending++;
    try {
      return await this.lanes.run(keys, async () => {
        if (this.failure) return this.failure;
        try {
          const outcome = await operation();
          if (outcome && 'reason' in outcome) this.failure = outcome;
          return outcome;
        } catch (error) {
          this.failure = { status: 'unresolved', reason: 'Unexpected projection turn failure.' };
          throw error;
        }
      });
    } finally {
      if (--this.pending === 0) this.failure = undefined;
    }
  }
}
