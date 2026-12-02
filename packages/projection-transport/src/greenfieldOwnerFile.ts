import { constants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const filename = 'projection-owner.active';

/**
 * An epoch interlock, not a lease. An unclean epoch is never stolen, including after reboot.
 * The host provisions one permanent local directory for the entire exclusive namespace set.
 */
export async function acquireGreenfieldOwner(directory: string): Promise<() => Promise<void>> {
  if (!isAbsolute(directory)) throw new Error('The greenfield owner directory must be absolute.');
  const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const path = join(directory, filename);
  try {
    const marker = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') throw new Error('Greenfield owner active or unclean; admission refused. Do not remove its marker.');
        throw error;
      });
    try { await marker.sync(); } finally { await marker.close(); }
    await parent.sync();
  } finally { await parent.close(); }

  return async () => {
    const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await unlink(path);
      await parent.sync();
    } finally { await parent.close(); }
  };
}
