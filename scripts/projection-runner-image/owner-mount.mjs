import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const target = '/var/lib/redemeine-projection';
export const owner = 10001;
export const stampName = '.redemeine-owner-provisioned-v1';
export const stamp = join(target, stampName);
const localTypes = new Set(['btrfs', 'ext2', 'ext3', 'ext4', 'f2fs', 'xfs', 'zfs']);

export function mountType(mountInfo) {
  const entries = mountInfo.split('\n').filter((line) => line.split(' ')[4] === target);
  if (entries.length !== 1) return undefined;
  return entries[0].split(' - ')[1]?.split(' ')[0];
}

export function assertLocalMount() {
  const dir = lstatSync(target);
  if (!dir.isDirectory() || !localTypes.has(mountType(readFileSync('/proc/self/mountinfo', 'utf8')))) {
    throw new Error('Expected a dedicated mount on a supported local filesystem.');
  }
  return dir;
}

export function assertProvisionedMount() {
  const dir = assertLocalMount();
  const proof = lstatSync(stamp);
  if (
    dir.uid !== owner ||
    dir.gid !== owner ||
    (dir.mode & 0o7777) !== 0o700 ||
    !proof.isFile() ||
    proof.uid !== 0 ||
    proof.gid !== 0 ||
    (proof.mode & 0o7777) !== 0o444 ||
    proof.size !== 0
  ) {
    throw new Error('Expected a protected, provisioned mount.');
  }
}
