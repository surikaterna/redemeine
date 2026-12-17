import assert from 'node:assert/strict';
import { BSON, type CommandFailedEvent, type CommandStartedEvent, type CommandSucceededEvent, type Document, Timestamp } from 'mongodb';
import type { GreenfieldMongoObservers, LeanRabbitDeliveryTiming } from '../../src/greenfield';
import type { RabbitSettlementEvent } from '../../src/rabbitContracts';
import type { MongoWire } from './mongoWire';

type Capture = {
  start: CommandStartedEvent;
  at: number;
  finishedAt?: number;
  end?: CommandSucceededEvent | CommandFailedEvent;
};

function commandId(event: Pick<CommandStartedEvent, 'address' | 'connectionId' | 'requestId'>) {
  return `${event.address}/${event.connectionId}/${event.requestId}`;
}

function ids(filter: Document): string[] {
  return typeof filter._id === 'string' ? [filter._id] : filter._id.$in;
}

function engineRole(key: string) {
  const [role] = JSON.parse(key);
  assert(role === 'members' || role === 'cursor');
  return role as 'members' | 'cursor';
}

function replySize(reply: Document, fullViews: boolean) {
  const batch: unknown = reply.cursor?.firstBatch;
  if (!fullViews || !Array.isArray(batch)) return { bytes: BSON.calculateObjectSize(reply), retainedRows: 0 };
  let retainedRows = 0;
  let fixup = 0;
  for (const row of batch) {
    if (Buffer.isBuffer(row)) {
      // The raw embedded document was emitted as a Buffer, not a BSON binary wire element.
      retainedRows += row.length;
      fixup += 5;
    } else retainedRows += BSON.calculateObjectSize(row);
  }
  return { bytes: BSON.calculateObjectSize(reply) - fixup, retainedRows };
}

function commandEvidence(capture: Capture, db: string, writeSeen: boolean, wire?: MongoWire) {
  const {
    start: { command, commandName, databaseName, requestId },
    end
  } = capture;
  assert(end && 'reply' in end, `Unexpected failure or incomplete command: ${databaseName}.${commandName}`);
  const collection: string = commandName === 'commitTransaction' ? '$cmd' : command[commandName];
  assert.equal(databaseName, collection === '$cmd' ? 'admin' : db);
  const roles: Record<string, number> = {};
  const role = (name: string) => {
    roles[name] = (roles[name] ?? 0) + 1;
  };
  const items = (command.updates ?? command.deletes ?? command.documents ?? []) as Document[];
  markRoles(collection, commandName, command, items, writeSeen, role);
  if (command.startTransaction === true) {
    assert.equal(command.autocommit, false);
    assert.equal(command.readConcern.level, 'snapshot');
  }
  if (collection === '$cmd') assert.equal(command.autocommit, false);
  if (collection === '$cmd' || (commandName === 'update' && command.autocommit !== false)) {
    assert.equal(command.writeConcern.w, 'majority');
    assert.equal(command.writeConcern.j, true);
  }
  if (commandName === 'find' && command.autocommit !== false) {
    assert.equal(command.readConcern.level, roles.epoch ? 'linearizable' : 'majority');
    assert.equal(command.$readPreference?.mode ?? 'primary', 'primary');
  }
  const viewFind = collection.startsWith('views') && commandName === 'find' && !command.projection;
  const exchange = wire?.exchanges.get(requestId);
  if (wire) {
    assert(exchange?.reply, `Missing physical wire exchange for ${commandName}`);
    assert.equal(exchange.request.kind, commandName);
    wire.exchanges.delete(requestId);
  }
  const { bytes, retainedRows } = exchange?.reply
    ? { bytes: exchange.reply.bsonBytes, retainedRows: viewFind ? exchange.reply.rowBytes : 0 }
    : replySize(end.reply as Document, viewFind);
  return {
    namespace: `${databaseName}.${collection}`,
    collection,
    command: commandName,
    roles,
    transactional: command.autocommit === false,
    writeItems: items.length,
    requestBsonBytes: exchange?.request.bsonBytes ?? BSON.calculateObjectSize(command),
    replyBsonBytes: bytes,
    fullViewReadBsonBytes: retainedRows,
    requestMongoWireBytes: exchange?.request.bytes ?? 0,
    replyMongoWireBytes: exchange?.reply?.bytes ?? 0
  };
}

function markRoles(collection: string, command: string, body: Document, items: Document[], writeSeen: boolean, add: (role: string) => void) {
  if (collection === '$cmd') return add(writeSeen ? 'write-commit' : 'read-proof');
  if (collection === 'engine') {
    if (command === 'find' && body.filter._id === '__greenfield_causal_epoch__') return add('epoch');
    const keys = command === 'find' ? ids(body.filter) : items.map(({ q }) => q._id as string);
    for (const key of keys) add(engineRole(key));
    return;
  }
  if (collection === 'changes') return items.forEach(() => add('history'));
  assert(collection.startsWith('views'), `Unexpected collection ${collection}`);
  if (command === 'find') return ids(body.filter).forEach(() => add(body.projection ? 'view-existence' : 'view'));
  for (const item of items) {
    add('view');
    if (command === 'update') {
      assert.equal(typeof item.q._id, 'string');
      assert.equal(typeof item.q.revision, 'number');
      assert.equal(typeof item.q.incarnation, 'string');
      assert(!item.upsert);
      if (Object.keys(item.u.$set).some((key) => key.startsWith('sourceProgress.'))) add('inline-marker');
    } else if (item.sourceProgress) add('inline-marker');
  }
}

export class Trace {
  readonly commands = new Map<string, Capture>();
  readonly settled: { event: RabbitSettlementEvent; timing: LeanRabbitDeliveryTiming }[] = [];
  wire?: MongoWire;
  private operationTime?: Timestamp;
  private ownerSession?: Uint8Array;

  readonly onSettlement = (timing: LeanRabbitDeliveryTiming) => {
    this.settled.push({ event: timing.event, timing });
  };

  readonly mongo: GreenfieldMongoObservers = {
    started: (start) => {
      this.commands.set(commandId(start), { start, at: performance.now() });
    },
    succeeded: (end) => this.finish(end),
    failed: (end) => this.finish(end)
  };

  private finish(end: CommandSucceededEvent | CommandFailedEvent) {
    const record = this.commands.get(commandId(end));
    if (record) {
      record.finishedAt = performance.now();
      record.end = end;
    }
  }

  drain() {
    const commands = [...this.commands.values()];
    this.commands.clear();
    return commands;
  }

  sample(db: string, timing: LeanRabbitDeliveryTiming) {
    let writeSeen = false;
    const commands = this.drain().map((entry) => {
      assert(entry.at >= timing.received && entry.at <= timing.settlementCall, 'Unexpected owner Mongo I/O outside delivery');
      const evidence = commandEvidence(entry, db, writeSeen, this.wire);
      this.requireCausalContinuity(entry, !!evidence.roles.epoch);
      writeSeen ||= evidence.writeItems !== 0;
      return evidence;
    });
    assert.equal(this.wire?.exchanges.size ?? 0, 0, 'Unlisted application traffic on the Mongo wire');
    return { ms: timing.settlementCall - timing.received, rabbitBodyBytes: timing.bodyBytes, commands };
  }

  private requireCausalContinuity({ start, end }: Capture, epoch: boolean) {
    const { lsid, readConcern } = start.command;
    if (!epoch) {
      assert(lsid);
      const identity = BSON.serialize(lsid);
      this.ownerSession ??= identity;
      assert.deepEqual(identity, this.ownerSession, 'read/write owner must reuse its explicit session');
      if (this.operationTime && readConcern) {
        assert(
          readConcern.afterClusterTime instanceof Timestamp && readConcern.afterClusterTime.greaterThanOrEqual(this.operationTime),
          `Missing causal floor for ${start.commandName}`
        );
      }
    } else assert.equal(readConcern.afterClusterTime, undefined);
    if (end && 'reply' in end) {
      const { operationTime: time } = end.reply as Document;
      assert(time instanceof Timestamp);
      if (!this.operationTime || time.greaterThan(this.operationTime)) this.operationTime = time;
    }
  }
}

export type Sample = ReturnType<Trace['sample']>;

export function requireCommands(sample: Sample, expected: readonly string[]) {
  const actual = sample.commands.map(
    ({ collection, command, roles, writeItems }) =>
      `${collection}.${command}:${Object.keys(roles)
        .sort()
        .map((key) => `${key}=${roles[key]}`)
        .join(',')}/${writeItems}`
  );
  assert.deepEqual(actual, expected);
  const snapshot = expected.includes('$cmd.commitTransaction:read-proof=1/0');
  for (const command of sample.commands) {
    if (command.command === 'find') assert.equal(command.transactional, snapshot, 'Decision read transaction scope');
  }
}

export function summary(samples: readonly Sample[]) {
  const durations = samples.map(({ ms }) => ms).sort((a, b) => a - b);
  const quantile = (p: number) => +(durations[Math.ceil(p * durations.length) - 1] ?? 0).toFixed(3);
  const commandOrder = samples[0]?.commands.map(({ namespace, command, roles, writeItems }) => ({ namespace, command, roles, writeItems })) ?? [];
  const byCommand: Record<
    string,
    {
      commands: number;
      writeItems: number;
      requestBsonBytes: number;
      replyBsonBytes: number;
      fullViewReadBsonBytes: number;
      requestMongoWireBytes: number;
      replyMongoWireBytes: number;
      roles: Record<string, number>;
    }
  > = {};
  let rabbitBodyBytes = 0;
  for (const sample of samples) {
    rabbitBodyBytes += sample.rabbitBodyBytes;
    for (const evidence of sample.commands) {
      const key = `${evidence.namespace}.${evidence.command}`;
      const item = (byCommand[key] ??= {
        commands: 0,
        writeItems: 0,
        requestBsonBytes: 0,
        replyBsonBytes: 0,
        fullViewReadBsonBytes: 0,
        requestMongoWireBytes: 0,
        replyMongoWireBytes: 0,
        roles: {}
      });
      item.commands += 1;
      item.writeItems += evidence.writeItems;
      item.requestBsonBytes += evidence.requestBsonBytes;
      item.replyBsonBytes += evidence.replyBsonBytes;
      item.requestMongoWireBytes += evidence.requestMongoWireBytes;
      item.replyMongoWireBytes += evidence.replyMongoWireBytes;
      item.fullViewReadBsonBytes += evidence.fullViewReadBsonBytes;
      for (const [role, count] of Object.entries(evidence.roles)) item.roles[role] = (item.roles[role] ?? 0) + count;
    }
  }
  return {
    samples: samples.length,
    p50Ms: quantile(0.5),
    p95Ms: quantile(0.95),
    p99Ms: quantile(0.99),
    rabbitBodyBytes,
    rabbitAckFrameBytes: 21 * samples.length,
    commandOrder,
    byCommand
  };
}
