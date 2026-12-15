import { captureProjectionJson, isOwnedProjectionJson } from './captureProjectionJson';
import { isProjectionGreenfieldIdentifier, isProjectionGreenfieldSequence } from './greenfieldCommitStore';
import { type ProjectionSourceCommit, type ProjectionSourceCommitValidationResult, validateCapturedProjectionSourceCommit } from './sourceCommit';

const captured = new WeakSet<object>();

function isCapturedCommit(input: unknown): input is ProjectionSourceCommit {
  return input !== null && typeof input === 'object' && captured.has(input);
}

function validateIdentities(commit: ProjectionSourceCommit): readonly string[] {
  const issues: string[] = [];
  const eventIds = new Set<string>();
  for (let index = 0; index < commit.events.length; index++) {
    const event = commit.events[index]!;
    if (eventIds.has(event.eventId)) issues.push(`events[${index}].eventId (duplicate)`);
    eventIds.add(event.eventId);
    for (const key of ['aggregateType', 'aggregateId', 'type'] as const) {
      if (!isProjectionGreenfieldIdentifier(event[key])) issues.push(`events[${index}].${key}`);
    }
    if (!isProjectionGreenfieldSequence(event.streamVersion)) issues.push(`events[${index}].streamVersion`);
  }
  return issues;
}

/**
 * Capture and validate the normalized envelope, returning detached data with all envelope
 * fields immutable, or reusing a graph already certified at an ownership boundary.
 * Pass `value` to dispatch to reuse that exact proof without another copy.
 * Rabbit wire/partition/message identity checks stay at admission.
 */
export function validateProjectionGreenfieldSourceCommit(input: unknown): ProjectionSourceCommitValidationResult {
  if (isCapturedCommit(input)) return { valid: true, value: input };
  const snapshot = isOwnedProjectionJson(input) ? input : captureProjectionJson(input);
  if (snapshot === undefined) return { valid: false, issues: ['commit must be plain JSON data'] };
  const validated = validateCapturedProjectionSourceCommit(snapshot);
  if (!validated.valid) return validated;
  const issues = validateIdentities(validated.value);
  if (issues.length) return { valid: false, issues };
  captured.add(validated.value);
  return validated;
}
