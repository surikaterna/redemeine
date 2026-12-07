import { type ProjectionGreenfieldViewWrite, readGreenfieldViewEdits } from '@redemeine/projection-runtime-core';
import { BSON, type Document } from 'mongodb';
import { compileMongoStateDelta, formatMongoStateUpdate } from '../store/mongoStateDelta';
import { maxDocumentBytes, nestedValueBytes, valueBytes } from './bsonCapacity';
import { coalesceCapturedMongoEdits } from './capturedMongoEdits';
import { ObservedElements } from './observedElements';
import { type Element, fieldBytes, type ViewCapacity } from './viewCapacity';

type Baseline = NonNullable<ViewCapacity['baseline']>;
type Mutations = Parameters<typeof formatMongoStateUpdate>[0];
type Mutation = Mutations extends ReadonlyMap<string, infer T> ? T : never;
type SizedMutation = { stored: number; statement: number; placeholder: unknown };

function arrayAt(state: unknown, tokens: readonly string[]): unknown[] | undefined {
  for (const key of tokens) {
    if (!state || typeof state !== 'object' || !Object.hasOwn(state, key)) return undefined;
    state = (state as Record<string, unknown>)[key];
  }
  return Array.isArray(state) ? state : undefined;
}

function sizeArrayMutation(mutation: Mutation, baseline: Baseline, observed: ObservedElements, element: Element,
  tokens: readonly string[]
): SizedMutation | undefined {
  const before = arrayAt(baseline.state, tokens);
  if (!before || element[0] !== 4) return undefined;
  if (mutation.kind === '$push') {
    const { $each: [value] } = mutation.value as { $each: [unknown] };
    const bytes = nestedValueBytes(value, 3 + tokens.length);
    return { stored: 2 + String(before.length).length + bytes, statement: bytes, placeholder: { $each: [null] } };
  }
  if (mutation.kind !== '$pop' || !before.length) return undefined;
  const last = String(before.length - 1);
  const head = mutation.value === -1;
  const removed = observed.in(element, head ? '0' : last);
  if (!removed) return undefined;
  // After shifting from the head, remaining numeric BSON keys shrink by a telescoping
  // sum: every former index i becomes i-1, losing digits(last) - digits(0) total.
  return { stored: -fieldBytes(removed) - (head ? last.length - 1 : 0), statement: 0, placeholder: mutation.value };
}

function sizeMutation(mutation: Mutation, baseline: Baseline, observed: ObservedElements): SizedMutation | undefined {
  const tokens = mutation.path.split('.');
  const previous = observed.at(tokens);
  if (mutation.kind === '$push' || mutation.kind === '$pop') {
    return previous && sizeArrayMutation(mutation, baseline, observed, previous, tokens);
  }
  if (mutation.kind === '$unset') return previous && { stored: -fieldBytes(previous), statement: 0, placeholder: '' };
  if (!previous && mutation.newMemberOf === undefined) return undefined;
  const operandBytes = nestedValueBytes(mutation.value, 2 + tokens.length);
  const framing = previous ? -previous[4] : tokens.at(-1)!.length + 2;
  return { stored: framing + operandBytes, statement: operandBytes, placeholder: null };
}

export function prepareMongoViewDelta(view: ProjectionGreenfieldViewWrite, proof: ViewCapacity, filter: Document, metadata: Document,
  fixedStoredBytes: number, collation: Document
): { update: Document; documentBytes: number; statementBytes: number } | undefined {
  const hint = readGreenfieldViewEdits(view);
  const baseline = proof.baseline;
  if (!hint || !baseline || !Object.is(hint.before, baseline.state)) return undefined;
  const batches = coalesceCapturedMongoEdits(hint.batches, baseline.state, view.state);
  if (!batches) return undefined;
  const delta = compileMongoStateDelta(batches, baseline.state, view.state);
  if (delta.mode === 'full') return undefined;

  const placeholders = new Map<string, Mutation>();
  const observed = new ObservedElements(baseline);
  let documentBytes = fixedStoredBytes + baseline.element[4];
  let operandBytes = 0;
  for (const [path, mutation] of delta.mutations) {
    const sized = sizeMutation(mutation, baseline, observed);
    if (!sized || !observed.certain) return undefined;
    documentBytes += sized.stored;
    operandBytes += sized.statement;
    placeholders.set(path, { ...mutation, value: sized.placeholder });
  }
  const u = formatMongoStateUpdate(placeholders, metadata);
  const updateBytes = BSON.calculateObjectSize(u) + operandBytes;
  // Match the native modifier budget independently of the direct command envelope.
  if (updateBytes > maxDocumentBytes) return undefined;
  const statementBytes = BSON.calculateObjectSize({ q: filter, u: null, upsert: false, collation }) + updateBytes;
  return { update: formatMongoStateUpdate(delta.mutations, metadata), documentBytes, statementBytes };
}
