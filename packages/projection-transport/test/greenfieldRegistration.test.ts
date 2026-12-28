import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, jest, test } from '@jest/globals';
import { register } from '../../projection-worker-core/test/greenfieldFixture';
import { openGreenfieldProjectionService } from '../src/greenfield';

test('hosted service validates registrations before acquiring ownership or sending commands', async () => {
  const ownerDirectory = await mkdtemp(join(tmpdir(), 'registration-'));
  const started = jest.fn();
  const registration = register('in_document', false);
  const open = (overrides: object) =>
    openGreenfieldProjectionService({
      ownerDirectory,
      rabbitUrl: 'amqp://unused',
      mongoUri: 'mongodb://127.0.0.1:1/?replicaSet=greenfield',
      database: 'projection',
      queue: 'projection',
      partitionId: 'orders',
      deadLetterExchange: 'errors',
      maxMessageBytes: 1024,
      observeMongo: { started },
      definitions: [{ ...registration, definition: { ...registration.definition, ...overrides }, viewCollection: 'sailing' }]
    });
  try {
    const handlers = {
      *bump() {
        yield 1;
      }
    };
    const hooks = {
      async *afterEach() {
        yield 1;
      }
    };
    const fromStream = { ...registration.definition.fromStream, handlers };
    const joinStreams = [{ aggregate: { aggregateType: 'Order' }, handlers }];
    await expect(open({ fromStream })).rejects.toThrow(/non-generator/);
    await expect(open({ hooks })).rejects.toThrow(/non-generator/);
    await expect(open({ joinStreams })).rejects.toThrow(/non-generator/);
    await expect(open({ subscriptions: [{ aggregate: joinStreams[0]!.aggregate, aggregateId: '42' }] })).rejects.toThrow(/subscriptions/);
    await expect(open({ identity: false })).rejects.toThrow(/function/);
    expect(await readdir(ownerDirectory)).toEqual([]);
    const service = await open({});
    await service.shutdown();
    expect(started).not.toHaveBeenCalled();
  } finally {
    await rm(ownerDirectory, { recursive: true, force: true });
  }
});
