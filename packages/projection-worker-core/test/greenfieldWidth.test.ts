import { expect, jest, test } from '@jest/globals';
import type { ProjectionGreenfieldWriteOutcome } from '@redemeine/projection-runtime-core';
import { createGreenfieldProjectionCommitCoordinator } from '../src';
import { direct, fixture, register } from './greenfieldFixture';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function pair(shared = false) {
  const entry = register('own_record', shared);
  const named = (name: string) => ({ ...entry, definition: { ...entry.definition, name } });
  const first = fixture('own_record', entry);
  const second = fixture('own_record', entry);
  const independentContext = jest.fn(() => second.store);
  const store = Object.assign(first.store, { independentContext });
  const definitions = [named('left'), named('right'), named('later')];
  return { first, second, independentContext, store, definitions };
}

const committed = { status: 'committed' } as const;
const retryable = { status: 'retryable', reason: 'transient' } as const;
const terminal = { status: 'terminal', reason: 'invalid' } as const;
const unknown = { status: 'unresolved', reason: 'no proof' } as const;

test.each([
  [committed, committed, 'completed'],
  [retryable, committed, 'retryable'],
  [committed, terminal, 'terminal'],
  [retryable, terminal, 'terminal'],
  [terminal, unknown, 'unresolved'],
  [unknown, committed, 'unresolved'],
  [unknown, unknown, 'unresolved']
] as const)('drains both writes %j / %j before returning %s', async (left, right, expected) => {
  const f = pair();
  let release!: (outcome: ProjectionGreenfieldWriteOutcome) => void;
  f.first.write.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  f.second.write.mockResolvedValueOnce(right);
  const coordinator = createGreenfieldProjectionCommitCoordinator({ ...f, definitionWidth: 2 });
  const pending = coordinator.process(direct(0, 'A'));
  const queued = coordinator.process(direct(1, 'A'));
  await tick();
  expect(f.first.write).toHaveBeenCalledTimes(1);
  expect(f.second.write).toHaveBeenCalledTimes(1);
  release(left);
  const result = await pending;
  expect(result.status).toBe(expected);
  expect((await queued).status).toBe(expected);
  expect(result.definitions.slice(0, 2).map((d) => d.projectionName)).toEqual(['left', 'right']);
  expect(result.definitions.slice(0, 2).map((d) => d.outcome.status)).toEqual([left, right].map((o) => (o.status === 'retryable' ? 'transient' : o.status)));
  if (expected !== 'completed') {
    expect(result.processedSequences).toEqual([]);
    expect(f.first.load).toHaveBeenCalledTimes(1);
    expect(f.second.load).toHaveBeenCalledTimes(1);
  }
});

test.each(['default', 'shared history', 'same context', 'no proof', 'same name'])('%s keeps registration order', async (kind) => {
  const f = pair(kind === 'shared history');
  if (kind === 'same name') f.definitions[1] = { ...f.definitions[0]!, generation: 'v2' };
  if (kind === 'same context') f.independentContext.mockReturnValue(f.store);
  if (kind === 'no proof') Reflect.deleteProperty(f.store, 'independentContext');
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.first.write.mockImplementationOnce(async () => {
    await held;
    return committed;
  });
  const coordinator = createGreenfieldProjectionCommitCoordinator({
    store: f.store,
    definitions: f.definitions.slice(0, 2),
    ...(kind !== 'default' && { definitionWidth: 2 })
  });
  const pending = coordinator.process(direct(0, 'A'));
  await tick();
  expect(f.first.load).toHaveBeenCalledTimes(1);
  expect(f.second.load).not.toHaveBeenCalled();
  release();
  expect((await pending).status).toBe('completed');
  expect(f.first.load).toHaveBeenCalledTimes(2);
});
