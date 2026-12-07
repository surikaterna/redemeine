import type {
  ProjectionGreenfieldSnapshotRequest, ProjectionGreenfieldViewVersion, ProjectionGreenfieldViewWrite
} from './greenfieldCommitStore';
import type { ProjectionChangePatchOperation, ProjectionChangeTransition } from './projectionChanges';
import type { ProjectionJsonValue } from './sourceCommit';

type Capture = { before: unknown; after: unknown };
type ViewEdits = {
  readonly version: ProjectionGreenfieldViewVersion;
  readonly before: unknown;
  readonly after: ProjectionJsonValue;
  readonly batches: readonly (readonly ProjectionChangePatchOperation[])[];
};

const requests = new WeakSet<ProjectionGreenfieldSnapshotRequest>();
const captures = new WeakMap<ProjectionChangeTransition, Capture>();
const hints = new WeakMap<ProjectionGreenfieldViewWrite, ViewEdits>();

/** @internal The controlled coordinator opts in; ordinary snapshot callbacks are unchanged. */
export function requestGreenfieldViewEdits(request: ProjectionGreenfieldSnapshotRequest): void {
  requests.add(request);
}

/** @internal */
export function requestsGreenfieldViewEdits(request: ProjectionGreenfieldSnapshotRequest): boolean {
  return requests.has(request);
}

/** Only the capture implementation may attest its immutable, portable, order-exact transitions. */
export function recordExactGreenfieldTransition(
  transition: ProjectionChangeTransition, before: unknown, after: unknown
): void {
  captures.set(transition, { before, after });
}

/** @internal Attach by write identity, never to the public serialized plan. */
export function attachGreenfieldViewEdits(
  write: ProjectionGreenfieldViewWrite, before: unknown, transitions: readonly ProjectionChangeTransition[]
): void {
  const version = write.expectedVersion;
  if (!version || !transitions.length) return;
  const batches: (readonly ProjectionChangePatchOperation[])[] = [];
  let state = before;
  for (const transition of transitions) {
    const capture = captures.get(transition);
    if (!capture || !Object.is(capture.before, state)) return;
    state = capture.after;
    batches.push(transition.patch);
  }
  if (!Object.is(state, write.state)) return;
  hints.set(write, Object.freeze({ version, before, after: write.state, batches: Object.freeze(batches) }));
}

/** @internal Adapters must also authenticate against their own observed state and version. */
export function readGreenfieldViewEdits(write: ProjectionGreenfieldViewWrite): ViewEdits | undefined {
  const hint = hints.get(write);
  return hint && hint.version === write.expectedVersion && Object.is(hint.after, write.state) ? hint : undefined;
}
