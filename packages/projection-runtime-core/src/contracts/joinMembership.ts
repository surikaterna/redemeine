import { Buffer } from 'node:buffer';
import { isJoinSeedProvenance, type JoinSeedEdge } from './joinSeedProvenance';

export const MAX_JOIN_TARGETS = 1024;
export const MAX_JOIN_TARGET_BYTES = 1024 * 1024;
export const MAX_JOIN_TURN_KEYS = 16_384;
export const MAX_JOIN_TURN_BYTES = 8 * 1024 * 1024;
const JOIN_TURN_CAPACITY = 'Joined turn routing exceeds capacity.';

export class ProjectionJoinMembershipValidationError extends Error {}

export class ProjectionJoinCapacityError extends ProjectionJoinMembershipValidationError {}
class ProjectionJoinTurnCapacityError extends ProjectionJoinCapacityError {}

export function assertJoinIdentifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.length || /[\uD800-\uDFFF]/u.test(value)) {
    throw new ProjectionJoinMembershipValidationError('Joined identifiers must be nonempty, well-formed Unicode strings.');
  }
}

/** Bounds each turn's routing keys and encoded membership input separately from the per-event limit. */
export class JoinTurnBudget {
  private count = 0;
  private bytes = 0;

  assertEntriesAvailable(entries: number): void {
    if (entries > MAX_JOIN_TURN_KEYS - this.count) throw new ProjectionJoinTurnCapacityError(JOIN_TURN_CAPACITY);
  }

  add(value: string): void {
    this.assertEntriesAvailable(1);
    // Fail before allocating the UTF-8 copy when the string alone exceeds the remaining budget.
    if (typeof value === 'string' && value.length > MAX_JOIN_TURN_BYTES - this.bytes) {
      throw new ProjectionJoinTurnCapacityError(JOIN_TURN_CAPACITY);
    }
    assertJoinIdentifier(value);
    this.addMeasured(1, Buffer.byteLength(value));
  }

  /** Charge a validated batch without encoding already measured strings again. */
  addMeasured(entries: number, bytes: number): void {
    this.assertEntriesAvailable(entries);
    if (bytes > MAX_JOIN_TURN_BYTES - this.bytes) throw new ProjectionJoinTurnCapacityError(JOIN_TURN_CAPACITY);
    this.count += entries;
    this.bytes += bytes;
  }
}

export interface ProjectionJoinSource {
  readonly aggregateType: string;
  readonly aggregateId: string;
}

/** Tuple encoding also separates the new format from the legacy scalar keys. */
export function joinMembershipKey(...parts: readonly string[]): string {
  return JSON.stringify(parts);
}

/** Set-mode keys must survive both tuple encoding and standalone BSON fields unchanged. */
export function checkedJoinMembershipKey(...parts: readonly string[]): string {
  for (const part of parts) assertJoinIdentifier(part);
  return joinMembershipKey(...parts);
}

function jsonStringBytes(value: string, utf8Bytes: number): number {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: JSON escapes these characters, so they affect the byte limit.
  if (!/["\\\u0000-\u001f]/u.test(value)) return utf8Bytes + 2;
  let bytes = utf8Bytes + 2;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) bytes += 1;
    else if (code < 32) bytes += 5;
  }
  return bytes;
}

/** Returns the raw UTF-8 cost; verifies the JSON row limit without materializing encoded copies. */
export function measureJoinTargetSet(ids: readonly string[]): number {
  if (!Array.isArray(ids)) throw new ProjectionJoinMembershipValidationError('Invalid joined target set.');
  if (ids.length > MAX_JOIN_TARGETS) throw new ProjectionJoinCapacityError('Joined target count exceeds capacity.');
  let jsonBytes = 2;
  let rawBytes = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    if (typeof id === 'string' && jsonBytes + id.length + 2 > MAX_JOIN_TARGET_BYTES) {
      throw new ProjectionJoinCapacityError('Joined target bytes exceed capacity.');
    }
    assertJoinIdentifier(id);
    if (i > 0 && ids[i - 1]! >= id) {
      throw new ProjectionJoinMembershipValidationError('Joined target set must contain sorted, unique IDs.');
    }
    const bytes = Buffer.byteLength(id);
    rawBytes += bytes;
    jsonBytes += jsonStringBytes(id, bytes) + (i === 0 ? 0 : 1);
    if (jsonBytes > MAX_JOIN_TARGET_BYTES) throw new ProjectionJoinCapacityError('Joined target bytes exceed capacity.');
  }
  return rawBytes;
}

export function validateJoinTargetSet(ids: readonly string[]): void {
  measureJoinTargetSet(ids);
}

export function validateJoinMembershipSeeds(
  row: ProjectionJoinSource & {
    targetDocumentIds: readonly string[];
    seeds?: readonly JoinSeedEdge[];
  }
): void {
  if (row.seeds === undefined) return;
  if (!Array.isArray(row.seeds) || !row.seeds.length || row.seeds.length > row.targetDocumentIds.length) {
    throw new ProjectionJoinMembershipValidationError('Invalid joined seed provenance list.');
  }
  let previous: string | undefined;
  const targets = new Set(row.targetDocumentIds);
  const budget = new JoinTurnBudget();
  for (const edge of row.seeds) {
    if (!edge || typeof edge !== 'object') throw new ProjectionJoinMembershipValidationError('Invalid joined seed provenance.');
    const { targetDocumentId, provenance } = edge;
    if (
      Object.keys(edge).length !== 2 ||
      !targets.has(targetDocumentId) ||
      (previous !== undefined && previous >= targetDocumentId) ||
      !isJoinSeedProvenance(provenance) ||
      provenance.aggregateType !== row.aggregateType ||
      provenance.aggregateId !== row.aggregateId
    ) {
      throw new ProjectionJoinMembershipValidationError('Invalid joined seed provenance.');
    }
    budget.add(targetDocumentId);
    budget.add(JSON.stringify(provenance));
    previous = targetDocumentId;
  }
}
