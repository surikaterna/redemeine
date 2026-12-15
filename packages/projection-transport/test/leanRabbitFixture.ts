import { EventEmitter } from 'node:events';
import { jest } from '@jest/globals';
import type { ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import {
  LeanProjectionRabbitWorker,
  type LeanProjectionDispatch,
  type LeanProjectionRabbitChannel,
  type LeanProjectionRabbitWorkerOptions,
  type RabbitDelivery
} from '../src';

export const SOURCE = '11111111-1111-4111-8111-111111111111';
export const OTHER_SOURCE = '99999999-9999-4999-8999-999999999999';
export const PARTITION = 'orders';
export const COMPLETED = { status: 'completed' } as const;
export const RETRYABLE = { status: 'retryable', reason: 'failed before publication' } as const;
export const UNRESOLVED = { status: 'unresolved', reason: 'original attempt can still publish' } as const;

export function wire(sequence = 0) {
  return {
    id: `22222222-2222-4222-8222-${(sequence % 2 ** 48).toString(16).padStart(12, '0')}`,
    partitionId: PARTITION, streamId: SOURCE, commitSequence: sequence,
    events: [{
      id: '33333333-3333-4333-8333-333333333333', type: 'Updated', version: sequence,
      aggregateType: 'Order', aggregateId: '42', timestamp: '2026-09-22T00:00:00.000Z', payload: {}
    }]
  };
}

export function delivery(sequence = 0, tag = 1): RabbitDelivery {
  const body = wire(sequence);
  return { content: Buffer.from(JSON.stringify(body)), fields: { deliveryTag: tag, redelivered: false }, properties: { messageId: body.id } };
}

export function normalized(sequence: number): ProjectionSourceCommit {
  const body = wire(sequence);
  const { id, version, ...event } = body.events[0]!;
  return {
    streamId: SOURCE, commitId: body.id, commitSequence: sequence,
    events: [{ ...event, eventId: id, streamVersion: version, eventIndex: 0 }]
  };
}

export function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export const confirmed = async () => true;

export class Channel extends EventEmitter implements LeanProjectionRabbitChannel {
  handler: ((message: RabbitDelivery | null) => void) | undefined;
  assertExchange = jest.fn(async () => {});
  assertQueue = jest.fn(async () => {});
  prefetch = jest.fn(async (_count: number) => {});
  consume = jest.fn<LeanProjectionRabbitChannel['consume']>(async (_queue, handler) => {
    this.handler = handler;
    return { consumerTag: 'test' };
  });
  close = jest.fn(async () => { this.emit('close'); });
  ack = jest.fn<LeanProjectionRabbitChannel['ack']>();
  nack = jest.fn<LeanProjectionRabbitChannel['nack']>();

  deliver(message: RabbitDelivery | null): void {
    this.handler?.(message);
  }
}

export function workerFixture(overrides: Partial<LeanProjectionRabbitWorkerOptions> = {}) {
  const process = jest.fn<LeanProjectionDispatch['process']>(async () => COMPLETED);
  const observeSettlement = jest.fn<NonNullable<LeanProjectionRabbitWorkerOptions['observeSettlement']>>();
  const worker = new LeanProjectionRabbitWorker({
    queue: 'projection', deadLetterExchange: 'errors', partitionId: PARTITION, maxMessageBytes: 1024,
    coordinator: { process }, observeSettlement, ...overrides
  });
  return { worker, process, observeSettlement, channel: new Channel() };
}
