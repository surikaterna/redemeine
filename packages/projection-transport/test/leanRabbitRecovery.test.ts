import { describe, expect, it, jest } from '@jest/globals';
import type {
  ProjectionCompleteCommitRange,
  ProjectionCompleteCommitRangeReader,
  ProjectionCompleteCommitRangeRequest,
  ProjectionSourceCommit
} from '@redemeine/projection-runtime-core';
import type { LeanProjectionDispatchOutcome } from '../src';
import { Channel, COMPLETED, confirmed, delivery, normalized, OTHER_SOURCE, SOURCE, tick, UNRESOLVED, workerFixture } from './leanRabbitFixture';

const request: ProjectionCompleteCommitRangeRequest = {
  sourceId: SOURCE, afterSequence: null, throughSequence: 2, maxCommits: 3, maxBytes: 300
};

function complete(): ProjectionCompleteCommitRange {
  return {
    status: 'complete', commits: [0, 1, 2].map((sequence) => ({ commit: normalized(sequence), encodedByteLength: 100 })),
    continuationAfterSequence: 2, hasMore: false, encodedByteLength: 300
  };
}

function replaceSecond(change: (commit: ProjectionSourceCommit) => unknown): ProjectionCompleteCommitRange {
  const result = complete();
  const [first, second, last] = result.commits;
  return {
    ...result,
    commits: [first!, { ...second!, commit: change(second!.commit) as ProjectionSourceCommit }, last!]
  };
}

function sparseEvents(commit: ProjectionSourceCommit) {
  const first = commit.events[0];
  const events = [first, first, { ...first, eventIndex: 2, streamVersion: first.streamVersion + 2, eventId: OTHER_SOURCE }];
  Reflect.deleteProperty(events, '1');
  return { ...commit, events };
}

class InheritedCommit {
  #commit: ProjectionSourceCommit;
  constructor(commit: ProjectionSourceCommit) { this.#commit = commit; }
  get streamId() { return this.#commit.streamId; }
  get commitId() { return this.#commit.commitId; }
  get commitSequence() { return this.#commit.commitSequence; }
  get events() { return this.#commit.events; }
}

function recoveryFixture() {
  const readCompleteRange = jest.fn<ProjectionCompleteCommitRangeReader['readCompleteRange']>(async () => complete());
  return {
    readCompleteRange,
    ...workerFixture({ recoveryReader: { capability: { completeCommitBoundaries: true, unslicedCommitEvents: true }, readCompleteRange } })
  };
}

describe('exceptional recovery', () => {
  it('lets an explicitly inherited terminal pause recover offline without opening broker admission', async () => {
    const { worker, process, channel } = recoveryFixture();
    await worker.resume(confirmed, 'terminal');
    await expect(worker.start(channel)).rejects.toThrow('terminal');
    expect(channel.consume).not.toHaveBeenCalled();
    await worker.recover(request);
    expect(process).toHaveBeenCalledTimes(3);
    expect(channel.ack).not.toHaveBeenCalled();
    await expect(worker.start(channel)).rejects.toThrow('recovery');
  });

  it('does not read history on startup or sparse delivery; drains and validates explicit recovery before applying', async () => {
    const { worker, channel, process, readCompleteRange } = recoveryFixture();
    const active = Promise.withResolvers<LeanProjectionDispatchOutcome>();
    process.mockReturnValueOnce(active.promise);
    await worker.resume(confirmed);
    await worker.start(channel);
    expect(readCompleteRange).not.toHaveBeenCalled();
    const notification = delivery(9);
    channel.deliver(notification);
    await tick();
    expect(readCompleteRange).not.toHaveBeenCalled();
    const recovering = worker.recover(request);
    await expect(worker.runMaintenance(async () => {})).rejects.toThrow('busy');
    const pending = delivery(0, 2);
    channel.deliver(pending);
    await tick();
    expect(readCompleteRange).not.toHaveBeenCalled();
    active.resolve(COMPLETED);
    await recovering;
    expect(readCompleteRange.mock.calls).toEqual([[request]]);
    expect(process.mock.calls.map(([commit]) => commit.commitSequence)).toEqual([9, 0, 1, 2]);
    expect(channel.ack.mock.calls).toEqual([[notification]]);
    expect(channel.nack).not.toHaveBeenCalled();
    const next = new Channel();
    await expect(worker.start(next)).rejects.toThrow('recovery');
    await worker.resume(confirmed);
    await worker.start(next);
    next.deliver(pending);
    await tick();
    expect(next.ack.mock.calls).toEqual([[pending]]);
    expect(process.mock.calls.map(([commit]) => commit.commitSequence)).toEqual([9, 0, 1, 2, 0]);
    await worker.stop();
  });

  it.each([
    ['gap', () => ({ ...complete(), commits: [complete().commits[0]!, complete().commits[0]!, complete().commits[2]!] })],
    ['foreign source', () => ({ ...complete(), commits: complete().commits.map((entry) => ({
      ...entry, commit: { ...entry.commit, streamId: OTHER_SOURCE }
    })) })],
    ['second commit malformed', () => ({ ...complete(), commits: complete().commits.map((entry, index) => ({
      ...entry, commit: { ...entry.commit, commitId: index === 1 ? 'bad' : entry.commit.commitId }
    })) })],
    ['sparse events in second commit', () => replaceSecond(sparseEvents)],
    ['empty events in second commit', () => replaceSecond((commit) => ({ ...commit, events: [] }))],
    ['inherited fields in second commit', () => replaceSecond((commit) => new InheritedCommit(commit))],
    ['sliced', () => ({ ...complete(), hasMore: true })],
    ['oversized', () => ({ ...complete(), encodedByteLength: 303, commits: complete().commits.map((entry) => ({
      ...entry, encodedByteLength: 101
    })) })]
  ] as const)('rejects %s without applying even the first commit', async (_label, result) => {
    const { worker, process, readCompleteRange, channel } = recoveryFixture();
    readCompleteRange.mockResolvedValueOnce(result());
    await worker.resume(confirmed);
    await worker.start(channel);
    await expect(worker.recover(request)).rejects.toThrow('full valid contiguous interval');
    expect(process).not.toHaveBeenCalled();
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).not.toHaveBeenCalled();
    expect(worker.paused?.kind).toBe('recovery');
    await expect(worker.start(channel)).rejects.toThrow('recovery');
  });

  it('rejects accessor-backed commit fields without evaluating the getter', async () => {
    const { worker, process, readCompleteRange } = recoveryFixture();
    const get = jest.fn(() => normalized(1).events);
    readCompleteRange.mockResolvedValueOnce(replaceSecond((commit) => Object.defineProperty(commit, 'events', { get })));
    await worker.resume(confirmed);
    await expect(worker.recover(request)).rejects.toThrow('full valid contiguous interval');
    expect(get).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
    expect(worker.paused?.kind).toBe('recovery');
  });

  it('dispatches immutable transferred snapshots even when the provider shares payload aliases across commits', async () => {
    const { worker, process, readCompleteRange } = recoveryFixture();
    const result = complete();
    const shared = { count: 1 };
    const second = result.commits[1]!.commit;
    result.commits[0]!.commit.events[0].payload = shared;
    second.events[0].payload = shared;
    readCompleteRange.mockResolvedValueOnce(result);
    process.mockImplementationOnce(async (commit) => {
      expect(commit).toBe(result.commits[0]!.commit);
      expect(commit.events[0].payload).toBe(shared);
      expect(Reflect.set(commit.events[0].payload, 'count', 5)).toBe(false);
      expect(Reflect.set(shared, 'count', 10)).toBe(false);
      expect(Reflect.set(second, 'streamId', OTHER_SOURCE)).toBe(false);
      return COMPLETED;
    });
    await worker.resume(confirmed);
    await worker.recover(request);
    expect(process).toHaveBeenCalledTimes(3);
    expect(process.mock.calls[1]?.[0]).toBe(second);
    expect(second.events[0].payload).toBe(shared);
    expect(process).toHaveBeenNthCalledWith(2, {
      ...normalized(1), events: [{ ...normalized(1).events[0], payload: { count: 1 } }]
    });
    expect(process).toHaveBeenNthCalledWith(3, normalized(2));
  });

  it('bounds the request before reading and stays paused on unavailable history', async () => {
    const { worker, process, readCompleteRange } = recoveryFixture();
    await worker.resume(confirmed);
    await expect(worker.recover({ ...request, maxCommits: 2 })).rejects.toThrow('over-budget');
    expect(readCompleteRange).not.toHaveBeenCalled();
    readCompleteRange.mockRejectedValueOnce(new Error('source unavailable'));
    await expect(worker.recover(request)).rejects.toThrow('source unavailable');
    expect(process).not.toHaveBeenCalled();
    expect(worker.paused?.kind).toBe('recovery');
  });

  it('preserves the recovery pause after resolving an ambiguous write and restarts from the explicit boundary', async () => {
    const { worker, process, readCompleteRange, channel } = recoveryFixture();
    process.mockResolvedValueOnce(COMPLETED).mockResolvedValueOnce(UNRESOLVED);
    await worker.resume(confirmed);
    await expect(worker.recover(request)).rejects.toThrow('original attempt');
    await expect(worker.resume(confirmed, 'recovery')).rejects.toThrow('only when establishing ownership');
    await expect(worker.recover(request)).rejects.toThrow('unresolved');
    expect(readCompleteRange).toHaveBeenCalledTimes(1);
    expect(process.mock.calls.map(([commit]) => commit.commitSequence)).toEqual([0, 1]);
    await worker.resume(confirmed);
    await expect(worker.start(channel)).rejects.toThrow('recovery');
    await worker.recover(request);
    expect(process.mock.calls.map(([commit]) => commit.commitSequence)).toEqual([0, 1, 0, 1, 2]);
  });

  it('serializes mutating initialization/admin against Rabbit startup and latches unknown admin outcomes', async () => {
    const { worker, channel, process } = recoveryFixture();
    const admin = Promise.withResolvers<void>();
    await worker.resume(confirmed);
    const maintenance = worker.runMaintenance(() => admin.promise);
    await expect(worker.start(channel)).rejects.toThrow('busy');
    await expect(worker.recover(request)).rejects.toThrow('busy');
    admin.reject(new Error('write timed out'));
    await expect(maintenance).rejects.toThrow('write timed out');
    expect(worker.paused?.kind).toBe('unresolved');
    expect(channel.consume).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
  });
});
