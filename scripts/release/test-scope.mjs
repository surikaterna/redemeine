import { execFileSync } from 'node:child_process';

const packedInputs = new Set(['bin/check-projection-contract-consumer.js', 'bin/fixtures/projection-authored-consumer.mts']);

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' });
}

export function testScope({ GITHUB_EVENT_NAME, GITHUB_SHA, PR_BASE, PR_HEAD }, run = git) {
  if (GITHUB_EVENT_NAME !== 'pull_request' || !GITHUB_SHA || !PR_BASE || !PR_HEAD) return 'full';
  try {
    const parents = run('rev-parse', 'HEAD', 'HEAD^1', 'HEAD^2');
    if (parents !== `${GITHUB_SHA}\n${PR_BASE}\n${PR_HEAD}\n`) return 'full';

    // Disable rename detection so even moves between allowed paths include a deletion.
    const fields = run('diff', '--name-status', '-z', '--no-renames', 'HEAD^1', 'HEAD', '--').split('\0');
    if (fields.pop() !== '' || !fields.length) return 'full';
    for (let i = 0; i < fields.length; i += 2) {
      if (fields[i] !== 'M' || !packedInputs.has(fields[i + 1])) return 'full';
    }
    return 'packed';
  } catch {
    return 'full';
  }
}

if (import.meta.main) console.log(`scope=${testScope(process.env)}`);
