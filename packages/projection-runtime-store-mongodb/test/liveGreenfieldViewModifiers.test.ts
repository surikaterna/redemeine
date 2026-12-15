import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  attachGreenfieldViewEdits,
  type ProjectionChangePatchOperation,
  type ProjectionChangeTransition,
  type ProjectionGreenfieldCommitPlan,
  type ProjectionGreenfieldSnapshotRequest,
  type ProjectionJsonValue,
  projectionGreenfieldHistoryKey,
  projectionUuidToBase64Url22,
  requestGreenfieldViewEdits
} from '@redemeine/projection-runtime-core';
import { BSON, type Document, MongoClient } from 'mongodb';
import { recordExactGreenfieldTransition } from '../../projection-runtime-core/src/contracts/greenfieldViewEdits';
import { durable, fixture, order, orderSource, type Placement, placements, requireTrace, scope } from '../integration/greenfield/fixture';
import { maxDocumentBytes } from '../src/greenfield/bsonCapacity';

const uri = process.env.REDEMEINE_GREENFIELD_MODIFIER_URI;
const live = uri ? describe : describe.skip;
const _id = order.aggregateId;
const incarnation = randomUUID();
const sourceProgressKey = projectionUuidToBase64Url22(orderSource);
const otherMarker = projectionUuidToBase64Url22(randomUUID());
type Fixture = ReturnType<typeof fixture>;
type Edit = {
  apply(before: ProjectionJsonValue): ProjectionJsonValue;
  patch: readonly ProjectionChangePatchOperation[];
  shape: string;
};

function row(state: ProjectionJsonValue) {
  return { _id, state, revision: 1, incarnation, sourceProgress: { [otherMarker]: 47 } };
}

function trace(placement: Placement, history: boolean, mutate = true) {
  const inline = placement === 'in_document';
  return [
    'find:views',
    ...(!inline ? ['find:engine', 'commitTransaction:admin'] : []),
    ...(mutate
      ? [
          'update:views',
          ...(!inline ? ['update:engine'] : []),
          ...(history ? ['insert:changes'] : []),
          ...(!inline || history ? ['commitTransaction:admin'] : [])
        ]
      : [])
  ];
}

function statement(f: Fixture): Document {
  return f.commands.find((command) => command.commandName === 'update')!.command.updates[0];
}

function turn(sequence: number, patch: readonly ProjectionChangePatchOperation[]) {
  return {
    applicationId: randomUUID(),
    commitId: randomUUID(),
    commitSequence: sequence,
    transition: Object.freeze({
      eventId: randomUUID(),
      eventIndex: 0,
      changeType: patch.length ? 'update' : 'noop',
      patch: Object.freeze(patch)
    } as const satisfies ProjectionChangeTransition)
  };
}

// Test the real adapter with its private proof issuer substituted. This is not a
// qualification of the reducer's capture call-site.
async function prepare(
  f: Fixture,
  placement: Placement,
  history: boolean,
  native: boolean,
  identity: ReturnType<typeof turn>,
  edit: Edit
): Promise<ProjectionGreenfieldCommitPlan> {
  const request: ProjectionGreenfieldSnapshotRequest = {
    ...scope,
    sourceId: orderSource,
    progressPlacement: placement,
    targetDocumentIds: [_id],
    routedMemberships: []
  };
  if (native) requestGreenfieldViewEdits(request);
  return f.store.loadProjectionSourceCommitSnapshot(request, async ({ targets }) => {
    const before = targets.get(_id)!;
    expect(Object.isFrozen(before.state)).toBe(native);
    const state = edit.apply(before.state);
    const view = {
      targetDocumentId: _id,
      state,
      expectedVersion: before.version,
      nextVersion: {
        revision: before.version.revision + 1,
        incarnation: before.version.incarnation
      }
    };
    const { transition, ...commit } = identity;
    if (native) {
      recordExactGreenfieldTransition(transition, before.state, state);
      attachGreenfieldViewEdits(view, before.state, [transition]);
    }
    return {
      ...scope,
      ...commit,
      sourceId: orderSource,
      sourceProgressKey,
      progressPlacement: placement,
      views: [view],
      members: [],
      ...(history && {
        history: {
          ...scope,
          ...commit,
          sourceId: orderSource,
          kind: 'changes',
          collection: 'changes',
          _id: projectionGreenfieldHistoryKey(scope, orderSource, commit.commitId, commit.applicationId),
          targets: [{ targetDocumentId: _id, previousRevision: before.version.revision, revision: view.nextVersion.revision, transitions: [transition] }]
        }
      })
    };
  });
}

const noop: Edit = { apply: (before) => before, patch: [], shape: 'metadata' };

function setLine(line: string | number): Edit {
  return {
    shape: 'state.nested.line',
    patch: [{ op: 'replace', path: '/nested/line', value: line }],
    apply: (state) => ({ ...(state as Document), nested: { ...(state as Document).nested, line } })
  };
}

function arrayEdit(op: 'add' | 'remove', index: number, shape: string): Edit {
  return {
    shape,
    patch: [op === 'add' ? { op, path: `/items/${index}`, value: '🌊' } : { op, path: `/items/${index}` }],
    apply: (state) => {
      const { items, ...rest } = state as Document;
      const updated: ProjectionJsonValue[] = [...items];
      if (op === 'add') updated.splice(index, 0, '🌊');
      else updated.splice(index, 1);
      return { ...rest, items: updated };
    }
  };
}

function makeFixture(client: MongoClient, placement: Placement, history: boolean) {
  return fixture(client, client.db(`gf_view_delta_${randomUUID().replaceAll('-', '')}`), placement, history, true, 30_000);
}

function assertUpdate(u: Document, edit: Edit, state: unknown, placement: Placement, native: boolean) {
  if (!native || edit.shape === 'full') expect(u.$set.state).toEqual(state);
  else {
    expect(Object.hasOwn(u.$set, 'state')).toBe(false);
    if (edit.shape === 'metadata') expect(Object.keys(u.$set)).toHaveLength(placement === 'in_document' ? 2 : 1);
    else if (edit.shape.startsWith('$')) expect(u[edit.shape]).toHaveProperty(['state.items']);
    else expect(u.$set).toHaveProperty([edit.shape]);
  }
}

async function assertPair(native: Fixture, full: Fixture, placement: Placement, history: boolean, identity: ReturnType<typeof turn>, edit: Edit) {
  for (const [f, useDelta] of [
    [native, true],
    [full, false]
  ] as const) {
    f.commands.length = 0;
    const plan = await prepare(f, placement, history, useDelta, identity, edit);
    expect((await f.store.commitProjectionSourceCommit(plan)).status).toBe('committed');
    requireTrace(f.commands, trace(placement, history));
    const { q, u, upsert } = statement(f);
    expect(q).toEqual({ _id, revision: plan.views[0]!.expectedVersion!.revision, incarnation });
    expect(upsert).toBe(false);
    assertUpdate(u, edit, plan.views[0]!.state, placement, useDelta);
  }
  const raw = (f: Fixture) => f.views.findOne<Buffer>({ _id }, { ...durable, raw: true });
  expect(await raw(native)).toEqual(await raw(full));
  expect(await native.marker(_id)).toBe(identity.commitSequence);
  if (history) {
    const id = projectionGreenfieldHistoryKey(scope, orderSource, identity.commitId, identity.applicationId);
    expect(await native.changes.findOne({ _id: id })).toEqual(await full.changes.findOne({ _id: id }));
  }
}

live('real MongoDB greenfield modifier adapter', () => {
  const client = new MongoClient(uri ?? 'mongodb://127.0.0.1:27017', { monitorCommands: true });
  beforeAll(async () => {
    const { version } = await client.db('admin').command({ buildInfo: 1 });
    expect(version).toBe(process.env.REDEMEINE_EXPECTED_MONGO_VERSION);
  }, 30_000);
  afterAll(async () => client.close());

  it.each(placements)(
    'matches raw BSON, receipt, marker and CAS trace (%s, history=%s)',
    async (placement, history) => {
      const native = makeFixture(client, placement, history);
      const full = makeFixture(client, placement, history);
      try {
        const seed = row({ nested: { line: 0, 'a.b': 0 }, items: Array.from({ length: 100 }, (_, index) => index) });
        await Promise.all([native.views.insertOne(seed), full.views.insertOne(seed)]);
        const unsafe: Edit = {
          shape: 'full',
          patch: [{ op: 'replace', path: '/nested/a.b', value: 7 }],
          apply: (state) => ({ ...(state as Document), nested: { ...(state as Document).nested, 'a.b': 7 } })
        };
        const edits = [
          setLine('é🌊'),
          noop,
          arrayEdit('add', 100, '$push'),
          arrayEdit('remove', 0, '$pop'),
          arrayEdit('remove', 10, 'state.items'),
          arrayEdit('remove', 98, '$pop'),
          unsafe
        ];
        for (const [index, edit] of edits.entries()) await assertPair(native, full, placement, history, turn(index, edit.patch), edit);
        const plan = await prepare(native, placement, history, true, turn(99, noop.patch), noop);
        await native.views.updateOne({ _id }, { $set: { incarnation: randomUUID() } });
        expect((await native.store.commitProjectionSourceCommit(plan)).status).toBe('retryable');
        expect(await native.marker(_id)).toBe(edits.length - 1);
      } finally {
        await Promise.all([native.close(), full.close()]);
      }
    },
    30_000
  );

  it.each([-1, 0, 1])(
    'lets Mongo enforce stored BSON capacity at 16 MiB plus %i',
    async (extra) => {
      const f = makeFixture(client, 'in_document', false);
      try {
        const edit = setLine('é🌊');
        const next = { ...row({ nested: { line: 'é🌊' }, blob: '' }), revision: 2, sourceProgress: { [otherMarker]: 47, [sourceProgressKey]: 1 } };
        const blob = 'x'.repeat(maxDocumentBytes + extra - BSON.calculateObjectSize(next));
        await f.views.insertOne(row({ nested: { line: '' }, blob }));
        f.commands.length = 0;
        const plan = await prepare(f, 'in_document', false, true, turn(1, edit.patch), edit);
        const result = await f.store.commitProjectionSourceCommit(plan);
        expect(result.status).toBe(extra <= 0 ? 'committed' : 'unresolved');
        requireTrace(f.commands, trace('in_document', false));
        expect(statement(f).u.$set['state.nested.line']).toBe('é🌊');
        if (extra <= 0) {
          expect((await f.views.findOne<Buffer>({ _id }, { ...durable, raw: true }))!.length).toBe(maxDocumentBytes + extra);
        } else {
          expect(await f.marker(_id)).toBeUndefined();
          expect(await f.store.resolvePendingCommit()).toEqual(result);
          await expect(f.store.close()).rejects.toThrow();
        }
      } finally {
        if (extra > 0) f.stopTracing();
        else await f.close();
      }
    },
    30_000
  );

  it('measures a paired scalar turn against a forced full write (not a release gate)', async () => {
    const results = [];
    for (const native of [true, false]) {
      const f = makeFixture(client, 'in_document', false);
      try {
        await f.views.insertOne(row({ nested: { line: 0 }, blob: 'é'.repeat(512 * 1024) }));
        const samples = [];
        for (let seq = 0; seq < 15; seq++) {
          f.commands.length = 0;
          const edit = setLine(seq + 1);
          const start = performance.now();
          const plan = await prepare(f, 'in_document', false, native, turn(seq, edit.patch), edit);
          expect((await f.store.commitProjectionSourceCommit(plan)).status).toBe('committed');
          if (seq >= 3) samples.push(performance.now() - start);
        }
        requireTrace(f.commands, trace('in_document', false));
        results.push({ native, medianMs: samples.sort((a, b) => a - b)[samples.length / 2], statementBytes: BSON.calculateObjectSize(statement(f)) });
      } finally {
        await f.close();
      }
    }
    expect(results[0]!.statementBytes).toBeLessThan(results[1]!.statementBytes);
    console.log(JSON.stringify({ modifierMeasurement: results }));
  }, 60_000);
});
