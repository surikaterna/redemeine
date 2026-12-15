import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { projectionGreenfieldCursorKey, projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import type { GreenfieldProjectionRegistration } from '../../src/greenfield';
import { openGreenfieldProjectionService } from '../../src/greenfield';
import { type Fixture, type Mode, majority, type Row } from '../greenfield/fixture';
import type { ExpectedUpdate } from './execution';
import { indexedBacklog } from './indexed';
import { ingress, type Meter, preload } from './measure';
import { provePair } from './proof';
import { type Direct, fold, initial, partition, workload } from './workload';

export const variants = ['indexed', 'serial', 'window', 'pair', 'parallel', 'chain', 'history', 'separate', 'both'] as const;
export type Variant = (typeof variants)[number];
export function settings(variant: Variant) {
  const mode: Mode = [variant === 'separate' || variant === 'both' ? 'own_record' : 'in_document', variant === 'history' || variant === 'both'];
  const fallback = mode[0] === 'own_record' || mode[1];
  const deliveryWidth = variant === 'window' || variant === 'chain' || fallback ? 2 : 1;
  const definitionWidth = variant === 'parallel' ? 2 : 1;
  const definitions = ['pair', 'parallel', 'chain'].includes(variant) ? 2 : 1;
  return { mode, fallback, deliveryWidth, definitionWidth, definitions } as const;
}

type State = ReturnType<typeof initial>;
type Plan = ReturnType<typeof workload>;
function registration(name: string, [strategy, history]: Mode): GreenfieldProjectionRegistration<State> {
  return {
    generation: 'v1',
    viewCollection: name,
    ...(history && { projectionChanges: 'changes' }),
    definition: {
      name,
      deduplication: { strategy },
      initialState: initial,
      subscriptions: [],
      identity: (event) => event.aggregateId,
      fromStream: {
        aggregate: { aggregateType: 'Order' },
        handlers: {
          'order_line.amended'(state) {
            state.amendments++;
          }
        }
      }
    }
  };
}

async function verify(f: Fixture, plan: Plan, names: string[], [placement, history]: Mode) {
  const inline = placement === 'in_document';
  const rows = fold(plan.lanes).map(({ sourceProgress, ...row }) => (inline && sourceProgress ? { ...row, sourceProgress } : row));
  const sort = (a: Row, b: Row) => a._id.localeCompare(b._id);
  for (const name of names) {
    const actual = await f.db.collection<Row>(name).find({}, majority).project<Row>({ state: 1, revision: 1, sourceProgress: 1 }).toArray();
    assert.deepEqual(actual.sort(sort), rows.sort(sort));
  }
  const scope = { projectionName: 'views', projectionGeneration: 'v1' };
  const cursors = inline
    ? []
    : plan.lanes.map(({ id, sourceId, sequence }) => ({ _id: projectionGreenfieldCursorKey(scope, id, sourceId), kind: 'cursor', sequence }));
  const engine = await f.db.collection<Row>('engine').find({}, majority).toArray();
  assert.deepEqual(engine.sort(sort), cursors.sort(sort));
  const receipts = await f.db.collection<Row>('changes').find({}, majority).toArray();
  assert.equal(receipts.length, history ? plan.commits.length : 0);
  const byId = new Map(receipts.map((row) => [row.commitId, row]));
  if (!history) return;
  for (const [i, commit] of plan.commits.entries()) {
    const receipt = byId.get(commit.id)!;
    assert.equal(receipt.commitSequence, commit.commitSequence);
    assert.equal(receipt.targets.length, 1);
    const [target] = receipt.targets;
    const ordinal = rows.length === 2 ? i + 1 : commit.commitSequence;
    assert.equal(target.targetDocumentId, commit.events[0]!.aggregateId);
    assert.equal(target.revision, ordinal + 1);
    assert.equal(target.previousRevision, ordinal);
    assert.equal(target.transitions.length, 1);
    assert.deepEqual(target.transitions[0].patch, [{ op: 'replace', path: '/amendments', value: ordinal }]);
  }
}

function contextIds(plan: Plan, names: string[], warmup: number) {
  const ids = new Map<string, ExpectedUpdate[]>();
  const shared = plan.lanes.length > 1 && plan.lanes[1]!.id === plan.lanes[0]!.id;
  for (let index = plan.commits.length - 1; index >= warmup; index--) {
    const commit = plan.commits[index]!;
    for (const name of names) {
      const key = `${name}:${commit.events[0]!.aggregateId}`;
      if (!ids.has(key)) ids.set(key, []);
      ids.get(key)!.push({
        id: commit.id,
        marker: `sourceProgress.${projectionUuidToBase64Url22(commit.streamId)}`,
        sequence: commit.commitSequence,
        ordinal: shared ? index + 1 : commit.commitSequence
      });
    }
  }
  return ids;
}

async function green(f: Fixture, plan: Plan, meter: Meter, variant: Variant, proof: boolean) {
  const { mode, definitions, definitionWidth, deliveryWidth, fallback } = settings(variant);
  const names = ['views', 'viewsQ'].slice(0, definitions);
  for (const name of names)
    await f.db.collection<Row>(name).insertMany(fold(plan.lanes).map(({ _id }) => ({ _id, state: initial(_id), revision: 1, incarnation: randomUUID() })));
  const messages = plan.commits.map((commit) => ({ id: commit.id, body: Buffer.from(JSON.stringify(commit)) }));
  let offset = 0;
  const service = await openGreenfieldProjectionService({
    ...f.options,
    ...ingress(meter.credit, deliveryWidth),
    partitionId: partition,
    definitionWidth,
    mongoUri: `${f.options.mongoUri}&appName=matched`,
    definitions: names.map((name) => registration(name, mode)),
    observeMongo: meter.execution.observers(contextIds(plan, names, meter.warmup), meter.fail),
    observeDeliveryTiming(timing) {
      const expected = messages[offset + timing.event.deliveryTag - 1];
      if (!expected || timing.messageId !== expected.id || timing.bodyBytes !== expected.body.length) meter.fail(new Error('Unexpected ACK identity'));
      meter.observe(timing);
    },
    observePause: (pause) => meter.fail(new Error(JSON.stringify(pause))),
    observeRabbitLoss: () => meter.fail(new Error('Rabbit connection lost'))
  });
  try {
    await preload(f, messages.slice(0, meter.warmup));
    if (proof) await provePair(f, service, variant === 'parallel');
    else await service.start();
    await meter.waitWarmup();
    await service.stop();
    offset = meter.warmup;
    await preload(f, messages.slice(offset));
    meter.beginBatch(!fallback);
    await service.start();
    await meter.wait();
    assert.equal(service.paused, undefined);
  } finally {
    await service.shutdown();
  }
  await f.mark(false);
  await verify(f, plan, names, mode);
}

export async function matched(f: Fixture, shape: Direct, variant: Variant, meter: Meter, proof: boolean) {
  assert(!proof || (shape === 'disjoint' && (variant === 'parallel' || variant === 'window')));
  if (meter.indexed) await indexedBacklog(f, meter, shape === 'disjoint', shape);
  const plan = workload(shape, meter.count + meter.warmup);
  if (!meter.indexed) await green(f, plan, meter, variant, proof);
  return {
    shape,
    bodySha256: plan.bodySha256,
    ready: plan.commits.length,
    sources: plan.lanes.length,
    targets: fold(plan.lanes).length - 1,
    warmupReady: meter.warmup,
    measuredReady: meter.count,
    simultaneousServerUpdatesProven: proof
  };
}
