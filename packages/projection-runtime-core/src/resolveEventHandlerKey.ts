function isOwnHandler(handlers: Readonly<Record<string, unknown>>, key: string): boolean {
  return Object.hasOwn(handlers, key) && typeof handlers[key] === 'function';
}

export function resolveEventHandlerKey(handlers: Readonly<Record<string, unknown>>, type: string, aggregateType: string): string | undefined {
  if (isOwnHandler(handlers, type)) return type;

  const prefix = `${aggregateType}.`;
  const suffix = '.event';
  const prefixed = type.startsWith(prefix);
  const suffixed = type.endsWith(suffix);
  const end = type.length - suffix.length;

  // Keep the worker's existing collision precedence; prefix-only is the last fallback.
  if (prefixed) {
    const bare = type.slice(prefix.length, suffixed && end >= prefix.length ? end : undefined);
    if (isOwnHandler(handlers, bare)) return bare;
  }
  if (suffixed) {
    const withoutSuffix = type.slice(0, end);
    if (isOwnHandler(handlers, withoutSuffix)) return withoutSuffix;
  }
  if (prefixed && suffixed && end >= prefix.length) {
    const withoutPrefix = type.slice(prefix.length);
    if (isOwnHandler(handlers, withoutPrefix)) return withoutPrefix;
  }
  return undefined;
}
