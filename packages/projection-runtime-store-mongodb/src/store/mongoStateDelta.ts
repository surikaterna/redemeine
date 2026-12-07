import { parseProjectionChangePointer } from '@redemeine/projection-runtime-core';

export type MongoStateEdit = { readonly op: 'remove'; readonly path: string }
  | { readonly op: 'add' | 'replace'; readonly path: string; readonly value: unknown };

type Mutation = {
  readonly kind: '$set' | '$unset' | '$push' | '$pop';
  readonly path: string;
  readonly value: unknown;
  readonly newMemberOf?: string;
};

type UnsafeReason = 'invalid-pointer' | 'undefined-value' | 'root-edit' | 'unsafe-path'
  | 'conflicting-paths' | 'sibling-insertion-order';

type StateDelta = { mode: 'delta'; mutations: ReadonlyMap<string, Mutation> }
  | { mode: 'full'; reason: UnsafeReason };

function indexOf(token: string): number | undefined {
  if (!/^(0|[1-9][0-9]*)$/u.test(token)) return undefined;
  const index = Number(token);
  return Number.isSafeInteger(index) ? index : undefined;
}

function isField(key: string): boolean {
  return /^[a-zA-Z_][a-zA-Z0-9_]*$/u.test(key);
}

function readOwnMember(parent: unknown, key: string): unknown {
  if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, key)) return undefined;
  if (Array.isArray(parent) ? indexOf(key) === undefined : !isField(key)) return undefined;
  return (parent as Record<string, unknown>)[key];
}

function safeMutation(op: MongoStateEdit, tokens: string[], original: unknown, single: boolean): Mutation | undefined {
  if (!tokens.length) return undefined;
  const ancestors = tokens.slice(0, -1);
  const leaf = tokens[tokens.length - 1]!;
  const parent = ancestors.reduce<unknown>(readOwnMember, original);
  if (!parent || typeof parent !== 'object') return undefined;
  const path = tokens.join('.');
  if (!Array.isArray(parent)) {
    if (!isField(leaf)) return undefined;
    if (op.op === 'remove') return { kind: '$unset', path, value: '' };
    return { kind: '$set', path, value: op.value, ...(!Object.hasOwn(parent, leaf) ? { newMemberOf: ancestors.join('.') } : {}) };
  }
  const index = indexOf(leaf);
  if (op.op === 'replace' && index !== undefined && index < parent.length) return { kind: '$set', path, value: op.value };
  if (!single || !ancestors.length) return undefined;
  return boundaryArrayMutation(op, ancestors.join('.'), leaf, index, parent.length);
}

function boundaryArrayMutation(
  op: MongoStateEdit, path: string, leaf: string, index: number | undefined, length: number
): Mutation | undefined {
  if (op.op === 'add' && (leaf === '-' || index === length)) return { kind: '$push', path, value: { $each: [op.value] } };
  if (op.op === 'remove' && length > 0 && (index === 0 || index === length - 1)) {
    return { kind: '$pop', path, value: index === 0 ? -1 : 1 };
  }
  return undefined;
}

/** Collapse a shift to the outermost array on that branch, so numeric paths after the shift need no separate proof. */
function shiftArray(tokens: string[], original: unknown): string[] | undefined {
  let firstArray: string[] | undefined;
  let parent = original;
  for (let i = 0; i < tokens.length; i++) {
    if (Array.isArray(parent)) firstArray ??= tokens.slice(0, i);
    if (i === tokens.length - 1) return Array.isArray(parent) && firstArray?.length ? firstArray : undefined;
    parent = readOwnMember(parent, tokens[i]!);
  }
  return undefined;
}

type EditBatches = Iterable<readonly MongoStateEdit[]>;

function* operations(batches: EditBatches) {
  for (const batch of batches) yield* batch;
}

function collapsedArrays(batches: EditBatches, original: unknown, finalDocument: unknown, single: boolean) {
  const arrays = new Map<string, Mutation>();
  for (const op of operations(batches)) {
    if (op.op === 'replace') continue;
    const tokens = parseProjectionChangePointer(op.path);
    if (!tokens) continue;
    if (single && safeMutation(op, tokens, original, true)) continue;
    const path = shiftArray(tokens, original);
    if (!path) continue;
    const finalArray = path.reduce<unknown>(readOwnMember, finalDocument);
    if (Array.isArray(finalArray)) arrays.set(path.join('.'), { kind: '$set', path: path.join('.'), value: finalArray });
  }
  return arrays;
}

function coveredByArray(tokens: string[], arrays: ReadonlyMap<string, Mutation>): boolean {
  let prefix = '';
  for (const token of tokens.slice(0, -1)) {
    if (!isField(token)) return false;
    prefix += prefix ? `.${token}` : token;
    if (arrays.has(prefix)) return true;
  }
  return false;
}

function hasAncestor(path: string, mutations: ReadonlyMap<string, Mutation>): boolean {
  for (let dot = path.indexOf('.'); dot >= 0; dot = path.indexOf('.', dot + 1)) {
    if (mutations.has(path.slice(0, dot))) return true;
  }
  return false;
}

/**
 * Lower already-proven, ordered edits relative to an existing, version-fenced state.
 * The repeatable batches must describe the entire persisted change, including field order;
 * raw Immer/history patches alone do not prove this. Empty edits mean no state write.
 * Paths in the result are relative to state. No replay, payload validation, or BSON sizing.
 */
export function compileMongoStateDelta(batches: EditBatches, original: unknown, finalDocument: unknown): StateDelta {
  let count = 0;
  for (const batch of batches) count += batch.length;
  const single = count === 1;
  const arrays = collapsedArrays(batches, original, finalDocument, single);
  const mutations = new Map(arrays);
  const parentsWithNewMembers = new Set<string>();
  for (const op of operations(batches)) {
    const tokens = parseProjectionChangePointer(op.path);
    if (!tokens) return { mode: 'full', reason: 'invalid-pointer' };
    if (op.op !== 'remove' && op.value === undefined) return { mode: 'full', reason: 'undefined-value' };
    if (!tokens.length) return { mode: 'full', reason: 'root-edit' };
    if (coveredByArray(tokens, arrays)) continue;
    const mutation = safeMutation(op, tokens, original, single);
    if (!mutation) return { mode: 'full', reason: 'unsafe-path' };
    if (mutations.has(mutation.path)) return { mode: 'full', reason: 'conflicting-paths' };
    // Mongo can add sibling fields in modifier sort order, not patch order.
    const parent = mutation.newMemberOf;
    if (parent !== undefined && parentsWithNewMembers.has(parent)) return { mode: 'full', reason: 'sibling-insertion-order' };
    if (parent !== undefined) parentsWithNewMembers.add(parent);
    mutations.set(mutation.path, mutation);
  }
  for (const path of mutations.keys()) {
    if (hasAncestor(path, mutations)) return { mode: 'full', reason: 'conflicting-paths' };
  }
  return { mode: 'delta', mutations };
}

/** Metadata must not address state or overlap a state modifier. */
export function formatMongoStateUpdate(
  mutations: ReadonlyMap<string, Mutation>, metadata: Readonly<Record<string, unknown>>
): Record<string, Record<string, unknown>> {
  const update: Record<string, Record<string, unknown>> = { $set: { ...metadata } };
  for (const { kind, path, value } of mutations.values()) {
    (update[kind] ??= {})[`state.${path}`] = value;
  }
  return update;
}
