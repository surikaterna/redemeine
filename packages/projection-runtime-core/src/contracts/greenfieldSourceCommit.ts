import { isProjectionGreenfieldIdentifier, isProjectionGreenfieldSequence } from './greenfieldCommitStore';
import { type ProjectionSourceCommitValidationResult, validateProjectionSourceCommit } from './sourceCommit';

/** Validates the normalized envelope; Rabbit wire/partition/message identity checks stay at admission. */
export function validateProjectionGreenfieldSourceCommit(input: unknown): ProjectionSourceCommitValidationResult {
  const validated = validateProjectionSourceCommit(input);
  if (!validated.valid) return validated;
  const issues: string[] = [];
  for (const [index, event] of validated.value.events.entries()) {
    for (const key of ['aggregateType', 'aggregateId', 'type'] as const) {
      if (!isProjectionGreenfieldIdentifier(event[key])) issues.push(`events[${index}].${key}`);
    }
    if (!isProjectionGreenfieldSequence(event.streamVersion)) issues.push(`events[${index}].streamVersion`);
  }
  return issues.length ? { valid: false, issues } : validated;
}
