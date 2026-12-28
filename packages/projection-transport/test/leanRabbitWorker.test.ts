import { describe, expect, it, jest } from '@jest/globals';
import type { LeanProjectionDispatchOutcome } from '../src';
import { Channel, COMPLETED, confirmed, delivery, RETRYABLE, tick, UNRESOLVED, wire, workerFixture } from './leanRabbitFixture';

describe('lean Rabbit admission', () => {
  it('starts without a source and delegates zero, duplicate and sparse commits unchanged', async () => {
    const { worker, channel, process } = workerFixture();
    await expect(worker.start(channel)).rejects.toThrow('ownership_unconfirmed');
    await worker.resume(confirmed);
    await worker.start(channel);
    expect(channel.assertQueue).toHaveBeenCalledWith('projection', {
      durable: true,
      exclusive: false,
      autoDelete: false,
      arguments: { 'x-queue-type': 'classic' },
      deadLetterExchange: 'errors'
    });
    expect(channel.prefetch).toHaveBeenCalledWith(1);
    expect(channel.consume).toHaveBeenCalledWith('projection', expect.any(Function), { noAck: false, exclusive: true });
    for (const [tag, sequence] of [0, 0, 9, Number.MAX_SAFE_INTEGER].entries()) {
      const message = delivery(sequence, tag);
      channel.deliver(message);
      await tick();
      expect(channel.ack).toHaveBeenLastCalledWith(message);
    }
    expect(process.mock.calls.map(([commit]) => commit.commitSequence)).toEqual([0, 0, 9, Number.MAX_SAFE_INTEGER]);
    expect(channel.ack).toHaveBeenCalledTimes(4);
    await worker.stop();
  });

  it('reports peer channel loss once, not intentional shutdown', async () => {
    const observeRabbitLoss = jest.fn();
    const { worker, channel } = workerFixture({ observeRabbitLoss });
    await worker.resume(confirmed);
    await worker.start(channel);
    await worker.stop();
    expect(observeRabbitLoss).not.toHaveBeenCalled();
    await worker.start(channel);
    channel.emit('close');
    await tick();
    expect(observeRabbitLoss.mock.calls).toEqual([[{ kind: 'rabbit_lost' }]]);
    await worker.stop();
  });

  it.each([
    ['byte limit', Buffer.alloc(1025), wire().id],
    ['JSON', Buffer.from('{'), wire().id],
    ['UTF-8', Buffer.concat([Buffer.from('{"field":"'), Buffer.from([255]), Buffer.from('"}')]), wire().id],
    ['partition', { ...wire(), partitionId: 'other' }, wire().id],
    ['missing partition', { ...wire(), partitionId: undefined }, wire().id],
    ['missing messageId', wire(), undefined],
    ['different messageId', wire(), 'mismatch'],
    ['noncanonical source', { ...wire(), streamId: 'local-id' }, wire().id],
    ['negative sequence', { ...wire(), commitSequence: -1 }, wire().id],
    ['fractional sequence', { ...wire(), commitSequence: 0.1 }, wire().id],
    ['unsafe sequence', { ...wire(), commitSequence: Number.MAX_SAFE_INTEGER + 1 }, wire().id],
    ['empty events', { ...wire(), events: [] }, wire().id],
    ['mixed aggregate', { ...wire(), events: [wire().events[0], { ...wire().events[0], aggregateId: '43', version: 1 }] }, wire().id],
    ['invalid identity', { ...wire(), events: [{ ...wire().events[0], aggregateId: '\uD800' }] }, wire().id]
  ])('permanently rejects invalid %s before invoking the engine', async (_label, payload, messageId) => {
    const { worker, channel, process, observeSettlement } = workerFixture();
    const message = {
      ...delivery(),
      content: Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload)),
      properties: messageId === undefined ? {} : { messageId }
    };
    await worker.resume(confirmed);
    await worker.start(channel);
    channel.deliver(message);
    await tick();
    channel.deliver(message);
    await tick();
    expect(channel.nack.mock.calls).toEqual([[message, false, false]]);
    const category = _label === 'byte limit' ? 'oversize' : _label.includes('partition') ? 'wrong_partition' : 'malformed';
    expect(observeSettlement).toHaveBeenCalledWith(expect.objectContaining({ kind: 'permanent', category }));
    expect(channel.ack).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
    expect(worker.paused).toBeUndefined();
    await worker.stop();
  });

  it('never reports a permanent ingress rejection when NACK throws', async () => {
    const { worker, channel, process, observeSettlement } = workerFixture();
    channel.nack.mockImplementationOnce(() => {
      throw new Error('secret broker failure');
    });
    await worker.resume(confirmed);
    await worker.start(channel);
    channel.deliver({ ...delivery(), content: Buffer.from('secret malformed body') });
    await worker.stop();
    expect(channel.nack).toHaveBeenCalledTimes(1);
    expect(process).not.toHaveBeenCalled();
    expect(worker.paused?.kind).toBe('settlement_uncertain');
    expect(observeSettlement.mock.calls).toEqual([[{ kind: 'settlement_uncertain', deliveryTag: 1, reason: 'Rabbit settlement is uncertain.' }]]);
  });

  it('retries the entire partial turn without overtaking; ACKs only after the remaining definition completes', async () => {
    const { worker, channel, process } = workerFixture({ maxAttempts: 2, retryBackoffMs: 1 });
    const visits: string[] = [];
    const durable = new Set<string>();
    const first = Promise.withResolvers<LeanProjectionDispatchOutcome>();
    process.mockImplementationOnce(async () => {
      visits.push('P', 'Q');
      durable.add('P');
      return first.promise;
    });
    process.mockImplementationOnce(async () => {
      visits.push('P (skip)', 'Q');
      durable.add('Q');
      return COMPLETED;
    });
    await worker.resume(confirmed);
    await worker.start(channel);
    const message = delivery(0);
    channel.deliver(message);
    await tick();
    channel.deliver(delivery(1, 2));
    expect(channel.ack).not.toHaveBeenCalled();
    expect(durable).toEqual(new Set(['P']));
    first.resolve(RETRYABLE);
    await new Promise<void>((resolve) => {
      channel.ack.mockImplementationOnce(() => resolve());
    });
    expect(visits).toEqual(['P', 'Q', 'P (skip)', 'Q']);
    expect(process).toHaveBeenCalledTimes(2);
    expect(channel.ack.mock.calls).toEqual([[message]]);
    expect(durable).toEqual(new Set(['P', 'Q']));
    await worker.stop();
  });

  it('leaves exhausted work unsettled for redelivery, with no later mutation', async () => {
    const { worker, channel, process } = workerFixture();
    process.mockResolvedValueOnce(RETRYABLE);
    await worker.resume(confirmed);
    await worker.start(channel);
    channel.deliver(delivery());
    await tick();
    channel.deliver(delivery(1));
    await tick();
    expect(worker.paused?.kind).toBe('retry_exhausted');
    expect(process).toHaveBeenCalledTimes(1);
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
    await worker.stop();
  });

  it.each(['stop', 'cancel'] as const)('drains an admitted turn on %s and never settles unadmitted deliveries', async (signal) => {
    const { worker, channel, process } = workerFixture();
    const first = Promise.withResolvers<LeanProjectionDispatchOutcome>();
    process.mockReturnValueOnce(first.promise);
    await worker.resume(confirmed);
    await worker.start(channel);
    const active = delivery();
    channel.deliver(active);
    if (signal === 'cancel') channel.deliver(null);
    const stopping = worker.stop();
    channel.deliver(delivery(1, 2));
    await tick();
    expect(channel.close).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    await expect(worker.runMaintenance(jest.fn(async () => {}))).rejects.toThrow('busy');
    first.resolve(COMPLETED);
    await stopping;
    expect(channel.ack.mock.calls).toEqual([[active]]);
    expect(channel.nack).not.toHaveBeenCalled();
    expect(channel.close).toHaveBeenCalledTimes(1);
  });

  it.each(['unresolved', 'throw'] as const)('latches %s across disconnect, admin, recovery and replay', async (failure) => {
    const { worker, channel, process } = workerFixture({ maxAttempts: 3 });
    const first = Promise.withResolvers<LeanProjectionDispatchOutcome>();
    process.mockReturnValueOnce(first.promise);
    await worker.resume(confirmed);
    await worker.start(channel);
    channel.deliver(delivery());
    const stopping = worker.stop();
    if (failure === 'unresolved') first.resolve(UNRESOLVED);
    else first.reject(new Error('timeout'));
    await stopping;
    expect(worker.paused?.kind).toBe('unresolved');
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
    const next = new Channel();
    await expect(worker.start(next)).rejects.toThrow('unresolved');
    await expect(worker.runMaintenance(async () => {})).rejects.toThrow('unresolved');
    await expect(worker.recover({ sourceId: wire().streamId, afterSequence: null, throughSequence: 0, maxCommits: 1, maxBytes: 1000 })).rejects.toThrow(
      'unresolved'
    );
    await expect(worker.resume(async () => false)).rejects.toThrow('not established');
    expect(process).toHaveBeenCalledTimes(1);
    await worker.resume(confirmed);
    await worker.start(next);
    next.deliver(delivery());
    await tick();
    expect(next.ack).toHaveBeenCalledTimes(1);
    await worker.stop();
  });

  it('does not attempt a second settlement when an ACK throws', async () => {
    const { worker, channel, observeSettlement, process } = workerFixture();
    channel.ack.mockImplementationOnce(() => {
      throw new Error('lost ACK');
    });
    await worker.resume(confirmed);
    await worker.start(channel);
    const active = delivery();
    channel.deliver(active);
    await tick();
    channel.deliver(active);
    channel.deliver(delivery(1, 2));
    await tick();
    expect(process).toHaveBeenCalledTimes(1);
    expect(channel.ack).toHaveBeenCalledTimes(1);
    expect(channel.nack).not.toHaveBeenCalled();
    expect(worker.paused?.kind).toBe('settlement_uncertain');
    expect(observeSettlement).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ack_uncertain' }));
    await worker.stop();
  });

  it('pauses before dead-lettering a valid terminal outcome', async () => {
    const { worker, channel, process } = workerFixture({ maxAttempts: 2 });
    process.mockResolvedValueOnce({ status: 'terminal', reason: 'definition rejected commit' });
    channel.nack.mockImplementationOnce(() => {
      expect(worker.paused?.kind).toBe('terminal');
    });
    await worker.resume(confirmed);
    await worker.start(channel);
    const active = delivery();
    channel.deliver(active);
    await tick();
    channel.deliver(delivery(1, 2));
    await tick();
    expect(process).toHaveBeenCalledTimes(1);
    expect(channel.nack.mock.calls).toEqual([[active, false, false]]);
    expect(channel.ack).not.toHaveBeenCalled();
    await worker.stop();
    await expect(worker.start(new Channel())).rejects.toThrow('terminal');
  });
});
