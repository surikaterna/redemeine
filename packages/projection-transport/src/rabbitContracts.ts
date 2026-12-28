export interface RabbitDelivery {
  readonly content: Buffer;
  readonly fields: { readonly deliveryTag: number; readonly redelivered: boolean };
  readonly properties: { readonly messageId?: string };
}

export interface RabbitChannelCore {
  assertExchange(
    exchange: string,
    type: string,
    options: {
      durable: true;
      arguments: Readonly<Record<string, unknown>>;
    }
  ): Promise<unknown>;
  prefetch(count: number): Promise<unknown>;
  ack(message: RabbitDelivery): void;
  nack(message: RabbitDelivery, allUpTo: false, requeue: boolean): void;
}

export type RabbitSettlementKind = 'ack' | 'ack_uncertain' | 'retry' | 'permanent' | 'settlement_uncertain';
export type RabbitRejectionCategory = 'malformed' | 'oversize' | 'wrong_partition';

export interface RabbitSettlementEvent {
  readonly kind: RabbitSettlementKind;
  readonly deliveryTag: number;
  readonly reason?: string;
  /** Ingress rejects only, after the individual non-requeue NACK call returns. */
  readonly category?: RabbitRejectionCategory;
}
