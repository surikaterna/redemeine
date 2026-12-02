import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  type ProjectionGreenfieldCommitStore, type ProjectionGreenfieldProgressPlacement, type ProjectionJsonObject, type ProjectionJsonValue,
  type ProjectionSourceCommit, type ProjectionSourceEvent,
  projectionGreenfieldCursorKey, projectionGreenfieldMemberKey, projectionUuidToBase64Url22
} from '@redemeine/projection-runtime-core';
import { BSON, type CommandStartedEvent, type Db, type Document, type MongoClient } from 'mongodb';
import { createGreenfieldProjectionCommitCoordinator, type ProjectionCommitRegistryInput } from '../../../projection-worker-core/src';
import { MongoGreenfieldProjectionStore } from '../../src';

export const scope = { projectionName: 'sailing_overview', projectionGeneration: 'v1' };
export const order = { aggregateType: 'Order', aggregateId: 'Order42' };
export const port = { aggregateType: 'Port', aggregateId: 'Port9' };
export const sail = { aggregateType: 'Sailing', aggregateId: 'Sailing1' };
export const orderSource = randomUUID();
export const sailSource = randomUUID();
export type Placement = ProjectionGreenfieldProgressPlacement;
export type Row = Document & { _id: string };
export type State = { count: number; id?: string; attached?: boolean; values?: ProjectionJsonValue } | null;
export const placements = [
  ['in_document', false], ['in_document', true], ['own_record', false], ['own_record', true]
] as const;
export const durable = { readConcern: { level: 'majority' }, readPreference: 'primary' } as const;

export function turn(
  seq: number, binding: { aggregateType: string; aggregateId: string }, streamId: string,
  ...events: readonly [type: string, payload?: ProjectionJsonObject][]
): ProjectionSourceCommit {
  return {
    streamId, commitSequence: seq, commitId: randomUUID(),
    events: events.map(([type, payload], eventIndex) => ({
      ...binding, eventId: randomUUID(), eventIndex, streamVersion: eventIndex + 15, type, payload: payload ?? {},
      timestamp: '2026-12-02T00:00:00.000Z'
    })) as unknown as readonly [ProjectionSourceEvent, ...ProjectionSourceEvent[]]
  };
}

export function fixture(client: MongoClient, db: Db, placement: Placement, history: boolean, directOnly: boolean, timeoutMS = 5000) {
  const views = db.collection<Row>('views');
  const engine = db.collection<Row>('engine');
  const changes = db.collection<Row>('changes');
  const commands: CommandStartedEvent[] = [];
  const capture = (command: CommandStartedEvent) => commands.push(command);
  client.on('commandStarted', capture);
  const store = new MongoGreenfieldProjectionStore({
    client, database: db.databaseName, timeoutMS,
    projections: [{ ...scope, viewCollection: views.collectionName, directOnly, ...(history && { changesCollection: 'changes' }) }]
  });
  return {
    store, views, engine, changes, commands,
    async seed(...ids: string[]) {
      await views.insertMany(ids.map((_id) => ({ _id, state: { count: 0 }, revision: 1, incarnation: randomUUID() })));
    },
    async seedMembers(ids: readonly string[], binding = order) {
      await engine.insertOne({ _id: projectionGreenfieldMemberKey(scope, binding), kind: 'members', targetDocumentIds: ids });
    },
    async state(_id: string) { return views.findOne({ _id }, durable); },
    async members(binding = order) {
      const row = await engine.findOne({ _id: projectionGreenfieldMemberKey(scope, binding) }, durable);
      return row?.targetDocumentIds ?? [];
    },
    async marker(_id: string, sourceId = orderSource) {
      if (placement === 'in_document') return (await views.findOne({ _id }, durable))?.sourceProgress?.[projectionUuidToBase64Url22(sourceId)];
      const key = projectionGreenfieldCursorKey(scope, _id, sourceId);
      return (await engine.findOne({ _id: key, kind: 'cursor' }, durable))?.sequence;
    },
    dispatch(definition: ProjectionCommitRegistryInput<State>['definition'], commitStore: ProjectionGreenfieldCommitStore = store) {
      return createGreenfieldProjectionCommitCoordinator({
        store: commitStore, definitions: [{ generation: scope.projectionGeneration, ...(history && { projectionChanges: 'changes' }), definition }]
      });
    },
    stopTracing() { client.off('commandStarted', capture); },
    async close() {
      client.off('commandStarted', capture);
      await store.close();
    }
  };
}

export function traces(commands: readonly CommandStartedEvent[]): string[] {
  return commands.map(({ databaseName, commandName, command }) => `${commandName}:${command[commandName] === 1 ? databaseName : command[commandName]}`);
}

export function requireTrace(commands: readonly CommandStartedEvent[], expected: readonly string[], label?: string) {
  assert.deepEqual(traces(commands), expected, label);
}

export function majorityCommit(command: CommandStartedEvent) {
  assert.equal(command.commandName, 'commitTransaction');
  assert.equal(command.command.writeConcern.w, 'majority');
  assert.equal(command.command.writeConcern.j, true);
}

export function sameOperation(first: CommandStartedEvent, second: CommandStartedEvent) {
  assert.ok(first.command.txnNumber !== undefined && first.command.lsid);
  assert.deepEqual(BSON.serialize({ lsid: first.command.lsid, txnNumber: first.command.txnNumber }),
    BSON.serialize({ lsid: second.command.lsid, txnNumber: second.command.txnNumber }));
}

export function definition(placement: Placement, direct: boolean, visit: (id: string) => void = () => undefined):
  ProjectionCommitRegistryInput<State>['definition'] {
  return {
    name: scope.projectionName, deduplication: { strategy: placement }, initialState: () => ({ count: 0 }), subscriptions: [],
    identity: (event) => (event.payload.target as string | undefined) ?? event.aggregateId,
    fromStream: { aggregate: direct ? order : sail, handlers: {
      bump(draft, event) {
        visit(event.payload.target as string ?? event.aggregateId);
        if (draft) draft.count++;
      },
      bson(draft) {
        if (draft) draft.values = [{ 'a.b': 4, '$ref': 'not-a-DBRef', 'a/b~c': '😀' }, null, Number.MAX_SAFE_INTEGER];
      },
      invalid(draft) {
        if (draft) draft.values = -0;
      },
      attach(_draft, event, context) {
        if (event.payload.order) context.subscribeTo(order, order.aggregateId);
        if (event.payload.port) context.subscribeTo(port, port.aggregateId);
      },
      detach(_draft, event, context) {
        if (event.payload.order) context.unsubscribeFrom(order, order.aggregateId);
        if (event.payload.port) context.unsubscribeFrom(port, port.aggregateId);
      }
    } }
  };
}
