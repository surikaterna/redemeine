import {
  formatProjectionChangePointer,
  greenfieldViewObjectKeys,
  parseProjectionChangePointer,
  type readGreenfieldViewEdits
} from '@redemeine/projection-runtime-core';
import type { MongoStateEdit } from '../store/mongoStateDelta';

type StructuralEdit = { token: string; op: 'add' | 'remove' };
type LiveBatches = NonNullable<ReturnType<typeof readGreenfieldViewEdits>>['batches'];
type LiveEdit = LiveBatches[number][number];
type Branch = {
  readonly children: Map<string, Branch>;
  written?: true;
  added?: true;
  removed?: true;
  order?: true;
  structural?: StructuralEdit[];
};
type Visit = { before: unknown; after: unknown; path: string[]; branch: Branch };

function branch(): Branch {
  return { children: new Map() };
}

function indexEdit(root: Branch, edit: LiveEdit): boolean {
  const tokens = parseProjectionChangePointer(edit.path);
  if (!tokens) return false;
  let node = root;
  for (const [i, token] of tokens.entries()) {
    let child = node.children.get(token);
    if (!child) {
      child = branch();
      node.children.set(token, child);
    }
    if (i === tokens.length - 1 && (edit.op === 'add' || edit.op === 'remove')) (node.structural ??= []).push({ token, op: edit.op });
    node = child;
  }
  if (edit.op === 'order') node.order = true;
  else {
    node.written = true;
    if (edit.op === 'add') node.added = true;
    if (edit.op === 'remove') node.removed = true;
  }
  return true;
}

function member(container: unknown, key: string): unknown {
  if (!container || typeof container !== 'object' || !Object.hasOwn(container, key)) return undefined;
  return (container as Record<string, unknown>)[key];
}

function emit({ before, after, path }: Visit, edits: MongoStateEdit[]): void {
  const pointer = formatProjectionChangePointer(path);
  if (after === undefined) edits.push({ op: 'remove', path: pointer });
  else edits.push({ op: before === undefined ? 'add' : 'replace', path: pointer, value: after });
}

function tailOnly(edits: readonly StructuralEdit[], beforeLength: number, afterLength: number): boolean {
  let length = beforeLength;
  for (const { token, op } of edits) {
    if (op === 'add') {
      if (token !== '-' && token !== String(length)) return false;
      length++;
    } else {
      if (token !== String(length - 1)) return false;
      length--;
    }
  }
  return length === afterLength;
}

function reorders(before: object, after: object, branch: Branch): boolean {
  const couldReorder =
    branch.order || [...branch.children].some(([key, child]) => child.added && child.removed && Object.hasOwn(before, key) && Object.hasOwn(after, key));
  if (!couldReorder) return false;
  // Only a proved remove/reinsert can require looking at sibling order. Compare
  // the immediate parent, never recursively compare values under its other keys.
  const beforeKeys = greenfieldViewObjectKeys(before) ?? Object.keys(before);
  const afterKeys = greenfieldViewObjectKeys(after) ?? Object.keys(after);
  const unchanged = [...beforeKeys.filter((key) => Object.hasOwn(after, key)), ...afterKeys.filter((key) => !Object.hasOwn(before, key))];
  return unchanged.some((key, index) => key !== afterKeys[index]);
}

function collapse(visit: Visit): boolean {
  const { before, after, branch } = visit;
  if (branch.written || !before || !after || typeof before !== 'object' || typeof after !== 'object') return true;
  if (Array.isArray(before) && Array.isArray(after)) {
    return !!branch.structural && (branch.children.has('-') || !tailOnly(branch.structural, before.length, after.length));
  }
  return Array.isArray(before) || Array.isArray(after) || reorders(before, after, branch);
}

function collect(root: Visit): MongoStateEdit[] {
  const edits: MongoStateEdit[] = [];
  const pending = [root];
  for (let visit = pending.pop(); visit; visit = pending.pop()) {
    if (Object.is(visit.before, visit.after)) continue;
    if (collapse(visit)) {
      emit(visit, edits);
      continue;
    }
    for (const [key, child] of visit.branch.children) {
      pending.push({ before: member(visit.before, key), after: member(visit.after, key), branch: child, path: [...visit.path, key] });
    }
  }
  return edits;
}

/**
 * Coalesce authenticated captures against their observed and final operands. The
 * work is indexed by edited paths, not a second structural diff. Keep the common
 * zero/one-edit case on the verified compiler's original path.
 */
export function coalesceCapturedMongoEdits(batches: LiveBatches, before: unknown, after: unknown): readonly (readonly MongoStateEdit[])[] | undefined {
  if (Object.is(before, after)) return [];
  if (batches.reduce((count, batch) => count + batch.length, 0) <= 1) {
    const single = batches.find((batch) => batch.length)?.[0];
    if (!single) return [];
    if (single.op !== 'order') return [[single]];
  }
  const indexed = branch();
  for (const batch of batches) for (const edit of batch) if (!indexEdit(indexed, edit)) return undefined;
  return [collect({ before, after, branch: indexed, path: [] })];
}
