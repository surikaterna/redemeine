import { expect, jest, test } from '@jest/globals';
import type { ProjectionCompleteCommitRangeRequest, ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import { type DirectOptions, openDirect } from '../src/leanDirectWindow';
import { qualificationIngress } from '../src/leanIngress';
import type { LeanProjectionDispatchOutcome } from '../src/leanRabbitContracts';
import {
  Channel,
  COMPLETED,
  confirmed,
  delivery,
  normalized,
  OTHER_SOURCE,
  RETRYABLE,
  SOURCE,
  tick,
  UNRESOLVED,
  wire,
  workerFixture
} from './leanRabbitFixture';

const limits = { deliveryWidth: 2, credit: 4, brokerBodyBytes: 1024, budgetBytes: 4096 } as const;
const gate = () => Promise.withResolvers<LeanProjectionDispatchOutcome>();
const terminal = { status: 'terminal', reason: 'poison' } as const;

async function windowFixture(keys = [['a'], ['b'], ['c'], ['d']], maxAttempts = 1, badRoute?: number) {
  const run = jest.fn<(sequence: number, slot: number) => Promise<LeanProjectionDispatchOutcome>>(async () => COMPLETED);
  const prepare = jest.fn(({ commitSequence: n }: ProjectionSourceCommit, slot: number) => {
    if (n === badRoute) throw new Error('invalid identity');
    return { keys: keys[n]!, attempt: () => run(n, slot) };
  });
  const unresolved = jest.fn<() => typeof UNRESOLVED | undefined>();
  const direct: DirectOptions = { [openDirect]: async () => ({ prepare, unresolved }) };
  const f = workerFixture({ ...qualificationIngress(limits), maxAttempts, ...direct });
  await f.worker.resume(confirmed);
  await f.worker.start(f.channel);
  const messages = keys.map((_, n) => delivery(n, n + 1));
  const send = () => messages.forEach((m) => f.channel.deliver(m));
  return { ...f, prepare, run, messages, send, unresolved };
}

test.each([1, 2, 3])('same-tick bad route at index %i cannot preempt a reserved source predecessor', async (index) => {
  const f = await windowFixture(
    Array.from({ length: limits.credit }, () => ['shared']),
    1,
    index
  );
  f.send();
  await tick();
  await f.worker.stop();
  expect(f.run.mock.calls.map(([n]) => n)).toEqual(Array.from({ length: index }, (_, n) => n));
  expect(f.prepare).toHaveBeenCalledTimes(index + 1);
  expect(f.channel.ack.mock.calls).toEqual(f.messages.slice(0, index).map((m) => [m]));
  expect(f.channel.nack.mock.calls).toEqual([[f.messages[index], false, false]]);
  expect(f.channel.nack.mock.invocationCallOrder[0]).toBeGreaterThan(f.channel.ack.mock.invocationCallOrder[index - 1]!);
  expect(f.worker.paused).toEqual({ kind: 'terminal', reason: 'invalid identity' });
});

test('a buffered routing failure waits through the head retry and prevents younger promotion', async () => {
  const f = await windowFixture(undefined, 2, 1);
  const retry = gate();
  const started = Promise.withResolvers<void>();
  f.run.mockResolvedValueOnce(RETRYABLE).mockImplementationOnce(() => {
    started.resolve();
    return retry.promise;
  });
  f.send();
  await tick();
  expect(f.run).toHaveBeenCalled();
  await started.promise;
  expect(f.prepare).toHaveBeenCalledTimes(2);
  expect(f.worker.paused).toBeUndefined();
  expect(f.channel.nack).not.toHaveBeenCalled();
  retry.resolve(COMPLETED);
  await tick();
  await f.worker.stop();
  expect(f.channel.ack.mock.calls).toEqual([[f.messages[0]]]);
  expect(f.channel.nack.mock.calls).toEqual([[f.messages[1], false, false]]);
  expect(f.observeSettlement.mock.calls[1]?.[0]).not.toHaveProperty('category');
  expect(f.worker.paused?.kind).toBe('terminal');
  expect(f.prepare).toHaveBeenCalledTimes(2);
});

test.each(['unresolved', 'settlement_uncertain', 'retry_exhausted'])('a buffered routing failure cannot cross head failure: %s', async (kind) => {
  const f = await windowFixture(undefined, 1, 1);
  const held = gate();
  f.run.mockReturnValueOnce(held.promise);
  f.send();
  await tick();
  if (kind === 'settlement_uncertain') f.channel.emit('close');
  held.resolve(kind === 'unresolved' ? UNRESOLVED : kind === 'retry_exhausted' ? RETRYABLE : COMPLETED);
  await f.worker.stop();
  expect(f.worker.paused?.kind).toBe(kind);
  expect(f.channel.ack).not.toHaveBeenCalled();
  expect(f.channel.nack).not.toHaveBeenCalled();
  expect(f.run).toHaveBeenCalledTimes(1);
});

test('a dominant unresolved drain retains the exhausted head and the offline obligation', async () => {
  const f = await windowFixture();
  const first = gate();
  const second = gate();
  f.run.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  f.send();
  await tick();
  const recovery = f.worker.recover({ sourceId: 'unused', afterSequence: null, throughSequence: 1, maxBytes: 100, maxCommits: 2 });
  first.resolve(RETRYABLE);
  await tick();
  second.resolve(UNRESOLVED);
  await expect(recovery).rejects.toThrow('unresolved');
  expect(f.worker.paused).toMatchObject({ kind: 'unresolved', reason: UNRESOLVED.reason, recoveryRequired: true, retryHead: { commitSequence: 0 } });
  await f.worker.resume(confirmed);
  expect(f.worker.paused).toMatchObject({ kind: 'recovery', retryHead: { commitSequence: 0 } });
  expect(f.observeSettlement).not.toHaveBeenCalled();
});

function retryPair(maxAttempts = 1) {
  const gates = [gate(), gate()];
  const unresolved = jest.fn<() => typeof UNRESOLVED | undefined>();
  const readCompleteRange = jest.fn(async ({ sourceId, throughSequence }: ProjectionCompleteCommitRangeRequest) => ({
    status: 'complete' as const,
    commits: [{ commit: { ...normalized(throughSequence), streamId: sourceId }, encodedByteLength: 100 }],
    continuationAfterSequence: throughSequence,
    hasMore: false,
    encodedByteLength: 100
  }));
  // Force independent lanes even for the same source to exercise the frontier without relying on routing serialization.
  const prepare = ({ commitSequence }: ProjectionSourceCommit) => ({
    keys: [String(commitSequence)],
    attempt: () => gates[commitSequence]!.promise
  });
  const direct: DirectOptions = { [openDirect]: async () => ({ prepare, unresolved }) };
  const f = workerFixture({
    ...qualificationIngress(limits),
    maxAttempts,
    recoveryReader: { capability: { completeCommitBoundaries: true, unslicedCommitEvents: true }, readCompleteRange },
    ...direct
  });
  return { ...f, gates, readCompleteRange, unresolved };
}

test('a direct attempt interrupted before its serial tail retains the delivery through a shared fence', async () => {
  const f = retryPair();
  await f.worker.resume(confirmed);
  await f.worker.start(f.channel);
  f.channel.deliver(delivery(0));
  await tick();
  const later = { sourceId: SOURCE, afterSequence: 0, throughSequence: 1, maxBytes: 100, maxCommits: 1 };
  const drain = expect(f.worker.recover(later)).rejects.toThrow('paused');
  f.unresolved.mockReturnValue(UNRESOLVED);
  f.gates[0]!.resolve({ ...UNRESOLVED, replayRequired: true });
  await drain;
  expect(f.worker.paused).toMatchObject({ kind: 'unresolved', retryHead: { commitSequence: 0, commitId: wire(0).id } });
  expect(f.readCompleteRange).not.toHaveBeenCalled();
});

test.each([
  [SOURCE, 0],
  [SOURCE, 1],
  [OTHER_SOURCE, 0],
  [OTHER_SOURCE, 1]
] as const)('retains the FIFO retry head with follower source %s and slot %i finishing first', async (streamId, first) => {
  const f = retryPair();
  await f.worker.resume(confirmed);
  await f.worker.start(f.channel);
  f.channel.deliver(delivery(0));
  f.channel.deliver({ ...delivery(1, 2), content: Buffer.from(JSON.stringify({ ...wire(1), streamId })) });
  await tick();
  const later = { sourceId: streamId, afterSequence: 0, throughSequence: 1, maxBytes: 100, maxCommits: 1 };
  const failed = expect(f.worker.recover(later)).rejects.toThrow('retry_exhausted');
  for (const index of [first, 1 - first]) {
    f.gates[index]!.resolve({ ...RETRYABLE, reason: `retry ${index}` });
    await tick();
  }
  await failed;
  expect(f.worker.paused).toMatchObject({
    kind: 'retry_exhausted',
    reason: 'retry 0',
    recoveryRequired: true,
    retryHead: { streamId: SOURCE, commitSequence: 0, commitId: wire(0).id }
  });
  expect(f.readCompleteRange).not.toHaveBeenCalled();
  expect(f.observeSettlement).not.toHaveBeenCalled();
  await f.worker.resume(confirmed);
  await expect(f.worker.recover(later)).rejects.toThrow('exact retry head');
  expect(f.process).not.toHaveBeenCalled();
  await expect(f.worker.resume(confirmed)).rejects.toThrow('No completed');
  await expect(f.worker.start(new Channel())).rejects.toThrow('recovery');
  await f.worker.recover({ ...later, sourceId: SOURCE, afterSequence: null, throughSequence: 0 });
  await expect(f.worker.start(new Channel())).rejects.toThrow('recovery');
  await f.worker.resume(confirmed);
  await f.worker.start(new Channel());
  await f.worker.stop();
});

const mixed = ['unresolved', 'terminal', 'ack_uncertain', 'retry_fenced'] as const;
const matrix = mixed.flatMap((peer) => [0, 1].flatMap((retry) => [0, 1].map((first) => ({ peer, retry, first }))));

test.each(matrix)('$peer with retry in slot $retry, slot $first finishing first keeps the retry identity', async ({ peer, retry, first }) => {
  const f = retryPair(peer === 'retry_fenced' ? 2 : 1);
  const fenced = peer === 'unresolved' || peer === 'retry_fenced';
  const other = fenced ? UNRESOLVED : peer === 'terminal' ? terminal : COMPLETED;
  f.channel.ack.mockImplementation(() => {
    throw Error('lost ACK');
  });
  f.channel.nack.mockImplementation(() => {
    throw Error('lost NACK');
  });
  await f.worker.resume(confirmed);
  await f.worker.start(f.channel);
  f.channel.deliver(delivery(0));
  f.channel.deliver({ ...delivery(1, 2), content: Buffer.from(JSON.stringify({ ...wire(1), streamId: OTHER_SOURCE })) });
  await tick();
  const sourceId = retry === 0 ? SOURCE : OTHER_SOURCE;
  const later = { sourceId, afterSequence: retry, throughSequence: retry + 1, maxBytes: 100, maxCommits: 1 };
  const failed = expect(f.worker.recover(later)).rejects.toThrow('paused');
  for (const index of [first, 1 - first]) {
    if (fenced && index !== retry) f.unresolved.mockReturnValue(UNRESOLVED);
    f.gates[index]!.resolve(index === retry ? RETRYABLE : other);
    await tick();
  }
  await failed;
  const uncertain = retry === 1 && first === 0 && peer === 'ack_uncertain';
  const kind = fenced ? 'unresolved' : peer === 'terminal' ? 'terminal' : uncertain ? 'settlement_uncertain' : 'retry_exhausted';
  expect(f.worker.paused).toMatchObject({
    kind,
    recoveryRequired: true,
    retryHead: { streamId: sourceId, commitSequence: retry, commitId: wire(retry).id }
  });
  expect(f.readCompleteRange).not.toHaveBeenCalled();
  expect(f.channel.ack).toHaveBeenCalledTimes(retry === 1 && peer === 'ack_uncertain' ? 1 : 0);
  expect(f.channel.nack).toHaveBeenCalledTimes(retry === 1 && peer === 'terminal' ? 1 : 0);
  expect(f.observeSettlement).toHaveBeenCalledTimes(retry === 1 && !fenced ? 1 : 0);
  await expect(f.worker.resume(async () => false)).rejects.toThrow('not established');
  f.unresolved.mockReturnValue(undefined);
  await f.worker.resume(confirmed);
  await expect(f.worker.recover(later)).rejects.toThrow('exact retry head');
  expect(f.process).not.toHaveBeenCalled();
  await expect(f.worker.resume(confirmed)).rejects.toThrow('No completed');
  await f.worker.recover({ ...later, afterSequence: retry === 0 ? null : 0, throughSequence: retry });
  expect(f.process).toHaveBeenCalledTimes(1);
  await f.worker.resume(confirmed);
  expect(f.worker.paused).toBeUndefined();
});

test('credit and contexts bound the ordered frontier even with a completed follower', async () => {
  expect(() => workerFixture({ ...qualificationIngress({ ...limits, credit: 1 }), maxAttempts: 1 })).toThrow('ingress limits');
  const f = await windowFixture();
  const held = gate();
  f.run.mockReturnValueOnce(held.promise);
  f.send();
  expect(f.prepare).toHaveBeenCalledTimes(2);
  await tick();
  expect(f.run.mock.calls).toEqual([
    [0, 0],
    [1, 1]
  ]);
  expect(f.channel.ack).not.toHaveBeenCalled();
  expect(f.prepare).toHaveBeenCalledTimes(2);
  held.resolve(COMPLETED);
  await tick();
  expect(f.channel.ack.mock.calls).toEqual(f.messages.map((m) => [m]));
  expect(f.process).not.toHaveBeenCalled();
  await f.worker.stop();
});

test('a source waiter already owns its later shared destination through retry', async () => {
  const f = await windowFixture([['source'], ['source', 'early', 'shared'], ['other', 'shared']], 2);
  const first = gate();
  const retry = gate();
  const started = Promise.withResolvers<void>();
  f.run
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(RETRYABLE)
    .mockImplementationOnce(() => {
      started.resolve();
      return retry.promise;
    });
  f.send();
  await tick();
  expect(f.run.mock.calls).toEqual([[0, 0]]);
  first.resolve(COMPLETED);
  await started.promise;
  expect(f.prepare).toHaveBeenCalledTimes(3);
  expect(f.run.mock.calls).toEqual([
    [0, 0],
    [1, 1],
    [1, 1]
  ]);
  retry.resolve(COMPLETED);
  await tick();
  expect(f.run.mock.calls.at(-1)).toEqual([2, 0]);
  expect(f.channel.ack.mock.calls).toEqual(f.messages.map((m) => [m]));
  await f.worker.stop();
});

test.each(['stop', 'cancel', 'loss', 'overflow'])('%s drains both admitted slots but never promotes raw followers', async (signal) => {
  const f = await windowFixture();
  const a = gate();
  const b = gate();
  f.run.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
  f.send();
  await tick();
  if (signal === 'cancel') f.channel.deliver(null);
  if (signal === 'loss') f.channel.emit('close');
  if (signal === 'overflow') f.channel.deliver(delivery(4));
  const stop = signal === 'stop' ? f.worker.stop() : undefined;
  a.resolve(COMPLETED);
  await tick();
  expect(f.run).toHaveBeenCalledTimes(2);
  expect(f.channel.close).not.toHaveBeenCalled();
  b.resolve(COMPLETED);
  await (stop ?? f.worker.stop());
  expect(f.channel.ack.mock.calls).toEqual(signal === 'loss' ? [] : [[f.messages[0]], [f.messages[1]]]);
  expect(f.prepare).toHaveBeenCalledTimes(2);
});

test.each(['cancel', 'exhaustion', 'ack failure'])('never starts a conflict after %s', async (signal) => {
  const f = await windowFixture([['x'], ['x'], ['y']]);
  const held = gate();
  f.run.mockReturnValueOnce(held.promise);
  f.send();
  await tick();
  if (signal === 'cancel') f.channel.deliver(null);
  if (signal === 'ack failure')
    f.channel.ack.mockImplementation(() => {
      throw Error('lost');
    });
  held.resolve(signal === 'exhaustion' ? RETRYABLE : COMPLETED);
  await tick();
  await f.worker.stop();
  expect(f.run).toHaveBeenCalledTimes(1);
});

test.each([true, false])('unknown dominates even after a sibling failure (unknown first: %s)', async (unknownFirst) => {
  const f = await windowFixture();
  const a = gate();
  const b = gate();
  f.run.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
  f.send();
  await tick();
  if (unknownFirst) a.resolve(UNRESOLVED);
  else b.resolve(terminal);
  await tick();
  const stopped = f.worker.stop();
  a.resolve(UNRESOLVED);
  b.resolve(terminal);
  await stopped;
  expect(f.worker.paused).toMatchObject({ kind: 'unresolved', recoveryRequired: true });
  expect(f.channel.ack).not.toHaveBeenCalled();
  expect(f.channel.nack).not.toHaveBeenCalled();
  expect(f.run).toHaveBeenCalledTimes(2);
});

test('a read fenced by a draining peer is not permanently rejected', async () => {
  const f = await windowFixture();
  const held = gate();
  f.run.mockReturnValueOnce(held.promise).mockReturnValueOnce(held.promise);
  f.send();
  await tick();
  f.unresolved.mockReturnValue(UNRESOLVED);
  held.resolve(terminal);
  await f.worker.stop();
  expect(f.worker.paused?.kind).toBe('unresolved');
  expect(f.channel.nack).not.toHaveBeenCalled();
});

test('a later success stays unsettled when the head fails or its ACK throws', async () => {
  for (const outcome of [COMPLETED, RETRYABLE, UNRESOLVED, terminal]) {
    const f = await windowFixture();
    const held = gate();
    f.run.mockReturnValueOnce(held.promise);
    f.channel.ack.mockImplementation(() => {
      throw Error('lost');
    });
    f.send();
    await tick();
    held.resolve(outcome);
    await tick();
    await f.worker.stop();
    expect(f.worker.paused).toBeDefined();
    expect(f.run).toHaveBeenCalledTimes(2);
    expect(f.channel.ack.mock.calls).toEqual(outcome === COMPLETED ? [[f.messages[0]]] : []);
    expect(f.channel.nack.mock.calls).toEqual(outcome === terminal ? [[f.messages[0], false, false]] : []);
  }
});

test('malformed follower is individually rejected only after an earlier ACK', async () => {
  const f = await windowFixture();
  const held = gate();
  f.run.mockReturnValueOnce(held.promise);
  f.messages[1] = { ...f.messages[1]!, content: Buffer.from('{') };
  f.send();
  await tick();
  expect(f.channel.nack).not.toHaveBeenCalled();
  held.resolve(COMPLETED);
  await tick();
  expect(f.channel.nack.mock.calls).toEqual([[f.messages[1], false, false]]);
  expect(f.observeSettlement).toHaveBeenNthCalledWith(2, expect.objectContaining({ kind: 'permanent', category: 'malformed' }));
  expect(f.channel.nack.mock.invocationCallOrder[0]).toBeGreaterThan(f.channel.ack.mock.invocationCallOrder[0]!);
  expect(f.channel.ack.mock.calls).toEqual([[f.messages[0]], [f.messages[2]], [f.messages[3]]]);
  await f.worker.stop();
});
