import { setTimeout as delay } from 'node:timers/promises';
import { TextDecoder } from 'node:util';
import type { ProjectionCompleteCommitRangeRequest, ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import { ingressLimits, RawIngress, type RawTurn } from './leanIngress';
import type {
  LeanProjectionDispatchOutcome,
  LeanProjectionRabbitChannel,
  LeanProjectionRabbitCleanPauseKind,
  LeanProjectionRabbitPause,
  LeanProjectionRabbitWorkerOptions
} from './leanRabbitContracts';
import { readLeanRecoveryInterval } from './leanRabbitRecovery';
import type { RabbitDelivery, RabbitSettlementEvent } from './rabbitWorker';
import { type DecodeTapewormCommitResult, decodeOwnedTapewormProjectionCommit } from './tapewormDecoder';

interface Session {
  readonly ingress: RawIngress;
  readonly channel: LeanProjectionRabbitChannel;
  readonly onClose: () => void;
  readonly seen: WeakSet<RabbitDelivery>;
  accepting: boolean;
  closed: boolean;
  closing: boolean;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const defaultRecoveryReadTimeoutMs = 30_000;

function validateOptions(options: LeanProjectionRabbitWorkerOptions): void {
  const { queue, partitionId, deadLetterExchange, maxMessageBytes, maxAttempts = 1, retryBackoffMs = 0 } = options;
  if (!queue || !partitionId || !deadLetterExchange) throw new Error('Queue, partition and dead-letter exchange are required.');
  if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes < 1) throw new Error('maxMessageBytes must be positive.');
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new Error('maxAttempts must be between 1 and 10.');
  if (!Number.isSafeInteger(retryBackoffMs) || retryBackoffMs < 0 || retryBackoffMs > 60_000) {
    throw new Error('retryBackoffMs must be between 0 and 60000.');
  }
  const { recoveryReadTimeoutMs = defaultRecoveryReadTimeoutMs } = options;
  if (!Number.isSafeInteger(recoveryReadTimeoutMs) || recoveryReadTimeoutMs < 1 || recoveryReadTimeoutMs > 2_147_483_647) {
    throw new Error('recoveryReadTimeoutMs must be between 1 and 2147483647.');
  }
}

function notify<T>(observer: ((event: T) => void | Promise<void>) | undefined, event: T): void {
  // Observers run outside ownership and cannot change settlement.
  if (observer)
    void Promise.resolve()
      .then(() => observer(event))
      .catch(() => undefined);
}

/** One local owner for a queue and its engine namespaces. No automatic reconnect. */
export class LeanProjectionRabbitWorker {
  private readonly limits: ReturnType<typeof ingressLimits>;
  private session: Session | undefined;
  private turn: Promise<void> | undefined;
  private control: Promise<unknown> | undefined;
  private stopping: Promise<void> | undefined;
  private recoveryFetch: AbortController | undefined;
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
  async resume(confirm: (pause: LeanProjectionRabbitPause) => Promise<boolean>, inheritedPause?: LeanProjectionRabbitCleanPauseKind): Promise<void> {
    await this.runControl(async () => {
      if (this.session) throw new Error('Stop and close the old Rabbit channel before resuming.');
      const pause = this.paused;
      if (inheritedPause && pause?.kind !== 'ownership_unconfirmed') throw new Error('Can inherit a pause only when establishing ownership.');
      if (!pause) return;
      if ((await confirm(pause)) !== true) throw new Error('Owner resolution was not established.');
      if (inheritedPause) {
        this.setPause({ kind: inheritedPause, reason: 'Prior owner handed off offline; explicitly resolve this pause before live admission.' });
      } else if (pause.recoveryRequired) {
        this.setPause({ kind: 'recovery', reason: 'Write outcome resolved; the interrupted interval still needs explicit recovery.' });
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
  async recover(request: ProjectionCompleteCommitRangeRequest, ownerStop?: AbortSignal): Promise<void> {
    this.requireIdleControl();
    this.requireRecoveryAllowed();
    this.closeAdmission();
    const interval = { ...request };
    await this.runControl(async () => {
      await this.disconnect();
      this.requireRecoveryAllowed(); // The drained delivery may have failed.
      this.setPause({ kind: 'recovery', reason: 'Requested recovery interval has not completed.' });
      if (this.stopping) throw new Error('Recovery read cancelled by owner stop.');
      const { recoveryReader, recoveryReadTimeoutMs = defaultRecoveryReadTimeoutMs } = this.options;
      const fetch = new AbortController();
      this.recoveryFetch = fetch;
      const signal = ownerStop ? AbortSignal.any([fetch.signal, ownerStop]) : fetch.signal;
      const commits = await readLeanRecoveryInterval(recoveryReader, interval, recoveryReadTimeoutMs, signal).finally(() => {
        this.recoveryFetch = undefined;
      });
      signal.throwIfAborted();
      if (this.stopping) throw new Error('Recovery read cancelled by owner stop.');
      for (const commit of commits) {
        const outcome = await this.dispatch(commit);
        if (outcome.status !== 'completed') this.failRecovery(outcome);
      }
      this.setPause({ kind: 'recovery', reason: 'Requested interval completed; confirm continuity before reopening Rabbit.' });
    });
  }

  private requireRecoveryAllowed(): void {
    if (this.pause?.kind !== 'recovery' && this.pause?.kind !== 'terminal') this.requireUnpaused();
  }

  private failRecovery(outcome: Exclude<LeanProjectionDispatchOutcome, { status: 'completed' }>): never {
    if (outcome.status === 'unresolved') this.setPause({ kind: 'unresolved', reason: outcome.reason, recoveryRequired: true });
    else this.setPause({ kind: 'recovery', reason: outcome.reason });
    throw new Error(`Recovery did not complete: ${outcome.reason}`);
  }

  private requireUnpaused(): void {
    if (this.pause) throw new Error(`Engine admission paused (${this.pause.kind}): ${this.pause.reason}`);
  }

  private setPause(pause: LeanProjectionRabbitPause): void {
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
    if (this.stopping || session.closed) throw new Error('Rabbit session stopped before consume.');
    session.accepting = true;
    // The local close event cannot prove the broker has requeued the prior consumer's unacked turn.
    await channel.consume(queue, (message) => this.onDelivery(session, message), { noAck: false, exclusive: true });
    if (session.closed) throw new Error('Rabbit session closed during consume.');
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
    try {
      if (!session.closed) {
        session.closing = true;
        await session.channel.close();
      }
    } catch (error) {
      if (!session.closed) {
        if (!this.pause) this.setPause({ kind: 'settlement_uncertain', reason: 'Could not confirm old Rabbit channel closed.' });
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
    this.promote(session);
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

  private decode(message: RabbitDelivery): DecodeTapewormCommitResult {
    if (message.content.byteLength > this.options.maxMessageBytes) {
      return { status: 'malformed', reason: 'Rabbit message exceeds maxMessageBytes.' };
    }
    try {
      const wire: unknown = JSON.parse(utf8.decode(message.content));
      return decodeOwnedTapewormProjectionCommit(wire, message.properties.messageId, this.options.partitionId);
    } catch {
      return { status: 'malformed', reason: 'Rabbit message is not valid UTF-8 JSON.' };
    }
  }

  private async deliver(session: Session, turn: RawTurn): Promise<void> {
    turn.started = this.options.observeDeliveryTiming ? performance.now() : 0;
    const decoded = this.decode(turn.message);
    if (decoded.status === 'malformed') return this.settle(session, turn, 'permanent', decoded.reason);
    const outcome = await this.dispatch(decoded.commit);
    if (outcome.status === 'completed') return this.settle(session, turn, 'ack');
    this.setPause({ kind: outcome.status === 'retryable' ? 'retry_exhausted' : outcome.status, reason: outcome.reason });
    if (outcome.status === 'terminal') this.settle(session, turn, 'permanent', outcome.reason);
  }

  private async dispatch(commit: ProjectionSourceCommit): Promise<LeanProjectionDispatchOutcome> {
    const { coordinator, maxAttempts = 1, retryBackoffMs = 0 } = this.options;
    try {
      for (let attempt = 1; ; attempt += 1) {
        const outcome = await coordinator.process(commit);
        if (outcome.status === 'completed' || outcome.status === 'unresolved' || outcome.status === 'terminal') return outcome;
        if (outcome.status !== 'retryable') break;
        if (attempt === maxAttempts) return outcome;
        await delay(retryBackoffMs);
      }
    } catch {
      // Dispatch exceptions do not establish definitive nonapplication.
    }
    return { status: 'unresolved', reason: 'Dispatch did not establish a definitive operation outcome.' };
  }

  private settle(session: Session, { message, received, started }: RawTurn, kind: 'ack' | 'permanent', reason?: string): void {
    const { deliveryTag, redelivered } = message.fields;
    const { observeSettlement, observeDeliveryTiming } = this.options;
    const timing = observeDeliveryTiming && {
      received,
      started,
      settlementCall: performance.now(),
      bodyBytes: message.content.byteLength,
      redelivered,
      peakRawBytes: session.ingress.peakBytes,
      peakRawCount: session.ingress.peakCount,
      ...(message.properties.messageId !== undefined && { messageId: message.properties.messageId })
    };
    const observe = (event: RabbitSettlementEvent) => {
      notify(observeSettlement, event);
      if (timing) notify(observeDeliveryTiming, { ...timing, event });
    };
    try {
      if (session.closed) throw new Error('Rabbit channel closed before settlement.');
      if (kind === 'ack') session.channel.ack(message);
      else session.channel.nack(message, false, false);
    } catch {
      if (!this.pause) this.setPause({ kind: 'settlement_uncertain', reason: 'Rabbit settlement is uncertain.' });
      observe({ kind: kind === 'ack' ? 'ack_uncertain' : 'settlement_uncertain', deliveryTag, reason: 'Rabbit settlement is uncertain.' });
      return;
    }
    const event: RabbitSettlementEvent = { kind, deliveryTag, ...(reason !== undefined ? { reason } : {}) };
    observe(event);
  }
}
