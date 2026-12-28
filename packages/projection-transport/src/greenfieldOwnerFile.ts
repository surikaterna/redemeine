import { constants } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isCanonicalProjectionUuid, projectionBase64Url22ToUuid, projectionUuidToBase64Url22 } from '@redemeine/projection-runtime-core';
import { isCleanGreenfieldPause, snapshotCleanPause } from './leanCleanPause';
import type { CleanPause, LeanProjectionRabbitPause, RetryHead, RetryInterval } from './leanRabbitContracts';

const filename = 'projection-owner.active';
const pauseFilename = 'projection-owner.paused';
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

export function cleanPause(pause: LeanProjectionRabbitPause | undefined, redelivery?: RetryHead): CleanPause | undefined {
  if (redelivery && !pause?.recoveryRequired && pause?.kind !== 'recovery') {
    return snapshotCleanPause({ kind: 'redelivery', retryHead: redelivery, ...(pause && { paused: pause.kind }) });
  }
  if (!pause) return undefined;
  const { kind, recoveryRequired, retryHead, retryInterval } = pause;
  if (!isCleanGreenfieldPause(kind)) throw new Error('Uncertain owner cannot hand off.');
  if (!retryHead && !retryInterval && !recoveryRequired) return kind;
  return snapshotCleanPause({ kind, recoveryRequired: true, ...(retryHead && { retryHead }), ...(retryInterval && { retryInterval }) });
}

// v2 is always a recovery pause. Compact UUIDs and base-36 safe integers keep even the largest marker within 128 bytes.
function intervalMarker(head: RetryHead, interval: RetryInterval): string {
  return [
    'v2',
    projectionUuidToBase64Url22(head.streamId),
    head.commitSequence.toString(36),
    projectionUuidToBase64Url22(head.commitId),
    interval.firstSequence.toString(36),
    interval.throughSequence.toString(36),
    interval.digest
  ].join(':');
}

function parseIntervalMarker(value: string): CleanPause {
  try {
    const [, stream = '', sequence = '', commit = '', first = '', through = '', digest] = value.split(':');
    const retryHead = {
      streamId: projectionBase64Url22ToUuid(stream),
      commitSequence: Number.parseInt(sequence, 36),
      commitId: projectionBase64Url22ToUuid(commit)
    };
    const retryInterval = { firstSequence: Number.parseInt(first, 36), throughSequence: Number.parseInt(through, 36), digest };
    const pause = snapshotCleanPause({ kind: 'recovery', recoveryRequired: true, retryHead, retryInterval });
    if (typeof pause !== 'string' && pause.kind === 'recovery' && pause.retryInterval && intervalMarker(pause.retryHead, pause.retryInterval) === value) {
      return pause;
    }
  } catch {
    // Report the same owner error for malformed UUIDs, interval fields and noncanonical encodings.
  }
  throw new Error('Invalid greenfield owner pause file.');
}

function parsePause(value: string): CleanPause {
  if (isCleanGreenfieldPause(value)) return value;
  if (value.startsWith('v2:')) return parseIntervalMarker(value);
  const [version, kind, streamId, sequence, commitId, end, ...extra] = value.split(':');
  const recovery = version === 'v1' && end === 'recovery' && isCleanGreenfieldPause(kind) && !extra.length;
  if (recovery && streamId === '' && sequence === '' && commitId === '' && (kind === 'terminal' || kind === 'settlement_uncertain')) {
    return { kind, recoveryRequired: true };
  }
  const commitSequence = Number(sequence);
  if (
    isCanonicalProjectionUuid(streamId) &&
    isCanonicalProjectionUuid(commitId) &&
    Number.isSafeInteger(commitSequence) &&
    commitSequence >= 0 &&
    String(commitSequence) === sequence
  ) {
    const retryHead = Object.freeze({ streamId, commitSequence, commitId });
    if (recovery) return { kind, recoveryRequired: true, retryHead };
    if (version === 'v3' && end === 'redelivery' && !extra.length) {
      if (kind === 'redelivery') return { kind, retryHead };
      if (isCleanGreenfieldPause(kind) && kind !== 'recovery') return { kind: 'redelivery', retryHead, paused: kind };
    }
  }
  throw new Error('Invalid greenfield owner pause file.');
}

function encodePause(pause: CleanPause) {
  if (isCleanGreenfieldPause(pause)) return pause;
  if (pause.kind === 'redelivery') {
    const { streamId, commitSequence, commitId } = pause.retryHead;
    const value = ['v3', pause.paused ?? pause.kind, streamId, commitSequence, commitId, 'redelivery'].join(':');
    parsePause(value);
    return value;
  }
  if (pause.recoveryRequired !== true) throw new Error('Invalid greenfield owner pause file.');
  if (pause.kind === 'recovery' && pause.retryInterval) {
    const value = intervalMarker(pause.retryHead, pause.retryInterval);
    parseIntervalMarker(value);
    return value;
  }
  const head = pause.retryHead;
  const value = ['v1', pause.kind, head?.streamId, head?.commitSequence, head?.commitId, 'recovery'].join(':');
  parsePause(value);
  return value;
}

async function readPause(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!file) return undefined;
  try {
    const bytes = Buffer.alloc(128);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > bytes.length) throw new Error('Invalid greenfield owner pause file.');
    const { bytesRead } = await file.read(bytes);
    const pause = bytes.toString('utf8', 0, bytesRead);
    if (bytesRead !== stat.size) throw new Error('Invalid greenfield owner pause file.');
    return parsePause(pause);
  } finally {
    await file.close();
  }
}

async function writePause(path: string, pause: CleanPause) {
  const value = encodePause(pause);
  const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
  try {
    await file.writeFile(value);
    await file.sync();
  } finally {
    await file.close();
  }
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
  let inheritedPause: CleanPause | undefined;
  try {
    const marker = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') throw new Error('Greenfield owner active or unclean; admission refused. Do not remove its marker.');
      throw error;
    });
    try {
      await marker.sync();
    } finally {
      await marker.close();
    }
    await parent.sync();
    inheritedPause = await readPause(pausePath);
  } finally {
    await parent.close();
  }

  return {
    inheritedPause,
    async release(pause: CleanPause | undefined) {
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
      } finally {
        await parent.close();
      }
    }
  };
}
