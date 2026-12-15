import { observeThenable } from './synchronousResult';

export function requireSynchronousResult(result: unknown, callback: 'handler' | 'afterEach' | 'identity'): void {
  if (observeThenable(result)) throw new Error(`Projection ${callback} must be synchronous.`);
}
