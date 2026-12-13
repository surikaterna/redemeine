import { joinMembershipKey, type ProjectionJoinSource } from '@redemeine/projection-runtime-core';
import { ProjectionLaneReadActivity, type ProjectionLaneReadObservation } from './projectionLaneReadActivity';

type Lane = { tail: Promise<void>; pending: number };
type Reservation = { key: string; lane: Lane; previous: Promise<void>; release: () => void };

export interface ProjectionLaneScheduler {
  run<T>(keys: readonly string[], operation: () => Promise<T>): Promise<T>;
}

const schedulerState = new WeakMap<ProjectionLaneScheduler, { lanes: ReadonlyMap<string, Lane>; activity: ProjectionLaneReadActivity }>();
type ProjectionScope = { name: string; generation: string };

function membershipKeys(scope: ProjectionScope, links: readonly ProjectionJoinSource[]): string[] {
  return links.map(({ aggregateType, aggregateId }) => joinMembershipKey(scope.name, scope.generation, aggregateType, aggregateId));
}

export function observeProjectionLanes(scheduler: ProjectionLaneScheduler, scope: ProjectionScope,
  links: readonly ProjectionJoinSource[]): ProjectionLaneReadObservation | undefined {
  return schedulerState.get(scheduler)?.activity.observe(membershipKeys(scope, links));
}

export function trackProjectionMembershipWrite<T>(scheduler: ProjectionLaneScheduler, scope: ProjectionScope,
  links: readonly ProjectionJoinSource[] | undefined, operation: () => Promise<T>): Promise<T> {
  const activity = schedulerState.get(scheduler)?.activity;
  return activity && links?.length ? activity.track('membership', membershipKeys(scope, links), operation) : operation();
}

export function runProjectionTargetLanes<T>(scheduler: ProjectionLaneScheduler, scope: ProjectionScope,
  ids: readonly string[], operation: () => Promise<T>): Promise<T> {
  const keys = ids.map((id) => `${scope.name}\u0000${scope.generation}\u0000${id}`);
  const activity = schedulerState.get(scheduler)?.activity;
  // The scheduler lanes are scoped, but a store can physically address documents by ID alone.
  return activity && ids.length ? activity.track('target', ids, () => scheduler.run(keys, operation)) : scheduler.run(keys, operation);
}

export function observeProjectionReadActivityForTest(scheduler: ProjectionLaneScheduler) {
  return schedulerState.get(scheduler)?.activity.countsForTest();
}

export function observeProjectionLaneCountForTest(scheduler: ProjectionLaneScheduler): number {
  const state = schedulerState.get(scheduler);
  if (!state) throw new Error('Unknown projection lane scheduler');
  return state.lanes.size;
}

export function createProjectionLaneScheduler(): ProjectionLaneScheduler {
  const lanes = new Map<string, Lane>();
  const activity = new ProjectionLaneReadActivity();
  const state = { lanes, activity };
  const getLane = (key: string): Lane => {
    const existing = lanes.get(key);
    if (existing) return existing;
    const created = { tail: Promise.resolve(), pending: 0 };
    lanes.set(key, created);
    return created;
  };

  const reserve = (key: string): Reservation => {
    const lane = getLane(key);
    const previous = lane.tail;
    let release = (): void => undefined;
    lane.pending += 1;
    lane.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { key, lane, previous, release };
  };

  const release = (reservations: readonly Reservation[]): void => {
    for (const reservation of reservations) {
      reservation.lane.pending -= 1;
      reservation.release();
      if (reservation.lane.pending === 0 && lanes.get(reservation.key) === reservation.lane) {
        lanes.delete(reservation.key);
      }
    }
  };

  const scheduler: ProjectionLaneScheduler = {
    run<T>(keys: readonly string[], operation: () => Promise<T>): Promise<T> {
      const canonicalKeys = [...new Set(keys)].sort();
      const reservations = canonicalKeys.map(reserve);
      return Promise.all(reservations.map((reservation) => reservation.previous))
        .then(operation)
        .finally(() => release(reservations));
    }
  };
  schedulerState.set(scheduler, state);
  return scheduler;
}
