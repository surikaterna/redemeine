import assert from 'node:assert/strict';
import { docker, inspect } from '../projection-runner-image/docker.mjs';
import { checkStopped } from '../projection-runner-image/owner-volume.mjs';
import { until } from '../projection-runner-image/smoke-docker.mjs';
import { exchange, queue, runnerImage } from './pins.mjs';

async function wait(box, label, observe) {
  let value;
  await until(() => (value = observe()), label);
  return value;
}

function events(box) {
  const { failed, events } = box.control('wire');
  assert.equal(failed, false, 'AMQP trace failed');
  return events;
}

async function worker(box, receipt, name) {
  const id = box.worker(receipt, name);
  await wait(box, 'runner readiness', () => {
    assert(inspect('container', id).State.Running, 'Runner exited before ready');
    return (
      docker(
        'exec',
        id,
        'node',
        '-e',
        `
      fetch('http://127.0.0.1:8080/ready', {signal: AbortSignal.timeout(1000)})
        .then(async r => console.log(r.status === 200 && (await r.json()).phase === 'ready'))
        .catch(() => console.log(false));
    `
      ) === 'true'
    );
  });
  box.checkNoDefaultRoute(id);
  return id;
}

async function waitBoundary(box, id, lane) {
  await wait(box, `${lane} initial checkpoint boundary`, () => {
    assert(inspect('container', id).State.Running, 'Stock dispatcher exited before its checkpoint boundary');
    return box.control('positions')[lane];
  });
  box.checkNoDefaultRoute(id);
}

function stop(box, id, role) {
  docker('stop', id);
  if (role === 'worker') {
    checkStopped(runnerImage, box.volume, id);
    box.liveWorker = undefined;
  } else assert.equal(inspect('container', id).State.ExitCode, 0, 'Unclean stock publisher stop');
}

function requirePublication(pub, fixture, lane) {
  assert.deepEqual(
    [pub.exchange, pub.routingKey, pub.mandatory, pub.messageId, pub.collection, pub.partitionId, pub.streamId, pub.tenant, pub.deliveryMode, pub.contentType],
    [exchange, '', true, fixture.id, 'commits', 'master', fixture.streamId, lane, 2, 'application/json']
  );
}

function traces(box) {
  return box.control('commands');
}

function delta(box, before) {
  const rows = traces(box);
  assert.deepEqual(rows.slice(0, before.length), before, 'Trace was lost or shifted');
  return rows.slice(before.length);
}

function disposition(wire, delivery) {
  return wire.find(
    (event) =>
      event.kind === 'worker' &&
      event.connection === delivery.connection &&
      event.channel === delivery.channel &&
      event.direction === 'up' &&
      event.method === 'ack' &&
      event.deliveryTag === delivery.deliveryTag &&
      !event.multiple
  );
}

function confirmation(wire, publication) {
  return wire.find(
    (event, index) =>
      index > wire.indexOf(publication) &&
      event.kind === 'stock' &&
      event.connection === publication.connection &&
      event.channel === publication.channel &&
      event.direction === 'down' &&
      event.method === 'ack' &&
      (event.deliveryTag === publication.publishSequence || (event.multiple && event.deliveryTag >= publication.publishSequence))
  );
}

async function positive(box, step, dropped = false) {
  const before = traces(box);
  const fixture = box.control('append', step);
  const captured = await wait(box, 'headers binding copy', () => box.control('capture', fixture.id));
  assert.deepEqual(captured.body, fixture.commit, 'Stock notification did not preserve the persisted row');
  const result = await wait(box, 'consumer AMQP ack', () => {
    const wire = events(box);
    const pub = wire.find((e) => e.method === 'publish' && e.messageId === fixture.id);
    const confirm = pub && confirmation(wire, pub);
    const delivery = wire.find((e) => e.method === 'deliver' && e.messageId === fixture.id);
    const ack = delivery && disposition(wire, delivery);
    return pub && ack && confirm && { pub, confirm, delivery, ack };
  });
  requirePublication(result.pub, fixture, 'positive');
  assert.equal(result.ack.dropped, dropped);
  assert.equal(result.delivery.redelivered, false);
  assert.equal(result.pub.sha256, captured.sha256);
  assert.equal(result.delivery.sha256, captured.sha256);
  const checkpoint = await wait(box, 'producer durable checkpoint advance', () => {
    const position = box.control('positions').positive;
    return position?.token === fixture.token ? position : null;
  });
  return { id: fixture.id, sequence: fixture.sequence, events: fixture.events, checkpoint, ...result, commands: delta(box, before) };
}

const directBudget = ['views.sailing_manifests.find', 'views.sailing_manifests.update'];
const joinedBudget = ['views.engine.find', ...directBudget, 'views.engine.update', 'commitTransaction'];
const orderBudget = ['views.order_summaries.find', 'views.order_summaries.update'];

async function redelivery(box, run, first, warm, saved) {
  const before = traces(box);
  stop(box, first, 'worker');
  assert.deepEqual(box.control('queues', 'positive')[queue], { messageCount: 1, consumerCount: 0 });
  const successor = await run('successor');
  const replay = await wait(box, 'same commit acked on broker redelivery', () => {
    const wire = events(box);
    const delivery = wire.find((e) => e.method === 'deliver' && e.messageId === warm.id && e.redelivered);
    const ack = delivery && disposition(wire, delivery);
    return ack && { delivery, ack };
  });
  assert.notEqual(replay.delivery.connection, warm.delivery.connection);
  assert.equal(replay.delivery.sha256, warm.delivery.sha256);
  assert.equal(replay.ack.dropped, false);
  assert.deepEqual(box.control('projection', 'warm'), saved);
  const commands = delta(box, before);
  assert(!commands.some((entry) => /\.(update|insert|delete|bulkWrite)$/u.test(entry) || entry === 'commitTransaction'));
  await expectEmpty(box, 'positive', 1);
  stop(box, successor, 'worker');
  return { ...replay, commands };
}

async function expectEmpty(box, lane, consumers) {
  await wait(box, `${lane} queues empty`, () => {
    const rows = box.control('queues', lane);
    const empty = Object.entries(rows).every(([name, counts]) => counts.messageCount === 0 && counts.consumerCount === (name === queue ? consumers : 0));
    return empty && box.settled(lane);
  });
}

async function negative(box, publisher) {
  const id = box.publisher(publisher, 'negative');
  await waitBoundary(box, id, 'negative');
  const before = box.control('positions').negative;
  const fixture = box.control('append', 'negative');
  const result = await wait(box, 'stock mandatory Basic.Return', () => {
    const wire = events(box);
    const pub = wire.find((e) => e.method === 'publish' && e.messageId === fixture.id);
    const returned = wire.find((e) => e.method === 'returned' && e.messageId === fixture.id);
    const confirm = pub && confirmation(wire, pub);
    return pub && returned && confirm && { pub, returned, confirm };
  });
  requirePublication(result.pub, fixture, 'negative');
  assert.equal(result.returned.replyCode, 312);
  assert.equal(result.returned.sha256, result.pub.sha256);
  const during = box.control('positions').negative;
  assert.deepEqual(during, before);
  stop(box, id, 'stock');
  const after = box.control('positions').negative;
  assert.deepEqual(after, before);
  await expectEmpty(box, 'negative', 0);
  await expectEmpty(box, 'positive', 0);
  assert(!events(box).some((e) => e.kind === 'worker' && e.messageId === fixture.id));
  return { ...result, checkpointBefore: before, checkpointWhileReturning: during, checkpointAfter: after, noWorkerDelivery: true };
}

export async function scenarios(box, runner, publisher, evidence, step) {
  const run = (name) => worker(box, runner, name);
  step('positive runner and stock publisher startup');
  const first = await run('first');
  const stock = box.publisher(publisher, 'positive');
  await waitBoundary(box, stock, 'positive');
  step('cold Sailing A');
  const cold = (evidence.cold = await positive(box, 'A'));
  step('seed Sailing B');
  const seed = (evidence.seed = await positive(box, 'B'));
  step('seed Sailing C');
  const seedC = (evidence.seedC = await positive(box, 'C'));
  step('direct Sailing C and command budget');
  const direct = (evidence.direct = await positive(box, 'direct'));
  assert.deepEqual(direct.commands, directBudget);
  evidence.directState = box.control('projection', 'direct');
  step('multi-event Order and initial membership');
  const initial = (evidence.initial = await positive(box, 'initial'));
  evidence.initialState = box.control('projection', 'initial');
  step('warm Order and Sailing join with lost ACK');
  assert.equal(box.control('arm').armed, true);
  const warm = (evidence.warm = await positive(box, 'warm', true));
  assert.deepEqual(warm.commands, [...orderBudget, ...joinedBudget]);
  evidence.budgets = {
    directSailing: direct.commands.length,
    directOrder: warm.commands.slice(0, orderBudget.length).length,
    joinedSailing: warm.commands.slice(orderBudget.length).length
  };
  const saved = (evidence.saved = box.control('projection', 'warm'));
  step('clean handoff and actual broker redelivery');
  evidence.replay = await redelivery(box, run, first, warm, saved);
  stop(box, stock, 'stock');
  step('unroutable stock publish and checkpoint invariance');
  evidence.unroutable = await negative(box, publisher);
  assert.deepEqual(box.control('projection', 'warm'), saved);
  const wire = events(box);
  const expected = [cold.id, seed.id, seedC.id, direct.id, initial.id, warm.id];
  assert.deepEqual(
    wire.filter((e) => e.method === 'publish' && e.tenant === 'positive').map(({ messageId }) => messageId),
    expected
  );
  assert.deepEqual(
    wire.filter((e) => e.kind === 'worker' && e.method === 'deliver').map(({ messageId }) => messageId),
    [...expected, warm.id]
  );
  const settlements = wire.filter((e) => e.kind === 'worker' && ['ack', 'nack'].includes(e.method) && e.direction === 'up');
  assert.deepEqual(
    settlements.map(({ method, dropped }) => [method, dropped]),
    [
      ['ack', false],
      ['ack', false],
      ['ack', false],
      ['ack', false],
      ['ack', false],
      ['ack', true],
      ['ack', false]
    ]
  );
  traces(box);
  evidence.sourceReads = [0, 0];
}

export async function infrastructure(box, runner) {
  const first = await worker(box, runner, 'first');
  await expectEmpty(box, 'positive', 1);
  const fixture = box.control('append', 'initial');
  await expectEmpty(box, 'positive', 1);
  await expectEmpty(box, 'negative', 0);
  const baseline = traces(box);
  assert(!events(box).some((event) => ['publish', 'deliver', 'ack'].includes(event.method)));
  stop(box, first, 'worker');
  return {
    fixture: { id: fixture.id, events: fixture.events },
    idleRunnerCommands: baseline,
    cleanStop: true,
    stockPublications: 0
  };
}
