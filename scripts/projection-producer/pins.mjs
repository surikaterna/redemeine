import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256 } from '../projection-runner-image/build-input.mjs';

export const source = {
  revision: 'c2b657cb00dde60271e235dec917a7fee28d92f0',
  archiveSha256: 'fd34486575e7d1ae1cac1fb749a9de4b4c97ff6c1c7d05ee6df0018e7070e7e4',
  base: 'sha256:dbaa92e5758cbbcf85d65d5403fdb530fe3442cbe8c6dbfb7ef23365450d5070'
};
export const exchange = 'tapeworm.master.commits';
export const queue = 'rdm.projection.commits';
export const checkpoint = 'qualification';
// Local redemeine-9tsp.13 qualification only: clean integration 81b4b85, not a release pin.
export const runnerImage = 'sha256:201990be69aae67b5d9a547fe41cfecf06d1f9277b7abd1895647a7cf810a8df';
export const qualifiedServices = {
  mongo: 'mongo:8.0.17@sha256:f76c917358b2c4ca1272dd160c82a762408e4e35c8174bf0aede36e7423dbf74',
  rabbit: 'rabbitmq:4.1.4-management@sha256:1021c980f89ffafd43a7a0a583a847a2ba71f1f1ad9a574136849fcce167180b'
};
const runnerSha = '7f255c766ad26d0ada9c6378a9b9b1822653828badc2cbe4634e2936e2870aed';
const smokeSha = 'b860cccdb8353cf9ed16a0d9f9cf5c6f23fd0d7bb3a73de80468de51ef014b3c';

export function runnerReceipt(path) {
  const bytes = readFileSync(path);
  const smoke = readFileSync(join(dirname(path), 'smoke.json'));
  assert(sha256(bytes) === runnerSha && sha256(smoke) === smokeSha, 'Expected the pinned .13 qualification receipt set');
  const receipt = JSON.parse(bytes);
  assert(sha256(readFileSync(join(dirname(path), 'build.json'))) === receipt.image.buildReceiptSha256, 'Build receipt mismatch');
  assert.equal(receipt.image.localImageId, runnerImage);
  assert.equal(JSON.parse(smoke).runnerReceiptSha256, runnerSha);
  return { receipt, evidence: { runnerSha, smokeSha, ...receipt.image } };
}

export const stockEntrypoint = ['/sbin/tini', '--', 'node', 'packages/tapeworm_dispatcher_mdb_rmq/dist/bin/cli.js'];
export const harness = '/qualification/projection-producer/controller.mjs';
