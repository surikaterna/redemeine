import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { connect } from 'amqplib';
import { MongoClient } from 'mongodb';
import { benchmarkDirect, benchmarkPlain, benchmarkSailing, benchmarkSingleRoute } from './benchmark';
import { overflowWithConcern, storedOverflow } from './storedOverflow';
import { drainOwnership, lostAck, partialDefinitions, pristineStartup, throwingAck } from './brokerFaults';
import { coldSharedEngine, partialOverlap, uncertainPair } from './definitionOverlap';
import { directCases, directOverlap, routingCases, routingFailure } from './deliveryOverlap';
import { asymmetricLoss } from './exclusiveAdmission';
import { fixture, modes, required } from './fixture';
import { hostIo } from './hostIo';
import { indexedRecovery } from './indexedRecovery';
import { epochFailure, joinedElectionAndHandoff, readFailure } from './joinedCausality';
import { joinedContexts } from './joinedContexts';
import { joinedRedelivery, requireJoinedRedeliveryEvidence } from './joinedRedelivery';
import { joinedLatePublication, joinedProcessDeath, latePublication, processDeath } from './mongoFaults';
import { mongoWire } from './mongoWire';
import {
  runnerDeliveryAndDrain,
  runnerIngressRejections,
  runnerOwnedAdmission,
  runnerPause,
  runnerPeerLoss,
  runnerRejectsInvalidDatabase
} from './productionRunner';
import { refusesQueue, unsupportedQueues } from './queueTopology';
import { rabbitAckProxy } from './rabbitAckProxy';
import { cleanPausedRecovery, exceptionalRecovery } from './recovery';
import { requireRetryEvidence, retryBeforeSettlement } from './retryBeforeSettlement';
import { unsupportedRegistrations } from './registration';
import { seededReattach, seededRollback, seededTurns } from './seeded';
import { mixedTargetRoutes, p2AndOwnerRollback } from './targetMembership';

async function main() {
  const measured = Number(required('GREENFIELD_MEASURED'));
  const warmup = 10;
  assert(measured === 6 || measured === 100, 'Use 6 smoke or 100 measured deliveries.');
  const mongo = new MongoClient(required('REDEMEINE_MONGO_URI'), { timeoutMS: 15_000 });
  const rabbit = await connect(required('REDEMEINE_RABBIT_URI'));
  try {
    const admin = await rabbit.createConfirmChannel();
    const { version } = await mongo.db('admin').command({ buildInfo: 1 });
    const { hosts } = await mongo.db('admin').command({ hello: 1 });
    assert.equal(version, required('REDEMEINE_EXPECTED_MONGO_VERSION'));
    assert.equal(hosts.length, 3);
    const rabbitVersion = rabbit.connection.serverProperties.version;
    assert.equal(rabbitVersion, '4.1.4');
    const run = async <T>(label: string, operation: (f: Awaited<ReturnType<typeof fixture>>) => Promise<T>, database = `green_${label}`) => {
      const f = await fixture(mongo.db(database), admin);
      try {
        return await operation(f);
      } finally {
        await f.clean();
      }
    };
    const withWire = async (label: string, operation: (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>) => {
      const mongoTap = await mongoWire(hosts);
      const rabbitTap = await rabbitAckProxy(required('REDEMEINE_RABBIT_URI'), false);
      try {
        const f = await fixture(mongo.db(`green_${label}`), admin, { mongo: mongoTap, rabbit: rabbitTap });
        try {
          return await operation(f);
        } finally {
          await f.clean();
        }
      } finally {
        await Promise.all([mongoTap.close(), rabbitTap.close()]);
      }
    };
    const benchmarks: Record<string, unknown> = {};
    const experimental = process.env.GREENFIELD_DIRECT_WINDOW === '1';
    const deliveryCases = experimental ? directCases : [];
    const routing = experimental ? routingCases : [];
    for (const scenario of deliveryCases) {
      await run(`delivery_${scenario}`, (f) => directOverlap(f, mongo, scenario));
      console.log(`Experimental delivery gate passed: ${scenario}`);
    }
    for (const scenario of routing) {
      await run(`delivery_${scenario.label}`, (f) => routingFailure(f, mongo, scenario));
      console.log(`Experimental delivery gate passed: ${scenario.label}`);
    }
    for (const [index, mode] of modes.entries()) {
      await withWire(`indexed_recovery_${index}`, (f) => indexedRecovery(f, mode));
      console.log(`Indexed offline recovery and notification gates passed: ${mode.join('/')}`);
      await run(`asymmetric_same_${index}`, (f) => asymmetricLoss(f, mode, false));
      await run(`asymmetric_handoff_${index}`, (f) => asymmetricLoss(f, mode, true));
    }
    for (const [name, topology] of Object.entries(unsupportedQueues)) {
      await run(`queue_${name}`, (f) => refusesQueue(f, topology));
      console.log(`Unsupported queue rejected: ${name}`);
    }
    const deadLetter = await run('startup', async (f) => {
      const evidence = await pristineStartup(f);
      const limit = f.options.maxMessageBytes;
      assert.deepEqual(evidence, {
        malformed: 'Rabbit message is not valid UTF-8 JSON.',
        wrongPartition: 'Commit partitionId does not match the queue partition.',
        oversized: { kind: 'permanent', bytes: limit + 1, reason: 'Rabbit message exceeds maxMessageBytes.' },
        atLimit: { kind: 'ack', bytes: limit }
      });
      return evidence;
    });
    await run('overflow_direct', (f) => storedOverflow(f, 'direct', false));
    await run('overflow_single', (f) => storedOverflow(f, 'plain', false));
    await run('overflow_transaction', (f) => storedOverflow(f, 'direct', true));
    await run('overflow_concern', (f) => overflowWithConcern(f, mongo, 'direct'));
    await run('overflow_concern_join', (f) => overflowWithConcern(f, mongo, 'plain'));
    await withWire('runner_invalid_db', runnerRejectsInvalidDatabase);
    await withWire('runner_ingress_rejections', runnerIngressRejections);
    await withWire('runner_owned_admission', runnerOwnedAdmission);
    const maxLengthRunnerDatabase = `green_runner-${'å'.repeat(25)}`; // 63 UTF-8 bytes.
    await run('runner_delivery', (f) => runnerDeliveryAndDrain(f, mongo), maxLengthRunnerDatabase);
    await run('runner_loss', runnerPeerLoss);
    await withWire('runner_terminal', (f) => runnerPause(f, mongo, false));
    await withWire('runner_unresolved', (f) => runnerPause(f, mongo, true));
    await withWire('unsupported_registration', unsupportedRegistrations);
    const host = await run('host', hostIo);
    await withWire('paused_handoff', cleanPausedRecovery);
    for (const [index, mode] of modes.entries()) {
      const repeats = { warmup, measured };
      benchmarks[mode.join('/')] = {
        direct: await withWire(`direct_${index}`, (f) => benchmarkDirect(f, mode, repeats)),
        singleRoute: await withWire(`recipient_${index}`, (f) => benchmarkSingleRoute(f, mode, repeats)),
        // Keep the baseline DB namespace byte-for-byte for the physical comparison.
        plain: await withWire(`single_${index}`, (f) => benchmarkPlain(f, mode, repeats)),
        sailing: await withWire(`sailing_${index}`, (f) => benchmarkSailing(f, mode, repeats))
      };
      console.log(`Measured command gates passed: ${mode.join('/')}`);
      await run(`mixed_targets_${index}`, (f) => mixedTargetRoutes(f, mode));
      await run(`owner_removal_${index}`, (f) => p2AndOwnerRollback(f, mode, mongo));
      await run(`lostack_${index}`, (f) => lostAck(f, mode));
      await run(`recover_${index}`, (f) => exceptionalRecovery(f, mode));
      await run(`late_${index}`, (f) => latePublication(f, mongo, mode));
      await run(`snapshot_${index}`, (f) => seededTurns(f, mode, 'snapshot'));
      await run(`named_${index}`, (f) => seededTurns(f, mode, 'projection'));
      for (const control of ['same-turn', 'plain', 'separate'] as const) {
        await run(`reattach_${index}_${control}`, (f) => seededReattach(f, mode, control));
      }
      await run(`seed_rollback_${index}`, (f) => seededRollback(f, mode, mongo));
      console.log(`Command, lost ACK, recovery and late publication gates passed: ${mode.join('/')}`);
    }
    await run('throwing_ack', (f) => throwingAck(f, rabbit));
    console.log('Standalone throwing ACK, channel close and successor redelivery passed.');
    await run('partial', (f) => partialDefinitions(f, mongo));
    const retry = requireRetryEvidence(await run('retry_before_settlement', (f) => retryBeforeSettlement(f, mongo)));
    const joined = requireJoinedRedeliveryEvidence(await run('joined_redelivery', joinedRedelivery));
    for (const [index, mode] of modes.entries()) await run(`partial_overlap_${index}`, (f) => partialOverlap(f, mongo, mode));
    await run('cold_shared_engine', coldSharedEngine);
    await run('uncertain_pair', (f) => uncertainPair(f, mongo));
    await run('drain', (f) => drainOwnership(f, mongo));
    await run('death_after_majority', (f) => processDeath(f, mongo, false));
    await run('death_before_majority', (f) => processDeath(f, mongo, true));
    await run('joined_contexts', joinedContexts);
    await run('joined_epoch_failure', (f) => epochFailure(f, mongo));
    await run('joined_read_failure', (f) => readFailure(f, mongo));
    await run('joined_late_publication', (f) => joinedLatePublication(f, mongo));
    await run('joined_death_after_majority', joinedProcessDeath);
    await run('joined_election_handoff', (f) => joinedElectionAndHandoff(f, mongo));
    console.log('Clean startup, paused offline handoff, partial definition retry, exclusive drain and SIGKILL gates passed.');
    await writeFile(
      required('GREENFIELD_RECEIPT'),
      `${JSON.stringify(
        {
          bead: 'redemeine-9tsp.13',
          revision: required('GREENFIELD_REVISION'),
          dirty: required('GREENFIELD_DIRTY') !== 'false',
          versions: { node: process.version, mongo: version, rabbit: rabbitVersion },
          warmup,
          measured,
          benchmarks,
          host,
          deadLetter,
          retryBeforeSettlement: retry,
          joinedRedelivery: joined,
          realSemantics: [
            ...deliveryCases.map((scenario) => `delivery:${scenario}`),
            ...routing.map(({ label }) => `delivery:${label}`),
            'pristineStartup',
            'runnerRejectsInvalidDatabase',
            'runnerIngressRejections',
            'runnerDeliveryAndDrain',
            'runnerOwnedAdmission',
            'runnerPeerLoss',
            'runnerTerminalHandoff',
            'runnerUnresolvedOwnerHeld',
            'unsupportedRegistrations',
            'deadLetter',
            'storedOverflowDirectSingleAndTransaction',
            'transactionOverflowWithConcern',
            'asymmetricLossSameOwner',
            'asymmetricLossCleanSuccessor',
            ...Object.keys(unsupportedQueues).map((name) => `rejectQueue:${name}`),
            'mixedTargetRoutes',
            'p2AndOwnerRollback',
            'lostAck',
            'exceptionalRecovery',
            'indexedRecovery',
            'cleanPausedRecovery',
            'latePublication',
            'seededTurns',
            'seededReattach',
            'seededRollback',
            'partialDefinitions',
            'retryBeforeSettlement',
            'joinedRedelivery',
            'partialOverlap',
            'coldSharedEngine',
            'uncertainPair',
            'drainOwnership',
            'processDeathAfterMajority',
            'processDeathBeforeMajority',
            'joinedContexts',
            'joinedEpochFailure',
            'joinedReadFailure',
            'joinedLatePublication',
            'joinedProcessDeath',
            'joinedElectionAndHandoff',
            'rejectPinnedSecondary'
          ]
        },
        null,
        2
      )}\n`,
      { flag: 'wx' }
    );
  } finally {
    await Promise.all([mongo.close(), rabbit.close()]);
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
