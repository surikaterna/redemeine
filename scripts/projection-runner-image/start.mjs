import { accessSync, constants, lstatSync, readFileSync } from 'node:fs';
import { env } from 'node:process';

const target = '/var/lib/redemeine-projection';

function assertOwnerMount() {
  const stat = lstatSync(target);
  const mounted = readFileSync('/proc/self/mountinfo', 'utf8')
    .split('\n')
    .some((line) => line.split(' ')[4] === target);
  if (
    env.REDEMEINE_OWNER_DIRECTORY !== target ||
    process.getuid() !== 10001 ||
    process.getgid() !== 10001 ||
    !mounted ||
    !stat.isDirectory() ||
    stat.uid !== 10001 ||
    stat.gid !== 10001 ||
    (stat.mode & 0o7777) !== 0o700
  ) {
    throw new Error();
  }
  accessSync(target, constants.W_OK);
}

try {
  assertOwnerMount();
} catch {
  process.stderr.write('projection-runner-image: invalid_owner_mount\n');
  process.exit(2);
}

process.umask(0o077);
await import('./.redemeine-entry.mjs');
