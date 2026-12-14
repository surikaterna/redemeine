import type { Channel, ChannelModel } from 'amqplib';
import { adaptLeanRabbitChannel } from './leanAmqpChannel';
import type { LeanProjectionRabbitChannel, LeanRabbitLoss } from './leanRabbitContracts';

/** Tracks the hosted connection even before a channel is available to the worker. */
export class LeanAmqpSession {
  private channel?: Channel;
  private modelClosed = false;
  private channelClosed = false;
  private closingModel = false;
  private closingChannel = false;
  private lossReported = false;
  private workerClose?: () => void;

  constructor(
    private readonly model: ChannelModel,
    private readonly observeLoss: ((event: LeanRabbitLoss) => void | Promise<void>) | undefined
  ) {
    model.on('error', ignorePeerError);
    model.once('close', this.onModelClose);
  }

  async openChannel(): Promise<LeanProjectionRabbitChannel> {
    const channel = await this.model.createChannel();
    this.channel = channel;
    channel.on('error', ignorePeerError);
    channel.once('close', this.onChannelClose);
    return {
      ...adaptLeanRabbitChannel(channel),
      close: async () => {
        this.closingChannel = true;
        try {
          await closeAmqpPeer(channel);
        } finally {
          this.closingChannel = false;
        }
      },
      once: (_event, listener) => {
        // A close can land after the raw channel is acquired but before the worker owns it.
        if (this.modelClosed || this.channelClosed) listener();
        else this.workerClose = listener;
      },
      removeListener: (_event, listener) => {
        if (this.workerClose === listener) delete this.workerClose;
      }
    };
  }

  async close(): Promise<void> {
    if (!this.modelClosed) {
      this.closingModel = true;
      try {
        await closeAmqpPeer(this.model);
      } catch (error) {
        if (!this.modelClosed) throw error;
      } finally {
        this.closingModel = false;
      }
    }
    this.model.removeListener('close', this.onModelClose);
    this.model.removeListener('error', ignorePeerError);
    this.channel?.removeListener('close', this.onChannelClose);
    this.channel?.removeListener('error', ignorePeerError);
    delete this.workerClose;
  }

  private readonly onModelClose = (error?: Error) => {
    this.modelClosed = true;
    this.model.removeListener('error', ignorePeerError);
    this.signalClose(this.closingModel && error == null);
  };

  private readonly onChannelClose = () => {
    this.channelClosed = true;
    this.channel?.removeListener('error', ignorePeerError);
    this.signalClose(this.closingModel || this.closingChannel);
  };

  private signalClose(intentional: boolean): void {
    const listener = this.workerClose;
    delete this.workerClose;
    listener?.();
    if (intentional || this.lossReported) return;
    this.lossReported = true;
    const observe = this.observeLoss;
    if (observe)
      void Promise.resolve()
        .then(() => observe({ kind: 'rabbit_lost' }))
        .catch(() => undefined);
  }
}

async function closeAmqpPeer(peer: Channel | ChannelModel): Promise<void> {
  let onClose!: () => void;
  const closed = new Promise<void>((resolve) => {
    onClose = resolve;
  });
  peer.once('close', onClose);
  try {
    // Socket loss emits terminal close even when amqplib never settles the CloseOk RPC.
    await Promise.race([closed, peer.close()]);
  } finally {
    peer.removeListener('close', onClose);
  }
}

function ignorePeerError(): void {
  // AMQP follows errors with close; only explicit owner control can open a replacement.
}
