import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const name = '@redemeine/projection-transport';
const require = createRequire(import.meta.url);
const manifest = new URL(`./node_modules/${name}/package.json`, import.meta.url);
const { exports } = JSON.parse(readFileSync(manifest, 'utf8'));
const api = {
  '.': 'LeanProjectionRabbitWorker',
  './greenfield': 'openGreenfieldProjectionService',
  './runner': 'runGreenfieldProjectionRunner'
};
assert.deepEqual(Object.keys(exports).sort(), Object.keys(api).sort());
for (const [entry, { import: esm }] of Object.entries(exports)) {
  const specifier = name + entry.slice(1);
  assert.equal(import.meta.resolve(specifier), new URL(esm, manifest).href);
  assert.throws(() => require(specifier), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
  const entrypoint = await import(specifier);
  assert.equal(typeof entrypoint[api[entry]], 'function');
  assert(!Object.hasOwn(entrypoint, 'composeOwnedGreenfieldMongo'));
}
