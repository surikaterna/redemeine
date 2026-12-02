import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';

/** AMQP 0-9-1 method-frame seam. Drop the actual first basic.ack, not a simulated callback error. */
export async function rabbitAckProxy(rabbitUrl: string, loseFirst = true) {
  const uri = new URL(rabbitUrl);
  assert.equal(uri.protocol, 'amqp:');
  const brokerPort = Number(uri.port);
  const sockets = new Set<Socket>();
  const methods: string[] = [];
  let dropped = 0;
  let connections = 0;
  const server = createServer((client) => {
    connections += 1;
    const broker = createConnection({ port: brokerPort, host: uri.hostname });
    sockets.add(client).add(broker);
    const close = () => { client.destroy(); broker.destroy(); };
    for (const socket of [client, broker]) {
      socket.setNoDelay(true);
      socket.on('error', close);
      socket.once('close', () => { sockets.delete(socket); close(); });
    }
    broker.pipe(client);
    client.on('data', frameReader(broker, methods, () => {
      if (!loseFirst || dropped) return false;
      dropped += 1;
      close();
      return true;
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  uri.port = String(address.port);
  return {
    url: uri.toString(), methods, get dropped() { return dropped; }, get connections() { return connections; },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  };
}

export type RabbitWire = Awaited<ReturnType<typeof rabbitAckProxy>>;
export const rabbitStartup = ['10.11', '10.31', '10.40', '20.10', '40.10', '50.10', '60.10', '60.20'];

function frameReader(upstream: Socket, methods: string[], dropAck: () => boolean) {
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let protocolHeader = true;
  return (data: Buffer) => {
    buffer = Buffer.concat([buffer, data]);
    if (protocolHeader && buffer.length >= 8) {
      upstream.write(buffer.subarray(0, 8));
      buffer = buffer.subarray(8);
      protocolHeader = false;
    }
    while (!protocolHeader && buffer.length >= 8) {
      const length = buffer.readUInt32BE(3) + 8;
      if (length > buffer.length) break;
      const frame = buffer.subarray(0, length);
      buffer = buffer.subarray(length);
      if (frame[0] === 1) {
        const method = `${frame.readUInt16BE(7)}.${frame.readUInt16BE(9)}`;
        methods.push(method);
        if (method === '60.80' && dropAck()) return;
      }
      upstream.write(frame);
    }
  };
}
