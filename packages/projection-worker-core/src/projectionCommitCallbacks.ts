import { types } from 'node:util';
import { observeThenable } from './synchronousResult';

export function requireSynchronousResult(result: unknown, callback: 'handler' | 'afterEach' | 'identity' | 'initialState'): void {
  if (observeThenable(result) || types.isGeneratorObject(result)) throw new Error(`Projection ${callback} must be synchronous.`);
}
