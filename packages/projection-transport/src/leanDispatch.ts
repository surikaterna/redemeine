import { setTimeout as delay } from 'node:timers/promises';
import type { LeanProjectionDispatchOutcome, LeanProjectionRabbitWorkerOptions } from './leanRabbitContracts';

/** Call inside the reservation: definitive retries never relinquish lane priority. */
export async function dispatch(
  { maxAttempts = 1, retryBackoffMs = 0 }: LeanProjectionRabbitWorkerOptions,
  attempt: () => Promise<LeanProjectionDispatchOutcome>
): Promise<LeanProjectionDispatchOutcome> {
  try {
    for (let n = 1; ; n++) {
      const outcome = await attempt();
      if (outcome.status === 'completed' || outcome.status === 'unresolved' || outcome.status === 'terminal') return outcome;
      if (outcome.status !== 'retryable') break;
      if (n === maxAttempts) return outcome;
      await delay(retryBackoffMs);
    }
  } catch {
    // Dispatch exceptions do not establish definitive nonapplication.
  }
  return { status: 'unresolved', reason: 'Dispatch did not establish a definitive operation outcome.' };
}
