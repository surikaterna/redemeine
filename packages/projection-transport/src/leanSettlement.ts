import type { RawIngress, RawTurn } from './leanIngress';
import type { LeanProjectionRabbitWorkerOptions } from './leanRabbitContracts';
import type { RabbitSettlementEvent } from './rabbitContracts';

export function notify<T>(observer: ((event: T) => void | Promise<void>) | undefined, event: T): void {
  // Observers run outside ownership and cannot change settlement.
  if (observer)
    void Promise.resolve()
      .then(() => observer(event))
      .catch(() => undefined);
}

export function settlementObserver(
  { observeSettlement, observeDeliveryTiming }: LeanProjectionRabbitWorkerOptions,
  ingress: RawIngress,
  { message, received, started }: RawTurn
) {
  const timing = observeDeliveryTiming && {
    received,
    started,
    settlementCall: performance.now(),
    bodyBytes: message.content.byteLength,
    redelivered: message.fields.redelivered,
    peakRawBytes: ingress.peakBytes,
    peakRawCount: ingress.peakCount,
    ...(message.properties.messageId !== undefined && { messageId: message.properties.messageId })
  };
  return (event: RabbitSettlementEvent) => {
    notify(observeSettlement, event);
    if (timing) notify(observeDeliveryTiming, { ...timing, event });
  };
}
