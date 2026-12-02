import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from '@jest/globals';
import { acquireGreenfieldOwner } from '../src/greenfieldOwnerFile';

it('allows exactly one contender and holds the epoch until explicit clean release', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'redemeine-owner-'));
  try {
    const claims = await Promise.allSettled(Array.from({ length: 10 }, () => acquireGreenfieldOwner(directory)));
    const owners = claims.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
    expect(owners).toHaveLength(1);
    await expect(readdir(directory)).resolves.toEqual(['projection-owner.active']);
    await expect(acquireGreenfieldOwner(directory)).rejects.toThrow('owner active or unclean');
    await owners[0]!();
    await expect(readdir(directory)).resolves.toEqual([]);
    await (await acquireGreenfieldOwner(directory))();
  } finally { await rm(directory, { recursive: true, force: true }); }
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
  } finally { await rm(directory, { recursive: true, force: true }); }
});
