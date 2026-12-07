import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { connect } from 'amqplib';
import { MongoClient } from 'mongodb';
import { benchmarkDirect, benchmarkSailing, benchmarkSingle } from './benchmark';
import { drainOwnership, lostAck, partialDefinitions, pristineStartup } from './brokerFaults';
import { fixture, modes, required } from './fixture';
import { hostIo } from './hostIo';
import { epochFailure, joinedElectionAndHandoff, readFailure } from './joinedCausality';
import { joinedLatePublication, joinedProcessDeath, latePublication, processDeath } from './mongoFaults';
import { mongoWire } from './mongoWire';
import { runnerDeliveryAndDrain, runnerOwnedAdmission, runnerPause, runnerRejectsInvalidDatabase } from './productionRunner';
import { rabbitAckProxy } from './rabbitAckProxy';
import { cleanPausedRecovery, exceptionalRecovery } from './recovery';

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
      try { return await operation(f); } finally { await f.clean(); }
    };
    const withWire = async (label: string, operation: (f: Awaited<ReturnType<typeof fixture>>) => Promise<unknown>) => {
      const mongoTap = await mongoWire(hosts);
      const rabbitTap = await rabbitAckProxy(required('REDEMEINE_RABBIT_URI'), false);
      try {
        const f = await fixture(mongo.db(`green_${label}`), admin, { mongo: mongoTap, rabbit: rabbitTap });
        try { return await operation(f); } finally { await f.clean(); }
      } finally { await Promise.all([mongoTap.close(), rabbitTap.close()]); }
    };
    const benchmarks: Record<string, unknown> = {};
    await run('startup', pristineStartup);
    await withWire('runner_invalid_db', runnerRejectsInvalidDatabase);
    await withWire('runner_owned_admission', runnerOwnedAdmission);
    const maxLengthRunnerDatabase = `green_runner-${'å'.repeat(25)}`; // 63 UTF-8 bytes.
    await run('runner_delivery', (f) => runnerDeliveryAndDrain(f, mongo), maxLengthRunnerDatabase);
    await withWire('runner_terminal', (f) => runnerPause(f, mongo, false));
    await withWire('runner_unresolved', (f) => runnerPause(f, mongo, true));
    const host = await run('host', hostIo);
    await withWire('paused_handoff', cleanPausedRecovery);
    for (const [index, mode] of modes.entries()) {
      const repeats = { warmup, measured };
      benchmarks[mode.join('/')] = {
        direct: await withWire(`direct_${index}`, (f) => benchmarkDirect(f, mode, repeats)),
        single: await withWire(`single_${index}`, (f) => benchmarkSingle(f, mode, repeats)),
        sailing: await withWire(`sailing_${index}`, (f) => benchmarkSailing(f, mode, repeats))
      };
      console.log(`Measured command gates passed: ${mode.join('/')}`);
      await run(`lostack_${index}`, (f) => lostAck(f, mode));
      await run(`recover_${index}`, (f) => exceptionalRecovery(f, mode));
      await run(`late_${index}`, (f) => latePublication(f, mongo, mode));
      console.log(`Command, lost ACK, recovery and late publication gates passed: ${mode.join('/')}`);
    }
    await run('partial', (f) => partialDefinitions(f, mongo));
    await run('drain', (f) => drainOwnership(f, mongo));
    await run('death_after_majority', (f) => processDeath(f, mongo, false));
    await run('death_before_majority', (f) => processDeath(f, mongo, true));
    await run('joined_epoch_failure', (f) => epochFailure(f, mongo));
    await run('joined_read_failure', (f) => readFailure(f, mongo));
    await run('joined_late_publication', (f) => joinedLatePublication(f, mongo));
    await run('joined_death_after_majority', joinedProcessDeath);
    await run('joined_election_handoff', (f) => joinedElectionAndHandoff(f, mongo));
    console.log('Clean startup, paused offline handoff, partial definition retry, exclusive drain and SIGKILL gates passed.');
    await writeFile(required('GREENFIELD_RECEIPT'), `${JSON.stringify({
      bead: 'redemeine-9hxs.1', pr: 184, revision: required('GREENFIELD_REVISION'), dirty: required('GREENFIELD_DIRTY') !== 'false',
      versions: { node: process.version, mongo: version, rabbit: rabbitVersion },
      warmup, measured, benchmarks, host,
      realSemantics: ['pristineStartup', 'deadLetter', 'lostAck', 'exceptionalRecovery', 'cleanPausedRecovery', 'latePublication',
        'partialDefinitions', 'drainOwnership', 'processDeathAfterMajority', 'processDeathBeforeMajority',
        'joinedEpochFailure', 'joinedReadFailure', 'joinedLatePublication', 'joinedProcessDeath', 'joinedElectionAndHandoff',
        'rejectPinnedSecondary', 'runnerRejectsInvalidDatabase', 'runnerOwnedAdmission', 'runnerDeliveryAndDrain', 'runnerTerminalHandoff',
        'runnerUnresolvedOwnerHeld']
    }, null, 2)}\n`, { flag: 'wx' });
  } finally {
    await Promise.all([mongo.close(), rabbit.close()]);
  }
}

void main().catch((error: unknown) => { console.error(error); process.exit(1); });
