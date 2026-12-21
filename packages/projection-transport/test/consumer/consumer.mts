import { LeanProjectionRabbitWorker } from '@redemeine/projection-transport';
import type {
  LeanProjectionRabbitChannel,
  RabbitDelivery,
  RabbitSettlementEvent,
  RabbitSettlementKind
} from '@redemeine/projection-transport';
import { openGreenfieldProjectionService } from '@redemeine/projection-transport/greenfield';
import { runGreenfieldProjectionRunner } from '@redemeine/projection-transport/runner';

export function checkChannels(lean: LeanProjectionRabbitChannel, delivery: RabbitDelivery, kind: RabbitSettlementKind) {
  const event: RabbitSettlementEvent = { kind, deliveryTag: delivery.fields.deliveryTag };
  void lean.assertExchange('dead', 'direct', { durable: true, arguments: {} });
  void lean.prefetch(1);
  lean.ack(delivery);
  lean.nack(delivery, false, true);
  void lean.close();
  // @ts-expect-error The dedicated channel closes instead of cancelling.
  void lean.cancel('tag');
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
