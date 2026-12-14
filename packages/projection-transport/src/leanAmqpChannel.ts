import type { Channel, ChannelModel, ConsumeMessage } from 'amqplib';
import type { LeanProjectionRabbitChannel } from './leanRabbitContracts';
import type { RabbitDelivery } from './rabbitWorker';

export function adaptLeanRabbitChannel(channel: Channel, model?: ChannelModel): LeanProjectionRabbitChannel {
  const originals = new WeakMap<RabbitDelivery, ConsumeMessage>();
  const original = (delivery: RabbitDelivery): ConsumeMessage => {
    const message = originals.get(delivery);
    if (!message) throw new Error('Delivery did not originate on this Rabbit channel.');
    return message;
  };
  return {
    assertExchange: (name, type, options) => channel.assertExchange(name, type, options),
    assertQueue: (name, options) => channel.assertQueue(name, options),
    prefetch: (count) => channel.prefetch(count),
    consume: (name, handler, options) =>
      channel.consume(
        name,
        (message) => {
          if (!message) return handler(null);
          const { content, fields } = message;
          const messageId: unknown = message.properties.messageId;
          const delivery: RabbitDelivery = { content, fields, properties: typeof messageId === 'string' ? { messageId } : {} };
          originals.set(delivery, message);
          handler(delivery);
        },
        options
      ),
    ack: (message) => channel.ack(original(message)),
    nack: (message, allUpTo, requeue) => channel.nack(original(message), allUpTo, requeue),
    close: () => channel.close(),
    once: (event, listener) => {
      channel.once(event, listener);
      model?.once(event, listener);
    },
    removeListener: (event, listener) => {
      channel.removeListener(event, listener);
      model?.removeListener(event, listener);
    }
  };
}
