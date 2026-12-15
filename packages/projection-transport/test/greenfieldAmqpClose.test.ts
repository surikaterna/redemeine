import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { type Channel, type ChannelModel, connect } from 'amqplib';
import { type GreenfieldProjectionServiceOptions, openGreenfieldProjectionService } from '../src/greenfield';
import { PARTITION, tick } from './leanRabbitFixture';

jest.mock('amqplib', () => ({ connect: jest.fn() }));

interface DriverConnection {
  accept(frame: { id: number }): void;
  onSocketError(error: Error): void;
}

interface DriverChannel extends Channel {
  allocate(): this;
  accept(frame: { id: number }): void;
}

type LossObserver = NonNullable<GreenfieldProjectionServiceOptions<[object]>['observeRabbitLoss']>;

// Use the pinned driver's real close state machines. Only consumer setup RPCs and the socket are simulated.
const fromDriver = createRequire(require.resolve('amqplib'));
const { Connection } = fromDriver('./lib/connection.js') as { Connection: new (wire: PassThrough) => DriverConnection };
const { ChannelModel: Model, Channel: RawChannel } = fromDriver('./lib/channel_model.js') as {
  ChannelModel: new (connection: DriverConnection) => ChannelModel;
  Channel: new (connection: DriverConnection) => DriverChannel;
};
const { ChannelClose, ChannelCloseOk, ConnectionClose, ConnectionCloseOk } = fromDriver('./lib/defs.js') as Record<
  'ChannelClose' | 'ChannelCloseOk' | 'ConnectionClose' | 'ConnectionCloseOk',
  number
>;

function rabbit() {
  const wire = new PassThrough();
  const connection = new Connection(wire);
  const model = new Model(connection);
  const channel = new RawChannel(connection).allocate();
  const baselineChannelClose = channel.listenerCount('close');
  jest.spyOn(channel, 'assertExchange').mockImplementation(async (exchange) => ({ exchange }));
  jest.spyOn(channel, 'assertQueue').mockImplementation(async (queue) => ({ queue, messageCount: 0, consumerCount: 0 }));
  jest.spyOn(channel, 'prefetch').mockResolvedValue({});
  jest.spyOn(channel, 'consume').mockResolvedValue({ consumerTag: 'test' });
  jest.spyOn(model, 'createChannel').mockResolvedValue(channel);
  jest.mocked(connect).mockResolvedValueOnce(model);
  return { wire, connection, channel, model, baselineChannelClose };
}

async function outgoingClose(wire: PassThrough, method: number) {
  const [frame] = (await once(wire, 'data')) as [Buffer];
  expect(frame.readUInt32BE(7)).toBe(method);
}

function completed(operation: Promise<void>) {
  return expect(Promise.race([operation, tick().then(() => 'still pending')])).resolves.toBeUndefined();
}

function expectDetached({ model, channel, baselineChannelClose }: ReturnType<typeof rabbit>) {
  expect(model.listenerCount('close')).toBe(0);
  expect(model.listenerCount('error')).toBe(0);
  expect(channel.listenerCount('close')).toBe(baselineChannelClose);
  expect(channel.listenerCount('error')).toBe(0);
}

describe('hosted close with the pinned amqplib driver', () => {
  let directory: string;

  function options(observeRabbitLoss: LossObserver) {
    return {
      ownerDirectory: directory,
      rabbitUrl: 'amqp://unused',
      mongoUri: 'mongodb://127.0.0.1:1/?replicaSet=greenfield',
      database: 'projection',
      queue: 'projection',
      partitionId: PARTITION,
      deadLetterExchange: 'errors',
      maxMessageBytes: 1024,
      definitions: [
        {
          viewCollection: 'orders',
          generation: 'v1',
          definition: {
            name: 'orders',
            initialState: () => ({}),
            identity: () => '42',
            subscriptions: [],
            deduplication: { strategy: 'in_document' },
            fromStream: { aggregate: { aggregateType: 'Other' }, handlers: {} }
          }
        }
      ],
      observeRabbitLoss
    } satisfies GreenfieldProjectionServiceOptions<[object]>;
  }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'projection-amqp-close-'));
  });
  afterEach(async () => {
    jest.mocked(connect).mockReset();
    jest.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('finishes stop after socket loss before ChannelCloseOk and allows a new session', async () => {
    const first = rabbit();
    const observeRabbitLoss = jest.fn<LossObserver>();
    const service = await openGreenfieldProjectionService(options(observeRabbitLoss));
    await service.start();
    const sent = outgoingClose(first.wire, ChannelClose);
    const stopped = service.stop();
    await sent;
    first.connection.onSocketError(new Error('Socket lost before ChannelCloseOk'));
    await completed(stopped);
    expect(observeRabbitLoss.mock.calls).toEqual([[{ kind: 'rabbit_lost' }]]);
    expectDetached(first);
    expect(await readdir(directory)).toEqual(['projection-owner.active']);

    const second = rabbit();
    await service.start();
    const channelClose = outgoingClose(second.wire, ChannelClose);
    const shutdown = service.shutdown();
    await channelClose;
    const modelClose = outgoingClose(second.wire, ConnectionClose);
    second.channel.accept({ id: ChannelCloseOk });
    await modelClose;
    second.connection.accept({ id: ConnectionCloseOk });
    await shutdown;
    expect(observeRabbitLoss).toHaveBeenCalledTimes(1);
    expectDetached(second);
    expect(await readdir(directory)).toEqual([]);
  });

  it('reports socket loss before ConnectionCloseOk and releases the clean drained owner', async () => {
    const peer = rabbit();
    const observeRabbitLoss = jest.fn<LossObserver>();
    const config = options(observeRabbitLoss);
    const service = await openGreenfieldProjectionService(config);
    await service.start();
    const channelClose = outgoingClose(peer.wire, ChannelClose);
    const shutdown = service.shutdown();
    await channelClose;
    const modelClose = outgoingClose(peer.wire, ConnectionClose);
    peer.channel.accept({ id: ChannelCloseOk });
    await modelClose;
    expect(await readdir(directory)).toEqual(['projection-owner.active']);
    peer.connection.onSocketError(new Error('Socket lost before ConnectionCloseOk'));
    await shutdown;
    expect(observeRabbitLoss.mock.calls).toEqual([[{ kind: 'rabbit_lost' }]]);
    expectDetached(peer);
    const successor = await openGreenfieldProjectionService(config);
    expect(successor.paused).toBeUndefined();
    await successor.shutdown();
  });

  it('keeps ownership when a close fails without terminal closure', async () => {
    const peer = rabbit();
    const observeRabbitLoss = jest.fn<LossObserver>();
    const config = options(observeRabbitLoss);
    const service = await openGreenfieldProjectionService(config);
    jest.spyOn(peer.channel, 'close').mockRejectedValueOnce(new Error('Channel close failed without proof'));
    await service.start();
    await expect(service.shutdown()).rejects.toThrow('Channel close failed without proof');
    expect(await readdir(directory)).toEqual(['projection-owner.active']);
    await expect(openGreenfieldProjectionService(config)).rejects.toThrow('active or unclean');
    expect(observeRabbitLoss).not.toHaveBeenCalled();
    // The failed close cannot discard observation of the still-owned peer.
    peer.connection.onSocketError(new Error('Test fixture teardown'));
    await tick();
    expect(observeRabbitLoss).toHaveBeenCalledTimes(1);
    expectDetached(peer);
  });
});
