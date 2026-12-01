import { types } from 'node:util';
import { freezePortableProjectionChangeJson, type ProjectionJsonValue } from '@redemeine/projection-runtime-core';

const MAX_SEED_BYTES = 1024 * 1024;
const objectConstructor = Function.prototype.toString.call(Object);

export class JoinSeedStateValidationError extends Error {}

function isPlainRecord(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  if (prototype === Object.prototype) return true;
  if (!prototype || types.isProxy(prototype) || Object.getPrototypeOf(prototype) !== null) return false;
  const ctor: unknown = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  return typeof ctor === 'function' && Function.prototype.toString.call(ctor) === objectConstructor;
}

function invalid(): never { throw new JoinSeedStateValidationError('Invalid join seed identity, coverage or state.'); }

/** Snapshot only the reader's data, charging its JSON representation before retaining it. */
export function snapshotJoinSeedState(value: unknown): { state: ProjectionJsonValue; bytes: number } {
  const budget = new SeedStateBudget();
  const state = budget.copy(value);
  if (!freezePortableProjectionChangeJson(state)) return invalid();
  return { state, bytes: budget.bytes };
}

class SeedStateBudget {
  bytes = 0;
  private readonly copies = new WeakMap<object, { state: ProjectionJsonValue; bytes: number }>();
  private readonly active = new WeakSet<object>();

  copy(value: unknown): ProjectionJsonValue {
    if (value === null || typeof value === 'boolean' || typeof value === 'string'
      || (typeof value === 'number' && Number.isFinite(value))) {
      if (typeof value === 'string') this.check(value.length);
      this.charge(Buffer.byteLength(JSON.stringify(value)));
      return value;
    }
    if (!value || typeof value !== 'object' || types.isProxy(value) || this.active.has(value)) return invalid();
    const cached = this.copies.get(value);
    if (cached) {
      this.charge(cached.bytes);
      return cached.state;
    }
    const start = this.bytes;
    this.active.add(value);
    const state = this.copyContainer(value);
    this.active.delete(value);
    this.copies.set(value, { state, bytes: this.bytes - start });
    return state;
  }

  private copyContainer(value: object): ProjectionJsonValue {
    const array = Array.isArray(value);
    if (array) this.check(value.length);
    else if (!isPlainRecord(value)) return invalid();
    const keys = Reflect.ownKeys(value);
    this.charge(2 + Math.max(0, keys.length - (array ? 2 : 1)));
    if (array && keys.length !== value.length + 1) return invalid();
    const state: Record<string, ProjectionJsonValue> | ProjectionJsonValue[] = array ? [] : {};
    for (const [index, key] of keys.entries()) {
      if (array && index === keys.length - 1 && key === 'length') break;
      if (typeof key !== 'string' || (array && key !== String(index))) return invalid();
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field?.enumerable || !('value' in field)) return invalid();
      if (!array) {
        this.check(key.length);
        this.charge(Buffer.byteLength(JSON.stringify(key)) + 1);
      }
      Object.defineProperty(state, key, { value: this.copy(field.value), enumerable: true, writable: true, configurable: true });
    }
    return state;
  }

  private check(minimum: number): void {
    if (minimum > MAX_SEED_BYTES - this.bytes) throw new JoinSeedStateValidationError('Join seed state exceeds capacity.');
  }

  private charge(bytes: number): void {
    this.check(bytes);
    this.bytes += bytes;
  }
}
