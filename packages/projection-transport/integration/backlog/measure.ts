import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { LeanRabbitDeliveryTiming } from '../../src/greenfield';
import { awaitEvidence, type Fixture } from '../greenfield/fixture';
import type { MongoWire } from '../greenfield/mongoWire';

export async function preload(f: Fixture, messages: readonly { id: string; body: Buffer }[]) {
  for (const { id, body } of messages) {
    if (!f.rabbit.sendToQueue(f.queue, body, { persistent: true, messageId: id })) await once(f.rabbit, 'drain');
  }
  await f.rabbit.waitForConfirms();
  const ready = await f.rabbit.checkQueue(f.queue);
  assert.equal(ready.consumerCount, 0);
  assert.equal(ready.messageCount, messages.length);
  return ready.messageCount;
}

function quantiles(samples: number[]) {
  samples.sort((a, b) => a - b);
  const at = (p: number) => samples[Math.ceil(samples.length * p) - 1];
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

export class Meter {
  private readonly service: number[] = [];
  private readonly intervals: number[] = [];
  private readonly commands: Record<string, { count: number; requestBytes: number; replyBytes: number }> = {};
  private previous = 0;
  private start = 0;
  private settled = 0;
  private rabbitBodyBytes = 0;
  private peakRss = 0;
  private peakHeapUsed = 0;
  private error?: Error;

  constructor(
    private readonly mongo: MongoWire,
    readonly warmup: number,
    readonly count: number
  ) {}

  private recordWire() {
    for (const { request, reply } of this.mongo.exchanges.values()) {
      assert(reply, 'Incomplete Mongo exchange at ACK');
      const item = (this.commands[request.kind] ??= { count: 0, requestBytes: 0, replyBytes: 0 });
      item.count++;
      item.requestBytes += request.bytes;
      item.replyBytes += reply.bytes;
    }
  }

  private memory() {
    const { rss, heapUsed } = process.memoryUsage();
    this.peakRss = Math.max(this.peakRss, rss);
    this.peakHeapUsed = Math.max(this.peakHeapUsed, heapUsed);
  }

  // Observers are non-authoritative; propagate errors outside the worker.
  fail = (error: Error) => {
    this.error ??= error;
  };

  observe = ({ event, redelivered, received, settlementCall, bodyBytes }: LeanRabbitDeliveryTiming) => {
    try {
      assert.equal(event.kind, 'ack', event.reason);
      assert(!redelivered);
      assert.equal(event.deliveryTag, ++this.settled);
      assert(this.settled <= this.warmup + this.count);
      assert(received >= this.previous && settlementCall >= received);
      if (this.settled === this.warmup) this.start = settlementCall;
      if (this.settled > this.warmup) {
        this.recordWire();
        this.service.push(settlementCall - received);
        this.intervals.push(settlementCall - this.previous);
        this.rabbitBodyBytes += bodyBytes;
      }
      this.mongo.exchanges.clear();
      this.previous = settlementCall;
      if (this.settled >= this.warmup && this.service.length % 10 === 0) this.memory();
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  };

  async wait() {
    await awaitEvidence(
      () => {
        if (this.error) throw this.error;
        return this.service.length === this.count || undefined;
      },
      'backlog ACKs',
      480_000
    );
    this.memory();
  }

  report() {
    if (this.error) throw this.error;
    assert.equal(this.service.length, this.count);
    assert(this.commands.find && this.commands.update);
    const elapsedMs = this.previous - this.start;
    return {
      warmup: this.warmup,
      measured: this.count,
      elapsedMs,
      settledPerSecond: (this.count * 1000) / elapsedMs,
      receiveToAckCallMs: quantiles(this.service),
      interAckCallMs: quantiles(this.intervals),
      sampledPeakBytes: { rss: this.peakRss, heapUsed: this.peakHeapUsed },
      rabbitBodyBytes: this.rabbitBodyBytes,
      mongoOpMsg: this.commands
    };
  }
}
