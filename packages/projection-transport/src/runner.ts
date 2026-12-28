import { type GreenfieldProjectionService, type GreenfieldProjectionServiceOptions, openGreenfieldProjectionService } from './greenfieldProjectionService';
import type { RabbitSettlementEvent } from './rabbitContracts';
import { InvalidRunnerSetting, readRunnerConfig } from './runner/config';
import { type RunnerPhase, runnerHealth } from './runner/health';
import { validateRunnerDefinitions } from './runner/registrations';

type StopReason = 'signal' | 'paused' | 'consumer_cancelled' | 'channel_lost' | 'health_failed' | 'startup_failed';
type ExitReason = StopReason | 'invalid_config' | 'invalid_registry' | 'shutdown_failed' | 'startup_timeout' | 'drain_timeout';
const exitCodes = {
  signal: 0,
  invalid_config: 2,
  invalid_registry: 2,
  startup_failed: 1,
  health_failed: 1,
  consumer_cancelled: 1,
  channel_lost: 1,
  paused: 3,
  shutdown_failed: 4,
  startup_timeout: 5,
  drain_timeout: 5
} as const satisfies Record<ExitReason, number>;

function outcome(reason: ExitReason, field?: string) {
  process.stderr.write(`projection-runner: ${reason}${field ? ` (${field})` : ''}\n`);
  return exitCodes[reason];
}

function observeSettlement({ kind, category }: RabbitSettlementEvent) {
  if (kind !== 'permanent') return;
  if (category === 'malformed') process.stderr.write('projection-runner: rejected (malformed)\n');
  if (category === 'oversize') process.stderr.write('projection-runner: rejected (oversize)\n');
  if (category === 'wrong_partition') process.stderr.write('projection-runner: rejected (wrong_partition)\n');
}

function deadline(ms: number, reason: 'startup_timeout' | 'drain_timeout') {
  // A hard timeout is not a clean handoff. Never bypass the service to release its active epoch.
  return setTimeout(() => process.exit(outcome(reason)), ms);
}

class Runner {
  private phase: RunnerPhase = 'starting';
  private service?: GreenfieldProjectionService;
  private reason?: StopReason;
  private resolveStop!: () => void;
  private stopping = new Promise<void>((resolve) => {
    this.resolveStop = resolve;
  });
  private drained?: Promise<boolean>;
  private startupTimer?: NodeJS.Timeout;
  private drainTimer?: NodeJS.Timeout;
  private health = runnerHealth(
    () => this.phase,
    () => this.stop('health_failed')
  );
  private signal = () => this.stop('signal');

  constructor(private readonly config: ReturnType<typeof readRunnerConfig>) {}

  async run<T extends readonly unknown[]>(definitions: GreenfieldProjectionServiceOptions<T>['definitions']) {
    process.on('SIGTERM', this.signal);
    process.on('SIGINT', this.signal);
    this.startupTimer = deadline(this.config.startupMs, 'startup_timeout');
    try {
      try {
        await this.start<T>(definitions);
      } catch {
        this.stop('startup_failed');
      }
      clearTimeout(this.startupTimer);
      await this.stopping;
      const clean = await this.drain();
      await this.health.close();
      const pause = this.service?.paused?.kind;
      if (!clean) return outcome('shutdown_failed', pause);
      return pause ? outcome('paused', pause) : outcome(this.reason!);
    } catch {
      return outcome('shutdown_failed');
    } finally {
      clearTimeout(this.startupTimer);
      clearTimeout(this.drainTimer);
      process.removeListener('SIGTERM', this.signal);
      process.removeListener('SIGINT', this.signal);
    }
  }

  private async start<T extends readonly unknown[]>(definitions: GreenfieldProjectionServiceOptions<T>['definitions']) {
    await this.health.listen(this.config.healthPort);
    if (this.reason) return;
    this.service = await openGreenfieldProjectionService<T>({
      ...this.config.serviceOptions,
      definitions,
      observeSettlement,
      observePause: () => this.stop('paused'),
      onConsumerCancelled: () => this.stop('consumer_cancelled'),
      observeRabbitLoss: () => this.stop('channel_lost')
    });
    if (this.service.paused) this.stop('paused');
    if (this.reason) return;
    await this.service.start();
    if (!this.reason) this.phase = 'ready';
  }

  private stop(reason: StopReason) {
    if (this.reason) return;
    this.reason = reason;
    this.phase = 'draining';
    clearTimeout(this.startupTimer);
    this.drainTimer = deadline(this.config.drainMs, 'drain_timeout');
    // Close admission now, even when Rabbit startup is pending.
    void this.drain();
    this.resolveStop();
  }

  private async drain() {
    if (!this.service) return true;
    return (this.drained ??= this.service.shutdown().then(
      () => true,
      () => false
    ));
  }
}

/** Process-owned entry point. Call once from the app's executable with its statically imported registry. */
export async function runGreenfieldProjectionRunner<const T extends readonly unknown[]>(
  definitions: GreenfieldProjectionServiceOptions<T>['definitions']
): Promise<number> {
  let config: ReturnType<typeof readRunnerConfig>;
  try {
    config = readRunnerConfig(process.env);
  } catch (error) {
    return outcome('invalid_config', error instanceof InvalidRunnerSetting ? error.field : undefined);
  }
  try {
    validateRunnerDefinitions<T>(definitions);
  } catch {
    return outcome('invalid_registry');
  }
  return new Runner(config).run<T>(definitions);
}
