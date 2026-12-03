import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { docker, inspect, logs } from './docker.mjs';
import { ownerMount } from './owner-volume.mjs';

export { docker, inspect, localDaemon, logs } from './docker.mjs';

export const services = {
  mongo: 'mongo:8.0.14@sha256:6eaaf8b194dc2c78a61deae63f1c163c2e55769c2157d6406f517d902694c792',
  rabbit: 'rabbitmq:4.1.4-alpine@sha256:b736d649308e1b3e1a116c3f36986b605ee3d03e88f10166be2900083d2e63f2'
};

export async function until(fn, label, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (fn()) return;
    await delay(100);
  }
  assert.fail(`Timed out: ${label}`);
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
      const filter = kind === 'volume' ? [`name=^${identity}$`] : [`id=${identity}`];
      const exists = () => docker(kind, 'ls', ...(kind === 'container' ? ['-a'] : []), '-q', '--filter', ...filter);
      if (exists()) docker(kind, 'rm', ...(kind === 'container' ? ['-fv'] : []), kind === 'volume' ? name : identity);
      assert(!exists());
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

  withOwnerVolume(readOnly, script) {
    return docker(
      'run',
      '--rm',
      '--pull=never',
      '--network=none',
      '--read-only',
      '--mount',
      ownerMount(this.volume, readOnly),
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
