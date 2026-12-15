import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkEntry, dependencyNotices, inventory, sha256 } from './build-input.mjs';

function application(t) {
  const root = mkdtempSync(join(tmpdir(), 'runner-build-input-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  writeFileSync(join(root, 'main.mjs'), 'export {};\n');
  return root;
}

test('requires a relative ESM entry, not a path traversal or implicit sample', (t) => {
  const root = application(t);
  checkEntry(root, 'main.mjs');
  for (const entry of ['', '../main.mjs', `${root}/main.mjs`, 'x/../main.mjs', 'main.cjs', 'main.ts']) {
    assert.throws(() => checkEntry(root, entry), /explicit relative/);
  }
});

test('records package notices and changes the inventory when definitions change', (t) => {
  const root = application(t);
  mkdirSync(join(root, 'node_modules/example'), { recursive: true });
  writeFileSync(join(root, 'node_modules/example/package.json'), '{"name":"example","version":"1.0.0","license":"MIT"}');
  writeFileSync(join(root, 'node_modules/example/LICENSE'), 'notice');
  const files = inventory(root);
  assert.deepEqual(dependencyNotices(root, files), [
    {
      name: 'example',
      version: '1.0.0',
      license: 'MIT',
      directory: '/app/node_modules/example',
      notices: ['LICENSE']
    }
  ]);
  writeFileSync(join(root, 'main.mjs'), 'export const definitions = [];\n');
  assert.notEqual(sha256(JSON.stringify(files)), sha256(JSON.stringify(inventory(root))));
});

test('rejects standard credential files and escaping symlinks, preserves portable links', (t) => {
  const root = application(t);
  const sibling = application(t);
  symlinkSync('main.mjs', join(root, 'relative.mjs'));
  assert(inventory(root).some(([rel, type]) => rel === 'relative.mjs' && type === 'link'));
  symlinkSync(`../${sibling.split('/').at(-1)}/main.mjs`, join(root, 'escape.mjs'));
  assert.throws(() => inventory(root), /Non-portable application symlink/);
  rmSync(join(root, 'escape.mjs'));
  writeFileSync(join(root, '.npmrc'), 'secret');
  assert.throws(() => inventory(root), /Prohibited application input/);
});
