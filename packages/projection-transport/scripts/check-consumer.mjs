import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = new URL('../', import.meta.url);
const fixtures = new URL('../test/consumer/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('package.json', pkg), 'utf8'));
const require = createRequire(import.meta.url);
const temporary = realpathSync(mkdtempSync(join(tmpdir(), 'projection-transport-consumer-')));
const installed = join(temporary, 'node_modules', manifest.name);
const tsc = require.resolve('typescript/bin/tsc');

function checkTypes(file) {
  writeFileSync(
    join(temporary, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        module: 'NodeNext',
        moduleResolution: 'NodeNext',
        target: 'ES2022',
        skipLibCheck: false,
        types: ['node']
      },
      files: [file]
    })
  );
  const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--listFiles', '--pretty', 'false'], {
    cwd: temporary,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit']
  });
  if (result.error) throw result.error;
  const lines = result.stdout.split(/\r?\n/);
  assert.equal(result.status, 0, lines.filter((line) => /error TS\d+:/.test(line)).join('\n') || `${file} failed to typecheck`);
  const listed = new Set(lines);
  for (const [entry, { types }] of Object.entries(manifest.exports)) {
    assert(listed.has(join(installed, types)), `${file} did not load the packaged ${entry} declaration`);
  }
}

try {
  // Resolve the package only from built artifacts, without project aliases or unbuilt sources.
  mkdirSync(installed, { recursive: true });
  cpSync(new URL('dist/', pkg), join(installed, 'dist'), { recursive: true });
  cpSync(new URL('package.json', pkg), join(installed, 'package.json'));
  symlinkSync(fileURLToPath(new URL('node_modules/', pkg)), join(installed, 'node_modules'), 'junction');
  const types = join(temporary, 'node_modules', '@types');
  mkdirSync(types);
  symlinkSync(dirname(require.resolve('@types/node/package.json')), join(types, 'node'), 'junction');
  for (const file of ['consumer.mts', 'consumer.cts', 'runtime.mjs']) cpSync(new URL(file, fixtures), join(temporary, file));
  for (const file of ['consumer.mts', 'consumer.cts']) checkTypes(file);
  execFileSync(process.execPath, ['runtime.mjs'], { cwd: temporary, stdio: 'inherit' });
  console.log('Verified all projection transport exports from ESM and CommonJS consumers.');
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
