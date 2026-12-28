import type { ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import { createProjectionLaneScheduler } from '@redemeine/projection-worker-core';
import type { RawIngress, RawTurn } from './leanIngress';
import type { LeanProjectionDispatchOutcome, LeanProjectionRabbitPause } from './leanRabbitContracts';
import type { RabbitRejectionCategory } from './rabbitContracts';
import type { DecodeTapewormCommitResult } from './tapewormDecoder';

type Attempt = () => Promise<LeanProjectionDispatchOutcome>;
type Prepare = (commit: ProjectionSourceCommit, slot: number) => { keys: readonly string[]; attempt: Attempt };
export const openDirect = Symbol('Existing direct collection qualification');
interface DirectContext {
  prepare: Prepare;
  unresolved(): { status: 'unresolved'; reason: string } | undefined;
}
export type DirectOptions = { [openDirect]?: () => Promise<DirectContext | undefined> };

export function dominantPause(current: LeanProjectionRabbitPause, next: LeanProjectionRabbitPause, atFront = false) {
  // A follower can exhaust first. Only the still-unsettled FIFO predecessor may replace its retry identity and reason.
  if (atFront && current.kind === 'retry_exhausted' && next.kind === 'retry_exhausted' && next.retryHead) return next;
  const unresolved = current.kind === 'unresolved' || next.kind === 'unresolved';
  const dominant = unresolved ? (current.kind === 'unresolved' ? current : next) : next.kind === 'terminal' ? next : current;
  const recovery = current.recoveryRequired || next.recoveryRequired || (unresolved && (current.kind === 'terminal' || next.kind === 'terminal'));
  const retryHead = current.retryHead ?? next.retryHead;
  return { ...dominant, ...(recovery && { recoveryRequired: true as const }), ...(retryHead && { retryHead }) };
}

type Result =
  | LeanProjectionDispatchOutcome
  | Extract<DecodeTapewormCommitResult, { status: 'malformed' }>
  | { status: 'routing_failed'; reason: string }
  | { status: 'skipped' };
type Entry = { turn: RawTurn; slot: number; result?: Result; pending?: Promise<void> };
interface Host {
  ingress: RawIngress;
  accepting(): boolean;
  decode(turn: RawTurn): DecodeTapewormCommitResult;
  dispatch(attempt: Attempt): Promise<LeanProjectionDispatchOutcome>;
  pause(pause: LeanProjectionRabbitPause, commit?: ProjectionSourceCommit, atFront?: boolean): void;
  settle(turn: RawTurn, kind: 'ack' | 'permanent', reason?: string, category?: RabbitRejectionCategory): boolean;
}

/** One session, two slots. A completed follower still owns its slot until the
 * individual ACK frontier passes it; raw credit alone must never bound decoding. */
export class DirectWindow {
  private readonly lanes = createProjectionLaneScheduler();
  private readonly entries: Entry[] = [];
  private blocked = false;
  private promoting = false;

  constructor(
    private readonly host: Host,
    private readonly context: DirectContext
  ) {}

  promote() {
    if (this.promoting) return;
    this.promoting = true;
    try {
      while (this.host.accepting() && !this.context.unresolved() && this.entries.length < 2) {
        const turn = this.host.ingress.at(this.entries.length);
        if (!turn) return;
        const entry: Entry = { turn, slot: this.entries[0]?.slot === 0 ? 1 : 0 };
        this.entries.push(entry);
        entry.pending = this.reserve(entry)
          .catch(() => this.finish(entry, { status: 'unresolved', reason: 'Unexpected direct delivery failure.' }))
          .then(() => this.promote());
      }
    } finally {
      this.promoting = false;
    }
  }

  async drain() {
    await Promise.all(this.entries.map(({ pending }) => pending));
  }

  private async reserve(entry: Entry) {
    const decoded = this.host.decode(entry.turn);
    if (decoded.status === 'malformed') return this.finish(entry, decoded);
    let prepared: ReturnType<Prepare>;
    try {
      prepared = this.context.prepare(decoded.commit, entry.slot);
    } catch (error) {
      // Preparation has no effects. Keep this slot occupied until the frontier
      // reaches it: pausing now would cancel a predecessor still awaiting its lane.
      return this.finish(entry, { status: 'routing_failed', reason: error instanceof Error ? error.message : 'Direct routing failed.' });
    }
    // Install every tail synchronously, including later definitions' destinations
    // even when an earlier source lane is still occupied.
    await this.lanes.run(prepared.keys, async () => {
      if (!this.host.accepting() || this.context.unresolved()) return this.finish(entry, { status: 'skipped' });
      const outcome = await this.host.dispatch(() => {
        const failure = this.context.unresolved();
        return failure ? Promise.resolve(failure) : prepared.attempt();
      });
      // A fenced read is not poison: never reject it permanently on peer uncertainty.
      this.finish(entry, this.context.unresolved() ?? outcome, decoded.commit);
    });
  }

  private finish(entry: Entry, result: Result, commit?: ProjectionSourceCommit) {
    entry.result = result;
    if (result.status === 'retryable' || result.status === 'terminal' || result.status === 'unresolved') {
      const atFront = !this.blocked && this.entries[0] === entry;
      this.host.pause({ kind: result.status === 'retryable' ? 'retry_exhausted' : result.status, reason: result.reason }, commit, atFront);
    }
    while (this.entries[0]?.result) {
      const { turn, result: head } = this.entries[0];
      if (!this.blocked) this.blocked = !this.settle(turn, head);
      this.entries.shift();
      this.host.ingress.release();
    }
  }

  private settle(turn: RawTurn, result: Result) {
    if (result.status === 'completed') return this.host.settle(turn, 'ack');
    if (result.status === 'malformed') return this.host.settle(turn, 'permanent', result.reason, result.category);
    if (result.status === 'routing_failed') this.host.pause({ kind: 'terminal', reason: result.reason });
    if (result.status === 'terminal' || result.status === 'routing_failed') this.host.settle(turn, 'permanent', result.reason);
    return false;
  }
}
