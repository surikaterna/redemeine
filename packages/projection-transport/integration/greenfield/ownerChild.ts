import type { Document } from 'mongodb';
import { openGreenfieldProjectionService } from '../../src/greenfield';
import { definition, PARTITION, required } from './fixture';

async function main() {
  const queue = required('GREENFIELD_CHILD_QUEUE');
  const killAfterCommit = process.env.GREENFIELD_CHILD_KILL_AFTER_COMMIT === 'yes';
  const joined = process.env.GREENFIELD_CHILD_JOINED === 'yes';
  const service = await openGreenfieldProjectionService({
    ownerDirectory: required('GREENFIELD_CHILD_OWNER'),
    queue, database: queue, maxMessageBytes: 16_384, partitionId: PARTITION,
    deadLetterExchange: `${queue}.dlx`, deadLetterRoutingKey: `${queue}.dead`,
    mongoUri: required('REDEMEINE_MONGO_URI'), rabbitUrl: required('REDEMEINE_RABBIT_URI'),
    definitions: [joined ? definition(['own_record', true], 'many') : definition(['in_document', false], 'direct')],
    observeMongo: {
      succeeded(event) {
        if (killAfterCommit && event.commandName === (joined ? 'commitTransaction' : 'update') && !(event.reply as Document).writeConcernError) {
          process.kill(process.pid, 'SIGKILL');
        }
      }
    }
  });
  await service.start();
  process.send?.('ready');
}

void main().catch((error: unknown) => { console.error(error); process.exit(1); });
