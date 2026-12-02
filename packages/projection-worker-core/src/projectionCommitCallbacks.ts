export function requireSynchronousResult(result: unknown, callback: 'handler' | 'afterEach' | 'identity'): void {
  const then = (result as PromiseLike<unknown> | null | undefined)?.then;
  if (typeof then !== 'function') return;
  // Let native resolution adopt fulfillment values without probing the original .then again.
  void Promise.resolve({
    // biome-ignore lint/suspicious/noThenProperty: The adapter observes only the captured continuation.
    then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => Reflect.apply(then, result, [resolve, reject])
  }).catch(() => undefined);
  throw new Error(`Projection ${callback} must be synchronous.`);
}
