import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { docker, inspect, localDaemon, logs } from './docker.mjs';
import { target } from './owner-mount.mjs';

function validateName(volume) {
  assert(/^[a-z0-9][a-z0-9_.-]+$/iu.test(volume ?? ''), 'Expected a Docker named owner volume.');
}

export function ownerMount(volume, readOnly = false) {
  validateName(volume);
  return `type=volume,source=${volume},target=${target},volume-nocopy${readOnly ? ',readonly' : ''}`;
}

export function requireLocalVolume(volume) {
  validateName(volume);
  const existing = inspect('volume', volume);
  assert.equal(existing.Driver, 'local');
  assert.equal(existing.Scope, 'local');
  assert.deepEqual(Object.keys(existing.Options ?? {}), [], 'Owner volume must have no driver options.');
}

function admin(image, volume, action, root) {
  requireLocalVolume(volume);
  const privileges = root ? ['--user', '0:0', '--cap-add=CHOWN'] : [];
  docker(
    'run',
    '--rm',
    '--pull=never',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    ...privileges,
    '--mount',
    ownerMount(volume, !root),
    image,
    '/app/.redemeine-owner-admin.mjs',
    action
  );
}

export function initializeOwnerVolume(image, volume) {
  admin(image, volume, 'provision', true);
  // After chown only the unprivileged owner can inspect the 0700 directory.
  admin(image, volume, 'check-clean', false);
}

export function checkStopped(image, volume, name) {
  const container = inspect('container', name);
  assert.equal(container.Image, image);
  assert.equal(container.State.Status, 'exited');
  assert.equal(container.State.ExitCode, 0, 'Runner did not exit cleanly; preserve the owner volume.');
  assert.equal(container.HostConfig.RestartPolicy.Name, 'no');
  assert.deepEqual(
    container.Mounts.map(({ Name, Destination }) => [Name, Destination]),
    [[volume, target]]
  );
  assert(logs(container.Id).stderr.split('\n').includes('projection-runner: signal'), 'Expected verified signal shutdown.');
  admin(image, volume, 'check-clean', false);
}

function main([action, image, volume, name, ...extra]) {
  localDaemon();
  assert(
    /^sha256:[a-f0-9]{64}$/u.test(image ?? '') && !extra.length && (action === 'provision' || action === 'verify' ? !name : action === 'check-stopped' && name),
    'Usage: node owner-volume.mjs provision|verify|check-stopped <local-image-id> <volume> [stopped-container]'
  );
  assert.equal(inspect('image', image).Id, image);
  validateName(volume);
  if (action === 'verify') return admin(image, volume, 'check-clean', false);
  if (action === 'check-stopped') return checkStopped(image, volume, name);
  // Docker's create is otherwise idempotent on a name; this is only for first commissioning.
  assert(!docker('volume', 'ls', '-q').split('\n').includes(volume), 'Volume already exists; do not re-provision.');
  assert.equal(docker('volume', 'create', '--driver=local', volume), volume);
  initializeOwnerVolume(image, volume);
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) main(process.argv.slice(2));
