type HandlerMatch<THandler> = { readonly key: string; readonly handler: THandler };

function readOwnHandler<THandler>(handlers: Readonly<Record<string, THandler>>, key: string): HandlerMatch<THandler> | undefined {
  if (!Object.hasOwn(handlers, key)) return undefined;
  // An own accessor may change the table as it is read. Dispatch this value, not a second lookup.
  const handler = handlers[key];
  return typeof handler === 'function' ? { key, handler } : undefined;
}

export function resolveEventHandler<THandler>(
  handlers: Readonly<Record<string, THandler>>,
  type: string,
  aggregateType: string
): HandlerMatch<THandler> | undefined {
  const exact = readOwnHandler(handlers, type);
  if (exact) return exact;

  const prefix = `${aggregateType}.`;
  const suffix = '.event';
  const prefixed = type.startsWith(prefix);
  const suffixed = type.endsWith(suffix);
  const end = type.length - suffix.length;

  // Keep the worker's existing collision precedence; prefix-only is the last fallback.
  if (prefixed) {
    const bare = readOwnHandler(handlers, type.slice(prefix.length, suffixed && end >= prefix.length ? end : undefined));
    if (bare) return bare;
  }
  if (suffixed) {
    const withoutSuffix = readOwnHandler(handlers, type.slice(0, end));
    if (withoutSuffix) return withoutSuffix;
  }
  if (prefixed && suffixed && end >= prefix.length) {
    return readOwnHandler(handlers, type.slice(prefix.length));
  }
  return undefined;
}
