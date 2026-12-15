import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkEntry, dependencyNotices, inventory, sha256 } from './build-input.mjs';

const here = import.meta.dirname;
const repo = resolve(here, '../..');
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
const isImageId = (id) => /^sha256:[0-9a-f]{64}$/u.test(id);

function stage(ctx, app, entry, lock, revision) {
  const target = join(ctx, 'app');
  cpSync(app, target, { recursive: true, verbatimSymlinks: true });
  checkEntry(target, entry);
  const files = inventory(target);
  const dockerfile = readFileSync(join(here, 'Dockerfile'));
  const baseReference = dockerfile.toString().split('\n')[0].slice('FROM '.length);
  const baseImage = docker('image', 'inspect', '--format', '{{.Id}}', baseReference);
  const provenance = {
    sourceRevision: revision,
    entry,
    applicationSha256: sha256(json(files)),
    lockSha256: sha256(readFileSync(lock)),
    dockerfileSha256: sha256(dockerfile),
    baseReference,
    baseLocalImageId: baseImage,
    sourceDateEpoch: Number(git('show', '-s', '--format=%ct', revision))
  };
  for (const name of ['start', 'probe', 'owner-admin', 'owner-mount']) {
    copyFileSync(join(here, `${name}.mjs`), join(target, `.redemeine-${name}.mjs`));
  }
  writeFileSync(join(target, '.redemeine-entry.mjs'), `import ${JSON.stringify(`./${entry}`)};\n`);
  writeFileSync(join(target, '.redemeine-dependencies.json'), json(dependencyNotices(target, files)));
  copyFileSync(join(repo, 'LICENSE'), join(ctx, 'LICENSE'));
  writeFileSync(join(ctx, 'Dockerfile'), dockerfile);
  writeFileSync(join(ctx, 'provenance.json'), json(provenance));
  return provenance;
}

function build(ctx, provenance) {
  const { sourceRevision, applicationSha256, lockSha256, sourceDateEpoch } = provenance;
  const iidfile = join(ctx, 'iid');
  execFileSync(
    'docker',
    [
      'build',
      '--pull=false',
      '--network=none',
      '--iidfile',
      iidfile,
      '--build-arg',
      `REVISION=${sourceRevision}`,
      '--build-arg',
      `APPLICATION_SHA256=${applicationSha256}`,
      '--build-arg',
      `LOCK_SHA256=${lockSha256}`,
      '--build-arg',
      `SOURCE_DATE_EPOCH=${sourceDateEpoch}`,
      ctx
    ],
    { stdio: 'inherit' }
  );
  const localImageId = readFileSync(iidfile, 'utf8').trim();
  assert(isImageId(localImageId), 'Missing immutable local image ID');
  const [image] = JSON.parse(docker('image', 'inspect', localImageId));
  assert.equal(image.Id, localImageId);
  assert.equal(image.Config.Labels['org.opencontainers.image.revision'], sourceRevision);
  assert.equal(image.Config.Labels['io.redemeine.application.sha256'], applicationSha256);
  assert.equal(image.Config.Labels['io.redemeine.lock.sha256'], lockSha256);
  return image;
}

function receipt(image, provenance, contract, contractBytes) {
  const { sourceRevision, applicationSha256, entry } = provenance;
  assert.deepEqual(image.Config.Entrypoint, contract.process.entrypoint);
  assert.deepEqual(image.Config.Cmd, contract.process.cmd);
  assert.equal(image.Config.User, `${contract.process.uid}:${contract.process.gid}`);
  assert.equal(image.Config.StopSignal, contract.lifecycle.stopSignal);
  return {
    schemaVersion: 1,
    bead: 'redemeine-jw4s.2',
    image: {
      localImageId: image.Id,
      immutableDigest: null,
      sourceRevision,
      buildReceiptSha256: sha256(json(provenance)),
      platform: `${image.Os}/${image.Architecture}`
    },
    ...contract,
    configuration: { ...contract.configuration, contractSha256: sha256(contractBytes) },
    applicationDefinitions: {
      provisioningMode: 'baked-application-esm',
      contract: {
        applicationDirectory: '/app',
        entry,
        registration: 'Entry imports and invokes runGreenfieldProjectionRunner with app-owned static definitions.'
      },
      artifactSha256: applicationSha256
    }
  };
}

function main([app, entry, lock, out, ...extra]) {
  if (!app || !entry || !lock || !out || extra.length)
    throw new Error('Usage: node build.mjs <application-dir> <relative-entry.js|mjs> <production-lockfile> <new-receipt-dir>');
  assert(!git('status', '--porcelain', '--untracked-files=normal'), 'Build receipts require a clean source revision.');
  const root = realpathSync(app);
  assert(lstatSync(root).isDirectory(), 'Expected a staged application directory.');
  assert(!resolve(out).startsWith(`${root}/`) && resolve(out) !== root, 'Receipt directory must be outside application input.');
  checkEntry(root, entry);
  const ctx = mkdtempSync(join(tmpdir(), 'redemeine-runner-image-'));
  try {
    const provenance = stage(ctx, root, entry, lock, git('rev-parse', 'HEAD'));
    const contractBytes = readFileSync(join(here, 'contract.json'));
    mkdirSync(out, { mode: 0o700 });
    const artifact = receipt(build(ctx, provenance), provenance, JSON.parse(contractBytes), contractBytes);
    writeFileSync(join(out, 'build.json'), json(provenance), { flag: 'wx' });
    writeFileSync(join(out, 'runner.json'), json(artifact), { flag: 'wx' });
    console.log(artifact.image.localImageId);
  } finally {
    rmSync(ctx, { recursive: true, force: true });
  }
}

main(process.argv.slice(2));
