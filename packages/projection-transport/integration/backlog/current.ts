import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import { openGreenfieldProjectionService } from '../../src/greenfield';
import { definition, type Fixture, keys, majority, ORDER, ORDER_SOURCE, type Row, wireFrom } from '../greenfield/fixture';
import { ingress, type Meter, preload } from './measure';

export type Shape = 'hot' | 'disjoint' | 'shared' | 'sailing';

function source(n: number) {
  return `00000000-0000-4000-8000-${String(n + 1).padStart(12, '0')}`;
}

function plan(shape: Shape, total: number) {
  const width = shape === 'hot' || shape === 'sailing' ? 1 : 16;
  const ids = shape === 'sailing' ? ['A', 'B', 'C', 'D'] : shape === 'disjoint' ? Array.from({ length: width }, (_, i) => `Sailing${i}`) : [ORDER.aggregateId];
  const padding = shape === 'sailing' ? 's'.repeat(65536) : undefined;
  const expected = ids.map((id) => ({
    _id: id,
    revision: 1,
    sourceProgress: {} as Record<string, number>,
    state: { id, count: 0, ...(padding && { padding, attached: id === 'A' || id === 'B' }) }
  }));
  const initial = structuredClone(expected).map(({ _id, state, revision }) => ({ _id, state, revision, incarnation: randomUUID() }));
  let members = ['A', 'B'];
  const messages = Array.from({ length: total }, (_, i) => {
    const lane = i % width;
    const sequence = Math.floor(i / width) + 1;
    const stream = source(lane);
    const targets = i % 2 ? ['A', 'B'] : ['A', 'C'];
    const target = ids[shape === 'disjoint' ? lane : 0]!;
    const touched = shape === 'sailing' ? new Set([...members, ...targets]) : new Set([target]);
    for (const row of expected.filter(({ _id }) => touched.has(_id))) {
      row.revision++;
      row.state.count++;
      row.sourceProgress[projectionUuidToBase64Url22(stream)] = sequence;
      if (shape === 'sailing') row.state.attached = targets.includes(row._id);
    }
    members = targets;
    if (shape === 'sailing') return wireFrom(ORDER, ORDER_SOURCE, sequence, 'amended', { targets });
    const binding = width === 1 ? ORDER : { ...ORDER, aggregateId: `Order${lane}` };
    return wireFrom(binding, stream, sequence, 'bump', width === 1 ? { targets: [] } : { target, ordinal: shape === 'shared' ? i + 1 : sequence });
  });
  return { initial, expected, messages, members, width, paddingBytes: padding?.length ?? 0 };
}

function registrationFor(shape: Shape): ReturnType<typeof definition> {
  const registration = definition(['in_document', false], shape === 'sailing' ? 'many' : 'direct');
  if (shape === 'hot' || shape === 'sailing') return registration;
  const { fromStream } = registration.definition;
  return {
    ...registration,
    definition: {
      ...registration.definition,
      fromStream: {
        ...fromStream,
        handlers: {
          bump(state, event) {
            // Counts alone would not detect reordering across sources sharing a target.
            assert.equal(event.payload.ordinal, state.count + 1);
            state.count++;
          }
        }
      }
    }
  };
}

async function deliver(
  f: Fixture,
  meter: Meter,
  registration: ReturnType<typeof definition>,
  messages: ReturnType<typeof plan>['messages'],
  fallback: boolean
) {
  let offset = 0;
  let ready = await preload(f, fallback ? messages.slice(0, meter.warmup) : messages);
  const { observeMongo: _unused, ...options } = f.options;
  const service = await openGreenfieldProjectionService({
    ...options,
    ...ingress(meter.credit, fallback ? 2 : 1),
    definitions: [registration],
    observeDeliveryTiming: (timing) => {
      if (timing.messageId !== messages[offset + timing.event.deliveryTag - 1]?.id) meter.fail(new Error('Unexpected ACK order'));
      meter.observe(timing);
    },
    observePause: (pause) => meter.fail(new Error(`Worker paused: ${JSON.stringify(pause)}`)),
    observeRabbitLoss: () => meter.fail(new Error('Rabbit connection lost'))
  });
  try {
    await service.start();
    if (fallback) {
      await meter.waitWarmup();
      await service.stop();
      offset = meter.warmup;
      ready += await preload(f, messages.slice(offset));
      meter.beginBatch(false);
      await service.start();
    }
    await meter.wait();
    assert.equal(service.paused, undefined);
  } finally {
    await service.shutdown();
  }
  await f.mark(false);
  return ready;
}

export async function current(f: Fixture, shape: Shape, meter: Meter, fallback = false) {
  const joined = shape === 'sailing';
  const registration = registrationFor(shape);
  const { initial, expected, messages, members, width, paddingBytes } = plan(shape, meter.warmup + meter.count);
  const views = f.db.collection<Row>('views');
  const engine = f.db.collection<Row>('engine');
  await views.insertMany(initial);
  const membership = { _id: keys(registration).member, kind: 'members' };
  if (joined) await engine.insertOne({ ...membership, targetDocumentIds: ['A', 'B'] });
  const ready = await deliver(f, meter, registration, messages, fallback);
  const actual = await views.find({}, majority).project<Row>({ state: 1, revision: 1, sourceProgress: 1 }).toArray();
  const sort = (a: Row, b: Row) => a._id.localeCompare(b._id);
  const rows = expected.map(({ sourceProgress, ...row }) => (Object.keys(sourceProgress).length ? { ...row, sourceProgress } : row));
  assert.deepEqual(actual.sort(sort), rows.sort(sort));
  assert.deepEqual(await engine.find({}, majority).toArray(), joined ? [{ ...membership, targetDocumentIds: members }] : []);
  assert.equal(await f.db.collection('changes').countDocuments({}, majority), 0);
  return { shape, ready, sources: width, paddingBytes, targets: expected.length };
}
