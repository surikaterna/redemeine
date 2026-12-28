import { types } from 'node:util';
import type { ProjectionCommitDefinitionInput } from './commitRegistrationContracts';

export function isProjectionCallback(value: unknown): boolean {
  if (typeof value !== 'function' || types.isGeneratorFunction(value)) return false;
  // Bound generators retain their tag but not V8's generator-function flag.
  const tag = Object.prototype.toString.call(value);
  if (tag === '[object GeneratorFunction]' || tag === '[object AsyncGeneratorFunction]') return false;
  // A method named `class` can have whitespace or comments before `(`, but unlike a class it has no prototype.
  return !Object.hasOwn(value, 'prototype') || !/^class[\s{/]/.test(Function.prototype.toString.call(value));
}

function requireCallback(value: unknown, key: string): void {
  if (!isProjectionCallback(value)) throw new Error(`Projection ${key} must be a non-generator function.`);
}

// Dispatch matches own string keys regardless of enumerability. Capture each value
// once so validation and every later delivery use the same callable.
export function snapshotCallbacks<T extends object>(table: T): Readonly<T> {
  if (!table || typeof table !== 'object' || Array.isArray(table)) throw new Error('Invalid projection callback table.');
  const entries: [string, unknown][] = [];
  for (const key of Object.getOwnPropertyNames(table)) {
    if (!Object.hasOwn(table, key)) continue;
    const callback = Reflect.get(table, key);
    requireCallback(callback, key);
    entries.push([key, callback]);
  }
  return Object.freeze(Object.fromEntries(entries)) as Readonly<T>;
}

export function snapshotDefinition<T>(input: ProjectionCommitDefinitionInput<T>): ProjectionCommitDefinitionInput<T> {
  const {
    name,
    identity,
    initialState,
    subscriptions,
    fromStream,
    deduplication,
    hooks,
    joinMembership,
    joinInitializers,
    joinStreams,
    reverseSubscribeStreams
  } = input;
  requireCallback(identity, 'identity');
  requireCallback(initialState, 'initialState');
  if (!Array.isArray(subscriptions) || subscriptions.length) throw new Error('Greenfield projections require empty subscriptions.');
  return {
    name,
    deduplication,
    identity,
    initialState,
    subscriptions,
    fromStream: { aggregate: fromStream.aggregate, handlers: snapshotCallbacks(fromStream.handlers) },
    ...(hooks !== undefined && { hooks: snapshotCallbacks(hooks) }),
    ...(joinMembership !== undefined && { joinMembership }),
    ...(joinStreams !== undefined && { joinStreams }),
    ...(reverseSubscribeStreams !== undefined && { reverseSubscribeStreams }),
    ...(joinInitializers !== undefined && { joinInitializers: Object.freeze(joinInitializers.map((init) => Object.freeze({ ...init }))) })
  };
}
