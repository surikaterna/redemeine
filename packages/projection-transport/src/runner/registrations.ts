import { types } from 'node:util';
import type { GreenfieldProjectionServiceOptions } from '../greenfieldProjectionService';

function callable(value: unknown): boolean {
  return typeof value === 'function' && !types.isAsyncFunction(value) && !types.isGeneratorFunction(value);
}

function callbacks(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(callable);
}

/** Validate callable shape without running app code. The service validates joins, identifiers and namespaces. */
export function validateRunnerDefinitions<T extends readonly unknown[]>(definitions: GreenfieldProjectionServiceOptions<T>['definitions']) {
  if (!Array.isArray(definitions) || !definitions.length) throw new Error('No projection definitions.');
  for (const { definition } of definitions) {
    if (
      !callable(definition.identity) ||
      !callable(definition.initialState) ||
      !Array.isArray(definition.subscriptions) ||
      definition.subscriptions.length ||
      !callbacks(definition.fromStream.handlers) ||
      (definition.hooks !== undefined && !callbacks(definition.hooks))
    ) {
      throw new Error('Invalid projection definition callbacks or subscriptions.');
    }
    if (
      definition.joinStreams?.some(
        ({ handlers, candidateSelectors }: { handlers: unknown; candidateSelectors?: unknown }) =>
          !callbacks(handlers) || (candidateSelectors !== undefined && !callbacks(candidateSelectors))
      )
    ) {
      throw new Error('Invalid joined projection callbacks.');
    }
  }
}
