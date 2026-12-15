import { types } from 'node:util';
import type { JoinSeedPosition, JoinSeedProvenance } from '@redemeine/projection';
import type { JoinSeedKey } from '@redemeine/projection/seed-contract';
import { isCanonicalProjectionUuid } from './sourceCommit';
import { isPortableProjectionChangeKey } from './projectionChangeJson';

export interface JoinSeedDeployment {
  readonly aggregateType: string;
  readonly from: JoinSeedKey['from'];
  readonly seedName: string;
  readonly seedGeneration: string;
  readonly policy: 'proven' | 'bestEffort';
}

export interface JoinSeedEdge {
  readonly targetDocumentId: string;
  readonly provenance: JoinSeedProvenance;
}

/** Durable descriptor count per history transition, independent of provider calls per turn. */
export const MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION = 64;
const ownedHistories = new WeakSet<readonly JoinSeedProvenance[]>();

export class InvalidJoinSeedHistory extends Error {
  constructor() { super('Invalid projection change join seed history.'); }
}

/** Read an own enumerable data field without running a user accessor or proxy trap. */
export function joinSeedDataField<T>(record: object, key: PropertyKey): T | undefined {
  return ownJoinSeedDataField(record, key)?.value as T | undefined;
}

function ownJoinSeedDataField(record: object, key: PropertyKey, inspectOuterProxy = false): PropertyDescriptor | undefined {
  if (!record || typeof record !== 'object' || (!inspectOuterProxy && types.isProxy(record))) throw new InvalidJoinSeedHistory();
  const field = Object.getOwnPropertyDescriptor(record, key);
  if (field && (!field.enumerable || !('value' in field))) throw new InvalidJoinSeedHistory();
  return field;
}

/** Inherited metadata is never omission. Only legacy outer envelopes may opt into invoking proxy traps. */
export function readOptionalJoinSeedField(record: object, key: PropertyKey, inspectOuterProxy = false): unknown {
  const field = ownJoinSeedDataField(record, key, inspectOuterProxy);
  if (field) return field.value;
  for (let prototype = Object.getPrototypeOf(record); prototype !== null; prototype = Object.getPrototypeOf(prototype)) {
    if (types.isProxy(prototype) || Object.hasOwn(prototype, key)) throw new InvalidJoinSeedHistory();
  }
  return undefined;
}

export function readTransitionJoinSeeds(transition: object): unknown {
  return readOptionalJoinSeedField(transition, 'joinSeeds');
}

export function isOwnedJoinSeedHistory(value: unknown): value is readonly JoinSeedProvenance[] {
  return value !== null && typeof value === 'object' && ownedHistories.has(value as readonly JoinSeedProvenance[]);
}

export function hasValidJoinSeedHistory(transition: object, version: 1 | undefined): boolean {
  try {
    const seeds = readTransitionJoinSeeds(transition);
    return seeds === undefined || (version === 1 && isJoinSeedHistory(seeds));
  } catch {
    return false;
  }
}

export function isJoinSeedIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && value.trim().length > 0 && isPortableProjectionChangeKey(value);
}

export function isJoinSeedPosition(value: unknown): value is JoinSeedPosition {
  if (!isJoinSeedDataRecord(value) || !Object.hasOwn(value, 'kind')) return false;
  if (value.kind === 'unknown') return exactFields(value, ['kind']);
  return value.kind === 'throughCommit' && exactFields(value, ['kind', 'streamId', 'commitSequence'])
    && isCanonicalProjectionUuid(value.streamId) && typeof value.commitSequence === 'number'
    && Number.isSafeInteger(value.commitSequence) && value.commitSequence >= 0;
}

export function isJoinSeedDataRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return false;
  return Reflect.ownKeys(value).every((key) => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === 'string' && field?.enumerable && 'value' in field;
  });
}

function exactFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key));
}

export function isJoinSeedDeployment(value: unknown): value is JoinSeedDeployment {
  return isJoinSeedDataRecord(value) && exactFields(value, ['aggregateType', 'from', 'seedName', 'seedGeneration', 'policy']) && validIdentity(value)
    && (value.policy === 'proven' || value.policy === 'bestEffort');
}

export function isJoinSeedProvenance(value: unknown): value is JoinSeedProvenance {
  return isJoinSeedDataRecord(value)
    && exactFields(value, ['aggregateType', 'aggregateId', 'documentId', 'from', 'seedName', 'seedGeneration', 'position']) && validIdentity(value)
    && [value.aggregateId, value.documentId].every(isJoinSeedIdentity)
    && value.documentId === value.aggregateId && isJoinSeedPosition(value.position);
}

export function isJoinSeedHistory(value: unknown): value is readonly JoinSeedProvenance[] {
  if (isOwnedJoinSeedHistory(value)) return true;
  if (types.isProxy(value) || !Array.isArray(value) || !value.length || value.length > MAX_JOIN_SEED_DESCRIPTORS_PER_TRANSITION) return false;
  for (let index = 0; index < value.length; index += 1) {
    const field = Object.getOwnPropertyDescriptor(value, index);
    if (!field?.enumerable || !('value' in field) || !isJoinSeedProvenance(field.value)) return false;
  }
  return true;
}

export function snapshotJoinSeedHistory(value: unknown): readonly JoinSeedProvenance[] {
  if (isOwnedJoinSeedHistory(value)) return value;
  if (!isJoinSeedHistory(value)) throw new InvalidJoinSeedHistory();
  const result = Object.freeze(Array.from({ length: value.length }, (_, index) => freezeJoinSeedProvenance(value[index]!)));
  ownedHistories.add(result);
  return result;
}

function validIdentity(value: Record<string, unknown>): boolean {
  return [value.aggregateType, value.seedName, value.seedGeneration].every(isJoinSeedIdentity)
    && (value.from === 'projection' || (value.from === 'snapshot' && value.seedName === value.aggregateType));
}

export function freezeJoinSeedProvenance(value: JoinSeedProvenance): JoinSeedProvenance {
  return Object.freeze({ ...value, position: Object.freeze({ ...value.position }) });
}

export function freezeJoinSeedEdges(edges: readonly JoinSeedEdge[]): readonly JoinSeedEdge[] {
  return Object.freeze(Array.from({ length: edges.length }, (_, index) => {
    const { targetDocumentId, provenance } = edges[index]!;
    return Object.freeze({ targetDocumentId, provenance: freezeJoinSeedProvenance(provenance) });
  }));
}
