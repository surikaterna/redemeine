import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sha256 } from './build-input.mjs';
import { stampName } from './owner-mount.mjs';
import { checkStopped, initializeOwnerVolume, ownerMount, requireLocalVolume } from './owner-volume.mjs';
import { docker, inspect, localDaemon, logs, Sandbox, services, until } from './smoke-docker.mjs';
import { assertRejectedMounts } from './smoke-owner.mjs';

const here = import.meta.dirname;
const hardening = ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges'];
const ready = '/app/.redemeine-probe.mjs';
const active = { 'projection-owner.active': [10001, 10001, '600'] };

function assertOwner(box, files) {
  assert.deepEqual(JSON.parse(box.ownerFiles()), { directory: [10001, 10001, '700'], files: { [stampName]: [0, 0, '444'], ...files } });
}

function runOwner(box, receipt, name, volume, extra = []) {
  const args = [...hardening, '--stop-timeout', '40', '--env-file', box.envFile, ...extra];
  if (volume) args.push('--mount', ownerMount(volume));
  const owner = box.run(name, box.imageId, { args });
  const details = inspect('container', owner);
  assert.equal(details.HostConfig.ReadonlyRootfs, true);
  assert.deepEqual(details.HostConfig.CapDrop, ['ALL']);
  assert.deepEqual(details.HostConfig.SecurityOpt, ['no-new-privileges']);
  assert.deepEqual(Object.keys(details.HostConfig.PortBindings ?? {}), []);
  assert.equal(details.HostConfig.RestartPolicy.Name, 'no');
  assert.equal(details.Config.StopSignal, 'SIGTERM');
  assert.deepEqual([details.Path, ...details.Args], [...receipt.process.entrypoint, ...receipt.process.cmd]);
  assert.deepEqual(
    details.Mounts.map(({ Name, Destination, RW }) => [Name, Destination, RW]),
    volume ? [[volume, receipt.ownerMount.containerTarget, true]] : []
  );
  if (volume) assert.equal(details.HostConfig.Mounts[0].VolumeOptions.NoCopy, true);
  return owner;
}

function probe(owner, path) {
  return JSON.parse(
    docker(
      'exec',
      owner,
      '/usr/local/bin/node',
      '-e',
      `
    fetch('http://127.0.0.1:8080' + process.argv[1], {signal: AbortSignal.timeout(1000)})
      .then(async r => console.log(JSON.stringify([r.status, await r.json()])))
      .catch(() => console.log('null'));
  `,
      path
    )
  );
}

async function waitReady(owner) {
  await until(() => {
    if (!inspect('container', owner).State.Running) assert.fail(JSON.stringify(logs(owner)));
    return probe(owner, '/ready')?.[0] === 200;
  }, 'runner readiness');
  assert.deepEqual(probe(owner, '/ready'), [200, { phase: 'ready' }]);
  assert.deepEqual(probe(owner, '/live'), [200, { phase: 'ready' }]);
  docker('exec', owner, '/usr/local/bin/node', ready);
  docker(
    'exec',
    owner,
    '/usr/local/bin/node',
    '-e',
    `
    const a = require('node:assert/strict'), fs = require('node:fs');
    a.deepEqual([process.getuid(), process.getgid()], [10001, 10001]);
    a.equal(fs.readFileSync('/proc/1/cmdline', 'utf8').split('\\0')[0], '/usr/local/bin/node');
    a.equal(fs.statSync('/app').uid, 0);
    a.equal(fs.statSync('/app/main.js').mode & 0o222, 0);
    a.throws(() => fs.writeFileSync('/app/not-allowed','x'), {code: 'EROFS'});
    a.match(fs.readFileSync('/usr/share/doc/redemeine/LICENSE','utf8'), /MIT License/);
    const packages = require('/app/.redemeine-dependencies.json');
    a(packages.some(p => p.name === 'mongodb' && p.version === '6.18.0' && p.notices.length));
  `
  );
}

function queue(box) {
  const rows = JSON.parse(
    docker('exec', box.rabbit, 'rabbitmqctl', '--quiet', 'list_queues', 'name', 'messages_ready', 'messages_unacknowledged', 'consumers', '--formatter=json')
  );
  const row = rows.find(({ name }) => name === 'smoke');
  return row && [row.messages_ready, row.messages_unacknowledged, row.consumers].join(',');
}

async function expectQueue(box, readyCount, consumers) {
  await until(() => queue(box) === `${readyCount},0,${consumers}`, `queue ${readyCount} ready, zero unacked, ${consumers} consumer(s)`);
}

async function startStack(box, temp) {
  const mongoImage = inspect('image', services.mongo).Id;
  const rabbitImage = inspect('image', services.rabbit).Id;
  const mongo = box.run('mongo', mongoImage, {
    args: ['--network-alias', 'mongo'],
    cmd: ['--bind_ip_all', '--replSet', 'smoke', '--wiredTigerCacheSizeGB', '0.25', '--setParameter', 'enableTestCommands=1']
  });
  box.rabbit = box.run('rabbit', rabbitImage, {
    args: ['--network-alias', 'rabbit', '--env-file', box.rabbitEnvFile, '-e', 'RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS=+S 2:2']
  });
  const mongosh = (script) => docker('exec', mongo, 'mongosh', '--quiet', '--eval', script);
  await until(() => {
    try {
      return mongosh('db.adminCommand({ ping: 1 }).ok') === '1';
    } catch {
      return false;
    }
  }, 'Mongo ping');
  mongosh("rs.initiate({_id:'smoke',members:[{_id:0,host:'mongo:27017'}]})");
  await until(() => mongosh('db.hello().isWritablePrimary') === 'true', 'Mongo primary');
  docker('exec', box.rabbit, 'rabbitmqctl', 'await_startup', '--timeout', '25');
  await promisify(execFile)('bash', [join(here, '../check-greenfield-rabbit-provisioning.sh'), 'docker', 'exec', box.rabbit, 'rabbitmqctl', '--quiet']);
  const script = join(temp, 'smoke-client.mjs');
  copyFileSync(join(here, 'smoke-client.mjs'), script);
  box.controller = box.run('control', box.imageId, {
    args: [...hardening, '--env-file', box.envFile, '--mount', `type=bind,source=${script},target=/smoke-client.mjs,readonly`],
    cmd: ['-e', 'setInterval(() => {}, 60000)']
  });
  return { mongoImage, rabbitImage, ...JSON.parse(box.client('versions')), rabbit: docker('exec', box.rabbit, 'rabbitmqctl', 'version') };
}

function sandboxEnv(box) {
  writeFileSync(box.rabbitEnvFile, `RABBITMQ_DEFAULT_USER=smoke\nRABBITMQ_DEFAULT_PASS=${box.password}\n`, { mode: 0o600 });
  writeFileSync(
    box.envFile,
    [
      'REDEMEINE_MONGO_URI=mongodb://mongo:27017/?replicaSet=smoke&appName=image-runner',
      'REDEMEINE_MONGO_DATABASE=image_smoke',
      'REDEMEINE_RABBIT_QUEUE=smoke',
      'REDEMEINE_PARTITION_ID=orders',
      'REDEMEINE_DEAD_LETTER_EXCHANGE=smoke.dlx',
      'REDEMEINE_DEAD_LETTER_ROUTING_KEY=smoke.dead',
      'REDEMEINE_MONGO_TIMEOUT_MS=20000',
      `REDEMEINE_RABBIT_URI=amqp://smoke:${box.password}@rabbit:5672`,
      ''
    ].join('\n'),
    { mode: 0o600 }
  );
}

async function drain(box, owner) {
  const count = box.client('failpoint');
  box.client('amend', '1');
  box.client('admitted', count);
  box.client('amend', '2');
  await Promise.all([promisify(execFile)('docker', ['stop', owner], { timeout: 45000 }), observeDraining(box, owner)]);
  checkStopped(box.imageId, box.volume, owner);
  await expectQueue(box, 1, 0);
  box.client('observe', 'drained');
}

async function observeDraining(box, owner) {
  await until(() => probe(owner, '/ready')?.[1]?.phase === 'draining', 'runner draining', 2000);
  assert.deepEqual(probe(owner, '/ready'), [503, { phase: 'draining' }]);
  assertOwner(box, active);
}

async function unsafeRestart(box, run, owner) {
  const count = box.client('failpoint');
  box.client('amend', '3');
  box.client('admitted', count);
  docker('kill', '--signal=SIGKILL', owner);
  box.waitExit(owner, 137);
  assert.throws(() => checkStopped(box.imageId, box.volume, owner), /exit cleanly/);
  assertOwner(box, active);
  await expectQueue(box, 1, 0);
  box.waitExit(run('refused'), 1, 'projection-runner: startup_failed');
  await expectQueue(box, 1, 0);
  box.client('observe', 'restarted');
  assertOwner(box, active);
}

async function scenarios(box, receipt) {
  const run = (name, volume = box.volume, extra) => runOwner(box, receipt, name, volume, extra);
  box.client('setup');
  await assertRejectedMounts(box, run, () => expectQueue(box, 0, 0));
  initializeOwnerVolume(box.imageId, box.volume);
  assert.throws(() => initializeOwnerVolume(box.imageId, box.volume), /owner_admin_refused/);
  requireLocalVolume(box.volume);
  assertOwner(box, {});
  box.withOwnerVolume(false, 'fs.chmodSync(dir, 0o755);');
  box.waitExit(run('unprotected-mount'), 2, 'projection-runner-image: invalid_owner_mount');
  box.withOwnerVolume(false, 'fs.chmodSync(dir, 0o700);');
  await rejectInvalidMongoUris(box, run);
  const first = run('first');
  await waitReady(first);
  assertOwner(box, active);
  box.waitExit(run('overlapping-owner'), 1, 'projection-runner: startup_failed');
  box.client('first');
  box.client('observe', 'first');
  await expectQueue(box, 0, 1);
  await until(() => inspect('container', first).State.Health?.Status === 'healthy', 'container healthcheck');
  await drain(box, first);
  const next = run('clean-successor');
  await waitReady(next);
  box.client('observe', 'restarted');
  await expectQueue(box, 0, 1);
  await unsafeRestart(box, run, next);
}

async function rejectInvalidMongoUris(box, run) {
  const uris = { standalone: '', direct: '?replicaSet=smoke&directConnection=true', balancer: '?loadBalanced=true' };
  for (const [name, query] of Object.entries(uris)) {
    const owner = run(name, box.volume, ['-e', `REDEMEINE_MONGO_URI=mongodb://mongo:27017/${query}`]);
    box.waitExit(owner, 1, 'projection-runner: startup_failed');
    await expectQueue(box, 0, 0);
    assertOwner(box, {});
  }
}

async function main([directory, ...extra]) {
  assert(directory && !extra.length, 'Usage: node smoke.mjs <runner-receipt-directory>');
  localDaemon();
  const bytes = readFileSync(join(directory, 'runner.json'));
  const receipt = JSON.parse(bytes);
  assert.equal(receipt.configuration.contractSha256, sha256(readFileSync(join(here, 'contract.json'))));
  const imageId = receipt.image.localImageId;
  assert.match(imageId, /^sha256:[a-f0-9]{64}$/u);
  const {
    Config: { Labels: labels }
  } = inspect('image', imageId);
  assert.equal(labels['org.opencontainers.image.revision'], receipt.image.sourceRevision);
  assert.equal(labels['io.redemeine.application.sha256'], receipt.applicationDefinitions.artifactSha256);
  assert.equal(sha256(readFileSync(join(directory, 'build.json'))), receipt.image.buildReceiptSha256);
  const temp = mkdtempSync(join(tmpdir(), 'redemeine-image-smoke-'));
  const box = new Sandbox(imageId, temp);
  let versions;
  try {
    sandboxEnv(box);
    box.create();
    versions = await startStack(box, temp);
    assert.deepEqual([versions.node, versions.mongo, versions.rabbit], ['v24.21.0', '8.0.14', '4.1.4']);
    await scenarios(box, receipt);
  } finally {
    try {
      box.close();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  writeSmoke(directory, bytes, receipt.image, versions, box.network);
}

function writeSmoke(directory, runnerBytes, image, versions, sandbox) {
  writeFileSync(
    join(directory, 'smoke.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        runnerReceiptSha256: sha256(runnerBytes),
        image,
        versions,
        sandbox,
        application: {
          definitionSource: 'packages/projection-transport/examples/greenfield/definitions.ts',
          order: { aggregate: 'Order', event: 'amended', projection: 'orderSummary/v1', collection: 'order_summaries' },
          sailing: { aggregate: 'Sailing', event: 'scheduled', projection: 'sailingManifest/v1', collection: 'sailing_manifests' },
          join: { aggregate: 'Order', event: 'amended', candidateField: 'sailingIds' },
          partition: 'orders'
        },
        gates: {
          readOnlyNonRoot: true,
          missingMountRefused: true,
          absentAndUnprovisionedVolumesRefused: true,
          tmpfsNamedVolumeRefusedAcrossSigkill: true,
          invalidMongoTopologiesRefused: true,
          unprotectedMountRefused: true,
          overlappingOwnerRefused: true,
          directJoined: true,
          sigtermDrain: true,
          sameVolumeCleanRestart: true,
          interruptedDeliveryFailsClosed: true,
          isolatedResourcesRemoved: true
        }
      },
      null,
      2
    )}\n`,
    { flag: 'wx' }
  );
}

await main(process.argv.slice(2));
