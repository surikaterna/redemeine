import assert from 'node:assert/strict';
import type { GreenfieldMongoObservers } from '../../src/greenfield';

export type ExpectedUpdate = { id: string; marker: string; sequence: number; ordinal: number };

export function quantiles(samples: number[]) {
  assert(samples.length);
  samples.sort((a, b) => a - b);
  const at = (p: number) => samples[Math.ceil(samples.length * p) - 1];
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

// Timed phase only. Correlate by target and definition, never by reply order.
export class Execution {
  private readonly pending = new Map<string, number>();
  private readonly writes = new Map<number, { key: string; id?: string }>();
  private readonly spans = new Map<string, { first: number; last: number; count: number }>();
  private readonly before: number[] = [];
  private readonly running: number[] = [];
  private readonly after: number[] = [];
  private previousEnd = 0;
  private reversals = 0;
  private peakContexts = 0;
  private peakUpdates = 0;
  private overlappingUpdates = 0;
  private updates = 0;
  private enabled = false;

  constructor(
    private readonly indexed: boolean,
    private readonly definitions: number
  ) {}

  enable() {
    this.enabled = true;
  }

  begin(key: string, time = performance.now()) {
    if (!this.enabled) return;
    assert(!this.pending.has(key), 'Concurrent use of one context key');
    this.pending.set(key, time);
    this.peakContexts = Math.max(this.peakContexts, this.pending.size);
  }

  finish(key: string, id: string, time = performance.now()) {
    if (!this.enabled) return;
    const first = this.pending.get(key);
    assert(first !== undefined && first <= time);
    this.pending.delete(key);
    const span = this.spans.get(id);
    this.spans.set(id, { first: Math.min(first, span?.first ?? first), last: Math.max(time, span?.last ?? time), count: (span?.count ?? 0) + 1 });
  }

  settle(id: string, started: number, ack: number) {
    if (!this.enabled) return;
    const span = this.spans.get(id);
    assert(span && span.count === this.definitions, 'Missing execution before ACK');
    assert(started <= span.first && span.last <= ack);
    if (span.last < this.previousEnd) this.reversals++;
    this.previousEnd = span.last;
    this.before.push(span.first - started);
    this.running.push(span.last - span.first);
    this.after.push(ack - span.last);
    this.spans.delete(id);
  }

  private update(key: string, requestId: number, ids: Map<string, ExpectedUpdate[]>, statement: import('mongodb').Document) {
    assert(!this.writes.has(requestId));
    if (this.writes.size) this.overlappingUpdates++;
    const expected = ids.get(key)?.pop();
    if (!this.indexed) {
      assert(expected);
      const { q, u } = statement;
      assert.equal(q.revision, expected.ordinal);
      assert.equal(u.$set[expected.marker], expected.sequence);
      assert.equal(u.$set.state.amendments, expected.ordinal);
    }
    this.writes.set(requestId, expected ? { key, id: expected.id } : { key });
    this.updates++;
    this.peakUpdates = Math.max(this.peakUpdates, this.writes.size);
  }

  observers(ids: Map<string, ExpectedUpdate[]>, fail: (error: Error) => void): GreenfieldMongoObservers {
    const safe = (work: () => void) => {
      if (!this.enabled) return;
      try {
        work();
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    };
    return {
      started: ({ command, requestId }) =>
        safe(() => {
          if (!this.indexed && command.find?.startsWith('views')) this.begin(`${command.find}:${command.filter._id}`);
          if (!command.update?.startsWith('views')) return;
          this.update(`${command.update}:${command.updates[0].q._id}`, requestId, ids, command.updates[0]);
        }),
      succeeded: ({ requestId }) =>
        safe(() => {
          const write = this.writes.get(requestId);
          if (!write) return;
          this.writes.delete(requestId);
          if (this.indexed) return;
          const { key, id } = write;
          assert(id);
          this.finish(key, id);
        }),
      failed: ({ requestId }) =>
        safe(() => {
          this.writes.delete(requestId);
        })
    };
  }

  report(count: number) {
    if (!this.enabled) return {};
    assert.equal(this.pending.size + this.spans.size + this.writes.size, 0);
    assert.equal(this.running.length, count);
    assert(this.updates >= count * this.definitions);
    return {
      execution: {
        boundary: this.indexed ? 'coordinator.process' : 'first view find start through last view update success',
        peakContexts: this.peakContexts,
        peakOutstandingViewUpdates: this.peakUpdates,
        overlappingUpdates: this.overlappingUpdates,
        viewUpdateAttempts: this.updates,
        adjacentCompletionReversalsAtAck: this.reversals,
        dispatchToExecutionMs: quantiles(this.before),
        executionMs: quantiles(this.running),
        executionToAckMs: quantiles(this.after)
      }
    };
  }
}
