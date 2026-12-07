import { greenfieldViewObjectKeys, isCertifiedGreenfieldViewState } from './greenfieldViewState';
import { formatProjectionChangePointer, parseProjectionChangePointer } from './projectionChangePatch';
import type { ProjectionChangePatchOperation } from './projectionChanges';
import type { ProjectionJsonValue } from './sourceCommit';

type Capture = {
  remaining: number;
  operands: ProjectionChangePatchOperation[];
};
type Comparison = { previous: object; path: string[]; capture: Capture };

function field(value: unknown, key: string): unknown {
  return value && typeof value === 'object' && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

function canCompare(before: unknown, after: unknown): before is object {
  return !!before && typeof before === 'object' && !!after && typeof after === 'object'
    && Array.isArray(before) === Array.isArray(after) && !isCertifiedGreenfieldViewState(after);
}

function sameShape(previous: object, keys: readonly PropertyKey[]): boolean {
  if (Array.isArray(previous)) return previous.length + 1 === keys.length;
  const priorKeys = greenfieldViewObjectKeys(previous);
  return !!priorKeys && priorKeys.length === keys.length && priorKeys.every((key, index) => key === keys[index]);
}

function replace(capture: Capture, path: string[], value: object | ProjectionJsonValue): void {
  capture.operands.push({ op: 'replace', path: formatProjectionChangePointer(path), value: value as ProjectionJsonValue });
}

/**
 * Refine explicit replacement operands during their mandatory certification.
 * The old side supplies addressed fields only. An already-certified unrelated
 * operand or a shape change can stay a single bounded replacement.
 */
export class GreenfieldBsonReplacements {
  private readonly comparisons = new WeakMap<object, Comparison[]>();
  private readonly replacements = new WeakMap<ProjectionChangePatchOperation, Capture>();

  constructor(before: unknown, after: unknown, patch: readonly ProjectionChangePatchOperation[]) {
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

  readonly fields = (container: object, keys: readonly PropertyKey[]): ((key: string, value: unknown) => void) | undefined => {
    const pending = this.comparisons.get(container);
    if (!pending) return undefined;
    const matching: Comparison[] = [];
    for (const comparison of pending) {
      comparison.capture.remaining--;
      if (sameShape(comparison.previous, keys)) matching.push(comparison);
      else replace(comparison.capture, comparison.path, container);
    }
    if (!matching.length) return undefined;
    return (key, value) => {
      for (const { previous, capture, path } of matching) {
        const old = field(previous, key);
        if (Object.is(old, value)) continue;
        const nextPath = [...path, key];
        if (canCompare(old, value)) this.observe(value as object, { previous: old, path: nextPath, capture });
        else replace(capture, nextPath, value as ProjectionJsonValue);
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
