import { accessSync, constants } from 'node:fs';
import { env } from 'node:process';
import { assertProvisionedMount, owner, target } from './.redemeine-owner-mount.mjs';

function assertOwnerMount() {
  if (env.REDEMEINE_OWNER_DIRECTORY !== target || process.getuid() !== owner || process.getgid() !== owner) throw new Error();
  assertProvisionedMount();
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
