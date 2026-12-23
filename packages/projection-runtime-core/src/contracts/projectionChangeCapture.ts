import { types } from 'node:util';
import { enablePatches, Immer, type Draft } from 'immer';
import type { JoinSeedProvenance } from '@redemeine/projection';
import { snapshotJoinSeedHistory } from './joinSeedProvenance';
import { GreenfieldBsonOrder } from './greenfieldBsonOrder';
import { GreenfieldBsonReplacements } from './greenfieldBsonReplacements';
import { recordExactGreenfieldTransition } from './greenfieldViewEdits';
import { certifyGreenfieldViewState, createOwnedGreenfieldState } from './greenfieldViewState';
import { formatProjectionChangePointer, parseProjectionChangePointer } from './projectionChangePatch';
import type { ProjectionChangePatchOperation, ProjectionChangeTransition } from './projectionChanges';
import type { ProjectionJsonValue, ProjectionSourceEvent } from './sourceCommit';

const owned = new WeakSet<object>();
type SeedProvenance = () => readonly JoinSeedProvenance[];
const immer = new Immer({ autoFreeze: true });
const greenfieldImmer = new Immer({ autoFreeze: false });
const objectPrototypes = new Set([Object.prototype, Object.getPrototypeOf(structuredClone({})), null]);
const arrayPrototypes = new Set([Array.prototype, Object.getPrototypeOf(structuredClone([]))]);
let patchesEnabled = false;

export function isOwnedProjectionState(value: unknown): boolean {
  return value !== null && typeof value === 'object' && owned.has(value);
}

function plainContainer(value: object): boolean {
  if (types.isProxy(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (Array.isArray(value) ? arrayPrototypes : objectPrototypes).has(prototype);
}

/** Seal detached data, not validate its JSON schema. Already owned branches are not visited. */
export function ownProjectionState(root: unknown): boolean {
  if (typeof root === 'function' || typeof root === 'symbol') return false;
  if (!root || typeof root !== 'object' || owned.has(root)) return true;
  const pending: (object | undefined)[] = [root];
  const active = new Set<object>();
  const checked = new Set<object>();
  while (pending.length) {
    const value = pending.pop();
    if (value === undefined) {
      const completed = pending.pop()!;
      active.delete(completed);
      checked.add(completed);
      continue;
    }
    if (checked.has(value) || owned.has(value)) continue;
    if (active.has(value) || !plainContainer(value)) return false;
    active.add(value);
    pending.push(value, undefined);
    for (const key of Reflect.ownKeys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field || !('value' in field)) return false;
      const child: unknown = field.value;
      if (typeof child === 'function' || typeof child === 'symbol') return false;
      if (child && typeof child === 'object') pending.push(child);
    }
  }
  // Publish ownership only after the whole input has passed and every new node is frozen.
  for (const value of checked) Object.freeze(value);
  for (const value of checked) owned.add(value);
  return true;
}

type GreenfieldValidation = (...args: Parameters<typeof certifyGreenfieldViewState>) => boolean;

function portableGreenfieldOperand(state: unknown, edit: Exclude<ProjectionChangePatchOperation, { op: 'remove' }>, validate: GreenfieldValidation): boolean {
  const { value } = edit;
  if (typeof value === 'string') {
    let actual = state;
    for (const key of parseProjectionChangePointer(edit.path)!) {
      if (!actual || typeof actual !== 'object' || !Object.hasOwn(actual, key)) return validate(value);
      actual = (actual as Record<string, unknown>)[key];
    }
    if (Object.is(actual, value)) return true;
  }
  return validate(value);
}

export function captureProjectionSourceEvent<T>(
  before: T,
  event: ProjectionSourceEvent,
  recipe: (draft: Draft<T>) => void,
  creating: boolean,
  options?: { readonly greenfieldViewEdits?: true; readonly seedProvenance?: SeedProvenance }
): { state: T; transition?: ProjectionChangeTransition } {
  return capture(before, event, recipe, creating, options?.greenfieldViewEdits === true, undefined, options?.seedProvenance);
}

/** Only the source-linked hosted owner supplies a decoded baseline to this closure. */
export function createOwnedGreenfieldCapture(root: object) {
  const validate = createOwnedGreenfieldState(root);
  return <T>(before: T, event: ProjectionSourceEvent, recipe: (draft: Draft<T>) => void, seedProvenance?: SeedProvenance) =>
    capture(before, event, recipe, false, true, validate, seedProvenance);
}

function capture<T>(
  before: T,
  event: ProjectionSourceEvent,
  recipe: (draft: Draft<T>) => void,
  creating: boolean,
  greenfield: boolean,
  ownedValidate?: GreenfieldValidation,
  seedProvenance?: SeedProvenance
): { state: T; transition?: ProjectionChangeTransition } {
  if (!patchesEnabled) {
    enablePatches();
    patchesEnabled = true;
  }
  const engine = greenfield ? greenfieldImmer : immer;
  const validate = ownedValidate ?? certifyGreenfieldViewState;
  const stableBefore = greenfield ? validate(before) : ownProjectionState(before);
  const [state, patches] = creating ? [engine.produce(before, recipe), []] : engine.produceWithPatches(before, recipe);
  if (!stableBefore) return { state };
  // Immer may report a synthetic replacement even when a primitive stays the same.
  const edits = Object.is(before, state) ? [] : patches;
  const patch: ProjectionChangePatchOperation[] = creating
    ? [{ op: 'add', path: '', value: state as ProjectionJsonValue }]
    : edits.map(({ op, path, value }) =>
        op === 'remove'
          ? { op, path: formatProjectionChangePointer(path) }
          : { op, path: formatProjectionChangePointer(path), value: value as ProjectionJsonValue }
      );
  const order = greenfield && !creating && !Object.is(before, state) ? new GreenfieldBsonOrder() : undefined;
  const replacements =
    order && patch.some((edit) => edit.op === 'replace' && !!edit.value && typeof edit.value === 'object')
      ? new GreenfieldBsonReplacements(before, state, patch, ownedValidate !== undefined)
      : undefined;
  if (!(greenfield ? validate(state, order, replacements?.fields, before) : ownProjectionState(state))) return { state };
  for (const op of patch) {
    if (op.op !== 'remove' && !(greenfield ? portableGreenfieldOperand(state, op, validate) : ownProjectionState(op.value))) return { state };
    Object.freeze(op);
  }
  const seeds = seedProvenance?.();
  const transition = Object.freeze({
    eventId: event.eventId,
    eventIndex: event.eventIndex,
    changeType: creating ? 'create' : patch.length ? 'update' : 'noop',
    patch: Object.freeze(patch),
    ...(seeds?.length ? { joinSeeds: snapshotJoinSeedHistory(seeds) } : {})
  } as const);
  if (greenfield && !creating) {
    recordExactGreenfieldTransition(transition, before, state, order?.changes(before, state, patch), replacements?.edits(patch));
  }
  return { state, transition };
}
