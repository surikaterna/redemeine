import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const bundle = await build({
  stdin: { contents: "export * from '@redemeine/projection'", resolveDir: process.cwd() },
  platform: 'browser',
  bundle: true,
  format: 'iife',
  globalName: 'Projection',
  write: false
});
const browser = runInNewContext(`${bundle.outputFiles[0].text}\nProjection`, { structuredClone });

function check({ createProjection, inherit }) {
  let started = 0;
  let extended = 0;
  const handler = (applyToDraft) => {
    const source = { aggregateType: 'Order', initialState: {}, pure: { eventProjectors: { changed() {} } }, applyToDraft };
    const extension = inherit.extend(() => extended++);
    return createProjection('counts').mirror(source, { changed: extension }).build().fromStream.handlers.changed;
  };
  for (const generate of [
    function* () {
      yield started++;
    },
    async function* () {
      yield started++;
    }
  ]) {
    Object.defineProperty(generate.prototype, Symbol.toStringTag, { value: 'OrderChanges' });
    assert.throws(() => handler(generate)({}, {}, {}), /must be synchronous/);
    assert.throws(() => handler(() => generate())({}, {}, {}), /must be synchronous/);
  }
  assert.equal(started, 0);
  assert.equal(extended, 0);
  for (const value of [false, ['ok'], { next() {} }, { [Symbol.toStringTag]: 'Generator' }]) handler(() => value)({}, {}, {});
  assert.equal(extended, 4);
}

for (const api of [browser, await import('@redemeine/projection'), createRequire(import.meta.url)('@redemeine/projection')]) check(api);
