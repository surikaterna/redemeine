import type { RabbitDelivery } from './rabbitWorker';

// Source-only qualification seam, deliberately absent from both package entry points.
const experimental = Symbol('Rabbit credit qualification');
interface Limits {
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
  const { credit, brokerBodyBytes, budgetBytes } = (options as ReturnType<typeof qualificationIngress>)[experimental];
  if (
    ![credit, brokerBodyBytes, budgetBytes].every(Number.isSafeInteger) ||
    credit < 1 ||
    credit > 50 ||
    brokerBodyBytes < 1 ||
    brokerBodyBytes > maximum ||
    budgetBytes < credit * brokerBodyBytes
  ) {
    throw new Error('Invalid Rabbit ingress limits.');
  }
  return { credit, brokerBodyBytes, budgetBytes };
}

export interface RawTurn {
  readonly message: RabbitDelivery;
  readonly received: number;
  started: number;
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

  release() {
    const head = this.fifo.shift();
    if (head) this.bytes -= head.message.content.byteLength;
  }

  clear() {
    this.fifo.length = 0;
    this.bytes = 0;
  }
}
