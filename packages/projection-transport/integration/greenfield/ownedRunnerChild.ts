import { runGreenfieldProjectionRunner } from '@redemeine/projection-transport/runner';

let enumerations = 0;
const ownKeys = Reflect.ownKeys;
Reflect.ownKeys = (value) => {
  if (Object.getOwnPropertyDescriptor(value, 'ownedAdmissionSentinel')?.value === true) enumerations++;
  return ownKeys(value);
};

process.exitCode = await runGreenfieldProjectionRunner<[{ count: number; retained: { ownedAdmissionSentinel: boolean } }]>([
  {
    generation: 'v1',
    viewCollection: 'views',
    projectionChanges: 'changes',
    definition: {
      name: 'owned_runner',
      initialState: () => ({ count: 0, retained: { ownedAdmissionSentinel: true } }),
      deduplication: { strategy: 'in_document' },
      subscriptions: [],
      identity: (event) => event.aggregateId,
      fromStream: {
        aggregate: { aggregateType: 'Order' },
        handlers: {
          bump: (draft) => {
            draft.count++;
          }
        }
      }
    }
  }
]);
console.log(`owned-admission enumerations: ${enumerations}`);
