import { isAbsolute } from 'node:path';

type Environment = Readonly<NodeJS.ProcessEnv>;

export class InvalidRunnerSetting extends Error {
  constructor(readonly field: string) {
    super('Invalid projection runner setting.');
  }
}

function setting(env: Environment, field: string, fallback?: string) {
  const value = env[field] ?? fallback;
  if (!value || value.trim() !== value || /\p{Cc}/u.test(value)) throw new InvalidRunnerSetting(field);
  return value;
}

function numeric(env: Environment, field: string, fallback: number, min: number, max: number) {
  const value = setting(env, field, String(fallback));
  const parsed = Number(value);
  if (!/^[0-9]+$/u.test(value) || parsed < min || parsed > max) throw new InvalidRunnerSetting(field);
  return parsed;
}

function rabbitUri(env: Environment) {
  const field = 'REDEMEINE_RABBIT_URI';
  const value = setting(env, field);
  try {
    const url = new URL(value);
    if (!/^amqps?:\/\//u.test(value) || !url.hostname || url.hash || url.port === '0') throw new Error();
    for (const component of [url.username, url.password, url.pathname]) decodeURIComponent(component);
  } catch {
    throw new InvalidRunnerSetting(field);
  }
  return value;
}

function mongoDatabase(env: Environment) {
  const field = 'REDEMEINE_MONGO_DATABASE';
  const value = setting(env, field);
  // Use MongoDB's portable name rules without contacting the server the driver will discover.
  if (Buffer.byteLength(value, 'utf8') > 63 || /[ /\\."$*<>:|?]/u.test(value)) throw new InvalidRunnerSetting(field);
  return value;
}

export function readRunnerConfig(env: Environment) {
  if (Object.keys(env).some((key) => key.startsWith('MONGODB_LOG_'))) throw new InvalidRunnerSetting('MONGODB_LOG_*');
  const ownerDirectory = setting(env, 'REDEMEINE_OWNER_DIRECTORY');
  if (!isAbsolute(ownerDirectory)) throw new InvalidRunnerSetting('REDEMEINE_OWNER_DIRECTORY');
  const mongoUri = setting(env, 'REDEMEINE_MONGO_URI');
  if (!/^mongodb(?:\+srv)?:\/\//u.test(mongoUri)) throw new InvalidRunnerSetting('REDEMEINE_MONGO_URI');
  return {
    healthPort: numeric(env, 'REDEMEINE_HEALTH_PORT', 8080, 1, 65_535),
    startupMs: numeric(env, 'REDEMEINE_STARTUP_MS', 30_000, 1, 300_000),
    drainMs: numeric(env, 'REDEMEINE_DRAIN_MS', 30_000, 1, 300_000),
    serviceOptions: {
      ownerDirectory,
      mongoUri,
      rabbitUrl: rabbitUri(env),
      database: mongoDatabase(env),
      engineCollection: setting(env, 'REDEMEINE_ENGINE_COLLECTION', 'engine'),
      queue: setting(env, 'REDEMEINE_RABBIT_QUEUE'),
      partitionId: setting(env, 'REDEMEINE_PARTITION_ID'),
      deadLetterExchange: setting(env, 'REDEMEINE_DEAD_LETTER_EXCHANGE'),
      deadLetterRoutingKey: setting(env, 'REDEMEINE_DEAD_LETTER_ROUTING_KEY'),
      maxMessageBytes: numeric(env, 'REDEMEINE_MAX_MESSAGE_BYTES', 65_536, 1, 64 * 1024 * 1024),
      timeoutMS: numeric(env, 'REDEMEINE_MONGO_TIMEOUT_MS', 5_000, 1, 300_000)
    }
  };
}
