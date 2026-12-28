import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { capacityCases, membershipCapacity } from './capacity';
import {
  ambiguousOverflow,
  bulkStatementBoundary,
  concernOnlyRollback,
  inheritedDecoding,
  overflowRollback,
  retainedFieldsBoundary
} from './capacityBoundaries';
import { directCases } from './direct';
import { directCausalCases } from './directCausal';
import { readProofFailure, replicationFault, retryOriginalUpdate } from './durability';
import { finalizedStateCases } from './finalizedState';
import { placements } from './fixture';
import { inheritedFields } from './inheritedFields';
import { atomicFailure, bindingCases, sailingCases } from './joined';
import { largeFieldOrderReceipts, primitiveNoopReceipts } from './orderReceipts';
import { initialRollbackIdCleanup, partialPauseCleanup } from './topologyCleanup';

const uri = process.env.REDEMEINE_MONGO_URI;
assert(uri, 'REDEMEINE_MONGO_URI must name the real replica set');
const monitored = new MongoClient(uri, { appName: 'redemeine-greenfield-owner', monitorCommands: true, retryWrites: true });
const control = new MongoClient(uri, { appName: 'redemeine-greenfield-control', writeConcern: { w: 'majority', journal: true } });
const database = (name: string) => control.db(`gf_${name}_${randomUUID().slice(0, 8)}`);

try {
  await Promise.all([monitored.connect(), control.connect()]);
  const { version } = await control.db('admin').command({ buildInfo: 1 });
  assert.equal(version, process.env.REDEMEINE_EXPECTED_MONGO_VERSION);
  await retryOriginalUpdate(monitored, database('update_retry'));
  await readProofFailure(monitored, database('read_proof'));
  await initialRollbackIdCleanup(control);
  await partialPauseCleanup(control);
  console.log(`Mongo ${version}: topology clients closed after initial RBID and partial pause failures`);
  for (const delta of [-1, 0, 1]) await retainedFieldsBoundary(monitored, database('retained_bytes'), delta);
  for (const concern of [false, true]) await overflowRollback(monitored, database('overflow_rollback'), concern);
  await concernOnlyRollback(monitored, database('concern_only'));
  console.log(`Mongo ${version}: ordered overflow rollback with and without concern, concern-only retryable`);
  await inheritedDecoding(uri, database('inherited_options'));
  await inheritedFields(monitored);
  console.log(`Mongo ${version}: inherited JSON keys, standalone and hosted history replay against memory`);
  for (const retry of [false, true]) await ambiguousOverflow(monitored, database('overflow_fault'), retry);
  for (const delta of [-1, 0, 1]) await bulkStatementBoundary(monitored, database('bulk_bytes'), delta);
  console.log(`Mongo ${version}: exact retained-document and per-statement BSON size boundaries`);
  await primitiveNoopReceipts(monitored, database('primitive_noop'));
  for (const history of [false, true]) await directCausalCases(monitored, database('direct_causal'), history);
  console.log(`Mongo ${version}: causal direct separate-cursor reads, atomic writes and clean owner handoff`);
  for (const history of [false, true]) await largeFieldOrderReceipts(monitored, database('large_field_order'), history);
  console.log(`Mongo ${version}: primitive noops and two 9 MiB field reorders with history off and on`);
  for (const [placement, history] of placements) {
    await directCases(monitored, database('direct'), placement, history);
    await finalizedStateCases(monitored, database('finalized_state'), placement, history);
    await capacityCases(monitored, database('capacity'), placement, history);
    await membershipCapacity(monitored, database('membership_capacity'), placement, history);
    await sailingCases(monitored, database('sailing'), placement, history, false);
    await sailingCases(monitored, database('changed'), placement, history, true);
    await bindingCases(monitored, database('binding'), placement, history);
    await atomicFailure(monitored, database('atomic'), placement, history);
    console.log(`Mongo ${version} ${placement} history=${history}: direct, BSON capacity, sailing, changed replay, bindings/noop, transaction rollback`);
    await replicationFault(monitored, control, database('late_publish'), placement, history, false);
    console.log(`Mongo ${version} ${placement} history=${history}: unresolved locally-applied operation later majority publishes`);
    await replicationFault(monitored, control, database('repl_rollback'), placement, history, true);
    console.log(`Mongo ${version} ${placement} history=${history}: majority absence and real replication rollback`);
  }
} finally {
  await Promise.all([monitored.close(), control.close()]);
}
