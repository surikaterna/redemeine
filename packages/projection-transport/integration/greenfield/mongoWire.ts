import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { BSON } from 'mongodb';
import { relayHello } from './mongoWireDiscovery';

type Frame = { readonly kind: string; readonly bytes: number; readonly bsonBytes: number; readonly rowBytes: number };
type Exchange = { request: Frame; reply?: Frame };

function commandName(message: Buffer, offset: number) {
  const end = message.indexOf(0, offset + 5);
  assert(end !== -1);
  return message.toString('utf8', offset + 5, end);
}

function msgBsonBytes(message: Buffer) {
  let bytes = 0;
  const flags = message.readUInt32LE(16);
  const end = message.length - ((flags & 1) ? 4 : 0);
  for (let offset = 20; offset < end;) {
    const type = message[offset++];
    const length = message.readInt32LE(offset);
    if (type === 0) bytes += length;
    else {
      assert.equal(type, 1, 'Unlisted Mongo message section');
      let document = message.indexOf(0, offset + 4) + 1;
      assert(document > offset + 4);
      while (document < offset + length) {
        const size = message.readInt32LE(document);
        assert(size >= 5);
        bytes += size;
        document += size;
      }
      assert.equal(document, offset + length);
    }
    assert(length >= 5);
    offset += length;
    assert(offset <= end);
  }
  return bytes;
}

function tap(from: Socket, to: Socket, frame: (message: Buffer) => Buffer | Promise<void> | undefined) {
  let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  const forward = () => {
    while (pending.length >= 16) {
      const length = pending.readInt32LE(0);
      assert(length >= 16);
      if (pending.length < length) break;
      const message = pending.subarray(0, length);
      pending = pending.subarray(length);
      const gate = frame(message);
      if (gate && !Buffer.isBuffer(gate)) {
        from.pause();
        void gate.then(() => {
          if (to.destroyed) return;
          to.write(message);
          from.resume();
          forward();
        }, (error: Error) => from.destroy(error));
        return;
      }
      to.write(gate ?? message);
    }
  };
  from.on('data', (data: Buffer) => {
    pending = pending.length ? Buffer.concat([pending, data]) : data;
    forward();
  });
}

function batchBytes(message: Buffer) {
  const bson = message.subarray(21, 21 + message.readInt32LE(21));
  const at = (offset: number, name: string) => [...BSON.onDemand.parseToElements(bson, offset)].find(([, from, length]) =>
    bson.toString('utf8', from, from + length) === name)?.[3];
  const cursor = at(0, 'cursor');
  if (cursor === undefined) return 0;
  const batch = at(cursor, 'firstBatch');
  if (batch === undefined) return 0;
  return [...BSON.onDemand.parseToElements(bson, batch)].reduce((sum, [type, , , , bytes]) => {
    assert.equal(type, 3);
    return sum + bytes;
  }, 0);
}

function measure(message: Buffer, request: boolean, read = false): Frame | undefined {
  const opcode = message.readInt32LE(12);
  if (opcode === 2004) {
    const name = commandName(message, message.indexOf(0, 20) + 9);
    assert(['ismaster', 'isMaster', 'hello'].includes(name), `Unlisted OP_QUERY: ${name}`);
    return undefined;
  }
  if (opcode === 1 && !request) return undefined; // Only the driver's legacy hello handshake.
  assert.equal(opcode, 2013, 'Expected uncompressed OP_MSG in the fixture');
  assert.equal(message[20], 0);
  return {
    kind: request ? commandName(message, 21) : 'reply', bytes: message.length, bsonBytes: msgBsonBytes(message),
    rowBytes: read ? batchBytes(message) : 0
  };
}

async function listenMember(host: string, aliases: Map<string, string>, serve: (port: number, socket: Socket) => void) {
  const [hostname, port] = host.split(':');
  assert(hostname === '127.0.0.1' && port);
  const server = createServer((client) => serve(Number(port), client));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  aliases.set(host, `127.0.0.1:${address.port}`);
  return server;
}

export async function mongoWire(hosts: readonly string[], beforeUpdate?: () => Promise<void> | undefined) {
  const exchanges = new Map<number, Exchange>();
  const sockets = new Set<Socket>();
  const handshakes: string[] = [];
  const aliases = new Map<string, string>();
  let connections = 0;
  const serve = (port: number, client: Socket) => {
    connections += 1;
    const target = createConnection({ port, host: '127.0.0.1' });
    sockets.add(client).add(target);
    const close = () => { client.destroy(); target.destroy(); };
    for (const socket of [client, target]) {
      socket.setNoDelay(true);
      socket.on('error', close);
      socket.once('close', () => { sockets.delete(socket); close(); });
    }
    tap(client, target, (message) => {
      const request = measure(message, true);
      if (!request || ['ismaster', 'isMaster', 'hello'].includes(request.kind)) {
        handshakes.push(request?.kind ?? 'legacyHello');
      } else {
        const id = message.readInt32LE(4);
        assert(!exchanges.has(id), 'Duplicate application request ID');
        exchanges.set(id, { request });
        if (request.kind === 'update') return beforeUpdate?.();
      }
      return undefined;
    });
    tap(target, client, (message) => {
      const exchange = exchanges.get(message.readInt32LE(8));
      if (!exchange) return relayHello(message, aliases);
      const reply = measure(message, false, exchange.request.kind === 'find');
      assert(reply);
      exchange.reply = reply;
      return undefined;
    });
  };
  const servers = await Promise.all(hosts.map((host) => listenMember(host, aliases, serve)));
  return {
    uri: `mongodb://${hosts.map((host) => aliases.get(host)).join(',')}/?replicaSet=greenfield`,
    exchanges, handshakes, get connections() { return connections; },
    async close() {
      for (const socket of sockets) socket.destroy();
      await Promise.all(servers.map((server) =>
        new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))));
    }
  };
}

export type MongoWire = Awaited<ReturnType<typeof mongoWire>>;
