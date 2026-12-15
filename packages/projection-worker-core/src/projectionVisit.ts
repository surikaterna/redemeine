import { isJoinSeedBinding, type JoinSeedKey } from '@redemeine/projection/seed-contract';
import type { ProjectionContext, ProjectionHandler } from '@redemeine/projection';
import type { ProjectionEvent } from '@redemeine/projection-runtime-core';
import type { Draft } from 'immer';
import type { JoinSeedEvent } from './joinSeedReduction';
import { requireSynchronousResult } from './projectionCommitCallbacks';

type Stage = (type: string, id: string, attach: boolean, binding?: JoinSeedKey) => void;

export function projectionVisitContext<T>(stage: Stage, seeds?: JoinSeedEvent<T>, options?: { readonly failOnCaughtEdit?: boolean }) {
  let open = true;
  let failure: { error: unknown } | undefined;
  function edit(input: unknown, id: string, attach: boolean): void {
    if (!open) throw new Error('Projection handler context is closed.');
    try {
      if (attach && isJoinSeedBinding(input)) {
        if (!seeds) throw new Error('subscribeTo initialization requires a registered native join initializer.');
        stage(input.sourceAggregateType, id, true, input);
        return;
      }
      const type = (input as { aggregateType?: unknown } | null)?.aggregateType;
      if (typeof type !== 'string') throw new Error('Invalid projection membership aggregate.');
      stage(type, id, attach);
    } catch (error) {
      if (options?.failOnCaughtEdit) failure ??= { error };
      throw error;
    }
  }
  const context: ProjectionContext = {
    ...(seeds?.coverage !== undefined ? { joinSeedCoverage: seeds.coverage } : {}),
    subscribeTo: (input, id) => edit(input, id, true),
    unsubscribeFrom: (input, id) => edit(input, id, false)
  };
  return {
    run(draft: Draft<T>, event: ProjectionEvent, handler: ProjectionHandler<T>) {
      try {
        // The authored handler sees T; Immer provides a writable proxy of that state.
        requireSynchronousResult(handler(draft as T, event, context), 'handler');
      } finally {
        open = false;
      }
      if (failure) throw failure.error;
    }
  };
}

export function runProjectionVisit<T>(
  draft: Draft<T>,
  event: ProjectionEvent,
  handler: ProjectionHandler<T>,
  context: ReturnType<typeof projectionVisitContext<T>>,
  seeds?: JoinSeedEvent<T>,
  afterEach?: (draft: Draft<T>, event: ProjectionEvent) => void
): void {
  context.run(draft, event, handler);
  seeds?.finish(draft, event);
  requireSynchronousResult(afterEach?.(draft, event), 'afterEach');
}
