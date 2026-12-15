import { isProjectionGreenfieldIdentifier, type ProjectionGreenfieldScope } from '@redemeine/projection-runtime-core';
import type { Collection, Db, Document, MongoClient } from 'mongodb';

export interface MongoGreenfieldProjectionRegistration extends ProjectionGreenfieldScope {
  readonly viewCollection: string;
  /** True only when the definition has no joined aggregate bindings (including edit-only bindings). */
  readonly directOnly: boolean;
  /** The same optional collection supplied to the coordinator registration. */
  readonly changesCollection?: string;
}

export interface MongoGreenfieldProjectionStoreOptions {
  readonly client: MongoClient;
  readonly database: string;
  readonly projections: readonly MongoGreenfieldProjectionRegistration[];
  /** Defaults to "engine". Not accessed by inline direct turns without membership. */
  readonly engineCollection?: string;
  /** Client-side deadline per operation, including the driver's retryable-write attempts. Default 5000. */
  readonly timeoutMS?: number;
}

export interface Namespaces {
  readonly views: Collection<GreenfieldRow>;
  readonly engine: Collection<GreenfieldRow>;
  readonly changes?: Collection<GreenfieldRow>;
  readonly directOnly: boolean;
}

export type GreenfieldRow = Document & { _id: string };

function scopeKey(scope: ProjectionGreenfieldScope): string {
  const { projectionName, projectionGeneration } = scope;
  if (![projectionName, projectionGeneration].every(isProjectionGreenfieldIdentifier)) {
    throw new Error('Invalid greenfield Mongo scope.');
  }
  return JSON.stringify([projectionName, projectionGeneration]);
}

function collectionName(name: string): string {
  if (!isProjectionGreenfieldIdentifier(name) || name.includes('\0') || name.includes('$') || name.startsWith('system.')) {
    throw new Error('Invalid greenfield Mongo collection name.');
  }
  return name;
}

export function registerNamespaces(db: Db, options: MongoGreenfieldProjectionStoreOptions) {
  const engineName = collectionName(options.engineCollection ?? 'engine');
  const viewNames = new Set([engineName]);
  const registrations = new Map<string, Namespaces>();
  const engine = db.collection<GreenfieldRow>(engineName);
  for (const { viewCollection, directOnly, changesCollection, ...scope } of options.projections) {
    const key = scopeKey(scope);
    if (registrations.has(key) || viewNames.has(viewCollection)) throw new Error('Greenfield Mongo views must have exclusive namespaces.');
    viewNames.add(viewCollection);
    registrations.set(key, {
      views: db.collection<GreenfieldRow>(collectionName(viewCollection)), engine, directOnly,
      ...(changesCollection === undefined ? {} : { changes: db.collection<GreenfieldRow>(collectionName(changesCollection)) })
    });
  }
  for (const { changes } of registrations.values()) {
    if (changes && viewNames.has(changes.collectionName)) throw new Error('Greenfield Mongo changes cannot share a view or engine namespace.');
  }
  return (scope: ProjectionGreenfieldScope): Namespaces => {
    const registered = registrations.get(scopeKey(scope));
    if (!registered) throw new Error('Unregistered greenfield Mongo scope.');
    return registered;
  };
}
