import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const root = resolve(process.env.TESTING_PACKED_ROOT || new URL('../', import.meta.url).pathname);
const privateNames = ['@redemeine/projection-runtime-core', '@redemeine/projection-runtime-store-inmemory', '@redemeine/projection-worker-core'];
const privateModule = /@redemeine\/projection-(?:runtime|worker|router)-/;

function importsOf(source) {
  const imports = [];
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      imports.push(node.moduleSpecifier.text);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) imports.push(node.argument.literal.text);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require')) {
      assert.ok(node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]), 'No uninspectable dynamic module loader');
      imports.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}

test('testing ships private implementation, not private dependency edges or declarations', async () => {
  const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
  for (const name of privateNames) {
    assert.ok(manifest.devDependencies[name]);
  }
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundledDependencies', 'bundleDependencies']) {
    assert.doesNotMatch(JSON.stringify(manifest[field] ?? {}), privateModule);
  }
  const imports = [];
  for (const file of await readdir(resolve(root, 'dist'))) {
    if (!/\.(js|[cm]?ts)$/.test(file)) continue;
    const text = await readFile(resolve(root, 'dist', file), 'utf8');
    if (file.endsWith('.ts')) assert.doesNotMatch(text, privateModule);
    imports.push(...importsOf(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)));
    assert.doesNotMatch(text, /(?:class|function)\s+(?:Contract|ContractError|MirageCore)\b/);
    assert.doesNotMatch(text, /Symbol\(['"]MirageCore['"]\)/);
  }
  for (const specifier of imports) {
    assert.doesNotMatch(specifier, privateModule);
    assert.ok(!specifier.includes('/src/'), specifier);
  }
  for (const name of ['@redemeine/mirage', '@redemeine/saga', '@redemeine/projection', 'immer']) {
    assert.ok(imports.includes(name), `Public boundary must remain external: ${name}`);
  }
});

test('built testing ESM applies a public structural alias without importing a private runtime', async () => {
  const testing = await import(pathToFileURL(resolve(root, 'dist/index.js')).href);
  const require = createRequire(resolve(root, 'package.json'));
  const projection = require('@redemeine/projection');
  assert.ok(!('resolveEventHandler' in testing));
  assert.ok(!('resolveEventHandler' in projection));
  const source = { aggregateType: 'Order', pure: { eventProjectors: { 'changed.event': () => {} } } };
  const definition = projection
    .createProjection('orders', () => ({ count: 0 }))
    .from(source, {
      'changed.event': (state) => {
        state.count++;
      }
    })
    .build();
  const event = {
    aggregateType: 'Order',
    aggregateId: 'one',
    type: 'Order.changed.event',
    payload: {},
    sequence: 1,
    timestamp: '2026-12-01T00:00:00Z'
  };
  assert.deepEqual(testing.testProjection(definition).applyEvent(event), {
    state: { count: 1 },
    patches: [{ op: 'replace', path: ['count'], value: 1 }]
  });
  const handlers = {
    get 'changed.event'() {
      Reflect.deleteProperty(this, 'changed.event');
      return definition.fromStream.handlers['changed.event'];
    }
  };
  Object.setPrototypeOf(handlers, {
    'changed.event': (state) => {
      state.count = -1;
    }
  });
  const raw = { ...definition, fromStream: { ...definition.fromStream, handlers } };
  assert.equal(testing.testProjection(raw).applyEvent(event).state.count, 1);
});

test('built testing ESM does not read coincident aliases twice', async () => {
  const { testProjection } = await import(pathToFileURL(resolve(root, 'dist/index.js')).href);
  let reads = 0;
  const handlers = {
    get 'event.event'() {
      return ++reads === 1
        ? undefined
        : (state) => {
            state.invoked = true;
          };
    }
  };
  const fixture = testProjection({
    fromStream: { aggregate: { aggregateType: 'event' }, handlers },
    initialState: () => ({ invoked: false })
  });
  const { state } = fixture.applyEvent({
    aggregateType: 'event',
    aggregateId: 'one',
    type: 'event.event.event',
    payload: {},
    sequence: 1,
    timestamp: '2026-12-01T00:00:00Z'
  });
  assert.deepEqual({ reads, state }, { reads: 1, state: { invoked: false } });
});
