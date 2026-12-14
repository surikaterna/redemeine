import type { ProjectionCompleteCommitRangeRequest } from '@redemeine/projection-runtime-core';
import { MongoGreenfieldProjectionStore } from '@redemeine/projection-runtime-store-mongodb';
import { createGreenfieldProjectionCommitCoordinator, type GreenfieldProjectionCommitRegistration } from '@redemeine/projection-worker-core';
import { type ChannelModel, connect } from 'amqplib';
import { type CommandFailedEvent, type CommandStartedEvent, type CommandSucceededEvent, MongoClient } from 'mongodb';
import { adaptLeanRabbitChannel } from './leanAmqpChannel';
import { acquireGreenfieldOwner, isCleanGreenfieldPause } from './greenfieldOwnerFile';
import type { LeanProjectionRabbitWorkerOptions } from './leanRabbitContracts';
import { LeanProjectionRabbitWorker } from './leanRabbitWorker';

export type GreenfieldProjectionRegistration<T> = GreenfieldProjectionCommitRegistration<T> & { readonly viewCollection: string };

export interface GreenfieldMongoObservers {
  readonly started?: (event: CommandStartedEvent) => void;
  readonly succeeded?: (event: CommandSucceededEvent) => void;
  readonly failed?: (event: CommandFailedEvent) => void;
}

export interface GreenfieldProjectionServiceOptions<TStates extends readonly unknown[]> extends Omit<LeanProjectionRabbitWorkerOptions, 'coordinator'> {
  /** One pre-provisioned permanent local directory for these exclusive namespaces, not per process. */
  readonly ownerDirectory: string;
  readonly rabbitUrl: string;
  readonly mongoUri: string;
  readonly database: string;
  readonly engineCollection?: string;
  readonly timeoutMS?: number;
  readonly definitions: readonly [...{ [K in keyof TStates]: GreenfieldProjectionRegistration<TStates[K]> }];
  /** Optional passive, synchronous command telemetry. Observers must not change command data. */
  readonly observeMongo?: GreenfieldMongoObservers;
}

export interface GreenfieldProjectionService {
  readonly paused: LeanProjectionRabbitWorker['paused'];
  start(): Promise<void>;
  /** Stops Rabbit and cancels a read-only recovery fetch; drains admitted mutations. */
  stop(): Promise<void>;
  /** Retries the original pending commit only; throws and stays paused if not proven committed. */
  resolvePendingCommit(): Promise<void>;
  /** Retry a known-safe unacknowledged turn, or reconnect after uncertain broker settlement. */
  resumeDelivery(): Promise<void>;
  recover(request: ProjectionCompleteCommitRangeRequest): Promise<void>;
  /** Operator confirmation of continuity after a successfully applied explicit interval. */
  resumeRecovered(): Promise<void>;
  /** Drains and closes; transfers a known-safe pause offline, but holds an uncertain epoch. */
  shutdown(): Promise<void>;
}

interface RabbitConnection {
  readonly model: ChannelModel;
  closed: boolean;
}

class Service implements GreenfieldProjectionService {
  private rabbit?: RabbitConnection;
  private active?: Promise<unknown>;
  private stopping?: Promise<void>;
  private stopSignal = new AbortController();
  private shuttingDown?: Promise<void>;
  private recovered = false;

  constructor(
    private readonly url: string,
    private readonly worker: LeanProjectionRabbitWorker,
    private readonly store: MongoGreenfieldProjectionStore,
    private readonly client: MongoClient,
    private readonly release: Awaited<ReturnType<typeof acquireGreenfieldOwner>>['release']
  ) {}

  get paused() {
    return this.worker.paused;
  }

  start() {
    return this.control(async () => {
      if (this.paused || this.rabbit) throw new Error('Stop and resolve the previous Rabbit session before starting.');
      const model = await connect(this.url);
      const rabbit: RabbitConnection = { model, closed: false };
      this.rabbit = rabbit;
      model.on('error', ignorePeerError);
      model.once('close', () => {
        rabbit.closed = true;
      });
      try {
        const channel = await model.createChannel();
        channel.on('error', ignorePeerError);
        if (this.stopping || this.shuttingDown || rabbit.closed) throw new Error('Rabbit connection stopped during startup.');
        await this.worker.start(adaptLeanRabbitChannel(channel, model));
      } catch (error) {
        await this.disconnect();
        throw error;
      }
    });
  }

  stop() {
    if (this.stopping) return this.stopping;
    if (this.shuttingDown) return this.shuttingDown;
    this.stopSignal.abort(new Error('Recovery read cancelled by owner stop.'));
    const drain = this.worker.stop();
    const active = this.active;
    return (this.stopping = Promise.resolve().then(async () => {
      try {
        const [drained] = await Promise.allSettled([drain, active]);
        if (drained.status === 'rejected') throw drained.reason;
        await this.closeRabbit();
      } finally {
        this.stopSignal = new AbortController();
        delete this.stopping;
      }
    }));
  }

  resolvePendingCommit() {
    return this.control(async () => {
      this.requireOffline();
      if (this.paused?.kind !== 'unresolved') throw new Error('No unresolved turn to resolve.');
      await this.worker.resume(async () => (await this.store.resolvePendingCommit()).status === 'committed');
    });
  }

  resumeDelivery() {
    return this.control(async () => {
      this.requireOffline();
      await this.worker.resume(async ({ kind }) => kind === 'settlement_uncertain' || kind === 'retry_exhausted');
    });
  }

  recover(request: ProjectionCompleteCommitRangeRequest) {
    const interval = { ...request };
    return this.control(async () => {
      this.recovered = false;
      await this.disconnect();
      await this.worker.recover(interval, this.stopSignal.signal);
      this.recovered = true;
    });
  }

  resumeRecovered() {
    return this.control(async () => {
      this.requireOffline();
      if (!this.recovered) throw new Error('No completed recovery interval.');
      await this.worker.resume(async ({ kind }) => kind === 'recovery');
      this.recovered = false;
    });
  }

  shutdown() {
    if (this.shuttingDown) return this.shuttingDown;
    const drained = this.stop();
    return (this.shuttingDown = Promise.resolve().then(async () => {
      await drained;
      const kind = this.paused?.kind;
      if (kind && !isCleanGreenfieldPause(kind)) {
        await this.client.close();
        throw new Error('Greenfield owner remains held: the mutation outcome or ownership is uncertain.');
      }
      // The store independently refuses close if any original mutation is still pending.
      try {
        await this.store.close();
      } finally {
        await this.client.close();
      }
      await this.release(kind);
    }));
  }

  private requireOffline() {
    if (this.rabbit) throw new Error('Stop Rabbit before owner administration.');
  }

  private async disconnect() {
    await this.worker.stop();
    await this.closeRabbit();
  }

  private async closeRabbit() {
    const rabbit = this.rabbit;
    if (rabbit && !rabbit.closed) {
      try {
        await rabbit.model.close();
      } catch (error) {
        if (!rabbit.closed) throw error;
      }
    }
    delete this.rabbit;
  }

  private async control(operation: () => Promise<void>) {
    if (this.active || this.stopping || this.shuttingDown) throw new Error('Greenfield projection owner is busy or shutting down.');
    const work = Promise.resolve().then(operation);
    this.active = work;
    try {
      await work;
    } finally {
      delete this.active;
    }
  }
}

function ignorePeerError() {
  // AMQP follows errors with close; only explicit owner control can open a replacement.
}

function report<T>(observer: ((event: T) => void) | undefined, event: T) {
  try {
    observer?.(event);
  } catch {
    /* Telemetry cannot change an operation's outcome. */
  }
}

function openMongo(uri: string, observers: GreenfieldMongoObservers | undefined) {
  const client = new MongoClient(uri, { retryWrites: true, monitorCommands: !!observers });
  if (observers) {
    client.on('commandStarted', (event) => report(observers.started, event));
    client.on('commandSucceeded', (event) => report(observers.succeeded, event));
    client.on('commandFailed', (event) => report(observers.failed, event));
  }
  return client;
}

/** Compose the greenfield path without opening a network connection or issuing a Mongo command. */
export async function openGreenfieldProjectionService<const TStates extends readonly unknown[]>(
  options: GreenfieldProjectionServiceOptions<TStates>
): Promise<GreenfieldProjectionService> {
  const { ownerDirectory, rabbitUrl, mongoUri, database, engineCollection, timeoutMS, definitions, observeMongo, ...rabbit } = options;
  if (definitions.length === 0) throw new Error('Greenfield projection service requires at least one definition.');
  const client = openMongo(mongoUri, observeMongo);
  let epoch: Awaited<ReturnType<typeof acquireGreenfieldOwner>> | undefined;
  try {
    const store = new MongoGreenfieldProjectionStore({
      client,
      database,
      ...(engineCollection !== undefined && { engineCollection }),
      ...(timeoutMS !== undefined && { timeoutMS }),
      projections: definitions.map(({ definition, generation, viewCollection, projectionChanges }) => ({
        projectionName: definition.name,
        projectionGeneration: generation,
        viewCollection,
        directOnly: !definition.joinStreams?.length,
        ...(projectionChanges !== undefined && { changesCollection: projectionChanges })
      }))
    });
    const coordinator = createGreenfieldProjectionCommitCoordinator({ definitions, store });
    const worker = new LeanProjectionRabbitWorker({ ...rabbit, coordinator });
    epoch = await acquireGreenfieldOwner(ownerDirectory);
    await worker.resume(async ({ kind }) => kind === 'ownership_unconfirmed', epoch.inheritedPause);
    return new Service(rabbitUrl, worker, store, client, epoch.release);
  } catch (error) {
    await client.close();
    await epoch?.release(epoch.inheritedPause); // No engine turn has been admitted; preserve an inherited pause.
    throw error;
  }
}
