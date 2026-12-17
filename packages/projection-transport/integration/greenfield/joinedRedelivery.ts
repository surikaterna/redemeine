import assert from 'node:assert/strict';
import { createProjection } from '@redemeine/projection';
import { type GreenfieldProjectionService, openGreenfieldProjectionService } from '../../src/greenfield';
import { evidence, generation, type State, viewFixture } from '../joinSeedFixture';
import { awaitEvidence, type Fixture, ORDER, ORDER_SOURCE, wire } from './fixture';
import { commands, durable, snapshot } from './joinedEvidence';
import { type RabbitWire, rabbitAckProxy, rabbitStartup } from './rabbitAckProxy';

const missing = { kind: 'retry_exhausted', reason: 'Join seed is not available.' };
const close = ['20.40', '10.50'];
const assign = (sequence: number) => wire(sequence, 'assign', { to: 'A', amount: 5 });
const depths = (f: Fixture) => Promise.all([f.queue, f.dead].map(async (queue) => (await f.rabbit.checkQueue(queue)).messageCount));

function setup(f: Fixture, proxy: RabbitWire) {
  const Board = { aggregateType: 'Board', pure: { eventProjectors: { opened() {} } } };
  const Order = { aggregateType: 'Order', pure: { eventProjectors: { assign() {} } } };
  let firstCalls = 0;
  let available = false;
  const reads: { at: number; result: number | null }[] = [];
  const first = createProjection('first', (): State => ({ total: 0, effects: [] }))
    .from(Board, {})
    .join(Order, {
      assign(draft, event, context) {
        firstCalls++;
        draft.total++;
        context.subscribeTo(Order, event.aggregateId);
      }
    })
    .joinRight(Order, { assign: () => 'A' })
    .deduplication({ strategy: 'own_record' })
    .build();
  const seeded = viewFixture(async (id) => {
    assert.equal(id, ORDER.aggregateId);
    const seed = available
      ? { state: { booking: { total: 30 } }, provenance: evidence(id, 'projection', { kind: 'throughCommit', streamId: ORDER_SOURCE, commitSequence: 0 }) }
      : null;
    reads.push({ at: performance.now(), result: seed?.state.booking.total ?? null });
    return seed;
  });
  const definitions = [
    { definition: first, generation: 'g1', viewCollection: 'viewsP', projectionChanges: 'first_history' },
    { definition: seeded.definition, generation, viewCollection: 'viewsQ', projectionChanges: 'second_history', joinSeedReaders: [seeded.reader] }
  ] as const;
  return {
    definitions,
    reads,
    original: assign(0),
    enable: () => {
      available = true;
    },
    counts: () => ({ firstCalls, seedReads: reads.length }),
    open: () => openGreenfieldProjectionService({ ...f.options, rabbitUrl: proxy.url, definitions })
  };
}

type Scenario = ReturnType<typeof setup>;

async function partial(f: Fixture, s: Scenario, proxy: RabbitWire) {
  const service = await s.open();
  const begin = performance.now();
  try {
    await service.start();
    await f.deadLetterQueue();
    await f.publish(s.original);
    await awaitEvidence(() => service.paused ?? f.trace.settled[0], 'seed unavailable');
    assert.deepEqual(service.paused, missing);
    assert.equal(s.reads[0]?.result, null);
    assert.deepEqual(f.trace.settled, []);
    assert.deepEqual(proxy.methods, rabbitStartup);
    const state = await snapshot(f, s.definitions, [s.original.id]);
    const observed = {
      pause: service.paused,
      ...s.counts(),
      p: durable(state.p),
      q: durable(state.q),
      commands: commands(f, s.definitions, state, begin, s.reads[0]!.at)
    };
    assert.deepEqual(observed, expectedPartial);
    return { observed, state };
  } finally {
    await service.shutdown();
  }
}

function shutdownTraffic(f: Fixture, proxy: RabbitWire, outgoing: string[]) {
  assert.deepEqual(
    f.trace.drain().map(({ start }) => start.commandName),
    ['endSessions']
  );
  const first = [...rabbitStartup, ...close];
  assert.deepEqual(proxy.methods, outgoing.length ? [...first, ...rabbitStartup, ...outgoing, ...close] : first);
}

async function acknowledged(f: Fixture, s: Scenario, service: GreenfieldProjectionService, proxy: RabbitWire, ids: string[]) {
  const index = ids.length - 1;
  await awaitEvidence(() => service.paused ?? f.trace.settled[index], 'joined settlement');
  assert.equal(service.paused, undefined);
  const { event, timing } = f.trace.settled[index]!;
  const ack = { kind: event.kind, sameId: timing.messageId === ids[index], redelivered: timing.redelivered };
  assert.deepEqual(ack, { kind: 'ack', sameId: true, redelivered: index === 0 });
  const offset = 2 * rabbitStartup.length + close.length;
  await awaitEvidence(() => proxy.methods[offset + index], 'outgoing basic.ack');
  assert.deepEqual(
    proxy.methods.slice(offset),
    ids.map(() => '60.80')
  );
  const state = await snapshot(f, s.definitions, ids);
  const observed = {
    ack,
    ...s.counts(),
    p: durable(state.p),
    q: durable(state.q),
    commands: commands(f, s.definitions, state, timing.received, timing.settlementCall)
  };
  return { state, observed };
}

async function successor(f: Fixture, s: Scenario, proxy: RabbitWire, first: Awaited<ReturnType<typeof partial>>) {
  const service = await s.open();
  try {
    const inherited = service.paused?.kind;
    assert.equal(inherited, missing.kind);
    await assert.rejects(service.start(), /resolve/);
    assert.equal(proxy.connections, 1);
    s.enable();
    await service.resumeDelivery();
    await service.start();
    const recovered = await acknowledged(f, s, service, proxy, [s.original.id]);
    assert.deepEqual(recovered.state.p, first.state.p);
    assert.deepEqual(recovered.observed, expectedRecovery);
    const warm = assign(1);
    assert.notEqual(warm.id, s.original.id);
    await f.publish(warm);
    const next = await acknowledged(f, s, service, proxy, [s.original.id, warm.id]);
    assert.deepEqual(next.state.q.view?.state.effects, ['assign:unseeded', 'view:covered', 'after:30', 'assign:uncovered', 'after:35']);
    for (const key of ['p', 'q'] as const) {
      assert.equal(next.state[key].view?.incarnation, recovered.state[key].view?.incarnation);
      assert.deepEqual(next.state[key].member, recovered.state[key].member);
      assert.deepEqual(next.state[key].history[0], recovered.state[key].history[0]);
    }
    return { inherited, recovered: recovered.observed, warm: next.observed };
  } finally {
    await service.shutdown();
  }
}

export async function joinedRedelivery(f: Fixture) {
  const proxy = await rabbitAckProxy(f.options.rabbitUrl, false);
  try {
    const s = setup(f, proxy);
    const first = await partial(f, s, proxy);
    shutdownTraffic(f, proxy, []);
    await f.mark(false, true);
    assert.deepEqual(f.trace.settled, []);
    const queued = await depths(f);
    assert.deepEqual(queued, [1, 0]);
    const replay = await successor(f, s, proxy, first);
    shutdownTraffic(f, proxy, ['60.80', '60.80']);
    await f.mark(false);
    return {
      partial: first.observed,
      queued,
      ...replay,
      provider: s.reads.map((read) => read.result),
      settlements: f.trace.settled.length,
      outgoing: proxy.methods.filter((method) => method === '60.80'),
      connections: proxy.connections,
      dropped: proxy.dropped,
      depths: await depths(f)
    };
  } finally {
    await proxy.close();
  }
}

const pReads = ['P.member', 'P.read', 'P.cursor'];
const qReads = ['Q.member', 'Q.read', 'Q.cursor'];
const commit = 'commit:majority+j';
const proof = {
  ...ORDER,
  documentId: ORDER.aggregateId,
  from: 'projection',
  seedName: 'OrderProjection',
  seedGeneration: 'producer-g1',
  position: { kind: 'throughCommit', streamId: ORDER_SOURCE, commitSequence: 0 }
};
const p = { revision: 1, total: 1, sequence: 0, members: ['A'], seeds: [], initialization: [], history: [0] };
const q = { ...p, total: 30, seeds: [{ targetDocumentId: 'A', provenance: proof }], initialization: [proof] };
const expectedPartial = {
  pause: missing,
  firstCalls: 1,
  seedReads: 1,
  p,
  q: null,
  commands: { completedBeforeBoundary: true, order: ['epoch', ...pReads, 'P.insert', 'P.engine:2', 'P.history', commit, ...qReads] }
};
const expectedRecovery = {
  ack: { kind: 'ack', sameId: true, redelivered: true },
  firstCalls: 1,
  seedReads: 2,
  p,
  q,
  commands: { completedBeforeBoundary: true, order: ['epoch', ...pReads, ...qReads, ...qReads, 'Q.insert', 'Q.engine:2', 'Q.history', commit] }
};

export function requireJoinedRedeliveryEvidence(observed: unknown) {
  const advanced = { revision: 2, sequence: 1, history: [0, 1] };
  assert.deepEqual(observed, {
    partial: expectedPartial,
    queued: [1, 0],
    inherited: missing.kind,
    recovered: expectedRecovery,
    warm: {
      ack: { kind: 'ack', sameId: true, redelivered: false },
      firstCalls: 2,
      seedReads: 2,
      p: { ...p, ...advanced, total: 2 },
      q: { ...q, ...advanced, total: 35 },
      commands: {
        completedBeforeBoundary: true,
        order: [
          ...pReads,
          'P.guarded:revision,state.total',
          'P.engine:1',
          'P.history',
          commit,
          ...qReads,
          'Q.guarded:revision,state.effects,state.total',
          'Q.engine:1',
          'Q.history',
          commit
        ]
      }
    },
    provider: [null, 30],
    settlements: 2,
    outgoing: ['60.80', '60.80'],
    connections: 2,
    dropped: 0,
    depths: [0, 0]
  });
  return observed;
}
