import { LeanProjectionRabbitWorker } from '@redemeine/projection-transport';
import type {
  LeanProjectionRabbitChannel,
  ProjectionRabbitChannel,
  RabbitDelivery,
  RabbitSettlementEvent,
  RabbitSettlementKind
} from '@redemeine/projection-transport';
import { openGreenfieldProjectionService } from '@redemeine/projection-transport/greenfield';
import { runGreenfieldProjectionRunner } from '@redemeine/projection-transport/runner';

export function checkChannels(lean: LeanProjectionRabbitChannel, indexed: ProjectionRabbitChannel, delivery: RabbitDelivery, kind: RabbitSettlementKind) {
  const event: RabbitSettlementEvent = { kind, deliveryTag: delivery.fields.deliveryTag };
  for (const channel of [lean, indexed]) {
    void channel.assertExchange('dead', 'direct', { durable: true, arguments: {} });
    void channel.prefetch(1);
    channel.ack(delivery);
    channel.nack(delivery, false, true);
  }
  void indexed.cancel('tag');
  void lean.close();
  // @ts-expect-error The dedicated channel closes instead of cancelling.
  void lean.cancel('tag');
  // @ts-expect-error Indexed consumers do not own channel closure.
  void indexed.close();
  // @ts-expect-error Lean consumption must be exclusive.
  void lean.consume('queue', () => {}, { noAck: false });
  return event;
}

export function checkTypes() {
  // @ts-expect-error A worker requires typed delivery options.
  new LeanProjectionRabbitWorker(null);
  // @ts-expect-error A service requires a registry and connection options.
  void openGreenfieldProjectionService({});
  const exit: Promise<number> = runGreenfieldProjectionRunner([]);
  // @ts-expect-error A runner requires a registry, not a string.
  void runGreenfieldProjectionRunner('views');
  return exit;
}
