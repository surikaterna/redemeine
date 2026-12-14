import { expect, jest, test } from '@jest/globals';
import { createGreenfieldProjectionCommitCoordinator } from '../src';
import { direct, fixture, Order, register, sailingSource } from './greenfieldFixture';

test('prepares every definition and owns identity results across partial retry', async () => {
  const registration = register('in_document', false);
  const ids = ['C', 'B'];
  const identity = jest.fn(() => ids);
  const later = { ...registration, definition: { ...registration.definition, name: 'later', identity } };
  const f = fixture('in_document', registration);
  const { prepareDirect } = createGreenfieldProjectionCommitCoordinator({ definitions: [registration, later], store: f.store });
  const prepared = prepareDirect!(direct(1, 'A'));
  expect(prepared.keys).toEqual([`source:${sailingSource}`, '["sailing_overview","v1","A"]', '["later","v1","B"]', '["later","v1","C"]']);
  expect(f.load).not.toHaveBeenCalled();
  ids.splice(0, 2, 'D');
  f.write.mockImplementationOnce(f.commit).mockResolvedValueOnce({ status: 'retryable', reason: 'transient' });
  expect(await prepared.process(f.store)).toMatchObject({ status: 'retryable' });
  expect(await prepared.process(f.store)).toEqual({ status: 'completed' });
  expect(identity).toHaveBeenCalledTimes(1);
  expect(f.load.mock.calls.map(([r]) => r.targetDocumentIds)).toEqual([['A'], ['B', 'C'], ['A'], ['B', 'C']]);
  expect(f.write).toHaveBeenCalledTimes(3);
  expect(f.target('A', sailingSource)).toMatchObject({ state: { count: 1 } });
});

test.each([register('in_document', true), register('own_record', false), register('in_document', false, [{ aggregate: Order, handlers: {} }])])(
  'an unproved registration disables speculative preparation across the registry %#',
  (other) => {
    const registration = register('in_document', false);
    const f = fixture('in_document', registration);
    const definitions = [registration, { ...other, generation: 'v2' }];
    expect(createGreenfieldProjectionCommitCoordinator({ definitions, store: f.store }).prepareDirect).toBeUndefined();
    expect(createGreenfieldProjectionCommitCoordinator({ definitions: [registration], store: f.store, definitionWidth: 2 }).prepareDirect).toBeUndefined();
  }
);
