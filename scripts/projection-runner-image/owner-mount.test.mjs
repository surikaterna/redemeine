import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountType, target } from './owner-mount.mjs';
import { ownerMount } from './owner-volume.mjs';

const row = (mount, type) => `61 53 0:80 / ${mount} rw,nosuid shared:12 - ${type} device rw`;

test('requires a single exact mount entry and distinguishes named tmpfs backing from local disk', () => {
  const tmpfs = row(target, 'tmpfs');
  const local = row(target, 'btrfs');
  assert.equal(mountType(`${row('/', 'overlay')}\n${tmpfs}\n`), 'tmpfs');
  assert.equal(mountType(local), 'btrfs');
  assert.equal(mountType(row(`${target}-other`, 'ext4')), undefined);
  assert.equal(mountType(`${local}\n${tmpfs}`), undefined);
});

test('named owner volumes always use no-copy, including read-only verification', () => {
  const mount = `type=volume,source=example.owner,target=${target},volume-nocopy`;
  assert.equal(ownerMount('example.owner'), mount);
  assert.equal(ownerMount('example.owner', true), `${mount},readonly`);
  assert.throws(() => ownerMount('/some/bind/path'), /named owner volume/);
  assert.throws(() => ownerMount('other,readonly'), /named owner volume/);
});
