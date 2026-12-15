import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { projectionGreenfieldMemberKey, projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import { BSON } from 'mongodb';
import type { GreenfieldProjectionRegistration } from '../../src/greenfield';
import { type Fixture, majority, ORDER, type Row, SAIL, wireFrom } from '../greenfield/fixture';

function sailing(id: string, size: number) {
  const orders = Array.from({ length: size }, (_, index) => ({
    id: `${id}-Order${index}`,
    booking: { reference: `Booking${index}`, destination: { port: `Port${index % 12}`, terminal: index % 4 } },
    orderLines: Array.from({ length: 4 }, (_, line) => ({
      id: `Line${line}`,
      sku: `Product${index + line}`,
      qty: line + 1,
      cargo: { weightKg: index + 10, refrigerated: line === 2 }
    }))
  }));
  return { id, orders };
}

export const registration: GreenfieldProjectionRegistration<ReturnType<typeof sailing>> = {
  generation: 'v1',
  viewCollection: 'views',
  definition: {
    name: 'views',
    deduplication: { strategy: 'in_document' },
    subscriptions: [],
    initialState: () => {
      throw new Error('Expected preseeded Sailing');
    },
    identity: ({ aggregateId }) => aggregateId,
    fromStream: { aggregate: SAIL, handlers: {} },
    joinStreams: [
      {
        aggregate: ORDER,
        handlers: {
          amended(draft, { payload, aggregateId }) {
            const order = draft.orders[payload.index as number]!;
            assert.equal(order.id, aggregateId);
            const line = order.orderLines[2]!;
            assert.equal(line.qty, payload.before);
            line.qty = payload.after as number;
          }
        }
      }
    ]
  }
};

export function plan(shape: string, size: number, total: number) {
  assert(['hot', 'cold', 'rotating', 'shared'].includes(shape));
  assert(size === 500 || size === 1120);
  const width = shape === 'cold' ? total : shape === 'rotating' ? 8 : shape === 'shared' ? 16 : 1;
  const lanes = Array.from({ length: width }, (_, lane) => {
    const target = `Sailing${shape === 'shared' ? 0 : lane}`;
    const index = shape === 'shared' ? Math.floor(size / 2 + (lane * size) / width) % size : size / 2;
    const binding = { ...ORDER, aggregateId: `${target}-Order${index}` };
    const stream = `00000000-0000-4000-8000-${String(lane + 1).padStart(12, '0')}`;
    const _id = projectionGreenfieldMemberKey({ projectionName: 'views', projectionGeneration: 'v1' }, binding);
    return { target, index, binding, stream, member: { _id, kind: 'members', targetDocumentIds: [target] } };
  });
  const targets = [...new Set(lanes.map(({ target }) => target))];
  const messages = Array.from({ length: total }, (_, i) => {
    const { binding, stream, index } = lanes[i % width]!;
    const sequence = Math.floor(i / width) + 1;
    return wireFrom(binding, stream, sequence, 'amended', { index, before: sequence + 2, after: sequence + 3 });
  });
  return { shape, size, targets, lanes, messages };
}

type Plan = ReturnType<typeof plan>;

export async function seed(f: Fixture, workload: Plan) {
  const views = f.db.collection<Row>('views');
  let seedViewBytes = 0;
  for (const _id of workload.targets) {
    const row = { _id, revision: 1, incarnation: randomUUID(), state: sailing(_id, workload.size) };
    seedViewBytes += BSON.calculateObjectSize(row);
    await views.insertOne(row, { writeConcern: { w: 'majority' } });
  }
  await f.db.collection<Row>('engine').insertMany(
    workload.lanes.map(({ member }) => member),
    { writeConcern: { w: 'majority' } }
  );
  return seedViewBytes;
}

// Derive final quantities and markers from the round-robin schedule, not the handler or event bodies.
function expected(_id: string, { lanes, size, messages }: Plan) {
  const state = sailing(_id, size);
  const sourceProgress: Record<string, number> = {};
  let revision = 1;
  for (const [i, lane] of lanes.entries()) {
    if (lane.target !== _id) continue;
    const visits = Math.ceil((messages.length - i) / lanes.length);
    state.orders[lane.index]!.orderLines[2]!.qty += visits;
    sourceProgress[projectionUuidToBase64Url22(lane.stream)] = visits;
    revision += visits;
  }
  return { _id, state, revision, sourceProgress };
}

export async function verify(f: Fixture, workload: Plan) {
  const views = f.db.collection<Row>('views');
  assert.equal(await views.countDocuments({}, majority), workload.targets.length);
  for (const _id of workload.targets) {
    const actual = await views.findOne({ _id }, { ...majority, projection: { incarnation: 0 } });
    assert.deepEqual(actual, expected(_id, workload));
  }
  const sort = (a: Row, b: Row) => a._id.localeCompare(b._id);
  const engine = await f.db.collection<Row>('engine').find({}, majority).toArray();
  assert.deepEqual(engine.sort(sort), workload.lanes.map(({ member }) => member).sort(sort));
  assert.equal(await f.db.collection('changes').countDocuments({}, majority), 0);
}
