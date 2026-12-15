import assert from 'node:assert/strict';
import { createConnection, createServer } from 'node:net';

const maintenance = new Set(['hello', 'ismaster', 'isMaster', 'saslStart', 'saslContinue', 'endSessions']);
const monitored = new Set(['qualified-runner', 'observer-control']);

function document(frame, deserialize) {
  const opcode = frame.readInt32LE(12);
  if (opcode === 2004) {
    const namespaceEnd = frame.indexOf(0, 20);
    assert(namespaceEnd >= 20);
    return deserialize(frame.subarray(namespaceEnd + 9), { allowObjectSmallerThanBufferSize: true });
  }
  assert.equal(opcode, 2013, 'Expected uncompressed Mongo OP_MSG');
  assert.equal(frame[20], 0, 'Expected command BSON as first section');
  const length = frame.readInt32LE(21);
  return deserialize(frame.subarray(21, 21 + length));
}

export function mongoFrames(deserialize, record) {
  let buffer = Buffer.alloc(0);
  let app;
  return (data) => {
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= 16) {
      const length = buffer.readInt32LE();
      assert(length >= 16 && length <= 1024 * 1024, 'Mongo command frame limit');
      if (buffer.length < length) return;
      const doc = document(buffer.subarray(0, length), deserialize);
      buffer = buffer.subarray(length);
      app ??= doc.client?.application?.name;
      const command = Object.keys(doc)[0];
      if (!monitored.has(app) || maintenance.has(command)) continue;
      const collection = typeof doc[command] === 'string' ? doc[command] : undefined;
      record({ app, command, database: doc.$db, collection });
    }
  };
}

export function serveMongoWire(deserialize) {
  const commands = [];
  let failed = false;
  createServer((client) => {
    const upstream = createConnection({ port: 27017, host: 'mongo' });
    const close = () => {
      client.destroy();
      upstream.destroy();
    };
    for (const socket of [client, upstream]) socket.on('error', close).on('close', close);
    const observe = mongoFrames(deserialize, (command) => {
      if (commands.length === 256) throw new Error('Mongo trace limit');
      commands.push(command);
    });
    client.on('data', (data) => {
      try {
        observe(data);
      } catch {
        failed = true;
        close();
      }
    });
    for (const [source, target] of [
      [client, upstream],
      [upstream, client]
    ])
      source.pipe(target);
  })
    .listen(27017)
    .on('error', () => {
      failed = true;
    });
  return () => ({ commands, failed });
}
