import { env } from 'node:process';

const port = env.REDEMEINE_HEALTH_PORT ?? '8080';
if (!/^[0-9]+$/u.test(port) || Number(port) < 1 || Number(port) > 65535) process.exit(1);

try {
  const response = await fetch(`http://127.0.0.1:${Number(port)}/ready`, { signal: AbortSignal.timeout(2000) });
  process.exitCode = response.status === 200 ? 0 : 1;
} catch {
  process.exitCode = 1;
}
