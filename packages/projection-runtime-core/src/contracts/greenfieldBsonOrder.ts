import { formatProjectionChangePointer, parseProjectionChangePointer } from './projectionChangePatch';
import type { ProjectionChangePatchOperation } from './projectionChanges';
import type { ProjectionJsonObject } from './sourceCommit';

type Child = { key: string; value: object };
type Observation = { keys: readonly PropertyKey[]; children?: Child[] };
type EditNode = {
  children: Map<string, EditNode>;
  written?: true;
  structural?: { key: string; op: 'add' | 'remove' }[];
};
type Visit = { before: object; after: object; path: string[]; edits?: EditNode };

export type GreenfieldBsonOrderEdit = { readonly op: 'order'; readonly path: string };

function patchIndex(patch: readonly ProjectionChangePatchOperation[]): EditNode {
  const root: EditNode = { children: new Map() };
  for (const edit of patch) {
    const path = parseProjectionChangePointer(edit.path)!;
    let node = root;
    for (const [index, key] of path.entries()) {
      let child = node.children.get(key);
      if (!child) {
        child = { children: new Map() };
        node.children.set(key, child);
      }
      if (index === path.length - 1 && edit.op !== 'replace') (node.structural ??= []).push({ key, op: edit.op });
      node = child;
    }
    node.written = true;
  }
  return root;
}

function named(key: PropertyKey): key is string {
  if (typeof key !== 'string') return false;
  const index = Number(key);
  return !(Number.isInteger(index) && index >= 0 && index < 0xffffffff && String(index) === key);
}

function orderDiffers(before: object, observation: Observation, structural: EditNode['structural']): boolean {
  const oldKeys = greenfieldViewObjectKeys(before) ?? Object.keys(before);
  if (!structural?.length) return oldKeys.length !== observation.keys.length || oldKeys.some((key, index) => key !== observation.keys[index]);
  // Numeric keys are automatically sorted by the JS object model. The Mongo path
  // compiler already refuses those object paths; they need no named-order witness.
  const projected = new Set(oldKeys.filter(named));
  for (const { key, op } of structural) {
    if (!named(key)) continue;
    if (op === 'remove') projected.delete(key);
    else projected.add(key);
  }
  const actual = observation.keys.filter(named);
  return projected.size !== actual.length || [...projected].some((key, index) => key !== actual[index]);
}

function descend(visit: Visit, observation: Observation, pending: Visit[]): void {
  for (const { key, value } of observation.children ?? []) {
    if (!Object.hasOwn(visit.before, key)) continue;
    const previous = (visit.before as ProjectionJsonObject)[key];
    if (!previous || typeof previous !== 'object'
      || previous === value || Array.isArray(previous) !== Array.isArray(value)) continue;
    const edits = visit.edits?.children.get(key);
    if (!edits?.written) pending.push({ before: previous, after: value, path: [...visit.path, key], ...(edits && { edits }) });
  }
}

/** Reuse the certification walk's edges and key vectors; emit no history operands. */
export class GreenfieldBsonOrder {
  private readonly observations = new WeakMap<object, Observation>();

  container(value: object, keys: readonly PropertyKey[]): void {
    this.observations.set(value, { keys: Array.isArray(value) ? [] : keys });
  }

  child(parent: object, key: PropertyKey, value: object): void {
    if (typeof key === 'string') (this.observations.get(parent)!.children ??= []).push({ key, value });
  }

  changes(before: unknown, after: unknown, history: readonly ProjectionChangePatchOperation[]): GreenfieldBsonOrderEdit[] {
    if (!before || typeof before !== 'object' || !after || typeof after !== 'object' || before === after) return [];
    const edits = patchIndex(history);
    if (edits.written) return [];
    const pending: Visit[] = [{ before, after, path: [], edits }];
    const result: GreenfieldBsonOrderEdit[] = [];
    for (let visit = pending.pop(); visit; visit = pending.pop()) {
      const observation = this.observations.get(visit.after);
      if (!observation) continue;
      if (!Array.isArray(visit.after) && orderDiffers(visit.before, observation, visit.edits?.structural)) {
        result.push({ op: 'order', path: formatProjectionChangePointer(visit.path) });
      }
      descend(visit, observation, pending);
    }
    return result;
  }
}
import { greenfieldViewObjectKeys } from './greenfieldViewState';
