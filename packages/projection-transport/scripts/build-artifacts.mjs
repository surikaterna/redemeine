import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';

const dist = new URL('../dist/', import.meta.url);

function verify() {
  const { exports } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const artifacts = new Set();
  for (const { types, import: esm } of Object.values(exports)) {
    assert.match(types, /^\.\/dist\/[\w-]+\.d\.ts$/);
    assert.match(esm, /^\.\/dist\/[\w-]+\.js$/);
    artifacts.add(types.slice('./dist/'.length));
    artifacts.add(esm.slice('./dist/'.length));
    artifacts.add(`${esm.slice('./dist/'.length)}.map`);
  }
  assert.deepEqual(readdirSync(dist).sort(), [...artifacts].sort(), 'Incomplete or stale projection transport dist');
  for (const artifact of artifacts) {
    const stat = lstatSync(new URL(artifact, dist));
    assert(stat.isFile() && stat.size > 0, `Invalid projection transport artifact: ${artifact}`);
  }
  console.log(`Verified ${artifacts.size} projection transport artifacts.`);
}

switch (process.argv[2]) {
  case 'clean':
    rmSync(dist, { recursive: true, force: true });
    break;
  case 'verify':
    verify();
    break;
  default:
    throw new Error('Expected clean or verify');
}
