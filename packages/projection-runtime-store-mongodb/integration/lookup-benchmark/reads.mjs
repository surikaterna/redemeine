import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { BSON } from 'mongodb';

const collation = { locale: 'simple' };
const batchSize = 8;
const filter = (ids) => ({ _id: ids.length === 1 ? ids[0] : { $in: ids } });

function find(collection, ids, session, raw = false) {
  const bounds = ids.length === 1 ? { limit: 1, singleBatch: true } : { batchSize };
  return collection.find(filter(ids), { session, collation, raw, ...bounds });
}

function view(raw) {
  return { raw, row: BSON.deserialize(raw, { bsonRegExp: true }) };
}

async function twoFind({ engine, views, session }, request) {
  const members = request.members.length ? await find(engine, [...new Set(request.members)], session).toArray() : [];
  const ids = [...new Set([...request.candidates, ...members.flatMap((m) => m.targetDocumentIds)])];
  const rows = ids.length ? (await find(views, ids, session, true).toArray()).map(view) : [];
  return { members, ids, rows };
}

function pipeline({ engine, views }, { members, candidates }) {
  return [
    { $documents: { $literal: [{ memberKeys: members, candidates }] } },
    { $lookup: { from: engine.collectionName, localField: 'memberKeys', foreignField: '_id', as: 'members' } },
    { $set: { ids: { $setUnion: ['$candidates', { $reduce: { input: '$members', initialValue: [], in: { $setUnion: ['$$value', '$$this.targetDocumentIds'] } } }] } } },
    { $project: { _id: 0, ids: 1, members: 1 } },
    { $unwind: { path: '$ids', includeArrayIndex: 'i', preserveNullAndEmptyArrays: true } },
    { $lookup: { from: views.collectionName, localField: 'ids', foreignField: '_id', as: 'matchedViews' } },
    // At most one match per unwound target, because _id is unique.
    { $project: { id: '$ids', view: { $arrayElemAt: ['$matchedViews', 0] }, members: { $cond: [{ $in: ['$i', [0, null]] }, '$members', '$$REMOVE'] } } }
  ];
}

function aggregate(context, request) {
  return context.db.aggregate(pipeline(context, request), { session: context.session, collation, raw: true, batchSize, allowDiskUse: false });
}

function unpack(raw) {
  const embedded = BSON.onDemand.parseToElements(raw).find(([, from, length]) => raw.toString('utf8', from, from + length) === 'view');
  if (!embedded) return BSON.deserialize(raw);
  const [, from, , start, length] = embedded;
  assert.equal(embedded[0], BSON.BSONType.object);
  // The decoder only needs the routing envelope; extract the original view BSON without re-encoding it.
  const envelope = Buffer.concat([raw.subarray(0, from - 1), raw.subarray(start + length)]);
  envelope.writeInt32LE(envelope.length);
  return { ...BSON.deserialize(envelope), view: view(raw.subarray(start, start + length)) };
}

async function lookup(context, request) {
  const rows = (await aggregate(context, request).toArray()).map(unpack);
  const membershipEnvelopes = rows.filter((row) => row.members !== undefined);
  assert.equal(membershipEnvelopes.length, 1);
  return {
    members: membershipEnvelopes[0].members,
    ids: rows.flatMap(({ id }) => (id === undefined ? [] : [id])),
    rows: rows.flatMap(({ view: row }) => (row === undefined ? [] : [row]))
  };
}

export const methods = { twoFind, lookup };

export function digest(request, { members, ids, rows }) {
  assert.equal(rows.length, request.existing);
  assert.equal(ids.length, request.routed);
  assert.equal(ids.length, new Set(ids).size);
  const expected = [...new Set([...request.candidates, ...members.flatMap((m) => m.targetDocumentIds)])].sort();
  assert.deepEqual([...ids].sort(), expected);
  const sha = createHash('sha256').update(BSON.serialize({ members: [...members].sort(byId), ids: expected }));
  let bytes = 0;
  for (const { row, raw } of [...rows].sort((a, b) => byId(a.row, b.row))) {
    assert(ids.includes(row._id));
    sha.update(raw);
    bytes += raw.length;
  }
  return { sha256: sha.digest('hex'), fullViewBsonBytes: bytes };
}

function byId(a, b) {
  return a._id.localeCompare(b._id);
}

function stageNames(node, names = new Set()) {
  if (!node || typeof node !== 'object') return names;
  if (typeof node.stage === 'string') names.add(node.stage);
  for (const child of Object.values(node)) stageNames(child, names);
  return names;
}

function cursorStats({ executionStats: s, queryPlanner: p }) {
  return {
    nReturned: Number(s.nReturned),
    totalDocsExamined: Number(s.totalDocsExamined),
    totalKeysExamined: Number(s.totalKeysExamined),
    plan: [...stageNames(p.winningPlan)]
  };
}

export async function explainFinds(context, request) {
  const baseline = await twoFind(context, request);
  const finds = {};
  const { engine, views, session } = context;
  if (request.members.length) finds.members = cursorStats(await find(engine, request.members, session).explain('executionStats'));
  if (baseline.ids.length) finds.views = cursorStats(await find(views, baseline.ids, session).explain('executionStats'));
  return finds;
}

export async function explain(context, request) {
  const finds = await explainFinds(context, request);
  const { engine, views, session } = context;
  const agg = await context.db.command({
    explain: { aggregate: 1, pipeline: pipeline(context, request), cursor: { batchSize }, collation, allowDiskUse: false },
    verbosity: 'executionStats'
  }, { session });
  const stages = agg.stages.map((s) => {
    if (s.$cursor) return { cursor: cursorStats(s.$cursor) };
    if (!s.$lookup) return { stage: Object.keys(s)[0] };
    return {
      foreign: s.$lookup.from,
      nReturned: Number(s.nReturned),
      totalDocsExamined: Number(s.totalDocsExamined),
      totalKeysExamined: Number(s.totalKeysExamined),
      collectionScans: Number(s.collectionScans),
      indexesUsed: s.indexesUsed,
      spills: s.spills === undefined ? null : Number(s.spills)
    };
  });
  const joins = stages.filter((s) => s.foreign);
  assert.deepEqual(joins.map((stage) => stage.foreign), [engine.collectionName, views.collectionName]);
  assert.equal(joins[0].totalDocsExamined, finds.members?.nReturned ?? 0);
  assert.equal(joins[1].totalDocsExamined, request.existing);
  for (const stage of joins) {
    assert.equal(stage.collectionScans, 0);
    if (stage.totalDocsExamined) assert(stage.indexesUsed.includes('_id_'));
  }
  return { finds, stages };
}
