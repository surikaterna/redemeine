import assert from 'node:assert/strict';
import test from 'node:test';
import { testScope } from './test-scope.mjs';

const pr = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: 'merge', PR_BASE: 'base', PR_HEAD: 'head' };
const checker = 'bin/check-projection-contract-consumer.js';
const fixture = 'bin/fixtures/projection-authored-consumer.mts';
const modified = (path) => `M\0${path}\0`;
const pr190 = modified(checker) + modified(fixture);
const git = (diff) => (command) => (command === 'rev-parse' ? 'merge\nbase\nhead\n' : diff);

test('#190 and either modification alone select packed tests from the checked-out merge', () => {
  const calls = [];
  assert.equal(
    testScope(pr, (...args) => {
      calls.push(args);
      return git(pr190)(...args);
    }),
    'packed'
  );
  assert.deepEqual(calls, [
    ['rev-parse', 'HEAD', 'HEAD^1', 'HEAD^2'],
    ['diff', '--name-status', '-z', '--no-renames', 'HEAD^1', 'HEAD', '--']
  ]);
  for (const path of [checker, fixture]) assert.equal(testScope(pr, git(modified(path))), 'packed');
});

test('empty, malformed, mixed, unusual and non-modification paths require full tests', () => {
  for (const path of [
    '.github/workflows/release.yml',
    'packages/projection/src/index.ts',
    `${fixture}\n${checker}`,
    `${fixture}\t`,
    'bin/fixtures/other.mts'
  ]) {
    assert.equal(testScope(pr, git(modified(path))), 'full');
    assert.equal(testScope(pr, git(pr190 + modified(path))), 'full');
  }
  for (const diff of ['', pr190.slice(0, -1), 'M\0', `R100\0${checker}\0${fixture}\0`, `D\0${checker}\0A\0${fixture}\0`, `T\0${fixture}\0`]) {
    assert.equal(testScope(pr, git(diff)), 'full');
  }
});

test('manual, push, missing or mismatched metadata and git failures require full tests', () => {
  for (const event of ['workflow_dispatch', 'push', undefined]) {
    assert.equal(testScope({ ...pr, GITHUB_EVENT_NAME: event }, git(pr190)), 'full');
  }
  for (const key of ['PR_BASE', 'PR_HEAD', 'GITHUB_SHA']) {
    for (const value of ['', 'other']) assert.equal(testScope({ ...pr, [key]: value }, git(pr190)), 'full');
  }
  assert.equal(
    testScope(pr, (command) => {
      if (command === 'diff') throw new Error('diff unavailable');
      return git(pr190)(command);
    }),
    'full'
  );
});
