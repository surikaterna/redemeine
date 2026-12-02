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

function isBuiltinPrototype(prototype: object | null, array: boolean): boolean {
  if (prototype === (array ? Array.prototype : Object.prototype)) return true;
  if (!prototype || types.isProxy(prototype)) return false;
  // A plain record or array can originate in another JS realm.
  const ctor: unknown = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  return typeof ctor === 'function' && !types.isProxy(ctor) &&
    Function.prototype.toString.call(ctor) === (array ? arrayConstructor : objectConstructor) &&
    Object.getOwnPropertyDescriptor(ctor, 'prototype')?.value === prototype;
}

function openFrame(source: object): Frame | undefined {
  if (types.isProxy(source)) return undefined;
  const array = Array.isArray(source);
  if (!isBuiltinPrototype(Object.getPrototypeOf(source) as object | null, array)) return undefined;
  const keys = Reflect.ownKeys(source);
  const count = array ? source.length : keys.length;
  if (array && (keys.length !== count + 1 || keys[count] !== 'length')) return undefined;
  return { source, copy: array ? [] : {}, keys, count, next: 0 };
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
  if (typeof key !== 'string' || (Array.isArray(frame.copy) && key !== String(index))) return false;
  const descriptor = Object.getOwnPropertyDescriptor(frame.source, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) return false;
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
