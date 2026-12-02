import { createInterface } from 'node:readline';
import { openGreenfieldProjectionService } from '@redemeine/projection-transport/greenfield';

const [ownerDirectory, queue] = process.argv.slice(2);
const service = await openGreenfieldProjectionService({
  ownerDirectory,
  database: queue,
  queue,
  partitionId: 'orders',
  maxMessageBytes: 16_384,
  deadLetterExchange: `${queue}.dlx`,
  deadLetterRoutingKey: `${queue}.dead`,
  rabbitUrl: process.env.REDEMEINE_RABBIT_URI,
  mongoUri: process.env.REDEMEINE_MONGO_URI,
  definitions: [{
    generation: 'v1',
    viewCollection: 'views',
    definition: {
      name: 'views',
      deduplication: { strategy: 'in_document' },
      initialState: () => ({ count: 0 }),
      subscriptions: [],
      identity: (event) => event.aggregateId,
      fromStream: {
        aggregate: { aggregateType: 'Order' },
        handlers: { bump: (state) => { state.count += 1; } }
      }
    }
  }],
  observeSettlement: ({ kind }) => console.log(`SETTLED:${kind}`),
  observePause: ({ kind }) => console.error(`PAUSED:${kind}`)
});

await service.start();
console.log('HOST_READY');
const input = createInterface({ input: process.stdin });
await new Promise((resolve) => input.once('line', resolve));
input.close();
await service.shutdown();
console.log('HOST_CLOSED');
