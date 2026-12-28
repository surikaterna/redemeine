import type { ProjectionCompleteCommitRangeRequest } from '@redemeine/projection-runtime-core';
import { snapshotCleanPause } from './leanCleanPause';
import { type DirectOptions, DirectWindow, dominantPause, openDirect } from './leanDirectWindow';
import { dispatch } from './leanDispatch';
import { decodeTurn, defaultRecoveryReadTimeoutMs, ingressLimits, RawIngress, type RawTurn, validateOptions } from './leanIngress';
import type {
  LeanProjectionDispatchOutcome,
  LeanProjectionRabbitChannel,
  CleanPause,
  RetryHead,
  LeanProjectionRabbitPause,
  LeanProjectionRabbitWorkerOptions
} from './leanRabbitContracts';
import { readLeanRecoveryInterval } from './leanRabbitRecovery';
import { notify, settlementObserver } from './leanSettlement';
import type { RabbitDelivery, RabbitRejectionCategory } from './rabbitContracts';

interface Session {
  window?: DirectWindow;
  readonly ingress: RawIngress;
  readonly channel: LeanProjectionRabbitChannel;
  readonly onClose: () => void;
  readonly seen: WeakSet<RabbitDelivery>;
  accepting: boolean;
  closed: boolean;
  closing: boolean;
}

function retryIdentity({ streamId, commitSequence, commitId }: RetryHead): RetryHead {
  // JSON admits -0; the handoff identity has a single canonical zero.
  return Object.freeze({ streamId, commitSequence: commitSequence === 0 ? 0 : commitSequence, commitId });
}

/** One local owner for a queue and its engine namespaces. No automatic reconnect. */
export class LeanProjectionRabbitWorker {
  private readonly limits: ReturnType<typeof ingressLimits>;
  private session: Session | undefined;
  private turn: Promise<void> | undefined;
  private control: Promise<unknown> | undefined;
  private stopping: Promise<void> | undefined;
  private recoveryFetch: AbortController | undefined;
  private completedRecovery = false;
  private pause: LeanProjectionRabbitPause | undefined = {
    kind: 'ownership_unconfirmed',
    reason: 'Confirm exclusive ownership and prior owner resolution before admission.'
  };

  constructor(private readonly options: LeanProjectionRabbitWorkerOptions) {
    validateOptions(options);
    this.limits = ingressLimits(options);
  }

  get paused(): LeanProjectionRabbitPause | undefined {
    return this.pause && { ...this.pause };
  }

  /** The host must preserve operator pauses and prove old mutations cannot still publish, including after process loss. */
  async resume(confirm: (pause: LeanProjectionRabbitPause) => Promise<boolean>, inherited?: CleanPause): Promise<void> {
    const inheritedPause = inherited === undefined ? undefined : snapshotCleanPause(inherited);
    await this.runControl(async () => {
      if (this.session) throw new Error('Stop and close the old Rabbit channel before resuming.');
      const pause = this.pause;
      if (inheritedPause && pause?.kind !== 'ownership_unconfirmed') throw new Error('Can inherit a pause only when establishing ownership.');
      if (!pause) return;
      if ((await confirm({ ...pause })) !== true) throw new Error('Owner resolution was not established.');
      if (pause.kind === 'recovery' && !this.completedRecovery) throw new Error('No completed recovery interval.');
      this.completedRecovery = false;
      if (inheritedPause) {
        const state = typeof inheritedPause === 'string' ? { kind: inheritedPause } : inheritedPause;
        this.setPause({ ...state, reason: 'Prior owner handed off offline; explicitly resolve this pause before live admission.' });
      } else if (pause.recoveryRequired) {
        this.setPause(this.recoveryPause());
      } else this.pause = undefined;
    });
  }

  async start(channel: LeanProjectionRabbitChannel): Promise<void> {
    this.requireIdleControl();
    this.requireUnpaused();
    if (this.session) throw new Error('Close the previous Rabbit session before starting.');
    const session = this.openSession(channel);
    this.session = session;
    await this.runControl(async () => {
      try {
        await this.consume(session);
      } catch (error) {
        await this.disconnect();
        throw error;
      }
    });
  }

  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.closeAdmission();
    this.recoveryFetch?.abort(new Error('Recovery read cancelled by owner stop.'));
    const work = Promise.resolve().then(async () => {
      try {
        await this.control?.catch(() => undefined);
        await this.disconnect();
      } finally {
        this.stopping = undefined;
      }
    });
    this.stopping = work;
    return work;
  }

  /** Maintenance (including mutating initialization) is available only offline under this owner. */
  async runMaintenance(mutate: () => Promise<void>): Promise<void> {
    await this.runControl(async () => {
      this.requireUnpaused();
      if (this.session) throw new Error('Stop Rabbit before engine maintenance.');
      try {
        await mutate();
      } catch (error) {
        this.setPause({ kind: 'unresolved', reason: 'Maintenance failed without definitive operation resolution.' });
        throw error;
      }
    });
  }

  /** Leave Rabbit disconnected and paused. Only explicit owner control can reopen admission. */
  async recover(request: ProjectionCompleteCommitRangeRequest, ownerStop?: AbortSignal, closeRabbit?: () => Promise<void>): Promise<void> {
    this.requireIdleControl();
    if (this.pause?.kind !== 'recovery' && this.pause?.kind !== 'terminal') this.requireUnpaused();
    const interval = { ...request };
    this.completedRecovery = false;
    this.closeAdmission();
    // Arm before yielding: a live failure may replace the visible pause but not the obligation.
    this.pause = this.pause?.kind === 'terminal' ? { ...this.pause, recoveryRequired: true } : this.recoveryPause();
    const armed = this.pause;
    await this.runControl(async () => {
      await this.disconnect();
      await closeRabbit?.();
      if (this.pause !== armed) this.requireUnpaused();
      if (this.stopping) throw new Error('Recovery read cancelled by owner stop.');
      this.setPause(this.recoveryPause());
      const { recoveryReader, recoveryReadTimeoutMs = defaultRecoveryReadTimeoutMs } = this.options;
      const fetch = new AbortController();
      this.recoveryFetch = fetch;
      const signal = ownerStop ? AbortSignal.any([fetch.signal, ownerStop]) : fetch.signal;
      const commits = await readLeanRecoveryInterval(recoveryReader, interval, recoveryReadTimeoutMs, signal).finally(() => {
        this.recoveryFetch = undefined;
      });
      signal.throwIfAborted();
      if (this.stopping) throw new Error('Recovery read cancelled by owner stop.');
      const head = this.pause?.retryHead;
      if (head && !commits.some((c) => c.streamId === head.streamId && c.commitSequence === head.commitSequence && c.commitId === head.commitId)) {
        throw new Error('Recovery must include the exact retry head.');
      }
      for (const commit of commits) {
        const outcome = await dispatch(this.options, () => this.options.coordinator.process(commit));
        if (outcome.status !== 'completed') this.failRecovery(outcome, commit);
      }
      this.completedRecovery = true;
      this.setPause({ kind: 'recovery', reason: 'Requested interval completed; confirm continuity before reopening Rabbit.' });
    });
  }

  private recoveryPause(failed?: RetryHead): LeanProjectionRabbitPause {
    // A failed interval cannot discharge or replace an existing live obligation.
    const retryHead = this.pause?.retryHead ?? (failed && retryIdentity(failed));
    return { kind: 'recovery', reason: 'Requested recovery interval has not completed.', ...(retryHead && { recoveryRequired: true, retryHead }) };
  }

  private failRecovery(outcome: Exclude<LeanProjectionDispatchOutcome, { status: 'completed' }>, commit: RetryHead): never {
    const pause = this.recoveryPause(outcome.replayRequired ? commit : undefined);
    if (outcome.status === 'unresolved') this.setPause({ ...pause, kind: 'unresolved', reason: outcome.reason, recoveryRequired: true });
    else this.setPause({ ...pause, reason: outcome.reason });
    throw new Error(`Recovery did not complete: ${outcome.reason}`);
  }

  private requireUnpaused(): void {
    if (this.pause) throw new Error(`Engine admission paused (${this.pause.kind}): ${this.pause.reason}`);
  }

  private setPause(pause: LeanProjectionRabbitPause, retry?: RetryHead, atFront = false): void {
    if (this.session && (this.pause?.kind === 'recovery' || this.pause?.recoveryRequired)) {
      pause = { ...pause, recoveryRequired: true };
      if (retry) pause = { ...pause, retryHead: retryIdentity(retry) };
    }
    if (this.session?.window && this.pause && this.pause.kind !== 'recovery') pause = dominantPause(this.pause, pause, atFront);
    this.closeAdmission();
    this.pause = pause;
    notify(this.options.observePause, { ...pause });
  }

  private requireIdleControl(): void {
    if (this.control || this.stopping) throw new Error('Rabbit owner is busy with another control operation.');
  }

  private async runControl<T>(operation: () => Promise<T>): Promise<T> {
    this.requireIdleControl();
    const work = Promise.resolve().then(operation);
    this.control = work;
    try {
      return await work;
    } finally {
      this.control = undefined;
    }
  }

  private openSession(channel: LeanProjectionRabbitChannel): Session {
    const session: Session = {
      ingress: new RawIngress(this.limits),
      channel,
      seen: new WeakSet(),
      accepting: false,
      closed: false,
      closing: false,
      onClose: () => {
        if (session.closed) return;
        session.accepting = false;
        session.ingress.clear();
        session.closed = true;
        if (!session.closing) notify(this.options.observeRabbitLoss, { kind: 'rabbit_lost' });
      }
    };
    channel.once('close', session.onClose);
    return session;
  }

  private async consume(session: Session): Promise<void> {
    if (session.closed) throw new Error('Rabbit channel already closed before setup.');
    if (this.stopping) throw new Error('Rabbit owner is stopping.');
    const { channel } = session;
    const { deadLetterExchange, deadLetterRoutingKey, queue } = this.options;
    await channel.assertExchange(deadLetterExchange, 'direct', { durable: true, arguments: {} });
    await channel.assertQueue(queue, {
      durable: true,
      exclusive: false,
      autoDelete: false,
      arguments: { 'x-queue-type': 'classic' },
      deadLetterExchange,
      ...(deadLetterRoutingKey !== undefined ? { deadLetterRoutingKey } : {})
    });
    await channel.prefetch(this.limits.credit);
    if (this.limits.deliveryWidth === 2) await this.openWindow(session);
    if (this.stopping || session.closed) throw new Error('Rabbit session stopped before consume.');
    session.accepting = true;
    // The local close event cannot prove the broker has requeued the prior consumer's unacked turn.
    await channel.consume(queue, (message) => this.onDelivery(session, message), { noAck: false, exclusive: true });
    if (session.closed) throw new Error('Rabbit session closed during consume.');
  }

  private async openWindow(session: Session) {
    const context = await (this.options as DirectOptions)[openDirect]?.();
    if (!context) return;
    session.window = new DirectWindow(
      {
        ingress: session.ingress,
        accepting: () => session.accepting,
        decode: (turn) => decodeTurn(turn, this.options),
        dispatch: (attempt) => dispatch(this.options, attempt),
        pause: (pause, retry, atFront) => this.setPause(pause, retry, atFront),
        settle: (turn, kind, reason, category) => this.settle(session, turn, kind, reason, category)
      },
      context
    );
  }

  private closeAdmission(): void {
    if (!this.session) return;
    this.session.accepting = false;
    this.session.ingress.clear();
  }

  private async disconnect(): Promise<void> {
    this.closeAdmission();
    await this.turn;
    const session = this.session;
    if (!session) return;
    await session.window?.drain();
    try {
      if (!session.closed) {
        session.closing = true;
        await session.channel.close();
      }
    } catch (error) {
      if (!session.closed) {
        if (!this.pause || this.pause.kind === 'recovery')
          this.setPause({ kind: 'settlement_uncertain', reason: 'Could not confirm old Rabbit channel closed.' });
        throw error;
      }
    } finally {
      session.closing = false;
    }
    session.channel.removeListener('close', session.onClose);
    this.session = undefined;
  }

  private onDelivery(session: Session, message: RabbitDelivery | null): void {
    if (this.session !== session) return;
    if (message === null) {
      this.closeAdmission();
      notify(this.options.onConsumerCancelled, undefined);
      return;
    }
    if (!session.accepting || this.pause || session.seen.has(message)) return;
    session.seen.add(message);
    const received = this.options.observeDeliveryTiming ? performance.now() : 0;
    if (!session.ingress.offer(message, received)) {
      this.setPause({ kind: 'settlement_uncertain', reason: 'Rabbit exceeded the agreed credit or broker body limit; close the channel.' });
      return;
    }
    if (session.window) session.window.promote();
    else this.promote(session);
  }

  private promote(session: Session): void {
    const head = session.ingress.head;
    if (!head || this.turn || this.session !== session || !session.accepting || this.pause || this.stopping) return;
    // Admission is synchronous; stop drains this head even before its first microtask.
    this.turn = Promise.resolve()
      .then(() => this.deliver(session, head))
      .catch(() => this.setPause({ kind: 'unresolved', reason: 'Unexpected failure in an admitted Rabbit turn.' }))
      .finally(() => {
        session.ingress.release();
        this.turn = undefined;
        this.promote(session);
      });
  }

  private async deliver(session: Session, turn: RawTurn): Promise<void> {
    const decoded = decodeTurn(turn, this.options);
    if (decoded.status === 'malformed') return void this.settle(session, turn, 'permanent', decoded.reason, decoded.category);
    const outcome = await dispatch(this.options, () => this.options.coordinator.process(decoded.commit));
    if (outcome.status === 'completed') return void this.settle(session, turn, 'ack');
    if (outcome.status === 'retryable') return this.setPause({ kind: 'retry_exhausted', reason: outcome.reason }, decoded.commit);
    this.setPause({ kind: outcome.status, reason: outcome.reason }, outcome.replayRequired ? decoded.commit : undefined);
    if (outcome.status === 'terminal') this.settle(session, turn, 'permanent', outcome.reason);
  }

  private settle(session: Session, turn: RawTurn, kind: 'ack' | 'permanent', reason?: string, category?: RabbitRejectionCategory): boolean {
    const { message } = turn;
    const { deliveryTag } = message.fields;
    const observe = settlementObserver(this.options, session.ingress, turn);
    try {
      if (session.closed) throw new Error('Rabbit channel closed before settlement.');
      if (kind === 'ack') session.channel.ack(message);
      else session.channel.nack(message, false, false);
    } catch {
      if (!this.pause || this.pause.kind === 'recovery') this.setPause({ kind: 'settlement_uncertain', reason: 'Rabbit settlement is uncertain.' });
      observe({ kind: kind === 'ack' ? 'ack_uncertain' : 'settlement_uncertain', deliveryTag, reason: 'Rabbit settlement is uncertain.' });
      return false;
    }
    observe({ kind, deliveryTag, ...(reason !== undefined && { reason }), ...(category && { category }) });
    return true;
  }
}
