import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { Transform } from 'node:stream';
import { BSON } from 'mongodb';

const opMsg = 2013;
const opReply = 1;
const helloNames = new Set(['hello', 'ismaster', 'isMaster']);

function relayHello(message, alias) {
  const opcode = message.readInt32LE(12);
  assert(opcode === opReply || opcode === opMsg);
  const offset = opcode === opReply ? 36 : 21;
  assert.equal(offset + message.readInt32LE(offset), message.length);
  const hello = BSON.deserialize(message.subarray(offset), { promoteValues: false });
  assert(Object.hasOwn(hello, 'isWritablePrimary') || Object.hasOwn(hello, 'ismaster'));
  const translate = (host) => {
    assert.equal(host, '127.0.0.1:27017');
    return alias;
  };
  if (hello.hosts) hello.hosts = hello.hosts.map(translate);
  for (const field of ['me', 'primary']) if (hello[field]) hello[field] = translate(hello[field]);
  const translated = Buffer.concat([message.subarray(0, offset), BSON.serialize(hello)]);
  translated.writeInt32LE(translated.length);
  return translated;
}

// Inspect only a bounded prefix. Do not accumulate, copy, or deserialize application replies.
function framing(prefixOf, inspect) {
  let prefix = Buffer.alloc(0);
  let remaining = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      try {
        while (chunk.length) {
          if (remaining) {
            const take = Math.min(chunk.length, remaining);
            this.push(chunk.subarray(0, take));
            remaining -= take;
            chunk = chunk.subarray(take);
            continue;
          }
          const need = prefix.length < 16 ? 16 : prefixOf(prefix);
          const take = Math.min(chunk.length, need - prefix.length);
          prefix = Buffer.concat([prefix, chunk.subarray(0, take)]);
          chunk = chunk.subarray(take);
          if (prefix.length < 16 || prefix.length !== prefixOf(prefix)) continue;
          remaining = prefix.readInt32LE(0) - prefix.length;
          this.push(inspect(prefix));
          prefix = Buffer.alloc(0);
        }
        done();
      } catch (error) {
        done(error);
      }
    }
  });
}

function serve(client, upstreamPort, alias, sockets, record) {
  const upstream = createConnection(upstreamPort, '127.0.0.1');
  const pending = new Map();
  const request = framing(
    (head) => Math.min(head.readInt32LE(0), 64),
    (head) => {
      if (head.readInt32LE(12) !== opMsg) return head;
      assert.equal(head[20], 0);
      const end = head.indexOf(0, 26);
      assert(end > 26);
      const command = head.toString('utf8', 26, end);
      if (!helloNames.has(command)) pending.set(head.readInt32LE(4), { command, requestBytes: head.readInt32LE(0) });
      return head;
    }
  );
  const reply = framing(
    (head) => {
      if (pending.has(head.readInt32LE(8))) return 16;
      const length = head.readInt32LE(0);
      assert(length < 64 * 1024, 'Unexpected large discovery reply');
      return length;
    },
    (head) => {
      const responseTo = head.readInt32LE(8);
      const entry = pending.get(responseTo);
      if (!entry) return relayHello(head, alias);
      assert.equal(head.readInt32LE(12), opMsg, 'Expected uncompressed wire frames');
      pending.delete(responseTo);
      record({ ...entry, replyBytes: head.readInt32LE(0) });
      return head;
    }
  );
  const close = () => { client.destroy(); upstream.destroy(); };
  for (const socket of [client, upstream]) {
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.on('error', close);
    socket.on('close', () => { sockets.delete(socket); close(); });
  }
  for (const stream of [request, reply]) stream.on('error', (error) => { console.error(error); close(); });
  client.pipe(request).pipe(upstream);
  upstream.pipe(reply).pipe(client);
}

export async function wire(upstreamPort) {
  const sockets = new Set();
  let sample;
  let alias;
  const server = createServer((client) => serve(client, upstreamPort, alias, sockets, (entry) => sample?.push(entry)));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  alias = `127.0.0.1:${server.address().port}`;
  return {
    uri: `mongodb://${alias}/?replicaSet=lookupbench`,
    start() { sample = []; },
    stop() {
      const captured = sample;
      sample = undefined;
      return captured;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}
