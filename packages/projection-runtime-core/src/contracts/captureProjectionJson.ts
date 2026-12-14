import { types } from 'node:util';
import type { ProjectionJsonObject, ProjectionJsonValue } from './sourceCommit';

type Frame = {
  source: object;
  copy: ProjectionJsonObject | ProjectionJsonValue[];
  keys: readonly (string | symbol)[];
  next: number;
  count: number;
};

const objectConstructor = Function.prototype.toString.call(Object);
const arrayConstructor = Function.prototype.toString.call(Array);
const immutableJson = new WeakSet<object>();

function isBuiltinPrototype(prototype: object | null, array: boolean): boolean {
  if (prototype === (array ? Array.prototype : Object.prototype)) return true;
  if (!prototype || types.isProxy(prototype)) return false;
  // A plain record or array can originate in another JS realm.
  const ctor: unknown = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  return (
    typeof ctor === 'function' &&
    !types.isProxy(ctor) &&
    Function.prototype.toString.call(ctor) === (array ? arrayConstructor : objectConstructor) &&
    Object.getOwnPropertyDescriptor(ctor, 'prototype')?.value === prototype
  );
}

function openFrame(source: object): Frame | undefined {
  if (types.isProxy(source)) return undefined;
  const array = Array.isArray(source);
  const keys = dataKeys(source, array);
  if (!keys) return undefined;
  const count = array ? source.length : keys.length;
  return { source, copy: array ? [] : {}, keys, count, next: 0 };
}

function dataKeys(source: object, array: boolean): (string | symbol)[] | undefined {
  if (!isBuiltinPrototype(Object.getPrototypeOf(source) as object | null, array)) return undefined;
  const keys = Reflect.ownKeys(source);
  if (array) {
    const length = (source as unknown[]).length;
    if (keys.length !== length + 1 || keys.pop() !== 'length') return undefined;
  }
  return keys;
}

function hasNonJsonSlots(source: object): boolean {
  // Changing an exotic's prototype does not remove its slots. Native brand
  // checks do not read user properties, unlike Object.prototype.toString.
  return types.isArrayBufferView(source) || types.isAnyArrayBuffer(source) || types.isDate(source) ||
    types.isMap(source) || types.isSet(source) || types.isWeakMap(source) || types.isWeakSet(source) ||
    types.isRegExp(source) || types.isBoxedPrimitive(source) || types.isPromise(source) ||
    types.isArgumentsObject(source) || types.isNativeError(source) || types.isGeneratorObject(source) ||
    types.isMapIterator(source) || types.isSetIterator(source) || types.isExternal(source) || types.isModuleNamespaceObject(source);
}

function dataField(source: object, key: string | symbol, array: boolean, index: number): PropertyDescriptor | undefined {
  if (typeof key !== 'string' || (array && key !== String(index))) return undefined;
  const field = Object.getOwnPropertyDescriptor(source, key);
  return field?.enumerable && Object.hasOwn(field, 'value') ? field : undefined;
}

/** A proof minted by the JSON boundary, not a shallow Object.isFrozen check. */
export function isOwnedProjectionJson(value: unknown): value is ProjectionJsonValue {
  return isJsonPrimitive(value) || (value !== null && typeof value === 'object' && immutableJson.has(value));
}

function jsonMembers(source: object): unknown[] | undefined {
  if (types.isProxy(source)) return undefined;
  const array = Array.isArray(source);
  if (!array && hasNonJsonSlots(source)) return undefined;
  const keys = dataKeys(source, array);
  if (!keys) return undefined;
  const children: unknown[] = [];
  for (const [index, key] of keys.entries()) {
    const field = dataField(source, key, array, index);
    if (!field) return undefined;
    children.push(field.value);
  }
  return children;
}

type Visit = { value: unknown; exiting?: true };

/** Seal a transferred JSON graph in place, including every mutable alias. Never use on borrowed data. */
export function ownProjectionJson(input: unknown): input is ProjectionJsonValue {
  if (isOwnedProjectionJson(input)) return true;
  const pending: Visit[] = [{ value: input }];
  const active = new Set<object>();
  const complete = new Set<object>();
  for (let visit = pending.pop(); visit; visit = pending.pop()) {
    const { value, exiting } = visit;
    if (isOwnedProjectionJson(value)) continue;
    if (!value || typeof value !== 'object') return false;
    if (exiting) {
      active.delete(value);
      complete.add(value);
      continue;
    }
    if (complete.has(value)) continue;
    if (active.has(value)) return false;
    const children = jsonMembers(value);
    if (!children) return false;
    active.add(value);
    pending.push({ value, exiting: true });
    for (const child of children) pending.push({ value: child });
  }
  // Do not partially freeze a graph that fails descriptor or cycle checks.
  for (const value of complete) Object.freeze(value);
  for (const value of complete) immutableJson.add(value);
  return true;
}

function write(frame: Frame, key: string, value: ProjectionJsonValue): void {
  if (Array.isArray(frame.copy)) frame.copy.push(value);
  // Like JSON.parse, define own data without invoking setters for keys like __proto__.
  else Object.defineProperty(frame.copy, key, { value, enumerable: true, configurable: true, writable: true });
}

function isJsonPrimitive(input: unknown): input is Exclude<ProjectionJsonValue, object> {
  return input === null || typeof input === 'string' || typeof input === 'boolean' || (typeof input === 'number' && Number.isFinite(input));
}

/** One iterative pass over the own descriptors, with no callbacks or speculative reads. */
export function captureProjectionJson(input: unknown): ProjectionJsonValue | undefined {
  if (isJsonPrimitive(input)) return input;
  if (!input || typeof input !== 'object') return undefined;
  const root = openFrame(input);
  if (!root) return undefined;
  const copies = new WeakMap<object, Frame>([[input, root]]);
  const stack = [root];
  while (stack.length) {
    const frame = stack[stack.length - 1]!;
    if (frame.next === frame.count) {
      Object.freeze(frame.copy);
      immutableJson.add(frame.copy);
      stack.pop();
      continue;
    }
    if (!captureField(frame, copies, stack)) return undefined;
  }
  return root.copy;
}

function captureField(frame: Frame, copies: WeakMap<object, Frame>, stack: Frame[]): boolean {
  const index = frame.next++;
  const key = frame.keys[index];
  if (typeof key !== 'string') return false;
  const descriptor = dataField(frame.source, key, Array.isArray(frame.copy), index);
  if (!descriptor) return false;
  const value: unknown = descriptor.value;
  if (isJsonPrimitive(value)) {
    write(frame, key, value);
    return true;
  }
  if (!value || typeof value !== 'object') return false;
  const previous = copies.get(value);
  // A link to an unfinished frame is a cycle. Completed aliases are safely shared.
  if (previous) {
    if (!Object.isFrozen(previous.copy)) return false;
    write(frame, key, previous.copy);
    return true;
  }
  const child = openFrame(value);
  if (!child) return false;
  copies.set(value, child);
  write(frame, key, child.copy);
  stack.push(child);
  return true;
}
