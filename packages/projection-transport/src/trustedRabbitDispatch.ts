import { AsyncLocalStorage } from 'node:async_hooks';
import type { ProjectionSourceCommit } from '@redemeine/projection-runtime-core';
import type { MongoProjectionTransportStore } from './mongoTransportStore';

interface TrustedDelivery {
  readonly transport: MongoProjectionTransportStore;
  readonly queueId: string;
  readonly commit: ProjectionSourceCommit;
  readonly lastAcceptedSequence: number;
  readonly isReady: () => boolean;
  active: boolean;
}

// Scope the source attestation to one decoded commit, not the coordinator or store.
// The coordinator's source lane can wait on other deliveries or polling before admission.
const delivery = new AsyncLocalStorage<TrustedDelivery>();

export async function withTrustedRabbitDispatch<T>(
  trust: Omit<TrustedDelivery, 'active'>,
  dispatch: () => Promise<T>
): Promise<T> {
  const scope = { ...trust, active: true };
  try {
    return await delivery.run(scope, dispatch);
  } finally {
    scope.active = false;
  }
}

export function trustsRabbitCommit(
  transport: MongoProjectionTransportStore, queueId: string, commit: ProjectionSourceCommit, lastAcceptedSequence: number
): boolean {
  const current = delivery.getStore();
  if (!current?.active || current.transport !== transport || current.queueId !== queueId || current.commit !== commit) return false;
  if (!current.isReady()) throw new Error('Indexed source tail is unavailable.');
  if (current.lastAcceptedSequence !== lastAcceptedSequence) throw new Error('Accepted source boundary changed before dispatch.');
  return true;
}
