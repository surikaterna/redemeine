import { LeanProjectionRabbitWorker } from '@redemeine/projection-transport';
import { openGreenfieldProjectionService } from '@redemeine/projection-transport/greenfield';
import { runGreenfieldProjectionRunner } from '@redemeine/projection-transport/runner';

export function checkTypes() {
  // @ts-expect-error A worker requires typed delivery options.
  new LeanProjectionRabbitWorker(null);
  // @ts-expect-error A service requires a registry and connection options.
  void openGreenfieldProjectionService({});
  const exit: Promise<number> = runGreenfieldProjectionRunner([]);
  // @ts-expect-error A runner requires a registry, not a string.
  void runGreenfieldProjectionRunner('views');
  return exit;
}
