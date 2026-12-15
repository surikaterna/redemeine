import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { BSON, MongoClient } from 'mongodb';
import { fixture, loadAdapter, oracle, scope, sourceId, targetId, turn } from './modifierMatrixAdapters.mjs';
import { cases } from './modifierMatrixCases.mjs';

const uri = process.env.REDEMEINE_MONGO_URI;
assert(uri, 'Use an isolated, real Mongo replica set.');
const client = new MongoClient(uri, { monitorCommands: true, retryWrites: true, writeConcern: { w: 'majority', journal: true } });
const legacyRoot = process.env.REDEMEINE_MATRIX_LEGACY;
const candidateRoot = process.env.REDEMEINE_MATRIX_CANDIDATE;
assert(legacyRoot && candidateRoot, 'Set absolute paths to built #175 and candidate trees.');
const [legacy, candidate] = await Promise.all([loadAdapter(legacyRoot, true), loadAdapter(candidateRoot, false)]);
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const read = { readConcern: { level: 'majority' }, readPreference: 'primary' };

function stateOperands(update) {
  return Object.entries(update).flatMap(([op, edits]) =>
    Object.entries(edits)
      .filter(([path]) => path === 'state' || path.startsWith('state.'))
      .map(([path, value]) => ({
        op,
        path,
        valueBytes: BSON.calculateObjectSize({ v: value }) - 8,
        ...(op === '$pop' && { direction: value })
      }))
  );
}

function commandProbe(db, trace, viewWrites) {
  return ({ databaseName, commandName, command }) => {
    if (databaseName !== db.databaseName && !(databaseName === 'admin' && commandName.includes('Transaction'))) return;
    trace.push(`${commandName}:${command[commandName] === 1 ? databaseName : command[commandName]}`);
    if (commandName !== 'update' || command.update !== 'views') return;
    for (const statement of command.updates) {
      const operands = stateOperands(statement.u);
      const kind = operands.some(({ path }) => path === 'state') ? 'full' : operands.length ? 'modifier' : 'metadata';
      viewWrites.push({ kind, operands, statementBytes: BSON.calculateObjectSize(statement), q: statement.q, upsert: statement.upsert });
    }
  };
}

function summarizeState(raw, expected) {
  const field = Array.from(BSON.onDemand.parseToElements(raw)).find((element) => raw.toString('utf8', element[1], element[1] + element[2]) === 'state');
  const state = raw.subarray(field[3], field[3] + field[4]);
  const reference = BSON.serialize(expected.state);
  const row = BSON.deserialize(raw);
  return {
    hash: hash(state),
    bytes: state.length,
    rowBytes: raw.length,
    exact: Buffer.from(reference).equals(state),
    content: sameContent(row.state, expected.state),
    revision: row.revision ?? row.v2Revision,
    progress: row.sourceProgress,
    keys: Object.keys(row.state)
  };
}

function sameContent(left, right) {
  try {
    assert.deepEqual(left, right);
    return true;
  } catch {
    return false;
  }
}

function summarizeHistory(adapter, receipt, scenario, input, expected) {
  if (!receipt) return null;
  const target = receipt.targets?.find((entry) => entry.targetDocumentId === targetId);
  let state = scenario.initial();
  const visits = [];
  for (const [i, transition] of (target?.transitions ?? []).entries()) {
    try {
      state = adapter.core.replayProjectionChangeTransition(state, transition);
    } catch (error) {
      return { replayError: error.message, transition: i };
    }
    const identity = transition.eventIndex === i && transition.eventId === input.events[i]?.eventId;
    visits.push({
      kind: transition.changeType,
      edits: transition.patch.map(({ op, path }) => `${op}:${path}`),
      identity,
      exact: JSON.stringify(state) === expected.after[i],
      content: sameContent(state, JSON.parse(expected.after[i]))
    });
  }
  return { visits, rows: receipt.targets?.length, receiptBytes: BSON.calculateObjectSize(receipt) };
}

async function marker(db, adapter, mode, state) {
  if (mode.placement === 'in_document') return state.progress?.[adapter.core.projectionUuidToBase64Url22(sourceId)] ?? null;
  if (adapter.legacy) return (await db.collection('dedupe').findOne({}, read))?.commitSequence ?? null;
  const id = adapter.core.projectionGreenfieldCursorKey(scope, targetId, sourceId);
  return (await db.collection('engine').findOne({ _id: id }, read))?.sequence ?? null;
}

async function dispose(db, close, outcome) {
  const [closed] = await Promise.allSettled([close()]);
  await db.dropDatabase();
  // The test owns this whole replica set and never publishes another turn to a
  // failed-away owner. Preserve the observed unresolved reason in the matrix.
  if (closed.status === 'rejected' && outcome?.status !== 'unresolved') throw closed.reason;
}

async function run(adapter, scenario, mode, input, expected, full = false) {
  const db = client.db(`delta_matrix_${randomUUID().replaceAll('-', '')}`);
  const trace = [],
    writes = [],
    observed = [];
  const monitor = commandProbe(db, trace, writes);
  const { process, close } = await fixture(adapter, client, db, scenario, mode, observed, full);
  let outcome;
  try {
    client.on('commandStarted', monitor);
    outcome = await process(input);
    client.off('commandStarted', monitor);
    const raw = await db.collection('views').findOne({ _id: targetId }, { ...read, raw: true });
    const state = summarizeState(raw, expected);
    const progress = await marker(db, adapter, mode, state);
    delete state.progress;
    const receipt = await db.collection('changes').findOne({ commitId: input.commitId }, read);
    return {
      status: outcome.status,
      reason: outcome.reason ?? outcome.definitions?.[0]?.outcome?.reason,
      trace,
      writes,
      state,
      progress,
      callbacks: sameContent(observed, expected.before),
      history: summarizeHistory(adapter, receipt, scenario, input, expected)
    };
  } finally {
    client.off('commandStarted', monitor);
    await dispose(db, close, outcome);
  }
}

function significantGrowth(before, after) {
  return after > before + Math.max(64, Math.ceil(before * 0.05));
}

function operandBytes({ operands }) {
  return operands.reduce((bytes, { path, valueBytes }) => bytes + Buffer.byteLength(path) + 2 + valueBytes, 0);
}

function writeDivergences(old, next) {
  if (!old || !next) return old && old.kind !== 'full' ? ['bounded-path-lost'] : [];
  const flags = [];
  if (old.kind !== 'full' && next.kind === 'full') flags.push('bounded-path-lost');
  else if (old.kind === 'metadata' && next.kind !== 'metadata') flags.push('metadata-path-lost');
  else if (old.kind === 'modifier' && next.kind === 'modifier') {
    const shape = ({ operands }) => operands.map(({ op, path }) => `${op}:${path}`).sort();
    if (!sameContent(shape(old), shape(next))) flags.push('different-modifiers');
    if (
      next.operands.some(
        ({ op, path }) =>
          op === '$set' &&
          old.operands.some((operand) => operand.path.startsWith(`${path}.`) || (operand.path === path && (operand.op === '$push' || operand.op === '$pop')))
      )
    )
      flags.push('broader-subtree-write');
  }
  if (significantGrowth(old.statementBytes, next.statementBytes) || significantGrowth(operandBytes(old), operandBytes(next)))
    flags.push('wire-size-regression');
  return flags;
}

function divergences(a, b) {
  const flags = writeDivergences(a.writes.at(-1), b.writes.at(-1));
  if (!a.state.exact || !a.callbacks) flags.push('legacy-ordered-state-or-visit-difference');
  if (a.history?.visits?.some(({ exact }) => !exact)) flags.push('legacy-history-order-difference');
  if (b.history?.visits?.some(({ exact }) => !exact)) flags.push('json-history-order-difference');
  return flags;
}

function compareFullControl(candidate, full, scenario) {
  if (scenario.nearLimit) {
    const index = candidate.trace.indexOf('update:views');
    const rejectedFull =
      full.status === 'terminal' &&
      /bulk item must be smaller than 16 MiB/.test(full.reason) &&
      full.progress === null &&
      full.state.revision === 1 &&
      !full.writes.length;
    const safelyBounded = candidate.state.rowBytes > 2 ** 24 - 256 && candidate.state.rowBytes <= 2 ** 24 && candidate.writes.at(-1)?.kind === 'modifier';
    return [
      ...(!rejectedFull || !safelyBounded ? ['near-limit-bounded-write'] : []),
      ...(index < 0 || !sameContent(candidate.trace.slice(0, index), full.trace) ? ['candidate-extra-commands'] : [])
    ];
  }
  const flags = [];
  if (candidate.state.hash !== full.state.hash || candidate.progress !== full.progress || candidate.status !== full.status) {
    flags.push('candidate-full-difference');
  }
  if (!sameContent(candidate.trace, full.trace)) flags.push('candidate-extra-commands');
  return flags;
}

async function matrixRow(scenario, mode) {
  const input = turn(mode.route, scenario);
  const expected = oracle(scenario, input);
  const a = await run(legacy, scenario, mode, input, expected);
  const b = await run(candidate, scenario, mode, input, expected);
  const full = await run(candidate, scenario, mode, input, expected, true);
  const flags = [...divergences(a, b), ...compareFullControl(b, full, scenario)];
  if (scenario.historyOffOnly && (a.writes.at(-1)?.kind !== 'full' || b.writes.at(-1)?.kind !== 'full')) flags.push('modifier-budget-fallback');
  if (!b.state.exact || !b.callbacks || b.progress !== 11 || b.state.revision !== 2 || b.status !== 'completed') flags.push('candidate-state/progress');
  if (a.progress !== 11 || a.state.revision !== 2 || a.status !== 'committed') flags.push('legacy-control-status');
  const filter = b.writes.at(-1);
  if (filter?.q.revision !== 1 || filter.q.incarnation !== 'initial' || filter.upsert !== false) flags.push('candidate-cas');
  if (!historyMatches(b.history, scenario, mode.history)) flags.push('candidate-history-difference');
  if (!historyMatches(a.history, scenario, mode.history)) flags.push('legacy-history-content-difference');
  return { scenario: scenario.name, ...mode, legacy: a, candidate: b, forcedFull: full, flags };
}

function* caseModes(scenario) {
  if (scenario.nearLimit) {
    yield { route: 'direct', placement: 'own_record', history: false };
    return;
  }
  for (const route of ['direct', 'join'])
    for (const placement of ['in_document', 'own_record'])
      for (const history of [false, true]) {
        if (!scenario.historyOffOnly || !history) yield { route, placement, history };
      }
}

function historyMatches(history, scenario, enabled) {
  if (!enabled) return history === null;
  return history?.rows === 1 && history.visits?.length === scenario.visits.length && history.visits.every(({ content, identity }) => content && identity);
}

try {
  const { version } = await client.db('admin').command({ buildInfo: 1 });
  console.log(JSON.stringify({ kind: 'matrix-version', version, legacyRoot, candidateRoot }));
  const counts = {};
  const filter = process.env.REDEMEINE_MATRIX_CASE && new RegExp(process.env.REDEMEINE_MATRIX_CASE);
  for (const scenario of cases) {
    if (filter && !filter.test(scenario.name)) continue;
    for (const mode of caseModes(scenario)) {
      const row = await matrixRow(scenario, mode);
      for (const flag of row.flags) counts[flag] = (counts[flag] ?? 0) + 1;
      console.log(JSON.stringify(row));
    }
  }
  console.log(JSON.stringify({ kind: 'matrix-summary', counts }));
  const informational = new Set(['legacy-history-order-difference', 'json-history-order-difference']);
  if (process.env.REDEMEINE_MATRIX_STRICT && Object.keys(counts).some((flag) => !informational.has(flag))) {
    process.exitCode = 1;
  }
} finally {
  await client.close();
}
