import type { Patch } from 'immer';
import type { ProjectionJsonObject } from './sourceCommit';

type Field = { key: string; value: object };
type Observation = { keys: readonly PropertyKey[]; children?: Field[] };
type PatchNode = {
  children: Map<string, PatchNode>;
  written?: true;
  rewritten?: true;
  edits?: { key: string; op: Patch['op'] }[];
};
type Visit = { before: object; after: object; path: string[]; node?: PatchNode };

function patchIndex(patches: readonly Patch[]): PatchNode {
  const root: PatchNode = { children: new Map() };
  for (const patch of patches) {
    let node = root;
    let parent: PatchNode | undefined;
    let key = '';
    for (const segment of patch.path) {
      key = String(segment);
      let child = node.children.get(key);
      if (!child) {
        child = { children: new Map() };
        node.children.set(key, child);
      }
      parent = node;
      node = child;
    }
    node.written = true;
    if (parent) (parent.edits ??= []).push({ key, op: patch.op });
  }
  return root;
}

function isNamedKey(key: PropertyKey): key is string {
  if (typeof key !== 'string') return false;
  const index = Number(key);
  // ECMAScript enumerates integer index keys in ascending order regardless of writes.
  return !(Number.isInteger(index) && index >= 0 && index < 0xffffffff && String(index) === key);
}

function replayedKeys(before: object, node: PatchNode | undefined): Set<string> {
  const keys = new Set(Object.keys(before).filter(isNamedKey));
  for (const { key, op } of node?.edits ?? []) {
    if (!isNamedKey(key)) continue;
    if (op === 'remove') keys.delete(key);
    else if (op === 'add') keys.add(key);
  }
  return keys;
}

function keepPrefix(expected: Set<string>, final: readonly string[]): number {
  let length = 0;
  for (const key of expected) if (key === final[length]) length++;
  return length;
}

function retainPatch(root: PatchNode, patch: Patch): boolean {
  let node: PatchNode | undefined = root;
  for (const key of patch.path) {
    node = node?.children.get(String(key));
    if (node?.rewritten) return false;
  }
  return true;
}

function reinsertField(visit: Visit, key: string, repairs: Patch[]): void {
  const field = visit.node?.children.get(key);
  // The finalized value supersedes all edits below the moved field. Don't record its
  // payload twice, and test removal against the original presence of the field.
  if (field) field.rewritten = true;
  const path = [...visit.path, key];
  if (Object.hasOwn(visit.before, key)) repairs.push({ op: 'remove', path });
  repairs.push({ op: 'add', path, value: (visit.after as ProjectionJsonObject)[key] });
}

function repairObjectOrder(visit: Visit, observation: Observation, repairs: Patch[]): ReadonlySet<string> | undefined {
  if (Array.isArray(visit.after)) return;
  const expected = replayedKeys(visit.before, visit.node);
  const final = observation.keys.filter(isNamedKey);
  const actual = [...expected];
  if (final.length === actual.length && final.every((key, index) => key === actual[index])) return;

  // An add appends a missing key. Keep the longest prefix we can leave in place and
  // reinsert only the remaining keys, using finalized values for those subtrees.
  const suffix = final.slice(keepPrefix(expected, final));
  const survivors = new Set(final);
  for (const key of expected) {
    if (!survivors.has(key)) repairs.push({ op: 'remove', path: [...visit.path, key] });
  }
  for (const key of suffix) reinsertField(visit, key, repairs);
  return new Set(suffix);
}

function retainedChildren(visit: Visit, observation: Observation, moved: ReadonlySet<string> | undefined): Visit[] {
  const visits: Visit[] = [];
  for (const { key, value } of observation.children ?? []) {
    const node = visit.node?.children.get(key);
    if (moved?.has(key) || node?.written || !Object.hasOwn(visit.before, key)) continue;
    const previous = (visit.before as ProjectionJsonObject)[key];
    if (!previous || typeof previous !== 'object' || previous === value || Array.isArray(previous) !== Array.isArray(value)) continue;
    visits.push({ before: previous, after: value, path: [...visit.path, key], ...(node && { node }) });
  }
  return visits;
}

/** Reuse the ownership walk; unchanged subtrees and array slots never enter order repair. */
export class ProjectionChangeOrder {
  private readonly observations = new WeakMap<object, Observation>();

  container(value: object, keys: readonly PropertyKey[]): void {
    this.observations.set(value, { keys: Array.isArray(value) ? [] : keys });
  }

  child(parent: object, key: PropertyKey, value: object): void {
    if (typeof key !== 'string') return;
    const entry = this.observations.get(parent)!;
    (entry.children ??= []).push({ key, value });
  }

  complete(before: unknown, after: unknown, patches: readonly Patch[]): readonly Patch[] {
    if (!before || typeof before !== 'object' || !after || typeof after !== 'object' || before === after) return patches;
    const node = patchIndex(patches);
    if (node.written) return patches;
    const pending: Visit[] = [{ before, after, path: [], node }];
    const repairs: Patch[] = [];
    for (let visit = pending.pop(); visit; visit = pending.pop()) {
      const observation = this.observations.get(visit.after);
      if (!observation) continue;
      const moved = repairObjectOrder(visit, observation, repairs);
      for (const child of retainedChildren(visit, observation, moved)) pending.push(child);
    }
    return repairs.length ? [...patches.filter((patch) => retainPatch(node, patch)), ...repairs] : patches;
  }
}
