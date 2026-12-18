import { readFileSync } from 'node:fs';

function stats(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p) => sorted[Math.ceil(sorted.length * p) - 1];
  return {
    p50: pick(0.5).toFixed(2), p95: pick(0.95).toFixed(2), p99: pick(0.99).toFixed(2)
  };
}

function wire(sample, field) {
  return sample.wire.reduce((bytes, command) => bytes + command[field], 0);
}

function range(values) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  return min === max ? min : `${min}–${max}`;
}

function receipts(runs, kind) {
  return runs.flatMap(({ name, pairs }) =>
    ['twoFind', 'lookup'].map((method) => {
      const samples = pairs.map((pair) => pair[method]);
      return {
        name, method, samples: pairs.length,
        ...(kind === 'read'
          ? {
              ...stats(samples.map(({ ms }) => ms)),
              clientCpuMsP50: stats(samples.map(({ clientCpuUsec }) => clientCpuUsec / 1000)).p50,
              viewBytes: range(samples.map(({ fullViewBsonBytes }) => fullViewBsonBytes))
            }
          : {
              ...stats(samples.map(({ receiveToAckMs }) => receiveToAckMs)),
              publishToAckP50: stats(samples.map(({ publishToAckMs }) => publishToAckMs)).p50,
              stateBytes: range(samples.map(({ stateBsonBytes }) => stateBsonBytes)),
              eventBytes: range(samples.map(({ eventBytes }) => eventBytes)),
              updateBytes: range(samples.map((sample) => sample.wire.find(({ command }) => command === 'update').requestBytes))
            }),
        commands: [...new Set(samples.map((sample) => sample.wire.map(({ command }) => command).join(',')))].join(' / '),
        requestBytes: range(samples.map((sample) => wire(sample, 'requestBytes'))),
        replyBytes: range(samples.map((sample) => wire(sample, 'replyBytes')))
      };
    })
  );
}

for (const path of process.argv.slice(2)) {
  const { version, runs, ackRuns } = JSON.parse(readFileSync(path, 'utf8'));
  console.log(version, path);
  if (runs?.length) console.table(receipts(runs, 'read'));
  if (ackRuns?.length) console.table(receipts(ackRuns, 'ack'));
}
