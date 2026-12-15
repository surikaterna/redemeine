import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { env } from 'node:process';

function command(args) {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 35000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `docker ${args[0]}: ${result.stderr}`);
  return result;
}

export const docker = (...args) => command(args).stdout.trim();
export const inspect = (kind, name) => JSON.parse(docker(kind, 'inspect', name))[0];
export const logs = (name) => {
  const { stdout, stderr } = command(['logs', name]);
  return { stdout: stdout.trim(), stderr: stderr.trim() };
};

export function localDaemon() {
  const endpoint =
    env.DOCKER_CONTEXT || !env.DOCKER_HOST
      ? docker('context', 'inspect', docker('context', 'show'), '--format', '{{.Endpoints.docker.Host}}')
      : env.DOCKER_HOST;
  assert(endpoint.startsWith('unix://'), 'Expected a local Docker daemon.');
}
