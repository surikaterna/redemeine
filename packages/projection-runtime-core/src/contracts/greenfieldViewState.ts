import { types } from 'node:util';
import { isPortableProjectionChangeKey } from './projectionChangeJson';
import { isPlainProjectionJsonObject, type ProjectionJsonValue } from './sourceCommit';

type Observer = {
  container(value: object, keys: readonly PropertyKey[]): void;
  child(parent: object, key: PropertyKey, value: object): void;
};
type FieldComparison = { field(key: string, value: unknown): void; finish(): void };
type CompareFields = (container: object, keys: readonly PropertyKey[]) => FieldComparison | undefined;
type Frame = { readonly container: object; readonly exiting: boolean; readonly previous?: object };
type Turn = WeakSet<object>;
const certified = new WeakSet<object>();
const namedKeys = new WeakMap<object, readonly string[]>();
const arrayPrototypes = new Set([Array.prototype, Object.getPrototypeOf(structuredClone([]))]);
const unpairedSurrogate = /[\uD800-\uDFFF]/u;

function isPortablePrimitive(value: unknown): boolean {
  if (typeof value === 'string') return !unpairedSurrogate.test(value);
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  return value === null || typeof value === 'boolean';
}

function portableShape(value: object, array: boolean, keys: readonly PropertyKey[]): boolean {
  if (array) {
    return arrayPrototypes.has(Object.getPrototypeOf(value))
      && keys.length === (value as unknown[]).length + 1 && keys.at(-1) === 'length';
  }
  if (!isPlainProjectionJsonObject(value) || Object.hasOwn(value, '__proto__')) return false;
  const member = (key: string) => Object.getOwnPropertyDescriptor(value, key)?.value;
  return member('_bsontype') == null && (typeof member('$ref') !== 'string' || member('$id') == null);
}

function certifiedPeer(value: unknown, current: unknown, turn?: Turn): object | undefined {
  return value && typeof value === 'object' && (certified.has(value) || turn?.has(value))
    && Array.isArray(value) === Array.isArray(current) ? value : undefined;
}

function previousMember(previous: object | undefined, key: string): unknown {
  return previous && Object.hasOwn(previous, key) ? (previous as Record<string, unknown>)[key] : undefined;
}

function portableMember(value: unknown, previous: object | undefined, key: string): boolean {
  const old = previousMember(previous, key);
  // Missing old fields use undefined, which is not a certified primitive.
  return (old !== undefined && Object.is(value, old)) || isPortablePrimitive(value);
}

function enqueue(frame: Frame, pending: Frame[], observer?: Observer, compareFields?: CompareFields, turn?: Turn): boolean {
  const { container, previous } = frame;
  if (types.isProxy(container)) return false;
  const array = Array.isArray(container);
  const keys = Reflect.ownKeys(container);
  if (!portableShape(container, array, keys)) return false;
  observer?.container(container, keys);
  const compare = compareFields?.(container, keys);
  const size = keys.length - (array ? 1 : 0);
  for (let index = 0; index < size; index++) {
    const key = keys[index];
    if (typeof key !== 'string' || !(array ? key === String(index) : isPortableProjectionChangeKey(key))) return false;
    const field = Object.getOwnPropertyDescriptor(container, key);
    if (!field?.enumerable || !('value' in field)) return false;
    const child: unknown = field.value;
    compare?.field(key, child);
    if (child && typeof child === 'object') {
      if (certified.has(child) || turn?.has(child)) continue;
      const old = previousMember(previous, key);
      if (turn && old && typeof old === 'object') turn.add(old);
      if (turn && child === old) continue;
      observer?.child(container, key, child);
      const peer = certifiedPeer(old, child, turn);
      pending.push({ container: child, exiting: false, ...(peer && { previous: peer }) });
    } else if (!portableMember(child, previous, key)) return false;
  }
  compare?.finish();
  if (!array && !turn) namedKeys.set(container, Object.freeze(keys as string[]));
  return true;
}

/** @internal Validate, observe key order, and seal detached/finalized data in the same pass. */
export function certifyGreenfieldViewState(root: unknown, observer?: Observer, compareFields?: CompareFields,
  observed?: unknown
): root is ProjectionJsonValue {
  return validateState(root, observer, compareFields, observed);
}

/** Source-linked by the hosted owner; the mutable baseline is never globally certified. */
export function createOwnedGreenfieldState(root: object) {
  const turn: Turn = new WeakSet([root]);
  return (value: unknown, observer?: Observer, compareFields?: CompareFields, observed?: unknown) =>
    validateState(value, observer, compareFields, observed, turn);
}

function validateState(root: unknown, observer?: Observer, compareFields?: CompareFields, observed?: unknown,
  turn?: Turn
): root is ProjectionJsonValue {
  if (!root || typeof root !== 'object') return isPortablePrimitive(root);
  if (certified.has(root) || turn?.has(root)) return true;
  const active = new Set<object>();
  const complete = new Set<object>();
  const previous = certifiedPeer(observed, root, turn);
  const pending: Frame[] = [{ container: root, exiting: false, ...(previous && { previous }) }];
  for (let frame = pending.pop(); frame; frame = pending.pop()) {
    const { container, exiting } = frame;
    if (exiting) {
      active.delete(container);
      complete.add(container);
      continue;
    }
    if (certified.has(container) || turn?.has(container) || complete.has(container)) continue;
    if (active.has(container)) return false;
    active.add(container);
    pending.push({ container, exiting: true });
    if (!enqueue(frame, pending, observer, compareFields, turn)) return false;
  }
  for (const container of complete) Object.freeze(container);
  for (const container of complete) (turn ?? certified).add(container);
  return true;
}

/** @internal Snapshot provenance still requires the adapter's own version fence. */
export function isCertifiedGreenfieldViewState(value: unknown): value is ProjectionJsonValue {
  return value && typeof value === 'object' ? certified.has(value) : isPortablePrimitive(value);
}

/** @internal Reuse keys from certification instead of enumerating the old and new records again. */
export function greenfieldViewObjectKeys(value: object): readonly string[] | undefined {
  return certified.has(value) ? namedKeys.get(value) : undefined;
}
