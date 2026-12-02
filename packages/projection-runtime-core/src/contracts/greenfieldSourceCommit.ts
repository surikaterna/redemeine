import { isProjectionGreenfieldIdentifier, isProjectionGreenfieldSequence } from './greenfieldCommitStore';
import { type ProjectionJsonValue, type ProjectionSourceCommit, type ProjectionSourceCommitValidationResult, validateProjectionSourceCommit } from './sourceCommit';

const captured = new WeakSet<object>();

function isCapturedCommit(input: unknown): input is ProjectionSourceCommit {
  return input !== null && typeof input === 'object' && captured.has(input);
}

function validateIdentities(commit: ProjectionSourceCommit): readonly string[] {
  const issues: string[] = [];
  for (const [index, event] of commit.events.entries()) {
    for (const key of ['aggregateType', 'aggregateId', 'type'] as const) {
      if (!isProjectionGreenfieldIdentifier(event[key])) issues.push(`events[${index}].${key}`);
    }
    if (!isProjectionGreenfieldSequence(event.streamVersion)) issues.push(`events[${index}].streamVersion`);
  }
  return issues;
}

function freezeEnvelope(commit: ProjectionSourceCommit): void {
  const pending: (ProjectionJsonValue | undefined)[] = [commit.headers, commit.metadata];
  for (const event of commit.events) {
    pending.push(event.payload, event.headers, event.metadata);
    Object.freeze(event);
  }
  const seen = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    for (const child of Object.values(value)) pending.push(child);
    Object.freeze(value);
  }
  Object.freeze(commit.events);
  Object.freeze(commit);
}

/**
 * Capture and validate the normalized envelope, returning detached data with all envelope
 * fields immutable. Pass `value` to dispatch to reuse that exact proof without another copy.
 * Rabbit wire/partition/message identity checks stay at admission.
 */
export function validateProjectionGreenfieldSourceCommit(input: unknown): ProjectionSourceCommitValidationResult {
  if (isCapturedCommit(input)) return { valid: true, value: input };
  let snapshot: unknown;
  try {
    snapshot = structuredClone(input);
  } catch {
    return { valid: false, issues: ['commit cannot be captured'] };
  }
  const validated = validateProjectionSourceCommit(snapshot);
  if (!validated.valid) return validated;
  const issues = validateIdentities(validated.value);
  if (issues.length) return { valid: false, issues };
  freezeEnvelope(validated.value);
  captured.add(validated.value);
  return validated;
}
