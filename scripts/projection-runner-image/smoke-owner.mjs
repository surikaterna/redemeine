import assert from 'node:assert/strict';
import { docker } from './docker.mjs';
import { stamp, target } from './owner-mount.mjs';
import { ownerMount, requireLocalVolume } from './owner-volume.mjs';

const diagnostic = 'projection-runner-image: invalid_owner_mount';
const node = '/usr/local/bin/node';
const volumeNames = () => docker('volume', 'ls', '-q').split('\n');

async function absentVolume(box, run, zeroConsumers) {
  const volume = `${box.volume}-absent`;
  assert(!volumeNames().includes(volume));
  assert.throws(() => requireLocalVolume(volume));
  assert(!volumeNames().includes(volume), 'Host preflight must not create the volume.');
  box.cleanup.unshift(() => {
    if (volumeNames().includes(volume)) docker('volume', 'rm', volume);
    assert(!volumeNames().includes(volume));
  });
  // Bypass the host preflight to exercise Docker's implicit creation without copy-up.
  box.waitExit(run('absent-volume', volume), 2, diagnostic);
  assert(volumeNames().includes(volume), 'Expected Docker to make an unprovisioned volume.');
  await zeroConsumers();
}

function tmpfsKeeper(box, suffix, volume) {
  return box.run(suffix, box.imageId, {
    args: ['--user=0:0', '--read-only', '--cap-drop=ALL', '--cap-add=DAC_OVERRIDE', '--security-opt=no-new-privileges', '--mount', ownerMount(volume)],
    cmd: ['-e', 'setInterval(() => {}, 60000)']
  });
}

function seedApparentProvision(keeper) {
  docker(
    'exec',
    keeper,
    node,
    '-e',
    `
    const a = require('node:assert/strict'), fs = require('node:fs');
    a.deepEqual(fs.readdirSync('${target}'), []);
    const s = fs.statSync('${target}');
    a.deepEqual([s.uid, s.gid, s.mode & 511], [10001, 10001, 448]);
    fs.writeFileSync('${stamp}', '', {mode: 0o444, flag: 'wx'});
  `
  );
}

async function tmpfsVolume(box, run, zeroConsumers) {
  const volume = `${box.volume}-tmpfs`;
  box.resource('volume', volume, () =>
    docker('volume', 'create', '--driver=local', '--opt', 'type=tmpfs', '--opt', 'device=tmpfs', '--opt', 'o=uid=10001,gid=10001,mode=0700', volume)
  );
  assert.throws(() => requireLocalVolume(volume), /no driver options/);
  const keeper = tmpfsKeeper(box, 'tmpfs-keeper', volume);
  seedApparentProvision(keeper);
  box.waitExit(run('tmpfs-runner', volume), 2, diagnostic);
  await zeroConsumers();
  // Only the disposable holder, never a runner, can be killed on this mount.
  docker('kill', '--signal=SIGKILL', keeper);
  box.waitExit(keeper, 137);
  docker('rm', keeper);
  const successor = tmpfsKeeper(box, 'tmpfs-keeper-successor', volume);
  seedApparentProvision(successor); // Asserts the old contents actually vanished.
  box.waitExit(run('tmpfs-successor', volume), 2, diagnostic);
  await zeroConsumers();
}

export async function assertRejectedMounts(box, run, zeroConsumers) {
  box.waitExit(run('missing-mount', null), 2, diagnostic);
  await zeroConsumers();
  await absentVolume(box, run, zeroConsumers);
  box.waitExit(run('unprovisioned-volume', box.volume), 2, diagnostic);
  await zeroConsumers();
  await tmpfsVolume(box, run, zeroConsumers);
}
