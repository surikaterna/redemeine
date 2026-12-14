import {
  type ProjectionGreenfieldCommitPlan,
  type ProjectionGreenfieldCommitStore,
  type ProjectionGreenfieldHistoryReceipt,
  type ProjectionGreenfieldMemberBinding,
  type ProjectionGreenfieldMembers,
  type ProjectionGreenfieldMemberWrite,
  type ProjectionGreenfieldScope,
  type ProjectionGreenfieldSnapshot,
  type ProjectionGreenfieldSnapshotRequest,
  type ProjectionGreenfieldTarget,
  type ProjectionGreenfieldViewVersion,
  type ProjectionGreenfieldWriteOutcome,
  type ProjectionJsonValue,
  freezeJoinSeedEdges,
  ProjectionGreenfieldSnapshotError,
  projectionGreenfieldCursorKey,
  projectionGreenfieldMemberKey,
  projectionUuidToBase64Url22,
  validateJoinMembershipSeeds,
  validateJoinTargetSet
} from '@redemeine/projection-runtime-core';
import { randomUUID } from 'node:crypto';

type View = { state: ProjectionJsonValue; version: ProjectionGreenfieldViewVersion; sourceProgress: Readonly<Record<string, number>> };
type MemberRow = { kind: 'members' } & ProjectionGreenfieldMembers;
type CursorRow = { kind: 'cursor'; sequence: number };
type State = { views: Map<string, View>; engine: Map<string, MemberRow | CursorRow>; history: Map<string, ProjectionGreenfieldHistoryReceipt> };
type Stage = 'view' | 'cursor' | 'members' | 'changes';

export interface InMemoryGreenfieldProjectionStoreOptions {
  readonly views?: readonly (ProjectionGreenfieldScope & {
    targetDocumentId: string;
    state: ProjectionJsonValue;
    version?: ProjectionGreenfieldViewVersion;
  })[];
  readonly memberships?: readonly (ProjectionGreenfieldScope & ProjectionGreenfieldMemberWrite)[];
  /** Synchronous reference-model fault injection; a throw aborts before publication. */
  readonly beforeStage?: (stage: Stage) => void;
}

function viewKey(scope: ProjectionGreenfieldScope, targetDocumentId: string): string {
  return JSON.stringify([scope.projectionName, scope.projectionGeneration, targetDocumentId]);
}

function getTarget(state: State, request: ProjectionGreenfieldSnapshotRequest, id: string): ProjectionGreenfieldTarget | null {
  const view = state.views.get(viewKey(request, id));
  const sequence = readSequence(state, request, view, id);
  if (!view && sequence !== undefined) throw new ProjectionGreenfieldSnapshotError(`Cursor references missing view ${id}.`);
  return view ? structuredClone({ state: view.state, version: view.version, ...(sequence === undefined ? {} : { sequence }) }) : null;
}

function readSequence(state: State, request: ProjectionGreenfieldSnapshotRequest, view: View | undefined, id: string): number | undefined {
  if (request.progressPlacement === 'in_document') return view?.sourceProgress[projectionUuidToBase64Url22(request.sourceId)];
  const cursor = state.engine.get(projectionGreenfieldCursorKey(request, id, request.sourceId));
  return cursor?.kind === 'cursor' ? cursor.sequence : undefined;
}

function memberRows(state: State, scope: ProjectionGreenfieldScope, bindings: readonly ProjectionGreenfieldMemberBinding[]) {
  const loaded = new Map<string, ProjectionGreenfieldMembers>();
  for (const binding of bindings) {
    const key = projectionGreenfieldMemberKey(scope, binding);
    const row = state.engine.get(key);
    if (row?.kind === 'members') {
      const { targetDocumentIds, seeds } = row;
      loaded.set(key, { targetDocumentIds: [...targetDocumentIds], ...(seeds && { seeds }) });
    }
  }
  return loaded;
}

function editedMemberRows(state: State, scope: ProjectionGreenfieldScope, bindings: readonly ProjectionGreenfieldMemberBinding[]) {
  const rows = memberRows(state, scope, bindings);
  for (const { targetDocumentIds } of rows.values()) {
    const missing = targetDocumentIds.find((id) => !state.views.has(viewKey(scope, id)));
    if (missing !== undefined) throw new ProjectionGreenfieldSnapshotError(`Persisted membership references missing view ${missing}.`);
  }
  return rows;
}

function versionMatches(current: View | undefined, expected: ProjectionGreenfieldViewVersion | null): boolean {
  if (!expected) return current === undefined;
  return current?.version.revision === expected.revision && current.version.incarnation === expected.incarnation;
}

/** Atomic, copy-on-write reference for the greenfield port. Seed data is installed only at construction. */
export class InMemoryGreenfieldProjectionStore implements ProjectionGreenfieldCommitStore {
  readonly joinSeedCapability = 'atomic-v1';
  private state: State = { views: new Map(), engine: new Map(), history: new Map() };
  private readonly beforeStage: InMemoryGreenfieldProjectionStoreOptions['beforeStage'];

  constructor(options: InMemoryGreenfieldProjectionStoreOptions = {}) {
    this.beforeStage = options.beforeStage;
    for (const entry of options.views ?? [])
      this.state.views.set(viewKey(entry, entry.targetDocumentId), {
        state: structuredClone(entry.state),
        version: structuredClone(entry.version ?? { revision: 1, incarnation: randomUUID() }),
        sourceProgress: {}
      });
    for (const entry of options.memberships ?? []) {
      validateJoinMembershipSeeds(entry);
      if (entry.targetDocumentIds.length) this.state.engine.set(projectionGreenfieldMemberKey(entry, entry), memberRow(entry));
    }
  }

  async loadProjectionSourceCommitSnapshot<T>(
    request: ProjectionGreenfieldSnapshotRequest,
    callback: (snapshot: ProjectionGreenfieldSnapshot) => Promise<T>
  ): Promise<T> {
    const state = this.state;
    const memberships = memberRows(state, request, request.routedMemberships);
    const ids = new Set(request.targetDocumentIds);
    for (const { targetDocumentIds } of memberships.values()) for (const id of targetDocumentIds) ids.add(id);
    const targets = new Map([...ids].map((id) => [id, getTarget(state, request, id)]));
    return callback({ targets, memberships, loadMemberships: async (bindings) => editedMemberRows(state, request, bindings) });
  }

  async commitProjectionSourceCommit(plan: ProjectionGreenfieldCommitPlan): Promise<ProjectionGreenfieldWriteOutcome> {
    const current = this.state;
    if (plan.views.some((view) => !versionMatches(current.views.get(viewKey(plan, view.targetDocumentId)), view.expectedVersion))) {
      return { status: 'retryable', reason: 'Projection view version conflict.' };
    }
    if (plan.history && current.history.has(plan.history._id)) {
      return { status: 'terminal', reason: 'Projection history application identity collision.' };
    }
    try {
      for (const write of plan.members) {
        validateJoinTargetSet(write.targetDocumentIds);
        validateJoinMembershipSeeds(write);
      }
    } catch (error) {
      return { status: 'terminal', reason: error instanceof Error ? error.message : 'Invalid membership write.' };
    }
    const next = {
      views: new Map(current.views),
      engine: plan.members.length || plan.progressPlacement === 'own_record' ? new Map(current.engine) : current.engine,
      history: plan.history ? new Map(current.history) : current.history
    };
    try {
      this.stageViewWrites(next, plan);
      this.stageOtherWrites(next, plan);
    } catch (error) {
      return { status: 'retryable', reason: error instanceof Error ? error.message : 'In-memory staging failed.' };
    }
    this.state = next;
    return { status: 'committed' };
  }

  readView(scope: ProjectionGreenfieldScope, targetDocumentId: string): ProjectionJsonValue | null {
    const view = this.state.views.get(viewKey(scope, targetDocumentId));
    return view ? structuredClone(view.state) : null;
  }

  inspectTarget(
    request: Pick<ProjectionGreenfieldSnapshotRequest, keyof ProjectionGreenfieldScope | 'sourceId' | 'progressPlacement'>,
    targetDocumentId: string
  ): ProjectionGreenfieldTarget | null {
    return getTarget(this.state, { ...request, targetDocumentIds: [], routedMemberships: [] }, targetDocumentId);
  }

  inspectMembers(scope: ProjectionGreenfieldScope, binding: ProjectionGreenfieldMemberBinding): readonly string[] {
    return memberRows(this.state, scope, [binding]).get(projectionGreenfieldMemberKey(scope, binding))?.targetDocumentIds ?? [];
  }

  inspectHistory(): readonly ProjectionGreenfieldHistoryReceipt[] {
    return structuredClone([...this.state.history.values()]);
  }

  inspectEngine() {
    return structuredClone([...this.state.engine].map(([_id, row]) => ({ _id, ...row })));
  }

  private stageViewWrites(state: State, plan: ProjectionGreenfieldCommitPlan): void {
    for (const view of plan.views) {
      this.beforeStage?.('view');
      const { targetDocumentId, nextVersion } = view;
      const key = viewKey(plan, targetDocumentId);
      const sourceProgress = state.views.get(key)?.sourceProgress ?? {};
      state.views.set(key, {
        state: structuredClone(view.state),
        version: { ...nextVersion },
        sourceProgress: plan.progressPlacement === 'in_document' ? { ...sourceProgress, [plan.sourceProgressKey]: plan.commitSequence } : sourceProgress
      });
      if (plan.progressPlacement === 'own_record') {
        this.beforeStage?.('cursor');
        state.engine.set(projectionGreenfieldCursorKey(plan, targetDocumentId, plan.sourceId), { kind: 'cursor', sequence: plan.commitSequence });
      }
    }
  }

  private stageOtherWrites(state: State, plan: ProjectionGreenfieldCommitPlan): void {
    for (const write of plan.members) {
      this.beforeStage?.('members');
      const key = projectionGreenfieldMemberKey(plan, write);
      if (write.targetDocumentIds.length) state.engine.set(key, memberRow(write));
      else state.engine.delete(key);
    }
    if (plan.history) {
      this.beforeStage?.('changes');
      state.history.set(plan.history._id, structuredClone(plan.history));
    }
  }
}

function memberRow({ targetDocumentIds, seeds }: ProjectionGreenfieldMembers): MemberRow {
  return { kind: 'members', targetDocumentIds: [...targetDocumentIds], ...(seeds && { seeds: freezeJoinSeedEdges(seeds) }) };
}
