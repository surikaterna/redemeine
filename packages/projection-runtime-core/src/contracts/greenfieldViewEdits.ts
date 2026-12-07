import type {
  ProjectionGreenfieldSnapshotRequest, ProjectionGreenfieldViewVersion, ProjectionGreenfieldViewWrite
} from './greenfieldCommitStore';
import type { GreenfieldBsonOrderEdit } from './greenfieldBsonOrder';
import type { ProjectionChangePatchOperation, ProjectionChangeTransition } from './projectionChanges';
import type { ProjectionJsonValue } from './sourceCommit';

type LiveEdit = ProjectionChangePatchOperation | GreenfieldBsonOrderEdit;
type Capture = { before: unknown; after: unknown; edits: readonly LiveEdit[] };
type ViewEdits = {
  readonly version: ProjectionGreenfieldViewVersion;
  readonly before: unknown;
  readonly after: ProjectionJsonValue;
  readonly batches: readonly (readonly LiveEdit[])[];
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
  transition: ProjectionChangeTransition, before: unknown, after: unknown, order: readonly GreenfieldBsonOrderEdit[] = [],
  live: readonly ProjectionChangePatchOperation[] = transition.patch
): void {
  const edits = order.length ? Object.freeze([...live, ...order.map((edit) => Object.freeze(edit))]) : Object.freeze(live);
  captures.set(transition, { before, after, edits });
}

/** @internal Attach by write identity, never to the public serialized plan. */
export function attachGreenfieldViewEdits(
  write: ProjectionGreenfieldViewWrite, before: unknown, transitions: readonly ProjectionChangeTransition[]
): void {
  const recorder = beginGreenfieldViewEdits(before);
  for (const transition of transitions) recorder.append(transition);
  recorder.attach(write);
}

/** @internal Retain ordered operands, not all intermediate roots when history is disabled. */
export function beginGreenfieldViewEdits(before: unknown) {
  const batches: (readonly LiveEdit[])[] = [];
  let latest = before;
  let valid = true;
  return {
    append(transition: ProjectionChangeTransition): void {
      if (!valid) return;
      const capture = captures.get(transition);
      if (!capture || !Object.is(capture.before, latest)) {
        valid = false;
        return;
      }
      latest = capture.after;
      batches.push(capture.edits);
    },
    attach(write: ProjectionGreenfieldViewWrite): void {
      const version = write.expectedVersion;
      if (!valid || !version || !batches.length || !Object.is(latest, write.state)) return;
      valid = false;
      hints.set(write, Object.freeze({ version, before, after: write.state, batches: Object.freeze(batches) }));
    }
  };
}

/** @internal Adapters must also authenticate against their own observed state and version. */
export function readGreenfieldViewEdits(write: ProjectionGreenfieldViewWrite): ViewEdits | undefined {
  const hint = hints.get(write);
  return hint && hint.version === write.expectedVersion && Object.is(hint.after, write.state) ? hint : undefined;
}
