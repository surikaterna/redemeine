import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';

/** Hold the first broker delivery before amqplib can see it. Client loss must not close the old broker leg. */
export async function rabbitDeliveryHold(rabbitUrl: string) {
  const uri = new URL(rabbitUrl);
  assert.equal(uri.protocol, 'amqp:');
  uri.searchParams.set('heartbeat', '0');
  const sockets = new Set<Socket>();
  let first: { client: Socket; broker: Socket } | undefined;
  let holding = false;
  let connections = 0;
  const server = createServer((client) => {
    connections += 1;
    const broker = createConnection({ port: Number(uri.port), host: uri.hostname });
    sockets.add(client).add(broker);
    const isFirst = !first;
    if (isFirst) first = { client, broker };
    for (const socket of [client, broker]) {
      socket.setNoDelay(true);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => sockets.delete(socket));
    }
    client.once('close', () => {
      if (!isFirst) broker.destroy();
    });
    broker.once('close', () => client.destroy());
    client.pipe(broker);
    if (isFirst)
      forwardUntilDelivery(broker, client, () => {
        holding = true;
      });
    else broker.pipe(client);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const proxyUrl = new URL(uri);
  proxyUrl.port = String(address.port);
  return {
    url: proxyUrl.toString(),
    get holding() {
      return holding;
    },
    get connections() {
      return connections;
    },
    dropClient() {
      assert(first && holding && !first.broker.destroyed);
      first.client.destroy();
    },
    dropBroker() {
      assert(first && first.client.destroyed && !first.broker.destroyed);
      first.broker.destroy();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  };
}

function forwardUntilDelivery(broker: Socket, client: Socket, hold: () => void) {
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let held = false;
  broker.on('data', (data) => {
    if (held) return;
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= 8) {
      const length = buffer.readUInt32BE(3) + 8;
      if (length > buffer.length) return;
      const frame = buffer.subarray(0, length);
      buffer = buffer.subarray(length);
      if (frame[0] === 1 && frame.readUInt32BE(7) === 0x003c003c) {
        // Basic.Deliver
        held = true;
        buffer = Buffer.alloc(0);
        hold();
        return;
      }
      client.write(frame);
    }
  });
}
