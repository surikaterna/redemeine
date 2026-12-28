import { TextDecoder } from 'node:util';
import type { LeanProjectionRabbitWorkerOptions } from './leanRabbitContracts';
import type { RabbitDelivery } from './rabbitContracts';
import { type DecodeTapewormCommitResult, decodeOwnedTapewormProjectionCommit } from './tapewormDecoder';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
export const defaultRecoveryReadTimeoutMs = 30_000;

export function validateOptions(options: LeanProjectionRabbitWorkerOptions): void {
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

// Source-only qualification seam, deliberately absent from both package entry points.
const experimental = Symbol('Rabbit credit qualification');
interface Limits {
  readonly deliveryWidth?: 1 | 2;
  readonly credit: number;
  readonly brokerBodyBytes: number;
  readonly budgetBytes: number;
}

export function qualificationIngress(limits: Limits) {
  return { [experimental]: { ...limits } };
}

export function ingressLimits(options: object): Limits {
  const maximum = 512 * 1024 * 1024; // RabbitMQ 4 maximum configurable message size.
  if (!(experimental in options)) return { credit: 1, brokerBodyBytes: maximum, budgetBytes: maximum };
  const { credit, brokerBodyBytes, budgetBytes, deliveryWidth = 1 } = (options as ReturnType<typeof qualificationIngress>)[experimental];
  if (
    (deliveryWidth !== 1 && deliveryWidth !== 2) ||
    credit < deliveryWidth ||
    ![credit, brokerBodyBytes, budgetBytes].every(Number.isSafeInteger) ||
    credit < 1 ||
    credit > 50 ||
    brokerBodyBytes < 1 ||
    brokerBodyBytes > maximum ||
    budgetBytes < credit * brokerBodyBytes
  ) {
    throw new Error('Invalid Rabbit ingress limits.');
  }
  return { credit, brokerBodyBytes, budgetBytes, deliveryWidth };
}

export interface RawTurn {
  readonly message: RabbitDelivery;
  readonly received: number;
  started: number;
}

export function decodeTurn(turn: RawTurn, options: LeanProjectionRabbitWorkerOptions): DecodeTapewormCommitResult {
  turn.started = options.observeDeliveryTiming ? performance.now() : 0;
  const { message } = turn;
  if (message.content.byteLength > options.maxMessageBytes) {
    return { status: 'malformed', category: 'oversize', reason: 'Rabbit message exceeds maxMessageBytes.' };
  }
  try {
    const wire: unknown = JSON.parse(utf8.decode(message.content));
    return decodeOwnedTapewormProjectionCommit(wire, message.properties.messageId, options.partitionId);
  } catch {
    return { status: 'malformed', category: 'malformed', reason: 'Rabbit message is not valid UTF-8 JSON.' };
  }
}

/** Includes the admitted head until its individual settlement returns. */
export class RawIngress {
  private readonly fifo: RawTurn[] = [];
  private bytes = 0;
  peakCount = 0;
  peakBytes = 0;

  constructor(private readonly limits: Limits) {}

  offer(message: RabbitDelivery, received: number) {
    const size = message.content.byteLength;
    if (this.fifo.length >= this.limits.credit || size > this.limits.brokerBodyBytes || this.bytes + size > this.limits.budgetBytes) return false;
    this.fifo.push({ message, received, started: 0 });
    this.bytes += size;
    this.peakCount = Math.max(this.peakCount, this.fifo.length);
    this.peakBytes = Math.max(this.peakBytes, this.bytes);
    return true;
  }

  get head() {
    return this.fifo[0];
  }

  at(index: number) {
    return this.fifo[index];
  }

  release() {
    const head = this.fifo.shift();
    if (head) this.bytes -= head.message.content.byteLength;
  }

  clear() {
    this.fifo.length = 0;
    this.bytes = 0;
  }
}
