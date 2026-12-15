import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { docker, inspect, localDaemon } from '../projection-runner-image/docker.mjs';
import { services } from '../projection-runner-image/smoke-docker.mjs';
import { qualifiedServices, runnerReceipt, source, stockEntrypoint } from './pins.mjs';
import { Qualification } from './sandbox.mjs';
import { infrastructure, scenarios } from './scenarios.mjs';

function options() {
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((value, i) => value !== '--' || i !== 0),
    options: {
      'publisher-image-id': { type: 'string' },
      'runner-receipt': { type: 'string' },
      'run-root': { type: 'string' },
      network: { type: 'string' },
      receipt: { type: 'string' },
      'mongo-image': { type: 'string' },
      'rabbit-image': { type: 'string' },
      'infrastructure-only': { type: 'boolean' }
    }
  });
  return values;
}

function privateRoot(path, receipt) {
  const root = realpathSync(path);
  assert(root.startsWith('/tmp/opencode/'), 'Run root must be within /tmp/opencode');
  const { uid, mode } = statSync(root);
  assert(uid === process.getuid() && (mode & 0o777) === 0o700, 'Run root must be owned and mode 0700');
  assert.deepEqual(readdirSync(root), [], 'Use a fresh, empty run root');
  const output = resolve(receipt);
  assert(dirname(output) === root && /^[-\w]+\.json$/u.test(basename(output)), 'Receipt must be a JSON file in the run root');
  return { root, output };
}

function image(reference) {
  const details = inspect('image', reference);
  assert.equal(`${details.Os}/${details.Architecture}`, 'linux/amd64');
  return details;
}

function publisherImage(id) {
  assert.match(id ?? '', /^sha256:[a-f0-9]{64}$/u);
  const details = image(id);
  assert.equal(details.Id, id);
  assert.deepEqual(details.Config.Entrypoint, stockEntrypoint);
  assert.deepEqual(details.Config.Cmd ?? [], []);
  assert.equal(details.Config.StopSignal, 'SIGTERM');
  assert.equal(details.Config.User, 'app');
  assert.equal(details.Config.Labels['org.opencontainers.image.revision'], source.revision);
  assert.equal(details.Config.Labels['org.opencontainers.image.version'], '0.2.0');
  assert.equal(details.Config.Labels['org.tapeworm.core.version'], '0.6.0');
  return details.Id;
}

function serviceImage(reference, approved) {
  assert(reference === approved, `Approved service digest required: ${approved}`);
  const details = image(reference);
  assert(details.RepoDigests.includes(`${reference.split(':')[0]}@${reference.split('@')[1]}`), 'Local digest mismatch');
  return details.Id;
}

function preflight(values) {
  localDaemon();
  assert.equal(docker('info', '--format', '{{.OSType}}/{{.Architecture}}'), 'linux/x86_64');
  const network = values.network;
  assert.match(network ?? '', /^jw4s4-[a-f0-9]{16}$/u);
  for (const kind of ['network', 'volume', 'container']) {
    const listing = docker(kind, 'ls', ...(kind === 'container' ? ['-a'] : []), '--format', kind === 'container' ? '{{.Names}}' : '{{.Name}}');
    assert(!listing.split('\n').some((name) => name.startsWith(network)), 'Run namespace not fresh');
  }
  const { receipt, evidence } = runnerReceipt(values['runner-receipt']);
  const details = image(evidence.localImageId);
  assert.deepEqual(details.Config.Entrypoint, receipt.process.entrypoint);
  assert.deepEqual(details.Config.Cmd, receipt.process.cmd);
  assert.equal(details.Config.Labels['org.opencontainers.image.revision'], evidence.sourceRevision);
  assert.equal(details.Config.Labels['io.redemeine.application.sha256'], receipt.applicationDefinitions.artifactSha256);
  return { network, receipt, evidence };
}

let phase = 'preflight';
const step = (name) => {
  phase = name;
};

async function qualify(box, receipt, result, infra, publisher) {
  step('internal network and services');
  box.create();
  await box.databases(result.mongo, result.rabbit, step);
  const setup = box.wireController(step);
  result.versions = { mongo: setup.version, rabbit: docker('exec', box.rabbit, 'rabbitmqctl', 'version') };
  assert.deepEqual(result.versions, { mongo: infra ? '8.0.14' : '8.0.17', rabbit: '4.1.4' });
  result.sourceAclDenied = setup.sourceAclDenied;
  result.foreignVhostDenied = setup.foreignVhostDenied;
  result.observerControl = box.control('observerProbe');
  step('commission runner owner volume');
  box.commission();
  step(infra ? 'infrastructure readiness and fixture' : 'stock publication, projection, redelivery and return');
  if (infra) result.measurements = await infrastructure(box, receipt);
  else {
    result.measurements = {};
    await scenarios(box, receipt, publisher, result.measurements, step);
  }
  result.status = infra ? 'infrastructure-only' : 'passed';
}

async function main() {
  const values = options();
  const infra = values['infrastructure-only'];
  const { root, output } = privateRoot(values['run-root'], values.receipt);
  const { network, receipt, evidence } = preflight(values);
  const publisher = infra ? null : publisherImage(values['publisher-image-id']);
  const refs = infra ? services : qualifiedServices;
  const mongo = infra ? image(refs.mongo).Id : serviceImage(values['mongo-image'], refs.mongo);
  const rabbit = infra ? image(refs.rabbit).Id : serviceImage(values['rabbit-image'], refs.rabbit);
  const temp = mkdtempSync(join(root, 'private-'));
  const box = new Qualification(temp, network);
  const result = {
    schemaVersion: 1,
    bead: 'redemeine-9tsp.13',
    network,
    runner: evidence,
    publisher: publisher && { id: publisher, ...source },
    mongo,
    rabbit,
    serviceReferences: refs,
    runnerLaunch: receipt.invocation.argv,
    topology: { internal: true, gateway: 'isolated', publishedPorts: [], exchange: 'tapeworm.master.commits' }
  };
  try {
    await qualify(box, receipt, result, infra, publisher);
  } catch (error) {
    result.status = 'failed';
    result.failedPhase = phase;
    result.diagnostic = /QUAL_DIAG (?:unknown|(?:controller|wire)\.mjs:\d+:\d+) (?:unknown|\d+)/u.exec(error?.message ?? '')?.[0];
    result.failureLocation = /(?:scenarios|sandbox)\.mjs:\d+:\d+/u.exec(error?.stack ?? '')?.[0];
    result.timeout = /^Timed out: ([a-z0-9 -]+)$/iu.exec(error?.message ?? '')?.[1];
    try {
      result.producerDiagnostics = box.producerDiagnostics();
    } catch {
      result.producerDiagnostics = 'unavailable';
    }
    process.exitCode = 1;
  } finally {
    phase = 'run-owned cleanup';
    try {
      box.close();
      result.resourcesRemoved = true;
    } catch {
      result.status = 'failed';
      result.resourcesRemoved = false;
      process.exitCode = 1;
    }
    rmSync(temp, { recursive: true, force: true });
    writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    console.log(`Producer gate: ${result.status}${result.failedPhase ? ` (${result.failedPhase})` : ''}.`);
  }
}

try {
  await main();
} catch {
  // Docker/client errors may contain local credentials. No raw child output.
  console.error(`Producer gate stopped during ${phase}.`);
  process.exitCode = 1;
}
