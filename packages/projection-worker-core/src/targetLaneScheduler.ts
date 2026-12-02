type Lane = { tail: Promise<void>; pending: number };
type Reservation = { key: string; lane: Lane; previous: Promise<void>; release: () => void };

export interface ProjectionLaneScheduler {
  run<T>(keys: readonly string[], operation: () => Promise<T>): Promise<T>;
}

const schedulerState = new WeakMap<ProjectionLaneScheduler, { lanes: ReadonlyMap<string, Lane>; version: number }>();

export function observeProjectionLanes(scheduler: ProjectionLaneScheduler): number | undefined {
  return schedulerState.get(scheduler)?.version;
}

export function canReuseProjectionRead(scheduler: ProjectionLaneScheduler, stamp: number | undefined, keys: readonly string[]): boolean {
  const state = schedulerState.get(scheduler);
  return state !== undefined && stamp === state.version && keys.every((key) => !state.lanes.has(key));
}

export function observeProjectionLaneCountForTest(scheduler: ProjectionLaneScheduler): number {
  const state = schedulerState.get(scheduler);
  if (!state) throw new Error('Unknown projection lane scheduler');
  return state.lanes.size;
}

export function createProjectionLaneScheduler(): ProjectionLaneScheduler {
  const lanes = new Map<string, Lane>();
  const state = { lanes, version: 0 };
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
    if (reservations.length) state.version += 1;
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
      if (canonicalKeys.length) state.version += 1;
      const reservations = canonicalKeys.map(reserve);
      return Promise.all(reservations.map((reservation) => reservation.previous))
        .then(operation)
        .finally(() => release(reservations));
    }
  };
  schedulerState.set(scheduler, state);
  return scheduler;
}
