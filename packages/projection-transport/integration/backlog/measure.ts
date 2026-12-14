import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { RabbitDelivery } from '../../src';
import type { LeanRabbitDeliveryTiming } from '../../src/greenfield';
import { qualificationIngress } from '../../src/leanIngress';
import { awaitEvidence, type Fixture } from '../greenfield/fixture';
import type { MongoWire } from '../greenfield/mongoWire';

export function ingress(credit: number) {
  assert([1, 2, 10, 25, 50].includes(credit));
  return qualificationIngress({ credit, brokerBodyBytes: 65536, budgetBytes: 50 * 65536 });
}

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
  private readonly active = new Map<RabbitDelivery, number>();
  private receivedCount = 0;
  private activeBytes = 0;
  private peakActive = 0;
  private previousTag = 0;
  private ackTagDescents = 0;
  private readonly service: number[] = [];
  private readonly intervals: number[] = [];
  private readonly waitMs: number[] = [];
  private readonly turnMs: number[] = [];
  private readonly gapMs: number[] = [];
  private peakRawCount = 0;
  private peakRawBytes = 0;
  private peakExternal = 0;
  private peakArrayBuffers = 0;
  private readonly commands: Record<string, { count: number; requestBytes: number; replyBytes: number }> = {};
  private previous = 0;
  private start = 0;
  private settled = 0;
  private rabbitBodyBytes = 0;
  private peakRss = 0;
  private peakHeapUsed = 0;
  private error?: Error;

  constructor(
    private readonly mongo: Pick<MongoWire, 'exchanges'>,
    readonly warmup: number,
    readonly count: number,
    readonly credit = 1,
    readonly indexed = false
  ) {
    assert([1, 2, 10, 25, 50].includes(credit));
  }

  receive(message: RabbitDelivery, expectedId: string | undefined, now = performance.now()) {
    assert(this.indexed && expectedId && message.properties.messageId === expectedId);
    assert.equal(message.fields.deliveryTag, ++this.receivedCount);
    assert(!message.fields.redelivered && !this.active.has(message));
    const measured = this.receivedCount > this.warmup;
    if (this.receivedCount === this.warmup + 1) {
      assert.equal(this.settled, this.warmup, 'Warmup still active');
      this.recordWire(false);
      this.previous = this.start = now;
    }
    this.active.set(message, now);
    this.activeBytes += message.content.length;
    assert(this.active.size <= this.credit);
    if (measured) this.peakActive = Math.max(this.peakActive, this.active.size);
    this.peakRawCount = Math.max(this.peakRawCount, this.active.size);
    this.peakRawBytes = Math.max(this.peakRawBytes, this.activeBytes);
  }

  acknowledge(message: RabbitDelivery, settlementCall = performance.now()) {
    const received = this.active.get(message);
    assert(received !== undefined, 'Duplicate or unknown ACK');
    this.active.delete(message);
    this.activeBytes -= message.content.length;
    const { deliveryTag, redelivered } = message.fields;
    if (deliveryTag > this.warmup && deliveryTag < this.previousTag) this.ackTagDescents++;
    this.previousTag = deliveryTag;
    this.observe({
      received,
      settlementCall,
      redelivered,
      bodyBytes: message.content.length,
      peakRawBytes: this.peakRawBytes,
      peakRawCount: this.peakRawCount,
      event: { kind: 'ack', deliveryTag }
    });
  }

  async waitWarmup() {
    await awaitEvidence(
      () => {
        if (this.error) throw this.error;
        return this.settled === this.warmup || undefined;
      },
      'indexed warmup drain',
      480_000
    );
    assert.equal(this.active.size, 0);
  }

  private recordWire(measured: boolean) {
    // Retain pending request objects for the proxy to attach their eventual replies.
    for (const [id, { request, reply }] of this.mongo.exchanges) {
      if (!reply) {
        assert(this.indexed && this.active.size > 0, 'Incomplete Mongo exchange at drain');
        continue;
      }
      this.mongo.exchanges.delete(id);
      if (!measured) continue;
      const item = (this.commands[request.kind] ??= { count: 0, requestBytes: 0, replyBytes: 0 });
      item.count++;
      item.requestBytes += request.bytes;
      item.replyBytes += reply.bytes;
    }
  }

  private memory() {
    const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
    this.peakExternal = Math.max(this.peakExternal, external);
    this.peakArrayBuffers = Math.max(this.peakArrayBuffers, arrayBuffers);
    this.peakRss = Math.max(this.peakRss, rss);
    this.peakHeapUsed = Math.max(this.peakHeapUsed, heapUsed);
  }

  // Observers are non-authoritative; propagate errors outside the worker.
  fail = (error: Error) => {
    this.error ??= error;
  };

  observe = ({ event, redelivered, received, started = received, settlementCall, bodyBytes, peakRawCount, peakRawBytes }: LeanRabbitDeliveryTiming) => {
    try {
      assert.equal(event.kind, 'ack', event.reason);
      assert(!redelivered);
      this.settled++;
      if (!this.indexed) assert.equal(event.deliveryTag, this.settled);
      assert(this.settled <= this.warmup + this.count);
      assert(settlementCall >= this.previous && started >= received && settlementCall >= started);
      if (!this.indexed) assert(started >= this.previous);
      this.peakRawCount = peakRawCount ?? 1;
      this.peakRawBytes = peakRawBytes ?? Math.max(this.peakRawBytes, bodyBytes);
      assert(this.peakRawCount <= this.credit && this.peakRawBytes <= this.credit * 65536);
      this.recordWire(this.settled > this.warmup);
      if (this.settled === this.warmup) this.start = settlementCall;
      if (this.settled > this.warmup) {
        if (!this.indexed) {
          this.waitMs.push(started - received);
          this.turnMs.push(settlementCall - started);
          this.gapMs.push(started - this.previous);
        }
        this.service.push(settlementCall - received);
        this.intervals.push(settlementCall - this.previous);
        this.rabbitBodyBytes += bodyBytes;
      }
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
    assert.equal(this.active.size, 0);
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
      ...(this.indexed
        ? { peakActiveDeliveries: this.peakActive, ackTagDescents: this.ackTagDescents }
        : {
            queueWaitMs: quantiles(this.waitMs),
            turnMs: quantiles(this.turnMs),
            ackToStartMs: quantiles(this.gapMs)
          }),
      peakRawCount: this.peakRawCount,
      peakRawBytes: this.peakRawBytes,
      sampledPeakBytes: { rss: this.peakRss, heapUsed: this.peakHeapUsed, external: this.peakExternal, arrayBuffers: this.peakArrayBuffers },
      rabbitBodyBytes: this.rabbitBodyBytes,
      mongoOpMsg: this.commands
    };
  }
}
