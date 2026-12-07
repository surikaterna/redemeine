// The package is ESM-only. A CommonJS caller uses the native import() path.
export async function checkTypes() {
  const { LeanProjectionRabbitWorker } = await import('@redemeine/projection-transport');
  const { openGreenfieldProjectionService } = await import('@redemeine/projection-transport/greenfield');
  const { runGreenfieldProjectionRunner } = await import('@redemeine/projection-transport/runner');
  // @ts-expect-error A worker requires typed delivery options.
  new LeanProjectionRabbitWorker(null);
  // @ts-expect-error A service requires a registry and connection options.
  void openGreenfieldProjectionService({});
  const exit: Promise<number> = runGreenfieldProjectionRunner([]);
  // @ts-expect-error A runner requires a registry, not a string.
  void runGreenfieldProjectionRunner('views');
  return exit;
}
