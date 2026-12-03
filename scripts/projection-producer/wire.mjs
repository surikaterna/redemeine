import { createHash } from 'node:crypto';
import { createServer as http } from 'node:http';
import { createConnection, createServer } from 'node:net';

const method = (n) => (60 << 16) | n;
const ids = { publish: method(40), returned: method(50), deliver: method(60), ack: method(80), nack: method(120) };

export function frameRelay(output, protocolHeader, action, parseFrame, decodeFrame) {
  let pending = Buffer.alloc(0);
  return (data) => {
    pending = Buffer.concat([pending, data]);
    if (protocolHeader && pending.length >= 8) {
      output.write(pending.subarray(0, 8));
      pending = pending.subarray(8);
      protocolHeader = false;
    }
    if (protocolHeader) return;
    for (let frame = parseFrame(pending); frame; frame = parseFrame(pending)) {
      const bytes = pending.subarray(0, pending.length - frame.rest.length);
      pending = frame.rest;
      if (action(decodeFrame(frame)) !== false) output.write(bytes);
    }
    if (pending.length > 1024 * 1024) throw new Error('Wire frame limit');
  };
}

export function trace(direction, connection, kind, output, state) {
  const contents = new Map();
  const sequences = new Map();
  return (frame) => {
    if (frame.id === ((10 << 16) | 50) && frame.fields.replyCode !== 200) {
      output({ kind, direction, connection, method: 'connection-close', replyCode: frame.fields.replyCode });
    }
    if (frame.id === ids.ack || frame.id === ids.nack) {
      const deliveryTag = frame.fields.deliveryTag;
      const drop = kind === 'worker' && direction === 'up' && frame.id === ids.ack && state.armed;
      if (drop) state.armed = false;
      output({
        kind,
        direction,
        connection,
        channel: frame.channel,
        method: frame.id === ids.ack ? 'ack' : 'nack',
        deliveryTag,
        multiple: frame.fields.multiple,
        dropped: drop
      });
      return !drop;
    }
    if ([ids.publish, ids.returned, ids.deliver].includes(frame.id)) {
      const { routingKey, exchange, mandatory, replyCode, redelivered, deliveryTag } = frame.fields;
      const label = Object.keys(ids).find((key) => ids[key] === frame.id);
      const publishSequence = label === 'publish' ? (sequences.get(frame.channel) ?? 0) + 1 : undefined;
      if (publishSequence) sequences.set(frame.channel, publishSequence);
      contents.set(frame.channel, {
        event: {
          kind,
          direction,
          connection,
          channel: frame.channel,
          method: label,
          publishSequence,
          routingKey,
          exchange,
          mandatory,
          replyCode,
          redelivered,
          deliveryTag
        },
        hash: createHash('sha256')
      });
      return;
    }
    const message = contents.get(frame.channel);
    if (!message) return;
    if (frame.id === 60) {
      const { messageId, headers, deliveryMode, contentType } = frame.fields;
      const { collection, partitionId, streamId, tenant } = headers ?? {};
      Object.assign(message.event, { messageId, collection, partitionId, streamId, tenant, deliveryMode, contentType, bytes: frame.size });
      message.remaining = frame.size;
    }
    if (frame.content) {
      message.hash.update(frame.content);
      message.remaining -= frame.content.length;
    }
    if (message.remaining !== 0) return;
    contents.delete(frame.channel);
    output({ ...message.event, sha256: message.hash.digest('hex') });
  };
}

function attach(from, to, up, connection, kind, record, state, parser, close) {
  const action = trace(up ? 'up' : 'down', connection, kind, record, state);
  const relay = frameRelay(to, up, action, parser.parseFrame, parser.decodeFrame);
  from.on('data', (data) => {
    try {
      relay(data);
    } catch {
      state.failed = true;
      close();
    }
  });
}

function relayClient(client, connection, kind, record, state, parser) {
  const broker = createConnection({ port: 5672, host: 'rabbit' });
  const close = () => {
    client.destroy();
    broker.destroy();
  };
  for (const socket of [client, broker]) socket.on('error', close).on('close', close);
  attach(client, broker, true, connection, kind, record, state, parser, close);
  attach(broker, client, false, connection, kind, record, state, parser, close);
}

export function serveWire(parser, mongoWire) {
  const state = { armed: false, failed: false };
  const events = [];
  const record = (event) => {
    if (events.length === 256) throw new Error('Wire trace limit');
    events.push(event);
  };
  let serial = 0;
  for (const [port, kind] of [
    [5672, 'stock'],
    [5673, 'worker']
  ]) {
    createServer((client) => relayClient(client, ++serial, kind, record, state, parser)).listen(port);
  }
  http((req, res) => {
    if (req.method === 'POST' && req.url === '/arm') state.armed = true;
    res.end(JSON.stringify({ ...state, events, mongo: mongoWire() }));
  }).listen(8081, '127.0.0.1');
}
