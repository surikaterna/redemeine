import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packages = fileURLToPath(new URL('../../', import.meta.url));
const parent = join(tmpdir(), 'opencode');
mkdirSync(parent, { recursive: true });
const cwd = mkdtempSync(join(parent, 'testing-consumer-'));
const env = { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' };
const options = { cwd, env, stdio: 'inherit' };
const names = ['kernel', 'aggregate', 'mirage', 'projection', 'saga', 'testing'];

function pack(name) {
  const args = ['--config.ignore-scripts=true', 'pack', '--json', '--pack-destination', cwd];
  const output = execFileSync('pnpm', args, { cwd: join(packages, name), env, encoding: 'utf8' });
  return [`@redemeine/${name}`, `file:${resolve(cwd, JSON.parse(output).filename)}`];
}

try {
  const tarballs = Object.fromEntries(names.map(pack));
  const dependencies = { ...tarballs, zod: '4.4.3', typescript: '5.9.3', '@types/node': '24.13.2', esbuild: '0.27.7' };
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies, overrides: tarballs }));
  execFileSync('npm', ['install', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund'], options);
  const tree = execFileSync('npm', ['ls', '--all', '--json'], { cwd, env, encoding: 'utf8' });
  assert.doesNotMatch(tree, /@redemeine\/projection-(?:runtime|worker|router)-/);
  for (const name of names) assert.ok(realpathSync(join(cwd, 'node_modules/@redemeine', name)).startsWith(`${cwd}/`));
  env.TESTING_PACKED_ROOT = join(cwd, 'node_modules/@redemeine/testing');
  execFileSync(process.execPath, ['--test', join(packages, 'testing/test/packed-boundary.mjs')], options);
  copyFileSync(new URL('./packed-depot.mts', import.meta.url), join(cwd, 'consumer.mts'));
  copyFileSync(new URL('./packed-mirror.mts', import.meta.url), join(cwd, 'mirror.mts'));
  const compiler = join(cwd, 'node_modules/.bin/tsc');
  const flags = ['--strict', '--module', 'NodeNext', '--target', 'ES2022', '--types', 'node', '--noUncheckedIndexedAccess', '--exactOptionalPropertyTypes'];
  execFileSync(compiler, [...flags, '--declaration', 'consumer.mts', 'mirror.mts'], options);
  execFileSync(compiler, [...flags, '--noEmit', 'mirror.d.mts'], options);
  execFileSync(process.execPath, ['consumer.mjs'], options);
  execFileSync(process.execPath, ['mirror.mjs'], options);
  copyFileSync(new URL('./packed-browser.mjs', import.meta.url), join(cwd, 'browser.mjs'));
  execFileSync(process.execPath, ['--unhandled-rejections=strict', 'browser.mjs'], options);
} finally {
  rmSync(cwd, { force: true, recursive: true });
}
