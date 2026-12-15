import { greenfieldViewObjectKeys, isCertifiedGreenfieldViewState } from './greenfieldViewState';
import { formatProjectionChangePointer, parseProjectionChangePointer } from './projectionChangePatch';
import type { ProjectionChangePatchOperation } from './projectionChanges';
import type { ProjectionJsonValue } from './sourceCommit';

type Capture = {
  remaining: number;
  operands: ProjectionChangePatchOperation[];
};
type Comparison = { previous: object; path: string[]; capture: Capture };
type FieldPlan = { field(key: string, value: unknown): void; finish?(): void };

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function canCompare(before: unknown, after: unknown): before is object {
  return (
    !!before &&
    typeof before === 'object' &&
    !!after &&
    typeof after === 'object' &&
    Array.isArray(before) === Array.isArray(after) &&
    !isCertifiedGreenfieldViewState(after)
  );
}

function retainedOrder(previous: object, keys: readonly PropertyKey[], ownedPrevious: boolean): readonly string[] | undefined {
  const prior = greenfieldViewObjectKeys(previous) ?? (ownedPrevious ? Object.keys(previous) : undefined);
  if (!prior) return undefined;
  if (prior.length === keys.length && prior.every((key, index) => key === keys[index])) return [];
  // An unset leaves surviving fields in place; a set of a missing field appends.
  // Only the immediate key vectors are inspected, never the surviving payloads.
  const present = new Set(keys);
  const removed: string[] = [];
  let retained = 0;
  for (const key of prior) {
    if (!present.has(key)) removed.push(key);
    else if (keys[retained++] !== key) return undefined;
  }
  return removed;
}

function write(capture: Capture, path: string[], value: unknown, op: 'replace' | 'add' = 'replace'): void {
  capture.operands.push({ op, path: formatProjectionChangePointer(path), value: value as ProjectionJsonValue });
}

function remove(capture: Capture, path: string[]): void {
  capture.operands.push({ op: 'remove', path: formatProjectionChangePointer(path) });
}

function arrayBoundary(comparison: Comparison, before: unknown[], after: unknown[]): FieldPlan | undefined {
  const delta = after.length - before.length;
  if (Math.abs(delta) !== 1) return undefined;
  const prefix = Math.min(before.length, after.length);
  const tail = String(prefix);
  let unchanged = true;
  let value: unknown;
  return {
    field(key, current) {
      if (key === tail && delta === 1) value = current;
      else if (unchanged && !Object.is(field(before, key), current)) unchanged = false;
    },
    finish() {
      const { capture, path } = comparison;
      if (!unchanged) write(capture, path, after);
      else if (delta === 1) write(capture, [...path, tail], value, 'add');
      else remove(capture, [...path, tail]);
    }
  };
}

/**
 * Refine explicit replacement operands during their mandatory certification.
 * The old side supplies addressed fields only. Reorders, shifts without a stable
 * prefix, and unrelated certified operands can stay a bounded replacement.
 */
export class GreenfieldBsonReplacements {
  private readonly comparisons = new WeakMap<object, Comparison[]>();
  private readonly replacements = new WeakMap<ProjectionChangePatchOperation, Capture>();

  constructor(
    before: unknown,
    after: unknown,
    patch: readonly ProjectionChangePatchOperation[],
    private readonly ownedPrevious = false
  ) {
    for (const edit of patch) {
      if (edit.op !== 'replace' || !edit.value || typeof edit.value !== 'object') continue;
      const path = parseProjectionChangePointer(edit.path)!;
      const previous = path.reduce(field, before);
      const current = path.reduce(field, after);
      if (!canCompare(previous, current)) continue;
      const capture: Capture = { remaining: 0, operands: [] };
      this.replacements.set(edit, capture);
      this.observe(current as object, { previous, path, capture });
    }
  }

  private observe(value: object, comparison: Comparison): void {
    comparison.capture.remaining++;
    const pending = this.comparisons.get(value);
    if (pending) pending.push(comparison);
    else this.comparisons.set(value, [comparison]);
  }

  private plan(container: object, keys: readonly PropertyKey[], comparison: Comparison): FieldPlan | undefined {
    const { previous, path, capture } = comparison;
    if (Array.isArray(previous) && Array.isArray(container)) {
      if (previous.length === container.length) return this.children(comparison);
      const boundary = arrayBoundary(comparison, previous, container);
      if (boundary) return boundary;
    } else {
      const removed = retainedOrder(previous, keys, this.ownedPrevious);
      if (removed) {
        for (const key of removed) remove(capture, [...path, key]);
        return this.children(comparison);
      }
    }
    write(capture, path, container);
    return undefined;
  }

  private children({ previous, path, capture }: Comparison): FieldPlan {
    return {
      field: (key, value) => {
        const old = field(previous, key);
        if (Object.is(old, value)) return;
        const nextPath = [...path, key];
        if (old === undefined) write(capture, nextPath, value, 'add');
        else if (canCompare(old, value)) this.observe(value as object, { previous: old, path: nextPath, capture });
        else write(capture, nextPath, value);
      }
    };
  }

  readonly fields = (container: object, keys: readonly PropertyKey[]) => {
    const pending = this.comparisons.get(container);
    if (!pending) return undefined;
    const plans: FieldPlan[] = [];
    for (const comparison of pending) {
      comparison.capture.remaining--;
      const plan = this.plan(container, keys, comparison);
      if (plan) plans.push(plan);
    }
    if (!plans.length) return undefined;
    return {
      field(key: string, value: unknown) {
        for (const plan of plans) plan.field(key, value);
      },
      finish() {
        for (const plan of plans) plan.finish?.();
      }
    };
  };

  edits(patch: readonly ProjectionChangePatchOperation[]): readonly ProjectionChangePatchOperation[] {
    return patch.flatMap((edit) => {
      const refined = this.replacements.get(edit);
      return refined?.remaining === 0 ? refined.operands.map((operand) => Object.freeze(operand)) : [edit];
    });
  }
}
