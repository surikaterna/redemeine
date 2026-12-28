import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from '@jest/globals';
import { acquireGreenfieldOwner } from '../src/greenfieldOwnerFile';
import { snapshotCleanPause } from '../src/leanCleanPause';

const maximum = Number.MAX_SAFE_INTEGER;
const interrupted = {
  kind: 'recovery',
  recoveryRequired: true,
  retryHead: { streamId: '11111111-1111-4111-8111-111111111111', commitSequence: maximum, commitId: '22222222-2222-4222-8222-222222222222' },
  retryInterval: { firstSequence: maximum - 1, throughSequence: maximum, digest: Buffer.alloc(32, 255).toString('base64url') }
} as const;

it('round trips the largest interrupted marker in 128 bytes and refuses noncanonical input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'redemeine-interval-'));
  const path = join(directory, 'projection-owner.paused');
  try {
    await (await acquireGreenfieldOwner(directory)).release(interrupted);
    const encoded = await readFile(path, 'utf8');
    expect(encoded).toHaveLength(128);
    const successor = await acquireGreenfieldOwner(directory);
    expect(successor.inheritedPause).toEqual(interrupted);
    await successor.release(undefined);
    await writeFile(path, encoded.slice(0, -1));
    await expect(acquireGreenfieldOwner(directory)).rejects.toThrow('Invalid greenfield owner pause file');
    await expect(acquireGreenfieldOwner(directory)).rejects.toThrow('active or unclean');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('snapshots only canonical recovery intervals covering their head', () => {
  const retryInterval = { ...interrupted.retryInterval };
  const pause = snapshotCleanPause({ ...interrupted, retryInterval });
  expect(pause).toEqual(interrupted);
  if (typeof pause === 'string' || pause.kind !== 'recovery') throw new Error('Expected recovery.');
  expect(pause.retryInterval).not.toBe(retryInterval);
  expect(Object.isFrozen(pause.retryInterval)).toBe(true);
  for (const change of [{ digest: 'x'.repeat(43) }, { throughSequence: maximum - 1 }, { firstSequence: -0 }, { firstSequence: 1.5 }]) {
    expect(() => snapshotCleanPause({ ...interrupted, retryInterval: { ...retryInterval, ...change } })).toThrow('Invalid greenfield owner pause');
  }
  expect(() => snapshotCleanPause({ ...interrupted, kind: 'terminal' })).toThrow('Invalid greenfield owner pause');
  expect(() => snapshotCleanPause({ ...interrupted, retryHead: undefined })).toThrow('Invalid greenfield owner pause');
});

it('allows exactly one contender and holds the epoch until explicit clean release', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'redemeine-owner-'));
  try {
    const claims = await Promise.allSettled(Array.from({ length: 10 }, () => acquireGreenfieldOwner(directory)));
    const owners = claims.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    expect(owners).toHaveLength(1);
    await expect(readdir(directory)).resolves.toEqual(['projection-owner.active']);
    await expect(acquireGreenfieldOwner(directory)).rejects.toThrow('owner active or unclean');
    await owners[0]!.release(undefined);
    await expect(readdir(directory)).resolves.toEqual([]);
    await (await acquireGreenfieldOwner(directory)).release(undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('retains clean pause across handoff and never trusts it over an active epoch', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'redemeine-owner-'));
  try {
    const first = await acquireGreenfieldOwner(directory);
    expect(first.inheritedPause).toBeUndefined();
    await first.release('recovery');
    await expect(readdir(directory)).resolves.toEqual(['projection-owner.paused']);
    const successor = await acquireGreenfieldOwner(directory);
    expect(successor.inheritedPause).toBe('recovery');
    await expect(acquireGreenfieldOwner(directory)).rejects.toThrow('owner active or unclean');
    await successor.release('terminal');
    const next = await acquireGreenfieldOwner(directory);
    expect(next.inheritedPause).toBe('terminal');
    await next.release(undefined);
    await expect(readdir(directory)).resolves.toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  'unresolved',
  'v3:unresolved:11111111-1111-4111-8111-111111111111:0:22222222-2222-4222-8222-222222222222:redelivery',
  'v3:recovery:11111111-1111-4111-8111-111111111111:0:22222222-2222-4222-8222-222222222222:redelivery',
  'v3:redelivery:11111111-1111-4111-8111-111111111111:00:22222222-2222-4222-8222-222222222222:redelivery',
  'v3:redelivery::::redelivery',
  'v1:unresolved::::recovery',
  'v1:retry_exhausted::::recovery',
  'v1:recovery:bad:1:bad:recovery',
  'v1:retry_exhausted:11111111-1111-4111-8111-111111111111:9007199254740992:22222222-2222-4222-8222-222222222222:recovery',
  'v1:retry_exhausted:11111111-1111-4111-8111-111111111111:-0:22222222-2222-4222-8222-222222222222:recovery',
  'v1:terminal::::recovery:extra',
  'x'.repeat(129)
])('fails closed and retains the acquired epoch for invalid pause %s', async (value) => {
  const directory = await mkdtemp(join(tmpdir(), 'redemeine-owner-'));
  try {
    await writeFile(join(directory, 'projection-owner.paused'), value);
    await expect(acquireGreenfieldOwner(directory)).rejects.toThrow('Invalid greenfield owner pause file');
    await expect(acquireGreenfieldOwner(directory)).rejects.toThrow('owner active or unclean');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('does not provision an absent directory or overwrite a preexisting marker or symlink', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'redemeine-owner-'));
  try {
    await expect(acquireGreenfieldOwner('relative')).rejects.toThrow('must be absolute');
    await expect(acquireGreenfieldOwner(join(directory, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' });
    const existing = join(directory, 'existing');
    await writeFile(existing, 'original');
    await symlink(existing, join(directory, 'projection-owner.active'));
    await expect(acquireGreenfieldOwner(directory)).rejects.toThrow('owner active or unclean');
    await expect(readdir(directory)).resolves.toEqual(['existing', 'projection-owner.active']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
