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
  const stripBoth = prefixed && suffixed && end >= prefix.length;

  // Keep the worker's existing collision precedence; prefix-only is the last fallback.
  const localKey = prefixed ? type.slice(prefix.length, stripBoth ? end : undefined) : undefined;
  if (localKey !== undefined) {
    const local = readOwnHandler(handlers, localKey);
    if (local) return local;
  }
  if (!suffixed) return undefined;

  // The single-strip aliases can coincide, even when the prefix and suffix overlap.
  const suffixKey = type.slice(0, end);
  if (suffixKey !== localKey) {
    const withoutSuffix = readOwnHandler(handlers, suffixKey);
    if (withoutSuffix) return withoutSuffix;
  }
  if (!stripBoth) return undefined;
  const prefixKey = type.slice(prefix.length);
  return prefixKey === suffixKey ? undefined : readOwnHandler(handlers, prefixKey);
}
