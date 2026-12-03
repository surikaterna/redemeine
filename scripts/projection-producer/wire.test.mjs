import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { mongoFrames } from './mongo-wire.mjs';
import { frameRelay, trace } from './wire.mjs';

function command(doc) {
  const body = Buffer.from(JSON.stringify(doc));
  const frame = Buffer.alloc(21 + 4 + body.length);
  frame.writeInt32LE(frame.length);
  frame.writeInt32LE(2013, 12);
  frame.writeInt32LE(4 + body.length, 21);
  body.copy(frame, 25);
  return frame;
}

test('Mongo wire counting survives split frames and keeps fixture commands out', () => {
  const decode = (bytes) => JSON.parse(bytes.subarray(4).toString());
  const records = [];
  const worker = mongoFrames(decode, (row) => records.push(row));
  const fixture = mongoFrames(decode, (row) => records.push(row));
  fixture(command({ hello: 1, client: { application: { name: 'fixture' } } }));
  fixture(command({ find: 'commits', $db: 'positive' }));
  const sample = Buffer.concat([
    command({ hello: 1, client: { application: { name: 'qualified-runner' } } }),
    command({ update: 'views', $db: 'views' }),
    command({ commitTransaction: 1, $db: 'admin' })
  ]);
  worker(sample.subarray(0, 7));
  worker(sample.subarray(7));
  assert.deepEqual(records, [
    { app: 'qualified-runner', command: 'update', database: 'views', collection: 'views' },
    { app: 'qualified-runner', command: 'commitTransaction', database: 'admin', collection: undefined }
  ]);
});

test('AMQP relay drops a single armed worker ACK but preserves adjacent frames', () => {
  const state = { armed: true };
  const events = [];
  const output = [];
  const ack = { id: (60 << 16) | 80, channel: 1, fields: { deliveryTag: 1, multiple: false } };
  const parse = (bytes) => bytes.length >= 2 && { rest: bytes.subarray(2), isAck: bytes[0] === 8 };
  const record = trace('up', 1, 'worker', (event) => events.push(event), state);
  const relay = frameRelay({ write: (bytes) => output.push(...bytes) }, true, record, parse, (f) => (f.isAck ? ack : {}));
  const header = Buffer.from('AMQP\x00\x00\x09\x01', 'binary');
  relay(header.subarray(0, 7));
  relay(Buffer.concat([header.subarray(7), Buffer.from([8])]));
  relay(Buffer.from([0, 4, 0, 8, 0]));
  assert.deepEqual(output, [...header, 4, 0, 8, 0]);
  assert.deepEqual(
    events.map(({ dropped }) => dropped),
    [true, false]
  );
});

test('AMQP observation correlates content by channel without retaining the body', () => {
  const events = [];
  const observe = trace('up', 3, 'stock', (event) => events.push(event), {});
  observe({ id: (60 << 16) | 40, channel: 4, fields: { mandatory: true } });
  observe({ id: 60, channel: 4, size: 2, fields: { messageId: 'message' } });
  observe({ channel: 4, content: Buffer.from('a') });
  assert.equal(events.length, 0);
  observe({ channel: 4, content: Buffer.from('b') });
  assert.equal(events[0].sha256, createHash('sha256').update('ab').digest('hex'));
  assert.equal(events[0].publishSequence, 1);
  assert.equal(events[0].messageId, 'message');
  assert.equal(events[0].body, undefined);
});
