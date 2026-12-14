import { Meter } from '../integration/backlog/measure';
import type { MongoWire } from '../integration/greenfield/mongoWire';

function message(deliveryTag: number) {
  return { fields: { deliveryTag, redelivered: false }, content: Buffer.alloc(deliveryTag), properties: { messageId: String(deliveryTag) } };
}

function frame(kind: string, bytes: number) {
  return { kind, bytes, bsonBytes: 0, rowBytes: 0 };
}

test('out-of-order ACKs retain the original receipt time and count crossing wire pairs once, excluding setup and warmup', async () => {
  const exchanges: MongoWire['exchanges'] = new Map();
  const meter = new Meter({ exchanges }, 2, 3, 2, true);
  const a = message(1),
    b = message(2),
    c = message(3),
    d = message(4),
    e = message(5);
  meter.receive(a, '1', 1);
  meter.receive(b, '2', 2);
  exchanges.set(1, { request: frame('find', 1000) });
  meter.acknowledge(b, 3);
  exchanges.get(1)!.reply = frame('reply', 500);
  meter.acknowledge(a, 4);
  await meter.waitWarmup();
  exchanges.set(2, { request: frame('insert', 100), reply: frame('reply', 50) });
  meter.receive(c, '3', 10);
  meter.receive(d, '4', 15);
  exchanges.set(3, { request: frame('find', 11) });
  exchanges.set(4, { request: frame('update', 12), reply: frame('reply', 21) });
  meter.acknowledge(d, 18);
  meter.receive(e, '5', 19);
  meter.acknowledge(e, 20);
  expect([...exchanges.keys()]).toEqual([3]);
  exchanges.get(3)!.reply = frame('reply', 22);
  meter.acknowledge(c, 40);
  await meter.wait();
  const report = meter.report();
  expect(report).toMatchObject({
    elapsedMs: 30,
    peakActiveDeliveries: 2,
    ackTagDescents: 1,
    peakRawBytes: 8,
    rabbitBodyBytes: 12,
    receiveToAckCallMs: { p50: 3, p99: 30 },
    interAckCallMs: { p50: 8, p99: 20 }
  });
  expect(report.mongoOpMsg).toEqual({ find: { count: 1, requestBytes: 11, replyBytes: 22 }, update: { count: 1, requestBytes: 12, replyBytes: 21 } });
  expect(exchanges.size).toBe(0);
  expect(() => meter.acknowledge(c, 41)).toThrow('Duplicate');
});

test('reject mixed phases, redeliveries, gaps and wrong message identity', () => {
  const fresh = () => new Meter({ exchanges: new Map() }, 1, 1, 2, true);
  const meter = fresh();
  meter.receive(message(1), '1');
  expect(() => meter.receive(message(2), '2')).toThrow('Warmup still active');
  const replay = message(1);
  replay.fields.redelivered = true;
  expect(() => fresh().receive(replay, '1')).toThrow();
  expect(() => fresh().receive(message(2), '2')).toThrow();
  expect(() => fresh().receive(message(1), '2')).toThrow();
});

test('missing physical reply is fatal at drain', async () => {
  const exchanges: MongoWire['exchanges'] = new Map();
  const meter = new Meter({ exchanges }, 1, 1, 2, true);
  const a = message(1),
    b = message(2);
  meter.receive(a, '1');
  meter.acknowledge(a);
  meter.receive(b, '2');
  exchanges.set(1, { request: frame('find', 1) });
  meter.acknowledge(b);
  await expect(meter.wait()).rejects.toThrow('Incomplete Mongo exchange');
});

test('serial observers still require ordered ACK tags', async () => {
  const meter = new Meter({ exchanges: new Map() }, 1, 1, 2);
  meter.observe({ event: { kind: 'ack', deliveryTag: 2 }, received: 1, settlementCall: 2, bodyBytes: 1, redelivered: false });
  await expect(meter.wait()).rejects.toThrow();
});
