import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { awaitEvidence, count, definition, type Fixture, markerFile, pauseFile, required, wire } from './fixture';

function addresses(lines: readonly string[], allowed: Set<string>) {
  const found = new Set<string>();
  for (const line of lines.filter((entry) => entry.includes('connect('))) {
    const port = /sin_port=htons\((\d+)\).*inet_addr\("127.0.0.1"\)/.exec(line)?.[1];
    assert(port && allowed.has(port), `Unexpected owner connect: ${line}`);
    found.add(port);
  }
  return found;
}

function checkHostLines(output: string, f: Fixture) {
  const lines = output.split('\n');
  const ownerDirectory = f.options.ownerDirectory;
  const firstOwnerOpen = lines.findIndex((line) => line.includes('openat(') && line.includes(`"${ownerDirectory}"`));
  const ready = lines.findIndex((line) => line.includes('"HOST_READY\\n"'));
  const closed = lines.findIndex((line) => line.includes('"HOST_CLOSED\\n"'));
  const acknowledgements = lines.flatMap((line, index) => line.includes('"SETTLED:ack\\n"') ? [index] : []);
  assert(firstOwnerOpen >= 0 && ready > firstOwnerOpen && acknowledgements.length === 3 && closed > acknowledgements[2]!,
    lines.filter((line) => [ownerDirectory, 'HOST_READY', 'SETTLED:', 'HOST_CLOSED'].some((term) => line.includes(term))).join('\n'));
  const guard = lines.slice(firstOwnerOpen, closed);
  const rabbitPort = new URL(f.options.rabbitUrl).port;
  const mongoPorts = f.options.mongoUri.match(/127\.0\.0\.1:(\d+)/g)?.map((address) => address.split(':').at(-1)!) ?? [];
  assert.equal(mongoPorts.length, 3);
  assert.deepEqual([...addresses(lines.slice(firstOwnerOpen, ready), new Set([rabbitPort]))], [rabbitPort]);
  const connects = addresses(guard, new Set([rabbitPort, ...mongoPorts]));
  assert.equal(connects.size, 4);
  const opened = guard.filter((line) => line.includes('openat('));
  const isOwner = (line: string) => line.includes(`"${ownerDirectory}"`) || line.includes(`"${join(ownerDirectory, markerFile)}"`);
  const pauseLookup = opened.filter((line) => line.includes(`"${join(ownerDirectory, pauseFile)}"`));
  assert.equal(pauseLookup.length, 1, 'one inherited-pause lookup');
  // strace can print the return on a separate resumed line when libuv threads overlap.
  const lookup = pauseLookup[0]!;
  const resumed = guard.slice(guard.indexOf(lookup) + 1)
    .find((line) => line.startsWith(`${lookup.split(/\s+/)[0]} `) && line.includes('<... openat resumed>'));
  assert((lookup.includes('ENOENT') || (lookup.includes('unfinished') && resumed?.includes('ENOENT'))), lookup);
  assert(lines.indexOf(lookup) < ready);
  const runtimeOpens = opened.filter((line) => !isOwner(line) && !pauseLookup.includes(line));
  // Node/its system libraries may lazily probe clock calibration on first use.
  assert(runtimeOpens.length <= 1 && runtimeOpens.every((line) =>
    line.includes('"/sys/devices/system/cpu/cpu0/tsc_freq_khz"') && lines.indexOf(line) < acknowledgements[0]!),
  runtimeOpens.join('\n'));
  const files = guard.filter((line) => line.includes(`"${ownerDirectory}`) && !line.includes('resumed>'));
  assert.equal(files.filter((line) => line.includes('O_DIRECTORY')).length, 2);
  assert.equal(files.filter((line) => line.includes('O_CREAT') && line.includes('O_EXCL')).length, 1);
  assert.equal(files.filter((line) => line.includes('unlink(')).length, 1);
  assert.equal(guard.filter((line) => line.includes('fsync(') && line.includes(ownerDirectory)).length, 3);
  assert.equal(lines.slice(ready, acknowledgements[2]!).filter((line) => line.includes(ownerDirectory)).length, 0,
    'No epoch file I/O on startup-to-settlement interval');
  return { allowedTcpEndpoints: { rabbit: 1, mongoReplicaMembers: 3 }, epochOpenCalls: opened.filter(isOwner).length,
    inheritedPauseLookups: pauseLookup.length, runtimeClockProbeOpenCalls: runtimeOpens.length,
    epochSyncs: 3, epochUnlinks: 1, warmDeliveryFileCalls: 0, acknowledgedDeliveries: 3 };
}

export async function hostIo(f: Fixture) {
  const traceFile = join(required('GREENFIELD_TEST_DIRECTORY'), 'owner.strace');
  const child = spawn(required('GREENFIELD_STRACE'), [
    '-f', '-qq', '-yy', '-s', '512', '-e', 'trace=%file,connect,fsync,fdatasync,write,writev', '-o', traceFile,
    process.execPath, fileURLToPath(new URL('./hostProcess.mjs', import.meta.url)), f.options.ownerDirectory, f.queue
  ]);
  const exit = once(child, 'exit');
  let output = '';
  child.stdout.on('data', (data) => { output += String(data); });
  child.stderr.pipe(process.stderr);
  try {
    await awaitEvidence(() => output.includes('HOST_READY') || undefined, 'traced owner startup');
    assert.deepEqual(await f.db.listCollections().toArray(), []);
    for (let n = 0; n < 3; n += 1) {
      await f.publish(wire(n, 'bump'));
      await awaitEvidence(() => output.split('SETTLED:ack').length === n + 2 || undefined, 'traced owner settled');
    }
    child.stdin.end('shutdown\n');
    assert.deepEqual(await exit, [0, null]);
    assert.equal(await count(f.db, definition(['in_document', false], 'direct')), 3);
    await f.mark(false);
    return checkHostLines(await readFile(traceFile, 'utf8'), f);
  } finally {
    child.stdin.destroy();
    child.kill('SIGTERM');
    await exit;
  }
}
