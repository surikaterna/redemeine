import { chmodSync, chownSync, closeSync, constants, fchmodSync, fsyncSync, openSync, readdirSync } from 'node:fs';
import { assertLocalMount, assertProvisionedMount, owner, stamp, stampName, target } from './.redemeine-owner-mount.mjs';

function provision() {
  const dir = assertLocalMount();
  if (process.getuid() !== 0 || process.getgid() !== 0 || dir.uid !== 0 || dir.gid !== 0 || readdirSync(target).length !== 0) {
    throw new Error('Provision only an empty new root-owned volume.');
  }
  const directory = openSync(target, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const proof = openSync(stamp, 'wx', 0o444);
    try {
      fchmodSync(proof, 0o444);
      fsyncSync(proof);
    } finally {
      closeSync(proof);
    }
    chmodSync(target, 0o700);
    chownSync(target, owner, owner);
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function checkClean() {
  assertProvisionedMount();
  if (readdirSync(target).some((entry) => entry !== stampName)) throw new Error('Owner volume is not clean; preserve its contents.');
}

const action = process.argv[2];
try {
  if (action === 'provision') provision();
  else if (action === 'check-clean') checkClean();
  else throw new Error();
} catch {
  process.stderr.write('projection-runner-image: owner_admin_refused\n');
  process.exitCode = 2;
}
