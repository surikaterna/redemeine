// Dispatch matches own string keys regardless of enumerability. Capture each value
// once so validation and every later delivery use the same callable.
export function snapshotCallbacks<T>(table: Readonly<Record<string, T>>): Readonly<Record<string, T>> {
  const entries: [string, T][] = [];
  for (const key of Object.getOwnPropertyNames(table)) {
    if (Object.hasOwn(table, key)) entries.push([key, table[key]!]);
  }
  return Object.freeze(Object.fromEntries(entries));
}
