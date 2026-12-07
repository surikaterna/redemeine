import { randomUUID } from 'node:crypto';
import {
  attachGreenfieldViewEdits, type ProjectionChangePatchOperation, type ProjectionChangeTransition, type ProjectionGreenfieldCommitPlan,
  type ProjectionGreenfieldViewWrite, type ProjectionJsonValue, projectionUuidToBase64Url22
} from '@redemeine/projection-runtime-core';
import { BSON, Double, Long, MongoClient } from 'mongodb';
import { recordExactGreenfieldTransition } from '../../projection-runtime-core/src/contracts/greenfieldViewEdits';
import { maxDocumentBytes, valueBytes } from '../src/greenfield/bsonCapacity';
import { prepareMongoViewDelta } from '../src/greenfield/mongoViewDelta';
import { registerNamespaces } from '../src/greenfield/namespaces';
import { binary } from '../src/greenfield/transactions';
import { observeCapacity, ViewCapacityProofs } from '../src/greenfield/viewCapacity';
import { prepareWrites } from '../src/greenfield/writes';

const client = new MongoClient('mongodb://127.0.0.1:27017');
const db = client.db('greenfield_view_modifiers');
const scope = { projectionName: 'sailing', projectionGeneration: 'v1' };
const sourceId = randomUUID();
const key = projectionUuidToBase64Url22(sourceId);
const otherMarker = projectionUuidToBase64Url22(randomUUID());
const ns = registerNamespaces(db, { client, database: db.databaseName, projections: [{
  ...scope, viewCollection: 'views', directOnly: true
}] })(scope);
const expectedVersion = { revision: 1, incarnation: 'first' };
const nextVersion = { ...expectedVersion, revision: 2 };
const _id = 'A';

function seal(write: ProjectionGreenfieldViewWrite, before: unknown, patch: readonly ProjectionChangePatchOperation[], genuine: boolean) {
  const capture: ProjectionChangeTransition = Object.freeze({ eventId: randomUUID(), eventIndex: 0,
    changeType: patch.length ? 'update' : 'noop', patch: Object.freeze(patch) });
  if (genuine) recordExactGreenfieldTransition(capture, before, write.state);
  attachGreenfieldViewEdits(write, before, [capture]);
}

function setup(before: ProjectionJsonValue, after: ProjectionJsonValue, patch: readonly ProjectionChangePatchOperation[], options: {
  inline?: boolean; unproved?: boolean; detached?: boolean; capture?: boolean
} = {}) {
  const { inline = true, unproved, detached, capture = true } = options;
  const row = { _id, state: before, revision: Long.ONE, incarnation: expectedVersion.incarnation,
    retained: new Double(1), sourceProgress: { [key]: Long.ZERO, [otherMarker]: Long.ONE } };
  const raw = Buffer.from(BSON.serialize(row));
  const proof = observeCapacity(ns, expectedVersion, inline ? key : undefined, row, raw, capture);
  const capacity = new ViewCapacityProofs();
  capacity.confirm([proof]);
  const view = { targetDocumentId: _id, expectedVersion, nextVersion, state: after };
  seal(view, detached ? structuredClone(before) : before, patch, !unproved);
  const plan: ProjectionGreenfieldCommitPlan = { ...scope, sourceId, sourceProgressKey: key, applicationId: randomUUID(),
    commitId: randomUUID(), commitSequence: 1, progressPlacement: inline ? 'in_document' : 'own_record', views: [view], members: [] };
  const expected = { ...row, state: after, revision: 2, sourceProgress: {
    ...row.sourceProgress, ...(inline && { [key]: 1 })
  } };
  return { proof, capacity, view, plan, expected };
}

function assertSize(before: ProjectionJsonValue, after: ProjectionJsonValue, patch: readonly ProjectionChangePatchOperation[], operator: string) {
  const { proof, view, plan, expected, capacity } = setup(before, after, patch);
  const metadata = { revision: nextVersion.revision, [`sourceProgress.${key}`]: plan.commitSequence };
  const filter = { _id, ...expectedVersion };
  const fixedBytes = BSON.calculateObjectSize(expected) - valueBytes(after);
  const delta = prepareMongoViewDelta(view, proof, filter, metadata, fixedBytes, binary);
  expect(delta).toBeDefined();
  expect(delta!.documentBytes).toBe(BSON.serialize(expected).length);
  expect(delta!.statementBytes).toBe(BSON.serialize({ q: filter, u: delta!.update, upsert: false, collation: binary }).length);
  expect(delta!.update).toHaveProperty(operator);
  expect(prepareWrites(ns, plan, capacity).updates[0]?.updateOne).toMatchObject({ filter, update: delta!.update, upsert: false });
  return delta!.update;
}

afterAll(async () => client.close());

test('ordinary scalar edit, genuine noop, insertion and removal count only changed operands', () => {
  const before = { nested: { count: 1, text: 'é😀' }, blob: 'é'.repeat(4096) };
  const changed = { ...before, nested: { ...before.nested, count: 2147483648 } };
  expect(assertSize(before, changed, [{ op: 'replace', path: '/nested/count', value: 2147483648 }], '$set')).toEqual({
    $set: { revision: 2, [`sourceProgress.${key}`]: 1, 'state.nested.count': 2147483648 }
  });
  expect(assertSize(before, before, [], '$set')).toEqual({ $set: { revision: 2, [`sourceProgress.${key}`]: 1 } });
  const added = { ...changed, extra: { values: [null, 'Ω'] } };
  assertSize(changed, added, [{ op: 'add', path: '/extra', value: added.extra }], '$set');
  assertSize(added, changed, [{ op: 'remove', path: '/extra' }], '$unset');
});

test('array modifiers count numeric names at decimal boundaries and size collapsed arrays from final state', () => {
  const items = Array.from({ length: 101 }, (_, index) => ({ index, name: `🌊-${index}` }));
  const before = { items };
  for (const index of [0, items.length - 1]) {
    assertSize(before, { items: items.filter((_, i) => i !== index) }, [{ op: 'remove', path: `/items/${index}` }], '$pop');
  }
  assertSize(before, { items: [...items, { name: 'é', index: 0 }] },
    [{ op: 'add', path: '/items/-', value: { name: 'é', index: 0 } }], '$push');
  assertSize(before, { items: [...items.slice(0, 3), ...items.slice(4)] }, [{ op: 'remove', path: '/items/3' }], '$set');
});

test('unsafe and unauthenticated edits retain the authoritative full write', () => {
  const before = { count: 0, 'a.b': 0 };
  const after = { ...before, 'a.b': 1 };
  const cases = [
    setup(before, after, [{ op: 'replace', path: '/a.b', value: 1 }]),
    setup(before, after, [], { unproved: true }),
    setup(before, after, [], { detached: true }),
    setup(before, after, [], { capture: false })
  ];
  for (const { plan, capacity } of cases) expect(prepareWrites(ns, plan, capacity).updates[0]?.updateOne.update.$set.state).toBe(after);
});

test('same-version unknown hint cannot bypass ordinary portable state validation', () => {
  const { plan, capacity } = setup({ count: 0 }, { count: -0 }, [], { unproved: true });
  expect(() => prepareWrites(ns, plan, capacity)).toThrow('Invalid greenfield Mongo view write.');
});

test('oversized dotted bulk statement can fall back to a smaller proved full statement', () => {
  const key = 'f'.repeat(400);
  const keys = Array.from({ length: 64 }, (_, index) => `f${index}`);
  const before = { [key]: Object.fromEntries(keys.map((name) => [name, ''])) };
  const value = 'x'.repeat(Math.floor((maxDocumentBytes - 4096) / keys.length));
  const after = { [key]: Object.fromEntries(keys.map((name) => [name, value])) };
  const patch = keys.map((name) => ({ op: 'replace', path: `/${key}/${name}`, value } as const));
  const { plan, capacity } = setup(before, after, patch, { inline: false });
  expect(prepareWrites(ns, plan, capacity).updates[0]?.updateOne.update.$set.state).toBe(after);
});
