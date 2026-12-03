import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { env } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

export const services = {
  mongo: 'mongo:8.0.14@sha256:6eaaf8b194dc2c78a61deae63f1c163c2e55769c2157d6406f517d902694c792',
  rabbit: 'rabbitmq:4.1.4-alpine@sha256:b736d649308e1b3e1a116c3f36986b605ee3d03e88f10166be2900083d2e63f2'
};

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

export async function until(fn, label, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (fn()) return;
    await delay(100);
  }
  assert.fail(`Timed out: ${label}`);
}

export function localDaemon() {
  const endpoint =
    env.DOCKER_CONTEXT || !env.DOCKER_HOST
      ? docker('context', 'inspect', docker('context', 'show'), '--format', '{{.Endpoints.docker.Host}}')
      : env.DOCKER_HOST;
  assert(endpoint.startsWith('unix://'), 'The smoke requires a local Docker daemon.');
}

export class Sandbox {
  network = `rdm-runner-${randomBytes(8).toString('hex')}`;
  volume = `${this.network}-owner`;
  password = randomBytes(24).toString('hex');
  cleanup = [];

  constructor(imageId, temp) {
    this.imageId = imageId;
    this.envFile = join(temp, 'sandbox.env');
    this.rabbitEnvFile = join(temp, 'rabbit.env');
  }

  create() {
    const option = 'com.docker.network.bridge.gateway_mode_ipv4';
    this.resource('network', this.network, () => docker('network', 'create', '--internal', '--opt', `${option}=isolated`, this.network));
    const details = inspect('network', this.network);
    assert.equal(details.Internal, true);
    assert.equal(details.EnableIPv6, false);
    assert.equal(details.Options[option], 'isolated');
    this.resource('volume', this.volume, () => docker('volume', 'create', '--driver=local', this.volume));
  }

  resource(kind, name, create) {
    const identity = create();
    this.cleanup.unshift(() => {
      docker(kind, 'rm', ...(kind === 'container' ? ['-fv'] : []), kind === 'volume' ? name : identity);
      const filter = kind === 'volume' ? [`name=^${identity}$`] : [`id=${identity}`];
      assert(!docker(kind, 'ls', ...(kind === 'container' ? ['-a'] : []), '-q', '--filter', ...filter));
    });
    return identity;
  }

  run(suffix, image, { args = [], cmd = [] } = {}) {
    const name = `${this.network}-${suffix}`;
    const id = this.resource('container', name, () =>
      docker('run', '--detach', '--name', name, '--pull=never', '--network', this.network, '--restart=no', ...args, image, ...cmd)
    );
    const details = inspect('container', id);
    assert.equal(details.Image, image);
    assert.deepEqual(Object.keys(details.HostConfig.PortBindings ?? {}), []);
    assert.deepEqual(Object.keys(details.NetworkSettings.Networks), [this.network]);
    return id;
  }

  client(...args) {
    return docker('exec', this.controller, '/usr/local/bin/node', '/smoke-client.mjs', ...args);
  }

  waitExit(owner, code, diagnostic) {
    const actual = Number(docker('wait', owner));
    const output = logs(owner);
    assert.equal(actual, code, JSON.stringify(output));
    if (diagnostic !== undefined) assert.deepEqual(output, { stdout: '', stderr: diagnostic });
  }

  ownerArgs(readOnly = false) {
    return `type=volume,source=${this.volume},target=/var/lib/redemeine-projection${readOnly ? ',readonly' : ''}`;
  }

  withOwnerVolume(readOnly, script) {
    return docker(
      'run',
      '--rm',
      '--pull=never',
      '--network=none',
      '--read-only',
      '--mount',
      this.ownerArgs(readOnly),
      this.imageId,
      '-e',
      `const fs = require('node:fs'), dir = '/var/lib/redemeine-projection'; ${script}`
    );
  }

  ownerFiles() {
    return this.withOwnerVolume(
      true,
      `
        const mode = (p) => {const s = fs.statSync(p); return [s.uid,s.gid,(s.mode & 511).toString(8)];};
        console.log(JSON.stringify({directory: mode(dir), files: Object.fromEntries(fs.readdirSync(dir).map(n => [n, mode(dir+'/'+n)]))}));
      `
    );
  }

  close() {
    const failures = [];
    for (const remove of this.cleanup) {
      try {
        remove();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Smoke resource cleanup failed.');
  }
}
