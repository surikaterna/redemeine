import { randomUUID } from 'node:crypto';
import {
  type ProjectionChangeTransition,
  type ProjectionContext,
  type ProjectionGreenfieldCommitPlan,
  type ProjectionGreenfieldSnapshot,
  type ProjectionGreenfieldSnapshotRequest,
  type ProjectionGreenfieldTarget,
  type ProjectionGreenfieldViewWrite,
  type ProjectionJsonValue,
  type ProjectionSourceCommit,
  captureProjectionSourceEvent,
  equalProjectionChangeJson,
  isJoinSeedBinding,
  isProjectionGreenfieldIdentifier,
  isProjectionGreenfieldSequence,
  isPortableProjectionChangeJson,
  mergeJoinTargets,
  projectionGreenfieldHistoryKey,
  projectionUuidToBase64Url22
} from '@redemeine/projection-runtime-core';
import { GreenfieldMembership, type GreenfieldMembershipEdit } from './greenfieldMembership';
import type { GreenfieldDefinition, GreenfieldRoute } from './greenfieldRouting';
import { requireSynchronousResult } from './projectionCommitCallbacks';

type Capture = { state: ProjectionJsonValue; transition: ProjectionChangeTransition };
type ReducedView = {
  original: ProjectionGreenfieldTarget | null;
  state: ProjectionJsonValue;
  materializedAt?: number;
  captures?: Capture[];
};

export class GreenfieldProcessingError extends Error {}

function portable(value: unknown): ProjectionJsonValue {
  if (!isPortableProjectionChangeJson(value)) throw new Error('Projection state must be portable JSON.');
  return value;
}

function startView<T>(definition: GreenfieldDefinition<T>, id: string, original: ProjectionGreenfieldTarget | null): ReducedView {
  return {
    original,
    state: structuredClone(portable(original ? original.state : definition.definition.initialState(id))),
    ...(definition.projectionChanges !== undefined ? { captures: [] } : {})
  };
}

function stageContext<T>(definition: GreenfieldDefinition<T>, id: string, eventIndex: number) {
  let open = true;
  let error: Error | undefined;
  const edits: GreenfieldMembershipEdit[] = [];
  function edit(aggregateType: string, aggregateId: string, attach: boolean): void {
    if (!open) throw new Error('Projection handler context is closed.');
    if (!definition.bindings.has(aggregateType) || !isProjectionGreenfieldIdentifier(aggregateId)) {
      error ??= new Error(`Invalid greenfield membership edit for ${aggregateType}.`);
      return;
    }
    edits.push({ targetDocumentId: id, aggregateType, aggregateId, attach, eventIndex });
  }
  const context: ProjectionContext = {
    subscribeTo(aggregate, id) {
      if (isJoinSeedBinding(aggregate)) {
        error ??= new Error('Greenfield subscribeTo join seed tokens are not supported.');
        return;
      }
      const aggregateType = aggregate?.aggregateType;
      if (typeof aggregateType !== 'string') {
        error ??= new Error('Greenfield subscribeTo requires an aggregate with an aggregateType.');
        return;
      }
      edit(aggregateType, id, true);
    },
    unsubscribeFrom: (aggregate, id) => edit(aggregate.aggregateType, id, false)
  };
  return {
    context,
    close() {
      open = false;
    },
    getEdits() {
      if (error) throw error;
      return edits;
    }
  };
}

function applyVisit<T>(definition: GreenfieldDefinition<T>, route: GreenfieldRoute<T>, id: string, view: ReducedView, members: GreenfieldMembership): void {
  const { eventIndex } = route.source;
  const staged = stageContext(definition, id, eventIndex);
  const { event } = route;
  const before = view.state;
  let capture: ReturnType<typeof captureProjectionSourceEvent<T>>;
  try {
    capture = captureProjectionSourceEvent(
      before as T,
      route.source,
      (draft) => {
        requireSynchronousResult(route.handler(draft, event, staged.context), 'handler');
        requireSynchronousResult(definition.definition.hooks?.afterEach?.(draft, event), 'afterEach');
      },
      false
    );
  } finally {
    staged.close();
  }
  const state = portable(capture.state);
  const changed = !equalProjectionChangeJson(before, state);
  view.state = changed ? state : before;
  if (!view.original && (changed || route.memberKey === undefined)) view.materializedAt ??= eventIndex;
  if (!capture.transition) throw new Error('Could not capture projection state transition.');
  view.captures?.push({
    state: view.state,
    transition: changed ? capture.transition : { eventId: route.source.eventId, eventIndex, changeType: 'noop', patch: [] }
  });
  for (const edit of staged.getEdits()) members.stage(edit);
}

function getTarget(snapshot: ProjectionGreenfieldSnapshot, id: string): ProjectionGreenfieldTarget | null {
  const view = snapshot.targets.get(id);
  if (view === undefined) throw new Error(`View ${id} was not observed.`);
  if (
    view &&
    (!isProjectionGreenfieldSequence(view.version.revision) ||
      !isProjectionGreenfieldIdentifier(view.version.incarnation) ||
      (view.sequence !== undefined && !isProjectionGreenfieldSequence(view.sequence)))
  ) {
    throw new Error(`Invalid persisted version or marker for view ${id}.`);
  }
  return view;
}

function resolveView<T>(
  definition: GreenfieldDefinition<T>,
  id: string,
  commitSequence: number,
  snapshot: ProjectionGreenfieldSnapshot,
  views: Map<string, ReducedView>
): ReducedView | undefined {
  const existing = views.get(id);
  if (existing) return existing;
  const original = getTarget(snapshot, id);
  if (original?.sequence !== undefined && original.sequence >= commitSequence) return undefined;
  const view = startView(definition, id, original);
  views.set(id, view);
  return view;
}

function reduceViewVisits<T>(
  definition: GreenfieldDefinition<T>,
  routes: readonly GreenfieldRoute<T>[],
  snapshot: ProjectionGreenfieldSnapshot,
  commitSequence: number,
  members: GreenfieldMembership
): Map<string, ReducedView> {
  const views = new Map<string, ReducedView>();
  for (const route of routes) {
    const targets =
      route.memberKey === undefined ? [...new Set(route.candidates)].sort() : mergeJoinTargets([...members.targets(route.memberKey)], route.candidates);
    for (const id of targets) {
      const view = resolveView(definition, id, commitSequence, snapshot, views);
      if (view) applyVisit(definition, route, id, view, members);
    }
  }
  return views;
}

function finalTransitions(view: ReducedView, createdAt: number): readonly ProjectionChangeTransition[] {
  const selected = (view.captures ?? []).filter(({ transition }) => transition.eventIndex >= createdAt);
  return selected.map(({ state, transition }, index) =>
    !view.original && index === 0 ? { ...transition, changeType: 'create', patch: [{ op: 'add', path: '', value: state }] } : transition
  );
}

function buildPlan(
  definition: Pick<GreenfieldDefinition<unknown>, 'projectionChanges'>,
  commit: ProjectionSourceCommit,
  request: ProjectionGreenfieldSnapshotRequest,
  views: ReadonlyMap<string, ReducedView>,
  members: GreenfieldMembership
): ProjectionGreenfieldCommitPlan | undefined {
  const { writes, attachedAt } = members.finish();
  const { projectionName, projectionGeneration, sourceId, progressPlacement } = request;
  const scope = { projectionName, projectionGeneration };
  const { commitId, commitSequence } = commit;
  const viewWrites: ProjectionGreenfieldViewWrite[] = [];
  const targets: NonNullable<ProjectionGreenfieldCommitPlan['history']>['targets'][number][] = [];
  for (const id of [...views.keys()].sort()) {
    const view = views.get(id)!;
    const createdAt = Math.min(view.materializedAt ?? Infinity, attachedAt.get(id) ?? Infinity);
    if (!view.original && createdAt === Infinity) continue;
    const expectedVersion = view.original?.version ?? null;
    const revision = (expectedVersion?.revision ?? 0) + 1;
    if (!Number.isSafeInteger(revision)) throw new Error('Projection view revision exhausted.');
    viewWrites.push({
      targetDocumentId: id,
      state: view.state,
      expectedVersion,
      nextVersion: { revision, incarnation: expectedVersion?.incarnation ?? randomUUID() }
    });
    if (definition.projectionChanges !== undefined)
      targets.push({
        targetDocumentId: id,
        previousRevision: expectedVersion?.revision ?? null,
        revision,
        transitions: finalTransitions(view, view.original ? 0 : createdAt)
      });
  }
  if (!viewWrites.length) return undefined;
  const applicationId = randomUUID();
  return {
    ...scope,
    applicationId,
    sourceId,
    commitId,
    commitSequence,
    progressPlacement,
    sourceProgressKey: projectionUuidToBase64Url22(sourceId),
    views: viewWrites,
    members: writes,
    ...(definition.projectionChanges === undefined
      ? {}
      : {
          history: {
            ...scope,
            kind: 'changes',
            collection: definition.projectionChanges,
            sourceId,
            commitId,
            commitSequence,
            applicationId,
            _id: projectionGreenfieldHistoryKey(scope, sourceId, commitId, applicationId),
            targets
          }
        })
  };
}

function planning<T>(callback: () => T): T {
  try {
    return callback();
  } catch (error) {
    throw new GreenfieldProcessingError(error instanceof Error ? error.message : 'Projection planning failed.', { cause: error });
  }
}

export async function reduceGreenfieldCommit<T>(
  definition: GreenfieldDefinition<T>,
  commit: ProjectionSourceCommit,
  request: ProjectionGreenfieldSnapshotRequest,
  routes: readonly GreenfieldRoute<T>[],
  snapshot: ProjectionGreenfieldSnapshot
): Promise<ProjectionGreenfieldCommitPlan | undefined> {
  const members = planning(() => new GreenfieldMembership(request, snapshot, definition.bindings));
  const views = planning(() => reduceViewVisits(definition, routes, snapshot, commit.commitSequence, members));
  await members.loadEditedRows();
  return planning(() => buildPlan(definition, commit, request, views, members));
}
