import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from '@jest/globals';
import { acquireGreenfieldOwner } from '../src/greenfieldOwnerFile';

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
