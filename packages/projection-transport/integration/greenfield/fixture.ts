import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type ProjectionGreenfieldProgressPlacement,
  type ProjectionJsonObject,
  projectionGreenfieldCursorKey,
  projectionGreenfieldMemberKey,
  projectionUuidToBase64Url22
} from '@redemeine/projection-runtime-core';
import type { ConfirmChannel } from 'amqplib';
import { Binary, type Db, type Document } from 'mongodb';
import { type GreenfieldProjectionRegistration, type GreenfieldProjectionServiceOptions, openGreenfieldProjectionService } from '../../src/greenfield';
import type { MongoWire } from './mongoWire';
import type { RabbitWire } from './rabbitAckProxy';
import { Trace } from './trace';

export const PARTITION = 'orders';
export const ORDER = { aggregateType: 'Order', aggregateId: 'Order42' };
export const SAIL = { aggregateType: 'Sailing', aggregateId: 'Sailing42' };
export const ORDER_SOURCE = '00000000-0000-4000-8000-000000000001';
export const SAIL_SOURCE = '00000000-0000-4000-8000-000000000002';
export const modes = [
  ['in_document', false],
  ['in_document', true],
  ['own_record', false],
  ['own_record', true]
] as const;
export type Mode = (typeof modes)[number];
export type Placement = ProjectionGreenfieldProgressPlacement;
export type State = { id: string; count: number; attached?: boolean };
export type Row = Document & { _id: string };
export const majority = { readConcern: { level: 'majority' } } as const;
export const markerFile = 'projection-owner.active';
export const pauseFile = 'projection-owner.paused';

export function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

export async function awaitEvidence<T>(check: () => T | undefined | Promise<T | undefined>, label: string, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await check();
    if (result !== undefined) return result;
    await delay(5);
  }
  throw new Error(`Timed out: ${label}`);
}

export function wire(sequence: number, event: string, payload: ProjectionJsonObject = {}, primary = false) {
  return wireFrom(primary ? SAIL : ORDER, primary ? SAIL_SOURCE : ORDER_SOURCE, sequence, event, payload);
}

export function wireFrom(binding: typeof ORDER, sourceId: string, sequence: number, event: string, payload: ProjectionJsonObject = {}) {
  const id = randomUUID();
  return {
    id,
    body: Buffer.from(
      JSON.stringify({
        id,
        partitionId: PARTITION,
        streamId: sourceId,
        commitSequence: sequence,
        events: [{ ...binding, id: randomUUID(), version: sequence, type: event, payload, timestamp: '2026-12-02T00:00:00Z' }]
      })
    )
  };
}

export function definition(mode: Mode, kind: 'direct' | 'plain' | 'many', name = 'views'): GreenfieldProjectionRegistration<State> {
  const [strategy, history] = mode;
  const bump = (state: State) => {
    state.count += 1;
  };
  return {
    generation: 'v1',
    viewCollection: name,
    ...(history && { projectionChanges: 'changes' }),
    definition: {
      name,
      deduplication: { strategy },
      initialState: (id) => ({ id, count: 0 }),
      subscriptions: [],
      identity: ({ payload, aggregateId }) => (payload.target as string | undefined) ?? aggregateId,
      fromStream: {
        aggregate: kind === 'direct' ? ORDER : SAIL,
        handlers: {
          bump,
          attach: (_draft, _event, context) => context.subscribeTo(ORDER, ORDER.aggregateId)
        }
      },
      ...(kind === 'many' && { joinMembership: 'set-v1' }),
      ...(kind !== 'direct' && {
        joinStreams: [
          {
            aggregate: ORDER,
            handlers: {
              bump,
              clear(draft, _event, context) {
                bump(draft);
                context.unsubscribeFrom(ORDER, ORDER.aggregateId);
              },
              amended(draft, event, context) {
                bump(draft);
                draft.attached = (event.payload.targets as string[]).includes(draft.id);
                if (draft.attached) context.subscribeTo(ORDER, ORDER.aggregateId);
                else context.unsubscribeFrom(ORDER, ORDER.aggregateId);
              }
            },
            ...(kind === 'many' && { candidateSelectors: { amended: ({ payload }) => payload.targets as string[] } })
          }
        ]
      })
    }
  };
}

export function keys<T>(registration: GreenfieldProjectionRegistration<T>) {
  const scope = { projectionName: registration.definition.name, projectionGeneration: registration.generation };
  return {
    member: projectionGreenfieldMemberKey(scope, ORDER),
    cursor: (id: string) => projectionGreenfieldCursorKey(scope, id, ORDER_SOURCE)
  };
}

export function viewRows(db: Db, registration: GreenfieldProjectionRegistration<State>, ...ids: string[]) {
  return db.collection<Row>(registration.viewCollection).insertMany(
    ids.map((_id) => ({
      _id,
      state: { id: _id, count: 0 },
      revision: 1,
      incarnation: randomUUID(),
      retained: new Binary(Buffer.alloc(1024, 17))
    }))
  );
}

export async function marker<T>(db: Db, registration: GreenfieldProjectionRegistration<T>, _id: string) {
  if (registration.definition.deduplication.strategy === 'in_document') {
    return (await db.collection<Row>(registration.viewCollection).findOne({ _id }, majority))?.sourceProgress?.[projectionUuidToBase64Url22(ORDER_SOURCE)];
  }
  return (await db.collection<Row>('engine').findOne({ _id: keys(registration).cursor(_id) }, majority))?.sequence;
}

export async function members<T>(db: Db, registration: GreenfieldProjectionRegistration<T>) {
  return (await db.collection<Row>('engine').findOne({ _id: keys(registration).member }, majority))?.targetDocumentIds ?? [];
}

export async function count(db: Db, registration: GreenfieldProjectionRegistration<State>, _id: string = ORDER.aggregateId) {
  return (await db.collection<Row>(registration.viewCollection).findOne({ _id }, majority))?.state.count;
}

export async function fixture(db: Db, rabbit: ConfirmChannel, measured?: { mongo: MongoWire; rabbit: RabbitWire }) {
  const ownerDirectory = await mkdtemp(join(required('GREENFIELD_TEST_DIRECTORY'), 'epoch-'));
  const queue = db.databaseName;
  const dead = `${queue}.dead`;
  const trace = new Trace();
  if (measured) trace.wire = measured.mongo;
  const options = {
    ownerDirectory,
    queue,
    partitionId: PARTITION,
    maxMessageBytes: 16_384,
    deadLetterExchange: `${queue}.dlx`,
    deadLetterRoutingKey: dead,
    rabbitUrl: measured?.rabbit.url ?? required('REDEMEINE_RABBIT_URI'),
    mongoUri: measured?.mongo.uri ?? required('REDEMEINE_MONGO_URI'),
    database: db.databaseName,
    observeMongo: trace.mongo,
    observeDeliveryTiming: trace.onSettlement
  };
  return {
    db,
    rabbit,
    trace,
    options,
    queue,
    dead,
    measured,
    async open(
      definitions: readonly GreenfieldProjectionRegistration<State>[],
      extra?: Partial<Omit<GreenfieldProjectionServiceOptions<readonly State[]>, 'definitions'>>
    ) {
      return openGreenfieldProjectionService({ ...options, ...extra, definitions });
    },
    async publish({ id, body }: ReturnType<typeof wire>) {
      rabbit.sendToQueue(queue, body, { messageId: id, persistent: true });
      await rabbit.waitForConfirms();
    },
    async mark(expected: boolean, paused = false) {
      assert.deepEqual((await readdir(ownerDirectory)).sort(), [...(expected ? [markerFile] : []), ...(paused ? [pauseFile] : [])]);
    },
    async deadLetterQueue() {
      await rabbit.assertQueue(dead);
      await rabbit.bindQueue(dead, options.deadLetterExchange, dead);
    },
    async clean() {
      await rabbit.deleteQueue(queue);
      await rabbit.deleteQueue(dead);
      await rabbit.deleteExchange(options.deadLetterExchange);
      await db.dropDatabase();
      // Disposable test deployments only: broker and database are already discarded.
      await rm(ownerDirectory, { recursive: true, force: true });
    }
  };
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;
