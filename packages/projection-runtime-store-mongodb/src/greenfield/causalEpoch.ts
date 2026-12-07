import type { ClientSession, Db, Timestamp } from 'mongodb';
import { binary } from './transactions';

/** Re-establish causal continuity before the first multi-command causal admission of an owner epoch. */
export class GreenfieldCausalEpoch {
  private established = false;

  constructor(private readonly db: Db) {}

  async establish(owner: ClientSession, engine: string, timeoutMS: number): Promise<void> {
    if (this.established) return;
    // A clean release excludes old writers, but not a stale majority read on the next
    // process's first session. Use a primary barrier on a reserved, uniquely indexed key.
    // This is not a state read. A noncausal command avoids attaching afterClusterTime
    // (invalid for linearizable) if the owner already performed any direct-only turns.
    const reply = await this.db.command({
      find: engine, filter: { _id: '__greenfield_causal_epoch__' }, collation: binary,
      limit: 1, singleBatch: true, readConcern: { level: 'linearizable' }, maxTimeMS: timeoutMS
    }, { readPreference: 'primary', timeoutMS });
    const time = reply.operationTime as Timestamp | undefined;
    if (time?._bsontype !== 'Timestamp') throw new Error('Mongo did not establish the greenfield causal epoch.');
    owner.advanceOperationTime(time);
    this.established = true;
  }
}
