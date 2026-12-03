import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const mib = 1024 ** 2;
const sorted = (values) => [...values].sort((a, b) => a - b);
const quantile = (values, p) => {
  const ordered = sorted(values);
  return ordered[Math.ceil(ordered.length * p) - 1];
};
const p50 = (values) => quantile(values, 0.5);
const round = (value) => value.toFixed(2);
const triple = (values) => [0.5, 0.95, 0.99].map((p) => round(quantile(values, p))).join(' / ');
const range = (values) => {
  const min = Math.min(...values);
  const max = Math.max(...values);
  return min === max ? `${min}` : `${min}–${max}`;
};
const arm = (pairs, method, read) => pairs.map((pair) => read(pair[method]));
const delta = (pairs, read) => pairs.map(({ full, field }) => read(field) - read(full));
const sum = (frames, side) => frames.reduce((bytes, frame) => bytes + frame[side], 0);

function wireRow({ version, name, pairs }) {
  const counts = (sample, start, end) => sample.wire.slice(start, end);
  const bytes = (method, start, end, side) => range(arm(pairs, method, (s) => sum(counts(s, start, end), side)));
  return [
    version,
    name,
    range(arm(pairs, 'full', (s) => s.fullViewBsonBytes)),
    `${bytes('full', 0, 2, 'requestBytes')} + ${bytes('full', 0, 2, 'replyBytes')}`,
    ...['full', 'field'].map((method) => `${bytes(method, 2, 3, 'requestBytes')} + ${bytes(method, 2, 3, 'replyBytes')}`),
    ...['full', 'field'].map((method) => `${bytes(method, 2, 5, 'requestBytes')} + ${bytes(method, 2, 5, 'replyBytes')}`)
  ];
}

function latencyRow({ version, name, pairs }, metric) {
  const read = (sample) => sample[metric];
  return [version, name, triple(arm(pairs, 'full', read)), triple(arm(pairs, 'field', read)), triple(delta(pairs, read))];
}

function costRow({ version, name, pairs, before, after }) {
  const cpu = (key) =>
    ['full', 'field']
      .map((method) => {
        const values = arm(pairs, method, (s) => s[key]);
        return values[0] === null ? 'n/a' : round(p50(values) / 1000);
      })
      .join(' / ');
  const usec = (key) => ['full', 'field'].map((method) => round(p50(arm(pairs, method, (s) => s[key])) * 1000)).join(' / ');
  const memory = (key) => (before[key] ? `${round(before[key].memoryBytes / mib)} → ${round(after[key].memoryBytes / mib)}` : 'n/a');
  return [
    version,
    name,
    cpu('clientCpuUsec'),
    cpu('mongoCpuUsec'),
    usec('identifyMs'),
    usec('conversionMs'),
    memory('mongo'),
    memory('rabbit'),
    `${round(before.client.rss / mib)} → ${round(after.client.rss / mib)}`
  ];
}

function table(head, rows) {
  const line = (cols) => `| ${cols.join(' | ')} |`;
  console.log([line(head), line(head.map(() => '---')), ...rows.map(line)].join('\n'));
}

function readReceipt(path) {
  const bytes = readFileSync(path);
  return JSON.parse(path.endsWith('.gz') ? gunzipSync(bytes) : bytes);
}

const receipts = process.argv.slice(2).map(readReceipt);
if (!receipts.length) throw new Error('Usage: node summarize.mjs <receipt.json[.gz]> [...]');
const cells = receipts.flatMap(({ version, cells }) => [...cells].sort((a, b) => a.name.localeCompare(b.name)).map((cell) => ({ version, ...cell })));
console.log('# Sailing amendment benchmark results\n');
console.log('Generated from the raw receipts; see the [benchmark methodology](greenfield-sailing-amendment-benchmark.md).\n');
console.log('## Mongo OP_MSG bytes (min–max across pairs)\n');
table(
  [
    'Mongo',
    'Cell',
    'View BSON',
    'Two reads req + reply',
    'Full view update req + reply',
    'Field view update req + reply',
    'Full write phase req + reply',
    'Field write phase req + reply'
  ],
  cells.map(wireRow)
);
for (const [label, metric] of [
  ['Receive-to-ACK', 'receiveToAckMs'],
  ['Write transaction incl. commit', 'transactionMs'],
  ['View update only', 'viewUpdateMs']
]) {
  console.log(`\n## ${label} (ms)\n`);
  table(
    ['Mongo', 'Cell', 'Full p50 / p95 / p99', 'Field p50 / p95 / p99', 'Paired field − full p50 / p95 / p99'],
    cells.map((cell) => latencyRow(cell, metric))
  );
}
console.log('\n## CPU, path preparation and memory\n');
table(
  [
    'Mongo',
    'Cell',
    'Client CPU p50 (ms) full / field',
    'Mongo CPU p50 (ms) full / field',
    'Identify p50 (µs) full / field',
    'Convert p50 (µs) full / field',
    'Mongo cgroup (MiB)',
    'Rabbit cgroup (MiB)',
    'Client RSS (MiB)'
  ],
  cells.map(costRow)
);
