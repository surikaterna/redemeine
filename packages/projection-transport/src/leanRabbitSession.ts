import type { DirectWindow } from './leanDirectWindow';
import { type ingressLimits, RawIngress } from './leanIngress';
import type { LeanProjectionRabbitChannel, LeanProjectionRabbitWorkerOptions } from './leanRabbitContracts';
import { notify } from './leanSettlement';
import type { RabbitDelivery } from './rabbitContracts';

export interface Session {
  window?: DirectWindow;
  readonly ingress: RawIngress;
  readonly channel: LeanProjectionRabbitChannel;
  readonly onClose: () => void;
  readonly seen: WeakSet<RabbitDelivery>;
  accepting: boolean;
  closed: boolean;
  closing: boolean;
}

export function openSession(
  channel: LeanProjectionRabbitChannel,
  limits: ReturnType<typeof ingressLimits>,
  options: LeanProjectionRabbitWorkerOptions
): Session {
  const session: Session = {
    ingress: new RawIngress(limits),
    channel,
    seen: new WeakSet(),
    accepting: false,
    closed: false,
    closing: false,
    onClose: () => {
      if (session.closed) return;
      session.accepting = false;
      session.ingress.clear();
      session.closed = true;
      if (!session.closing) notify(options.observeRabbitLoss, { kind: 'rabbit_lost' });
    }
  };
  channel.once('close', session.onClose);
  return session;
}
