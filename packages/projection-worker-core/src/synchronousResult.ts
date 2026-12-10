/** Observe a rejected continuation without probing a user-supplied .then twice. */
export function observeThenable(result: unknown): boolean {
  const then = (result as PromiseLike<unknown> | null | undefined)?.then;
  if (typeof then !== 'function') return false;
  void Promise.resolve({
    // biome-ignore lint/suspicious/noThenProperty: The adapter observes only the captured continuation.
    then: (resolve: (value: unknown) => void, reject: (reason: unknown) => void) => Reflect.apply(then, result, [resolve, reject])
  }).catch(() => undefined);
  return true;
}
