import { describe, expect, it } from '@jest/globals';
import { qualificationIngress } from '../src/leanIngress';
import { Channel, COMPLETED, confirmed, delivery, normalized, RETRYABLE, SOURCE, tick, UNRESOLVED, workerFixture } from './leanRabbitFixture';

const limits = { credit: 3, brokerBodyBytes: 2048, budgetBytes: 6144 };

async function burst() {
  const fixture = workerFixture({
    ...qualificationIngress(limits),
    maxAttempts: 2,
    retryBackoffMs: 1,
    recoveryReader: {
      capability: { completeCommitBoundaries: true, unslicedCommitEvents: true },
      readCompleteRange: async () => ({
        status: 'complete',
        commits: [{ commit: normalized(1), encodedByteLength: 100 }],
        continuationAfterSequence: 1,
        hasMore: false,
        encodedByteLength: 100
      })
    }
  });
  const { worker, channel } = fixture;
  await worker.resume(confirmed);
  await worker.start(channel);
  expect(channel.prefetch).toHaveBeenCalledWith(3);
  const messages = [1, 2, 3].map((n) => delivery(n, n));
  const send = () => messages.forEach((message) => channel.deliver(message));
  return { ...fixture, messages, send };
}

describe('session raw credit', () => {
  it.each([{ credit: 0 }, { credit: 1.5 }, { credit: 51 }, { brokerBodyBytes: NaN }, { budgetBytes: 6143 }])('rejects %j', (bad) => {
    expect(() => workerFixture({ ...qualificationIngress({ ...limits, ...bad }), maxAttempts: 1 })).toThrow('ingress limits');
  });

  it('only decodes the head; retries in place then rejects the oversized tail individually and continues', async () => {
    const { worker, process, channel, messages, send } = await burst();
    const gate = Promise.withResolvers<typeof RETRYABLE>();
    process.mockReturnValueOnce(gate.promise);
    messages[1] = { ...messages[1]!, content: Buffer.alloc(2048) };
    const done = Promise.withResolvers<void>();
    channel.ack.mockImplementation((message) => {
      if (message === messages[2]) done.resolve();
    });
    send();
    await tick();
    expect(process).toHaveBeenCalledTimes(1);
    expect(channel.nack).not.toHaveBeenCalled();
    gate.resolve(RETRYABLE);
    await done.promise;
    expect(process.mock.calls.map(([commit]) => commit.commitSequence)).toEqual([1, 1, 3]);
    expect(channel.ack.mock.calls).toEqual([[messages[0]], [messages[2]]]);
    expect(channel.nack.mock.calls).toEqual([[messages[1], false, false]]);
    expect(channel.nack.mock.invocationCallOrder[0]).toBeGreaterThan(channel.ack.mock.invocationCallOrder[0]!);
    expect(channel.nack.mock.invocationCallOrder[0]).toBeLessThan(channel.ack.mock.invocationCallOrder[1]!);
    await worker.stop();
  });

  it.each(['stop', 'cancel', 'loss', 'recover', 'count', 'bytes'] as const)('drains only admitted head on %s', async (signal) => {
    const { worker, process, channel, messages, send } = await burst();
    const gate = Promise.withResolvers<typeof COMPLETED>();
    process.mockReturnValueOnce(gate.promise);
    send();
    if (signal === 'cancel') channel.deliver(null);
    if (signal === 'loss') channel.emit('close');
    if (signal === 'count') channel.deliver(delivery(4, 4));
    if (signal === 'bytes') channel.deliver({ ...delivery(4, 4), content: Buffer.alloc(2049) });
    const recovery =
      signal === 'recover' ? worker.recover({ sourceId: SOURCE, afterSequence: null, throughSequence: 1, maxBytes: 1024, maxCommits: 1 }) : undefined;
    const stop = signal === 'stop' ? worker.stop() : undefined;
    gate.resolve(COMPLETED);
    if (recovery) await expect(recovery).rejects.toThrow();
    await tick();
    await (stop ?? worker.stop());
    expect(process).toHaveBeenCalledTimes(1);
    expect(channel.ack.mock.calls).toEqual(signal === 'loss' ? [] : [[messages[0]]]);
    if (['count', 'bytes', 'loss'].includes(signal)) expect(worker.paused?.kind).toBe('settlement_uncertain');
    if (recovery) {
      await expect(worker.resume(confirmed)).rejects.toThrow('No completed recovery');
      await worker.recover({ sourceId: SOURCE, afterSequence: 0, throughSequence: 1, maxBytes: 1024, maxCommits: 1 });
      expect(process.mock.lastCall).toStrictEqual([normalized(1)]);
    }
    await worker.resume(confirmed);
    const next = new Channel();
    await worker.start(next);
    channel.deliver(delivery(4, 4));
    next.deliver(delivery(2));
    await tick();
    expect(next.ack.mock.calls).toEqual([[delivery(2)]]);
    expect(process).toHaveBeenCalledTimes(recovery ? 3 : 2);
    await worker.stop();
  });

  it('fails closed on a broker body violation even with free count credit', async () => {
    const { channel, worker, process } = await burst();
    channel.deliver({ ...delivery(), content: Buffer.alloc(2049) });
    expect(worker.paused?.kind).toBe('settlement_uncertain');
    expect(process).not.toHaveBeenCalled();
    await worker.stop();
  });

  it.each(['terminal', 'unresolved', 'retry_exhausted', 'settlement_uncertain'] as const)('seals queued work on %s', async (kind) => {
    const { worker, process, channel, send } = await burst();
    const exhausted = Promise.withResolvers<void>();
    if (kind === 'terminal') process.mockResolvedValueOnce({ status: kind, reason: 'invalid' });
    if (kind === 'unresolved') process.mockResolvedValueOnce(UNRESOLVED);
    if (kind === 'retry_exhausted')
      process.mockResolvedValueOnce(RETRYABLE).mockImplementationOnce(async () => {
        exhausted.resolve();
        return RETRYABLE;
      });
    if (kind === 'settlement_uncertain')
      channel.ack.mockImplementationOnce(() => {
        throw new Error('lost');
      });
    send();
    if (kind === 'retry_exhausted') await exhausted.promise;
    await tick();
    expect(worker.paused?.kind).toBe(kind);
    expect(process).toHaveBeenCalledTimes(kind === 'retry_exhausted' ? 2 : 1);
    expect(channel.nack).toHaveBeenCalledTimes(kind === 'terminal' ? 1 : 0);
    await worker.stop();
  });
});
