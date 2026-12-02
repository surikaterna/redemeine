import { constants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { LeanProjectionRabbitCleanPauseKind } from './leanRabbitContracts';

const filename = 'projection-owner.active';
const pauseFilename = 'projection-owner.paused';
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export function isCleanGreenfieldPause(kind: unknown): kind is LeanProjectionRabbitCleanPauseKind {
  return kind === 'recovery' || kind === 'terminal' || kind === 'retry_exhausted' || kind === 'settlement_uncertain';
}

async function readPause(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const bytes = Buffer.alloc(32);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > bytes.length) throw new Error('Invalid greenfield owner pause file.');
    const { bytesRead } = await file.read(bytes);
    const pause = bytes.toString('utf8', 0, bytesRead);
    if (bytesRead !== stat.size || !isCleanGreenfieldPause(pause)) throw new Error('Invalid greenfield owner pause file.');
    return pause;
  } finally { await file.close(); }
}

async function writePause(path: string, pause: LeanProjectionRabbitCleanPauseKind) {
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(pause);
    await file.sync();
  } finally { await file.close(); }
}

/**
 * An epoch interlock, not a lease. An unclean epoch is never stolen, including after reboot.
 * The host provisions one permanent local directory for the entire exclusive namespace set.
 */
export async function acquireGreenfieldOwner(directory: string) {
  if (!isAbsolute(directory)) throw new Error('The greenfield owner directory must be absolute.');
  const parent = await open(directory, directoryFlags);
  const path = join(directory, filename);
  const pausePath = join(directory, pauseFilename);
  let inheritedPause: LeanProjectionRabbitCleanPauseKind | undefined;
  try {
    const marker = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') throw new Error('Greenfield owner active or unclean; admission refused. Do not remove its marker.');
        throw error;
      });
    try { await marker.sync(); } finally { await marker.close(); }
    await parent.sync();
    inheritedPause = await readPause(pausePath);
  } finally { await parent.close(); }

  return {
    inheritedPause,
    async release(pause: LeanProjectionRabbitCleanPauseKind | undefined) {
      const parent = await open(directory, directoryFlags);
      try {
        if (pause !== inheritedPause) {
          if (pause) await writePause(pausePath, pause);
          else await unlink(pausePath);
          // A successor must never see the ownership marker gone ahead of the pause decision.
          await parent.sync();
        }
        await unlink(path);
        await parent.sync();
      } finally { await parent.close(); }
    }
  };
}
