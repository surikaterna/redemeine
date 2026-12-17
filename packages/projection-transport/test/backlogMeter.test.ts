import { Meter } from '../integration/backlog/measure';
import type { MongoWire } from '../integration/greenfield/mongoWire';

function frame(kind: string, bytes: number) {
  return { kind, bytes, bsonBytes: 0, rowBytes: 0 };
}

test('reject redelivery, duplicate ACKs and credit overruns', async () => {
  for (const bad of [{ ...timing(2, 3, 3, 4), redelivered: true }, timing(1, 3, 3, 4), { ...timing(2, 3, 3, 4), peakRawCount: 3 }]) {
    const meter = new Meter({ exchanges: new Map() }, 1, 1, 2);
    meter.observe(timing(1, 1, 1, 2));
    meter.observe(bad);
    await expect(meter.wait()).rejects.toThrow();
  }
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
  const meter = new Meter({ exchanges }, 2, 2, 2, 2);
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
    receiveToAckCallMs: { p50: 10, p99: 24 },
    queueWaitMs: { p50: 1, p99: 4 },
    turnMs: { p99: 20 },
    interAckCallMs: { p50: 10, p99: 15 }
  });
  expect(report).not.toHaveProperty('ackToStartMs');
  expect(report.mongoOpMsg).toEqual({ find: { count: 1, requestBytes: 10, replyBytes: 9 }, update: { count: 1, requestBytes: 20, replyBytes: 19 } });
  expect(exchanges.size).toBe(0);
});

test.each([true, false])('greenfield rejects incomplete reply at warmup=%s drain', async (warm) => {
  const exchanges: MongoWire['exchanges'] = new Map();
  const meter = new Meter({ exchanges }, 1, 1, 2, 2);
  if (!warm) {
    meter.observe(timing(1, 1, 2, 3));
    meter.beginBatch(false);
  }
  exchanges.set(1, { request: frame('update', 100) });
  meter.observe(timing(1, 4, 5, 6));
  await expect(warm ? meter.waitWarmup() : meter.wait()).rejects.toThrow('Incomplete Mongo exchange');
});

test('greenfield rejects a mixed phase, ACK reversal and three decoded slots even at high credit', async () => {
  const fresh = () => new Meter({ exchanges: new Map() }, 1, 3, 50, 2);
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
