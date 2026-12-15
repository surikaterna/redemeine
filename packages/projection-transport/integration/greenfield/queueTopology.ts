import assert from 'node:assert/strict';
import type { Options } from 'amqplib';
import { definition, type Fixture } from './fixture';

export const unsupportedQueues = {
  quorum: [{ arguments: { 'x-queue-type': 'quorum' } }, /x-queue-type/],
  stream: [{ arguments: { 'x-queue-type': 'stream' } }, /x-queue-type/],
  sac: [{ arguments: { 'x-single-active-consumer': true } }, /x-single-active-consumer/],
  priority: [{ maxPriority: 3 }, /x-max-priority/],
  transient: [{ durable: false }, /durable/],
  autoDelete: [{ autoDelete: true }, /auto_delete/],
  exclusiveQueue: [{ exclusive: true }, /RESOURCE_LOCKED/]
} as const satisfies Record<string, readonly [Options.AssertQueue, RegExp]>;

export async function refusesQueue(f: Fixture, [options, mismatch]: readonly [Options.AssertQueue, RegExp]) {
  const { deadLetterExchange, deadLetterRoutingKey } = f.options;
  const expected = {
    durable: true,
    ...(options.arguments?.['x-queue-type'] !== 'stream' && { deadLetterExchange, deadLetterRoutingKey })
  };
  await f.rabbit.assertQueue(f.queue, { ...expected, ...options });
  const service = await f.open([definition(['in_document', false], 'direct')]);
  try {
    await assert.rejects(service.start(), mismatch);
    await service.stop();
    assert.equal(service.paused, undefined);
    assert.equal(f.trace.commands.size, 0);
    assert.equal(f.trace.settled.length, 0);
    assert.equal((await f.rabbit.checkQueue(f.queue)).consumerCount, 0);
    await f.rabbit.deleteQueue(f.queue); // Disposable empty fixture only; not a production recovery procedure.
    await service.start();
    assert.equal((await f.rabbit.checkQueue(f.queue)).consumerCount, 1);
  } finally {
    await service.shutdown();
  }
  await f.mark(false);
}
