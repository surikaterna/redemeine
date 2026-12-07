import {
  certifyGreenfieldViewState, isPortableProjectionChangeJson, isProjectionGreenfieldIdentifier, isProjectionGreenfieldSequence,
  type ProjectionGreenfieldMemberBinding, type ProjectionGreenfieldSnapshot, type ProjectionGreenfieldSnapshotRequest,
  ProjectionGreenfieldSnapshotError, type ProjectionGreenfieldTarget, projectionGreenfieldCursorKey,
  projectionGreenfieldMemberKey, projectionUuidToBase64Url22, requestsGreenfieldViewEdits
} from '@redemeine/projection-runtime-core';
import { BSON, type Collection, type Document, type FindOptions } from 'mongodb';
import type { GreenfieldRow, Namespaces } from './namespaces';
import { binary } from './transactions';
import { observeCapacity, type ViewCapacity } from './viewCapacity';

function rows<T extends Document = GreenfieldRow>(collection: Collection<GreenfieldRow>, ids: readonly string[], options: FindOptions, projection?: Document): Promise<T[]> {
  if (!ids.length) return Promise.resolve([]);
  return collection.find<T>(
    { _id: ids.length === 1 ? ids[0]! : { $in: ids } },
    { ...options, collation: binary, ...(ids.length === 1 && { limit: 1, singleBatch: true }), ...(projection && { projection }) }
  ).toArray();
}

function readMemberships(loaded: readonly Document[]): Map<string, readonly string[]> {
  const result = new Map<string, readonly string[]>();
  for (const { _id, kind, targetDocumentIds } of loaded) {
    if (kind !== 'members' || !Array.isArray(targetDocumentIds) || !targetDocumentIds.length
      || !targetDocumentIds.every(isProjectionGreenfieldIdentifier)) {
      throw new ProjectionGreenfieldSnapshotError(`Invalid Mongo membership row ${_id}.`);
    }
    result.set(_id, targetDocumentIds);
  }
  return result;
}

function readCursors(loaded: readonly Document[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const { _id, kind, sequence } of loaded) {
    if (kind !== 'cursor' || !isProjectionGreenfieldSequence(sequence)) {
      throw new ProjectionGreenfieldSnapshotError(`Invalid Mongo cursor row ${_id}.`);
    }
    result.set(_id, sequence);
  }
  return result;
}

export type OwnDecodedTarget = (target: ProjectionGreenfieldTarget) => void;

function target(id: string, view: Document | undefined, sequence: unknown, capture: boolean,
  ownDecodedTarget?: OwnDecodedTarget
): ProjectionGreenfieldTarget | null {
  if (sequence !== undefined && (!view || !isProjectionGreenfieldSequence(sequence))) {
    throw new ProjectionGreenfieldSnapshotError(`Invalid Mongo marker for view ${id}.`);
  }
  if (!view) return null;
  const { state, revision, incarnation } = view;
  const owned = capture && ownDecodedTarget && state && typeof state === 'object';
  if (!isProjectionGreenfieldSequence(revision) || !isProjectionGreenfieldIdentifier(incarnation)
    || !(owned || (capture ? certifyGreenfieldViewState(state) : isPortableProjectionChangeJson(state)))) {
    throw new ProjectionGreenfieldSnapshotError(`Invalid Mongo view ${id}.`);
  }
  const result = { state, version: Object.freeze({ revision, incarnation }), ...(sequence === undefined ? {} : { sequence }) };
  if (owned) ownDecodedTarget(result);
  return result;
}

export class SnapshotRead {
  readonly observed: ViewCapacity[] = [];
  private readonly existingIds = new Set<string>();
  private open = true;

  constructor(
    private readonly ns: Namespaces,
    private readonly request: ProjectionGreenfieldSnapshotRequest,
    private readonly options: FindOptions,
    private readonly ownDecodedTarget?: OwnDecodedTarget
  ) {}

  async run<T>(callback: (snapshot: ProjectionGreenfieldSnapshot) => Promise<T>): Promise<T> {
    const memberships = await this.memberships(this.request.routedMemberships);
    const ids = new Set(this.request.targetDocumentIds);
    for (const targetIds of memberships.values()) for (const id of targetIds) ids.add(id);
    const targets = await this.targets([...ids]);
    try {
      return await callback({ targets, memberships, loadMemberships: (bindings) => this.editedMemberships(bindings) });
    } finally {
      this.open = false;
    }
  }

  private async memberships(bindings: readonly ProjectionGreenfieldMemberBinding[]) {
    const keys = [...new Set(bindings.map((binding) => projectionGreenfieldMemberKey(this.request, binding)))];
    return readMemberships(await rows(this.ns.engine, keys, this.options));
  }

  private async targets(ids: readonly string[]) {
    const { sourceId, progressPlacement } = this.request;
    const inline = progressPlacement === 'in_document';
    const capture = requestsGreenfieldViewEdits(this.request);
    const key = projectionUuidToBase64Url22(sourceId);
    const views = new Map<string, { row: GreenfieldRow; raw: Buffer }>();
    for (const raw of await rows<Buffer>(this.ns.views, ids, { ...this.options, raw: true })) {
      const row = BSON.deserialize(raw, { bsonRegExp: true }) as GreenfieldRow;
      views.set(row._id, { row, raw });
    }
    for (const id of views.keys()) this.existingIds.add(id);
    const cursors = inline ? undefined : readCursors(await rows(this.ns.engine,
      ids.map((id) => projectionGreenfieldCursorKey(this.request, id, sourceId)), this.options));
    return new Map(ids.map((id) => {
      const view = views.get(id);
      const sequence = cursors ? cursors.get(projectionGreenfieldCursorKey(this.request, id, sourceId)) : view?.row.sourceProgress?.[key];
      const observed = target(id, view?.row, sequence, capture, this.ownDecodedTarget);
      if (view && observed) this.observed.push(observeCapacity(this.ns, observed.version, inline ? key : undefined, view.row, view.raw, capture));
      return [id, observed];
    }));
  }

  private async editedMemberships(bindings: readonly ProjectionGreenfieldMemberBinding[]) {
    if (!this.open || this.ns.directOnly) {
      throw new ProjectionGreenfieldSnapshotError('Membership reads require an open joined Mongo snapshot.');
    }
    const memberships = await this.memberships(bindings);
    const unseen = new Set<string>();
    for (const ids of memberships.values()) for (const id of ids) {
      if (!this.existingIds.has(id)) unseen.add(id);
    }
    const loaded = await rows(this.ns.views, [...unseen], this.options, { _id: 1 });
    if (loaded.length !== unseen.size) throw new ProjectionGreenfieldSnapshotError('Mongo membership references a missing view.');
    for (const row of loaded) this.existingIds.add(row._id);
    return memberships;
  }
}
