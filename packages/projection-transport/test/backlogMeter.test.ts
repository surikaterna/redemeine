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

function timing(deliveryTag: number, received: number, started: number, settlementCall: number) {
  return { event: { kind: 'ack' as const, deliveryTag }, received, started, settlementCall, bodyBytes: 3, redelivered: false, messageId: String(deliveryTag) };
}

test('greenfield overlap retains a follower exchange, excludes warmup and the reconnect gap and never invents negative idle time', async () => {
  const exchanges: MongoWire['exchanges'] = new Map();
  const meter = new Meter({ exchanges }, 2, 2, 2, false, 2);
  exchanges.set(1, { request: frame('update', 999) });
  meter.observe(timing(1, 1, 1, 5));
  exchanges.get(1)!.reply = frame('reply', 999);
  meter.observe(timing(2, 2, 3, 6));
  await meter.waitWarmup();
  meter.beginBatch(false);
  exchanges.set(2, { request: frame('listCollections', 100), reply: frame('reply', 99) });
  exchanges.set(3, { request: frame('find', 10), reply: frame('reply', 9) });
  exchanges.set(4, { request: frame('update', 20) });
  meter.observe(timing(1, 100, 101, 110));
  expect([...exchanges.keys()]).toEqual([4]);
  exchanges.get(4)!.reply = frame('reply', 19);
  meter.observe(timing(2, 101, 105, 125));
  await meter.wait();
  const report = meter.report();
  expect(report).toMatchObject({
    elapsedMs: 25,
    peakDecodeToAckSlots: 2,
    rabbitBodyBytes: 6,
    queueWaitMs: { p50: 1, p99: 4 },
    turnMs: { p99: 20 },
    interAckCallMs: { p50: 10, p99: 15 }
  });
  expect(report).not.toHaveProperty('ackToStartMs');
  expect(report.mongoOpMsg).toEqual({ find: { count: 1, requestBytes: 10, replyBytes: 9 }, update: { count: 1, requestBytes: 20, replyBytes: 19 } });
});

test.each([true, false])('greenfield rejects incomplete reply at warmup=%s drain', async (warm) => {
  const exchanges: MongoWire['exchanges'] = new Map();
  const meter = new Meter({ exchanges }, 1, 1, 2, false, 2);
  if (!warm) {
    meter.observe(timing(1, 1, 2, 3));
    meter.beginBatch(false);
  }
  exchanges.set(1, { request: frame('update', 100) });
  meter.observe(timing(1, 4, 5, 6));
  await expect(warm ? meter.waitWarmup() : meter.wait()).rejects.toThrow('Incomplete Mongo exchange');
});

test('greenfield rejects a mixed phase, ACK reversal and three decoded slots even at high credit', async () => {
  const fresh = () => new Meter({ exchanges: new Map() }, 1, 3, 50, false, 2);
  expect(() => fresh().beginBatch()).toThrow();
  for (const bad of [timing(1, 2, 5, 10), timing(2, 4, 5, 10), timing(1, 4, 5, 10)]) {
    const meter = fresh();
    meter.observe(timing(1, 1, 2, 3));
    meter.beginBatch(false);
    meter.observe(bad);
    meter.observe(timing(2, 5, 6, 11));
    meter.observe(timing(3, 6, 7, 12));
    await expect(meter.wait()).rejects.toThrow();
  }
});
