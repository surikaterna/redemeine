import type { ProjectionGreenfieldWriteOutcome } from '@redemeine/projection-runtime-core';
import { type ClientSession, MongoBulkWriteError, MongoInvalidArgumentError, MongoServerError, type TransactionOptions } from 'mongodb';

export const majority = { w: 'majority', journal: true } as const;
export const binary = { locale: 'simple' } as const;
const transaction: TransactionOptions = { readConcern: { level: 'snapshot' }, writeConcern: majority, readPreference: 'primary' };

export class VersionConflict extends Error {}
export type Unresolved = { readonly status: 'unresolved'; readonly reason: string };
export type Acknowledgement = { readonly status: 'committed' } | Unresolved;

export function message(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** The callback cannot publish any writes; commit is never attempted if the body throws. */
export async function stageTransaction<T>(session: ClientSession, timeoutMS: number, body: () => Promise<T>): Promise<T> {
  session.startTransaction(transaction);
  try {
    return await body();
  } catch (error) {
    if (session.inTransaction()) await session.abortTransaction({ timeoutMS }).catch(() => undefined);
    throw error;
  }
}

/** Retrying commitTransaction preserves lsid/txnNumber. Never retry the transaction body here. */
export async function acknowledgeTransaction(session: ClientSession, timeoutMS: number, onUnknown?: (failure: Unresolved) => void): Promise<Acknowledgement> {
  try {
    await session.commitTransaction({ timeoutMS });
  } catch {
    try {
      await session.commitTransaction({ timeoutMS });
    } catch (error) {
      const failure: Unresolved = { status: 'unresolved', reason: message(error, 'Mongo transaction commit could not be resolved.') };
      // Fence the owner in the same continuation that observes exhaustion, before waking other turns.
      onUnknown?.(failure);
      return failure;
    }
  }
  return { status: 'committed' };
}

export function isServerCode(error: unknown, ...codes: number[]): boolean {
  return (error instanceof MongoServerError || error instanceof MongoBulkWriteError) && typeof error.code === 'number' && codes.includes(error.code);
}

function bodyOverflowWithConcern(error: unknown): boolean {
  // Driver 6.18 surfaces the concern instead of the ordered item error on the exception.
  // Only the aborted body may use the bulk result; this says nothing about a sent commit or direct write.
  if (!(error instanceof MongoBulkWriteError) || error.code !== 64 || error.errorLabels.length) return false;
  const { result } = error;
  if (result.ok !== 1 || result.getWriteConcernError()?.code !== 64) return false;
  const items = result.getWriteErrors();
  const [item] = items;
  if (items.length !== 1 || item?.code !== 17419 || !Number.isSafeInteger(item.index) || item.index < 0) return false;
  const reported = Array.isArray(error.writeErrors) ? error.writeErrors : [error.writeErrors];
  return reported.every(({ index, code }) => index === item.index && code === item.code);
}

export function rejectedBody(error: unknown): ProjectionGreenfieldWriteOutcome {
  // None of these transaction-body errors can publish the staged writes: we never sent commit.
  if (bodyOverflowWithConcern(error)) return { status: 'terminal', reason: 'Greenfield Mongo updated document exceeds 16 MiB.' };
  const driverBulkItemLimit = error instanceof MongoInvalidArgumentError && /^Document is larger than the maximum size \d+$/.test(error.message);
  const terminal = driverBulkItemLimit || isServerCode(error, 2, 10334, 121, 17280, 17419, 175, 8000, 11000);
  return { status: terminal ? 'terminal' : 'retryable', reason: message(error, 'Mongo transaction body did not commit.') };
}
