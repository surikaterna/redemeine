import type { ProjectionCompleteCommitRangeReader, ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import type { RabbitChannelCore, RabbitDelivery, RabbitSettlementEvent } from './rabbitContracts';

/** Structural seam with the lean coordinator. Only completed authorizes ACK. */
export type LeanProjectionDispatchOutcome =
  | { readonly status: 'completed' }
  | {
      readonly status: 'retryable' | 'terminal' | 'unresolved';
      readonly reason: string;
      /** A sibling may still need this delivery after the dominant uncertainty is resolved. */
      readonly replayRequired?: true;
    };

export interface LeanProjectionDispatch {
  /** Receives an immutable normalized commit; shared payload references are read-only. */
  process(commit: ProjectionSourceCommit): Promise<LeanProjectionDispatchOutcome>;
}

/** The worker owns this dedicated channel; close it (not cancel) to requeue unadmitted deliveries. */
export interface LeanProjectionRabbitChannel extends RabbitChannelCore {
  assertQueue(
    queue: string,
    options: {
      durable: true;
      exclusive: false;
      autoDelete: false;
      arguments: { readonly 'x-queue-type': 'classic' };
      deadLetterExchange: string;
      deadLetterRoutingKey?: string;
    }
  ): Promise<unknown>;
  consume(queue: string, handler: (message: RabbitDelivery | null) => void, options: { noAck: false; exclusive: true }): Promise<{ consumerTag: string }>;
  close(): Promise<void>;
  once(event: 'close', listener: () => void): unknown;
  removeListener(event: 'close', listener: () => void): unknown;
}

export type LeanProjectionRabbitCleanPauseKind = 'recovery' | 'terminal' | 'retry_exhausted' | 'settlement_uncertain';

export type RetryHead = Readonly<Pick<ProjectionSourceCommit, 'streamId' | 'commitSequence' | 'commitId'>>;
export type RetryInterval = Readonly<{ firstSequence: number; throughSequence: number; digest: string }>;

export type CleanPause =
  | LeanProjectionRabbitCleanPauseKind
  | { readonly kind: 'redelivery'; readonly retryHead: RetryHead; readonly paused?: Exclude<LeanProjectionRabbitCleanPauseKind, 'recovery'> }
  | { readonly kind: 'recovery'; readonly recoveryRequired: true; readonly retryHead: RetryHead; readonly retryInterval?: RetryInterval }
  | { readonly kind: 'retry_exhausted'; readonly recoveryRequired: true; readonly retryHead: RetryHead }
  | { readonly kind: 'terminal' | 'settlement_uncertain'; readonly recoveryRequired: true; readonly retryHead?: RetryHead };

export interface LeanProjectionRabbitPause {
  readonly kind: 'ownership_unconfirmed' | 'unresolved' | LeanProjectionRabbitCleanPauseKind;
  readonly reason: string;
  readonly recoveryRequired?: true;
  readonly retryHead?: RetryHead;
  /** Interrupted validated interval. Preserve with the head on owner handoff. */
  readonly retryInterval?: RetryInterval;
}

export interface LeanRabbitDeliveryTiming {
  readonly event: RabbitSettlementEvent;
  readonly received: number;
  /** Head dispatch start, not raw callback entry; both use performance.now(). */
  readonly started?: number;
  /** Session high-water marks including the admitted head; body bytes only, not RSS. */
  readonly peakRawCount?: number;
  readonly peakRawBytes?: number;
  readonly messageId?: string;
  readonly settlementCall: number;
  readonly bodyBytes: number;
  readonly redelivered: boolean;
}

export interface LeanRabbitLoss {
  readonly kind: 'rabbit_lost';
}

export interface LeanProjectionRabbitWorkerOptions {
  /** Dedicated nonpriority classic ingress; the broker must enforce strict queue-type equivalence. */
  readonly queue: string;
  readonly partitionId: string;
  readonly deadLetterExchange: string;
  readonly deadLetterRoutingKey?: string;
  readonly maxMessageBytes: number;
  /** Total attempts per commit in an admitted turn. Defaults to one. */
  readonly maxAttempts?: number;
  readonly retryBackoffMs?: number;
  readonly coordinator: LeanProjectionDispatch;
  /**
   * Must be scoped to partitionId; the normalized source envelope has no partition field.
   * Returning a range transfers its entire data graph (including payload/metadata aliases)
   * to recovery. The worker may freeze it in place; the provider must not mutate it again.
   */
  readonly recoveryReader?: ProjectionCompleteCommitRangeReader;
  /** Bounds only waiting for the read-only reader. Defaults to 30000 ms. */
  readonly recoveryReadTimeoutMs?: number;
  readonly observeSettlement?: (event: RabbitSettlementEvent) => void | Promise<void>;
  readonly observeDeliveryTiming?: (timing: LeanRabbitDeliveryTiming) => void | Promise<void>;
  readonly observePause?: (pause: LeanProjectionRabbitPause) => void | Promise<void>;
  /** Unexpected channel or connection close, once per session; not a settlement or reconnect instruction. */
  readonly observeRabbitLoss?: (event: LeanRabbitLoss) => void | Promise<void>;
  readonly onConsumerCancelled?: () => void | Promise<void>;
}
