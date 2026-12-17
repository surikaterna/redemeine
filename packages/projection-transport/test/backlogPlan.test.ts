import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const launcher = join(__dirname, '../integration/backlog/run.sh');

function cli(args: string[], env: Record<string, string> = {}) {
  // Fail distinctly if the launcher ever reaches provisioning during preflight.
  return spawnSync('bash', ['-c', 'docker() { exit 99; }; source "$0"', launcher, ...args], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ...env }
  });
}

function list(args: string[], env?: Record<string, string>) {
  const result = cli(['--list', ...args], env);
  expect(result.status).toBe(0);
  return result.stdout.trim().split('\n');
}

const fallbacks = ['disjoint 50 history', 'disjoint 50 separate', 'disjoint 50 both', 'sailing 50 joined'];

test('live matrix preserves the filtered forward order, exact reverse and one-based resume', () => {
  const forward = ['disjoint', 'shared', 'hot'].flatMap((shape) =>
    [1, 2, 10, 25, 50].flatMap((credit) => {
      const variants = credit === 1 ? ['serial', 'pair', 'parallel'] : ['serial', 'window', 'pair', 'parallel', 'chain'];
      return variants.map((variant) => `${shape} ${credit} ${variant}`);
    })
  );
  forward.push(...fallbacks);
  expect(forward).toHaveLength(73);
  const reverse = [...forward].reverse();
  expect(list(['matrix'])).toEqual([...forward, ...reverse]);
  expect(list(['matrix'], { BACKLOG_FROM: '74' })).toEqual(reverse);
  expect(list(['matrix'], { BACKLOG_FROM: '146' })).toEqual(['disjoint 1 serial']);
});

test('smoke keeps both server proofs and serial fallbacks', () => {
  expect(list(['smoke'])).toEqual([
    'disjoint 2 window proof',
    'disjoint 1 parallel proof',
    'hot 1 serial',
    'shared 2 window',
    'disjoint 50 chain',
    'disjoint 10 pair',
    ...fallbacks
  ]);
});

test('default profiles, caller order, repeated shapes and one fault sweep per credit case', () => {
  expect(list([])).toEqual(['hot 1', 'disjoint 1', 'shared 1', 'sailing 1']);
  expect(list(['sailing', 'credit', 'hot', 'hot'], { BACKLOG_CREDITS: '1 50' })).toEqual([
    'sailing 1',
    'sailing 50',
    'credit',
    'hot 1',
    'hot 50',
    'hot 1',
    'hot 50'
  ]);
});

test('obsolete profiles, extra arguments and invalid resume fail before service creation', () => {
  for (const args of [['indexed'], ['hot', 'indexed-disjoint'], ['matrix', 'indexed'], ['smoke', 'hot'], ['unknown']]) {
    expect(cli(args).status).toBe(2);
  }
  for (const from of ['', '0', '-1', '01', '147', '167', '18446744073709551617', '1+1']) {
    expect(cli(['matrix'], { BACKLOG_FROM: from }).status).toBe(2);
  }
  expect(cli(['smoke'], { BACKLOG_FROM: '1' }).status).toBe(2);
  expect(cli(['hot'], { BACKLOG_CREDITS: '2 3' }).status).toBe(2);
});
