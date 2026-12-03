import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { BSON } from 'mongodb';
import { markerId, persist, RejectedWrite, techniques, updateFor } from './write.mjs';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const cursor = (row, sequence) => ({ _id: markerId(row._id), kind: 'cursor', sequence });
const byId = (_id) => ({ _id });

export async function readback({ views, engine }, id, memberId) {
  const view = await views.findOne(byId(id), { raw: true });
  const marker = await engine.findOne(byId(markerId(id)), { raw: true });
  const routing = await engine.findOne(byId(memberId), { raw: true });
  return { view, marker, routing };
}

export async function restore({ views, engine, session }, row, sequence) {
  const options = { session, upsert: true };
  const marker = cursor(row, sequence);
  const replaced = await views.replaceOne(byId(row._id), row, options);
  assert.equal(replaced.matchedCount, 1);
  await engine.replaceOne(byId(marker._id), marker, options);
}

export async function auditCorpus(context) {
  const evidence = {};
  for (const collection of [context.views, context.engine]) {
    const digest = createHash('sha256');
    // The test cursor records are audited separately; only these may be added.
    const filter = collection === context.engine ? { _id: { $not: /^progress-/ } } : {};
    let rows = 0;
    for await (const raw of collection.find(filter, { raw: true, batchSize: 64 }).sort({ _id: 1 }).hint('_id_')) {
      digest.update(raw);
      rows++;
    }
    evidence[collection.collectionName] = { rows, sha256: digest.digest('hex') };
  }
  return evidence;
}

async function rejected(context, independent, row, event, update, reason) {
  const read = () => readback(independent, row._id, event.request.members[0]);
  const before = await read();
  await assert.rejects(persist(context, row, event, update), (error) => error instanceof RejectedWrite && error.message === reason);
  const after = await read();
  assert.deepEqual(after, before);
  return sha256(after.view);
}

async function control(context, independent, method, original, event, position) {
  const row = BSON.deserialize(BSON.serialize(original));
  const line = row.state.orders[position.orderIndex].lineItems[position.lineIndex];
  line.quantity = event.quantity;
  const update = updateFor(method, row, { ...position, line });
  await restore(context, original, event.sequence - 1);
  await persist(context, row, event, update);
  const duplicateOldRead = await rejected(context, independent, row, event, update, 'view CAS');
  const fresh = BSON.deserialize((await readback(independent, row._id, event.request.members[0])).view);
  const freshLine = fresh.state.orders[position.orderIndex].lineItems[position.lineIndex];
  freshLine.quantity++;
  const duplicate = updateFor(method, fresh, { ...position, line: freshLine });
  const duplicateFreshRead = await rejected(context, independent, fresh, event, duplicate, 'cursor CAS');
  assert.equal(duplicateOldRead, duplicateFreshRead);
  const reordered = fresh.state.orders;
  const i = position.orderIndex;
  [reordered[i], reordered[i + 1]] = [reordered[i + 1], reordered[i]];
  assert.notEqual(reordered[i].orderId, event.orderId);
  await restore(context, fresh, event.sequence - 1);
  const reorderedRevision = await rejected(context, independent, row, event, update, 'view CAS');
  await restore(context, { ...original, incarnation: 'recreated' }, event.sequence - 1);
  const differentIncarnation = await rejected(context, independent, row, event, update, 'view CAS');
  return { duplicateOldRead, duplicateFreshRead, reorderedRevision, differentIncarnation };
}

export async function controls(context, independent, original, event, position) {
  const results = {};
  for (const method of techniques) results[method] = await control(context, independent, method, original, event, position);
  assert.deepEqual(results.full, results.field);
  await restore(context, original, event.sequence - 1);
  return results;
}

export function containerStats(name) {
  const pid = execFileSync('docker', ['inspect', '-f', '{{.State.Pid}}', name], { encoding: 'utf8' }).trim();
  try {
    const path = readFileSync(`/proc/${pid}/cgroup`, 'utf8').match(/^0::(\/.+)$/m)?.[1];
    if (!path) throw new Error('No cgroup v2 path');
    const dir = `/sys/fs/cgroup${path}`;
    const stats = () => {
      const cpu = readFileSync(`${dir}/cpu.stat`, 'utf8');
      return {
        cpuUsec: Number(cpu.match(/^usage_usec (\d+)/m)[1]),
        throttledUsec: Number(cpu.match(/^throttled_usec (\d+)/m)[1]),
        memoryBytes: Number(readFileSync(`${dir}/memory.current`, 'utf8'))
      };
    };
    stats();
    return stats;
  } catch (error) {
    console.error(`Host cgroup sampling unavailable for ${name}: ${error.message}`);
    return () => null;
  }
}
