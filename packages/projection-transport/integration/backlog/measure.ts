import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { LeanRabbitDeliveryTiming } from '../../src/greenfield';
import { qualificationIngress } from '../../src/leanIngress';
import { awaitEvidence, type Fixture } from '../greenfield/fixture';
import type { MongoWire } from '../greenfield/mongoWire';

import { Execution, quantiles } from './execution';

export function ingress(credit: number, deliveryWidth: 1 | 2 = 1) {
  assert([1, 2, 10, 25, 50].includes(credit));
  return qualificationIngress({ credit, deliveryWidth, brokerBodyBytes: 65536, budgetBytes: 50 * 65536 });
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

export class Meter {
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

  readonly execution: Execution;
  private phase = false;
  private priorAck = 0;
  private lastStart = 0;
  private peakSlots = 1;

  constructor(
    private readonly mongo: Pick<MongoWire, 'exchanges'>,
    readonly warmup: number,
    readonly count: number,
    readonly credit = 1,
    readonly width: 1 | 2 = 1,
    definitions = 1
  ) {
    assert([1, 2, 10, 25, 50].includes(credit));
    assert(width <= credit);
    this.execution = new Execution(definitions);
  }

  async waitWarmup() {
    await awaitEvidence(
      () => {
        if (this.error) throw this.error;
        return this.settled === this.warmup || undefined;
      },
      'warmup drain',
      480_000
    );
  }

  // A fresh greenfield Rabbit session restarts tags at one.
  beginBatch(direct = true) {
    assert(!this.phase && this.settled === this.warmup);
    assert(!this.error, this.error?.message);
    this.recordWire(false);
    this.phase = true;
    this.peakRawBytes = this.peakRawCount = 0;
    this.peakSlots = 1;
    if (direct) this.execution.enable();
  }

  private recordWire(measured: boolean) {
    // Retain pending request objects for the proxy to attach their eventual replies.
    for (const [id, { request, reply }] of this.mongo.exchanges) {
      if (!reply) {
        assert(this.width === 2 && this.settled !== this.warmup && this.settled < this.count + this.warmup, 'Incomplete Mongo exchange at drain');
        continue;
      }
      this.mongo.exchanges.delete(id);
      if (!measured) continue;
      if (this.phase && ['listCollections', 'listIndexes'].includes(request.kind)) continue;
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

  private ordering(started: number, received: number, tag: number) {
    assert.equal(tag, this.settled - (this.phase ? this.warmup : 0));
    assert(started >= this.lastStart);
    this.lastStart = started;
    if (this.phase && tag === 1) {
      assert(received >= this.previous, 'Measured delivery entered during warmup');
      this.previous = this.start = received;
    }
    if (started < this.previous) {
      assert(this.width === 2 && started >= this.priorAck, 'Delivery width exceeded');
      this.peakSlots = 2;
    }
  }

  observe = (timing: LeanRabbitDeliveryTiming) => {
    try {
      const { event, redelivered, received, started = received, settlementCall, bodyBytes, peakRawCount, peakRawBytes } = timing;
      assert.equal(event.kind, 'ack', event.reason);
      assert(!redelivered);
      this.settled++;
      assert(this.settled <= this.warmup + this.count);
      this.ordering(started, received, event.deliveryTag);
      assert(settlementCall >= this.previous && started >= received && settlementCall >= started);
      this.peakRawCount = peakRawCount ?? 1;
      this.peakRawBytes = peakRawBytes ?? Math.max(this.peakRawBytes, bodyBytes);
      assert(this.peakRawCount <= this.credit && this.peakRawBytes <= this.credit * 65536);
      this.recordWire(this.settled > this.warmup);
      if (this.settled === this.warmup) this.start = settlementCall;
      if (this.settled > this.warmup) {
        this.execution.settle(timing.messageId ?? '', started, settlementCall);
        this.waitMs.push(started - received);
        this.turnMs.push(settlementCall - started);
        if (this.width === 1) this.gapMs.push(started - this.previous);
        this.service.push(settlementCall - received);
        this.intervals.push(settlementCall - this.previous);
        this.rabbitBodyBytes += bodyBytes;
      }
      this.priorAck = this.previous;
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
      ...this.execution.report(this.count),
      warmup: this.warmup,
      measured: this.count,
      elapsedMs,
      settledPerSecond: (this.count * 1000) / elapsedMs,
      receiveToAckCallMs: quantiles(this.service),
      interAckCallMs: quantiles(this.intervals),
      queueWaitMs: quantiles(this.waitMs),
      turnMs: quantiles(this.turnMs),
      peakDecodeToAckSlots: this.peakSlots,
      ...(this.width === 1 && { ackToStartMs: quantiles(this.gapMs) }),
      peakRawCount: this.peakRawCount,
      peakRawBytes: this.peakRawBytes,
      sampledPeakBytes: { rss: this.peakRss, heapUsed: this.peakHeapUsed, external: this.peakExternal, arrayBuffers: this.peakArrayBuffers },
      rabbitBodyBytes: this.rabbitBodyBytes,
      mongoOpMsg: this.commands
    };
  }
}
